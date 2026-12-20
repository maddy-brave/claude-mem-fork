/**
 * Multi-subscription OAuth token pool for claude-mem.
 *
 * Holds N operator-supplied `claude setup-token` values and rotates across
 * them when a subscription hits a rate/quota/auth cap. Cooldown state is
 * in-memory (module-level Map); lost on worker restart and self-correcting
 * (a still-capped token re-fails once and re-cools). No persisted state file
 * in v1 (YAGNI).
 *
 * Token file path: ${CLAUDE_MEM_DATA_DIR}/.oauth_tokens
 * Override:        CLAUDE_MEM_OAUTH_TOKENS_FILE (absolute path)
 *
 * File format (line-oriented):
 *   - one token per line
 *   - blank lines and lines beginning with '#' are skipped
 *   - optional label prefix: "label: <token>" — everything up to the first ':'
 *     is stripped; the label MUST NOT contain whitespace if present
 *   - FORK P18: the prefix is kept as an account label only when it passes
 *     SAFE_LABEL (a letter first, then letters, digits, '.', '_' or '-', at most
 *     40 characters, not starting with 'sk-'). Any other prefix is dropped as
 *     before and never becomes a label, so a token that holds a ':' cannot leak
 *     a piece of itself into logs or /api/health.
 *   - de-duplicates identical token values preserving first-seen order
 *
 * Raw token values are NEVER logged. Logs reference the pool id and, when the
 * label passes SAFE_LABEL, the account label.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { paths } from './paths.js';
import { logger } from '../utils/logger.js';

export interface PoolEntry {
  id: string;     // stable non-reversible hash of the token value
  token: string;  // raw token, never logged
  label?: string; // FORK P18: account label from the file, only when it passes SAFE_LABEL
}

/** Cooldown kinds that drive rotation. */
export type CooldownKind = 'rate_limit' | 'quota_exhausted' | 'auth_invalid';

export const DEFAULT_COOLDOWN_MS: Record<CooldownKind, number> = {
  rate_limit: 15 * 60_000,        // 15 min
  quota_exhausted: 60 * 60_000,   // 1 h
  auth_invalid: 6 * 60 * 60_000,  // 6 h (treat as likely-dead)
};

/**
 * FORK P4: cooldown for a keychain or env sourced token that was refused in-band
 * as an auth failure ("Failed to authenticate"). That refusal usually means the
 * interactive client refreshed and rotated the login while the worker's child
 * still held the old access token, so the stored login is not dead. 15 min
 * instead of the 6 h auth_invalid default. Pool tokens keep the default.
 */
export const KEYCHAIN_AUTH_REFUSED_COOLDOWN_MS = 15 * 60_000;

/** FORK P18: where the credential behind one Claude spawn came from. */
export type TokenOrigin = 'pool' | 'credentials-file' | 'keychain' | 'env-fallback' | 'claude-mem-env';

/**
 * FORK P18: the credential one spawn picked, captured at that spawn so cooling
 * and logging do not depend on the module-level last selection that every
 * concurrent spawn overwrites. Carries ids and labels only, never a token.
 */
export interface SessionTokenSelection {
  origin: TokenOrigin;
  /** Pool origin only: the 12 hex id from deriveId. */
  poolId?: string;
  /** Pool file label, or config-dir basename or 'default' for a stored login. Never a token. */
  label?: string;
}

/** FORK P18: a quota cooldown ends this long after the window reset, so the window has flipped. */
export const QUOTA_RESET_MARGIN_MS = 60_000;
/** FORK P18: the longest real window (seven days) plus one hour. A reset beyond it is untrusted. */
export const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60_000 + 60 * 60_000;

/**
 * FORK P18: how long to cool a quota-exhausted token so it returns after the
 * window `resetsAtMs` (epoch ms) plus the margin. Undefined when the reset is
 * missing, not finite, not ahead of `now`, or beyond the cap; the caller then
 * uses the default cooldown for the kind.
 */
export function quotaCooldownFromReset(
  resetsAtMs: number | undefined,
  now: number = Date.now(),
  window?: string,
): number | undefined {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs)) return undefined;
  if (resetsAtMs <= now) return undefined;
  const ms = resetsAtMs - now + QUOTA_RESET_MARGIN_MS;
  if (ms > MAX_QUOTA_COOLDOWN_MS) {
    logger.warn('OAUTH', 'Quota reset beyond cap, using default cooldown', {
      window: window ?? 'unknown',
      resetsAt: resetsAtMs,
      capMs: MAX_QUOTA_COOLDOWN_MS,
    });
    return undefined;
  }
  return ms;
}

/** FORK P18: a stable, token-free tag for a selection: pool:<id12>, credentials-file, keychain, env-fallback or claude-mem-env. */
export function credentialTag(selection: SessionTokenSelection | null | undefined): string | undefined {
  if (!selection) return undefined;
  if (selection.origin === 'pool') return selection.poolId ? `pool:${selection.poolId}` : 'pool';
  return selection.origin;
}

/** FORK P18: the two flat fields a rate-limit entry and a log context carry for a selection. */
export function credentialFields(
  selection: SessionTokenSelection | null | undefined,
): { credential?: string; credentialLabel?: string } {
  const credential = credentialTag(selection);
  if (!selection || credential === undefined) return {};
  return { credential, ...(selection.label ? { credentialLabel: selection.label } : {}) };
}

/** FORK P18: a file label is shown in logs and on /api/health, so it must look like a plain name. */
const SAFE_LABEL = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;

function isSafeLabel(candidate: string): boolean {
  return SAFE_LABEL.test(candidate) && !candidate.startsWith('sk-');
}

/** Derive a short, stable, non-reversible id from the raw token value. */
function deriveId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

/** Parse the .oauth_tokens file into a de-duplicated ordered list. */
function parseTokenFile(filePath: string): PoolEntry[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const entries: PoolEntry[] = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Optional "label: <token>" prefix. A label has no whitespace and is
    // followed by ':'. A bare token (no ':') is used verbatim.
    let tokenValue: string;
    let label: string | undefined;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const beforeColon = trimmed.slice(0, colonIdx);
      // Label must be non-empty and whitespace-free
      if (beforeColon.length > 0 && !/\s/.test(beforeColon)) {
        tokenValue = trimmed.slice(colonIdx + 1).trim();
        // FORK P18: the token value is unchanged, so pool ids stay stable. Only a
        // prefix that passes the safe-label rule is kept, and only as a label.
        if (isSafeLabel(beforeColon)) label = beforeColon;
      } else {
        // The prefix holds whitespace, so it is not a label — use the line as-is
        tokenValue = trimmed;
      }
    } else {
      tokenValue = trimmed;
    }

    if (!tokenValue) continue;

    if (!seen.has(tokenValue)) {
      seen.add(tokenValue);
      entries.push({ id: deriveId(tokenValue), token: tokenValue, ...(label !== undefined ? { label } : {}) });
    }
  }

  return entries;
}

class OAuthTokenPool {
  private _entries: PoolEntry[] = [];
  private _cooldowns = new Map<string, number>(); // id -> cooldownUntilMs
  private _lastSelectedId: string | undefined;
  private _loaded = false;

  /** Reload the token file from disk. Called lazily on first access. */
  loadPool(): PoolEntry[] {
    const filePath =
      process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE ??
      join(paths.dataDir(), '.oauth_tokens');

    if (!existsSync(filePath)) {
      this._entries = [];
      this._loaded = true;
      return [];
    }

    this._entries = parseTokenFile(filePath);
    this._loaded = true;

    if (this._entries.length > 0) {
      logger.info('OAUTH', `Token pool loaded: ${this._entries.length} token(s)`, {
        ids: this._entries.map(e => e.id),
        labels: this._entries.map(e => e.label ?? null),
      });
    }
    return this._entries;
  }

  private ensureLoaded(): void {
    if (!this._loaded) this.loadPool();
  }

  /** Pool size (entry count). */
  get size(): number {
    this.ensureLoaded();
    return this._entries.length;
  }

  /** The id of the most-recently selected token. */
  get lastSelectedId(): string | undefined {
    return this._lastSelectedId;
  }

  /** FORK P18: the safe account label of a pool token, or undefined when it has none. */
  labelOf(id: string): string | undefined {
    this.ensureLoaded();
    return this._entries.find(e => e.id === id)?.label;
  }

  /**
   * Select the first token whose cooldown has expired.
   * If ALL tokens are on cooldown, return the one with the soonest
   * cooldownUntil (still attempt — better than a hard fail).
   * Returns undefined only when the pool is empty.
   */
  selectToken(): PoolEntry | undefined {
    this.ensureLoaded();
    if (this._entries.length === 0) return undefined;

    const now = Date.now();
    const healthy = this._entries.filter(
      e => (this._cooldowns.get(e.id) ?? 0) <= now,
    );

    let selected: PoolEntry;
    if (healthy.length > 0) {
      selected = healthy[0];
    } else {
      // All cooling — pick the one expiring soonest
      selected = this._entries.reduce((best, cur) => {
        const bestUntil = this._cooldowns.get(best.id) ?? 0;
        const curUntil = this._cooldowns.get(cur.id) ?? 0;
        return curUntil < bestUntil ? cur : best;
      });
    }

    this._lastSelectedId = selected.id;
    return selected;
  }

  /**
   * Mark a token on cooldown. retryAfterMs overrides the default when the
   * error surface carries a retry-after hint.
   */
  markCooldown(id: string, kind: CooldownKind, retryAfterMs?: number): void {
    const duration = retryAfterMs ?? DEFAULT_COOLDOWN_MS[kind];
    const until = Date.now() + duration;
    this._cooldowns.set(id, until);
    const label = this._entries.find(e => e.id === id)?.label;
    logger.info('OAUTH', `Pool token cooled: id=${id} kind=${kind} cooldownUntil=${new Date(until).toISOString()}${label ? ` label=${label}` : ''}`);
  }

  /**
   * True if at least one token OTHER than lastSelectedId has cooldownUntil <= now.
   * Used by ClaudeProvider to decide whether rotation is worth attempting.
   */
  hasAnotherHealthyToken(): boolean {
    this.ensureLoaded();
    if (this._entries.length <= 1) return false;
    const now = Date.now();
    return this._entries.some(
      e => e.id !== this._lastSelectedId && (this._cooldowns.get(e.id) ?? 0) <= now,
    );
  }

  /** True when a pool is configured (at least one token loaded). */
  isConfigured(): boolean {
    return this.size > 0;
  }

  /**
   * Id of the first token not cooling, or undefined when every token is
   * cooling or the pool is empty. This is the token selectToken() will pick.
   */
  firstHealthyId(): string | undefined {
    this.ensureLoaded();
    const now = Date.now();
    return this._entries.find(e => (this._cooldowns.get(e.id) ?? 0) <= now)?.id;
  }

  /** True if at least one token in the pool is not cooling. */
  hasHealthyToken(): boolean {
    return this.firstHealthyId() !== undefined;
  }

  /** Test seam: drop all cooldown state and the selection. */
  resetForTests(): void {
    this._cooldowns.clear();
    this._lastSelectedId = undefined;
    this._entries = [];
    this._loaded = false;
  }

  /**
   * True if every token in the pool has cooldownUntil > now.
   */
  allExhausted(): boolean {
    this.ensureLoaded();
    if (this._entries.length === 0) return false;
    const now = Date.now();
    return this._entries.every(e => (this._cooldowns.get(e.id) ?? 0) > now);
  }

  /** Expose entries (without raw tokens) for diagnostics. */
  statusSnapshot(): Array<{ id: string; cooldownUntil: number | undefined; label?: string }> {
    this.ensureLoaded();
    return this._entries.map(e => ({
      id: e.id,
      cooldownUntil: this._cooldowns.get(e.id),
      ...(e.label !== undefined ? { label: e.label } : {}),
    }));
  }
}

/** Module-level singleton — shared across the whole worker process. */
export const oauthTokenPool = new OAuthTokenPool();
