/**
 * Pool-aware quota handling.
 *
 * A quota refusal on one OAuth pool token must cool only that token and rotate
 * the session to a healthy one. The provider-wide quota breaker is armed only
 * when no healthy token remains or no pool is configured. A bounded restart
 * guard stops a misclassified error from restart-looping forever.
 *
 * Logs name token ids (a stable hash), never token values.
 */

import { logger } from '../utils/logger.js';
import { markKeychainCooldown } from './oauth-token.js';
import {
  DEFAULT_COOLDOWN_MS,
  oauthTokenPool,
  quotaCooldownFromReset,
  type CooldownKind,
  type SessionTokenSelection,
  type TokenOrigin,
} from './oauth-token-pool.js';

/** Sliding window for the restart guard. */
export const POOL_RESTART_WINDOW_MS = 10 * 60_000;

const restartStamps: number[] = [];

export interface CoolActiveResult {
  /** Pool token id (or 'keychain' / 'env-fallback') that was cooled, if any. */
  cooledId?: string;
  /** Id of the healthy pool token the next start will use, if any. */
  rotatedToId?: string;
  /** FORK P18: origin of the credential that was cooled, if any. */
  cooledOrigin?: TokenOrigin;
  /** FORK P18: account label of the cooled credential, if it has one. */
  cooledLabel?: string;
  /** FORK P18: epoch ms at which the cooled credential becomes usable again. */
  cooledUntil?: number;
  /** FORK P18: account label of the healthy pool token the next start will use, if it has one. */
  rotatedToLabel?: string;
  /** FORK P18: what set the cooldown length. */
  cooldownBasis?: 'retry_after' | 'reset' | 'default';
}

/**
 * FORK P18: what coolActiveToken needs from the caller. `selection` is the
 * credential THIS session spawned on, captured at spawn. It is a required key
 * on purpose: there is no fallback to the module-level last selection, which
 * every concurrent spawn overwrites.
 */
export interface CoolContext {
  selection: SessionTokenSelection | null | undefined;
  /** Quota abort only: the reset of the window that tripped, in epoch ms. */
  resetsAtMs?: number;
  /** Test seam for the reset arithmetic, default Date.now(). */
  now?: number;
  /** The window that tripped, named only in the over-cap warning. */
  window?: string;
}

/**
 * Cool the credential `ctx.selection` names, the one this session spawned on.
 * Pool tokens cool in the pool; a stored login or env token cools through the
 * keychain cooldown so the next read falls through to the pool. The .env token
 * of the data dir has no cooldown gate, so it cools nothing.
 *
 * Duration: an explicit `retryAfterMs` wins. A quota exhaustion with a usable
 * `resetsAtMs` cools until that reset plus the margin. Anything else takes the
 * default for the kind.
 */
export function coolActiveToken(
  kind: CooldownKind,
  retryAfterMs: number | undefined,
  ctx: CoolContext,
): CoolActiveResult {
  const selection = ctx.selection ?? undefined;
  let duration = DEFAULT_COOLDOWN_MS[kind];
  let cooldownBasis: CoolActiveResult['cooldownBasis'] = 'default';
  if (retryAfterMs !== undefined) {
    duration = retryAfterMs;
    cooldownBasis = 'retry_after';
  } else if (kind === 'quota_exhausted') {
    const fromReset = quotaCooldownFromReset(ctx.resetsAtMs, ctx.now ?? Date.now(), ctx.window);
    if (fromReset !== undefined) {
      duration = fromReset;
      cooldownBasis = 'reset';
    }
  }

  let cooledId: string | undefined;
  let cooledLabel: string | undefined;
  if (selection?.origin === 'pool' && selection.poolId) {
    oauthTokenPool.markCooldown(selection.poolId, kind, duration);
    cooledId = selection.poolId;
    cooledLabel = selection.label ?? oauthTokenPool.labelOf(selection.poolId);
  } else if (selection?.origin === 'credentials-file' || selection?.origin === 'keychain') {
    markKeychainCooldown(kind, duration);
    // Legacy id, so log readers that match on it keep working.
    cooledId = 'keychain';
    cooledLabel = selection.label;
  } else if (selection?.origin === 'env-fallback') {
    markKeychainCooldown(kind, duration);
    cooledId = 'env-fallback';
    cooledLabel = selection.label;
  }

  const rotatedToId = oauthTokenPool.firstHealthyId();
  const rotatedToLabel = rotatedToId ? oauthTokenPool.labelOf(rotatedToId) : undefined;
  if (cooledId === undefined) return { rotatedToId, rotatedToLabel };
  return {
    cooledId,
    rotatedToId,
    cooledOrigin: selection?.origin,
    cooledLabel,
    cooledUntil: Date.now() + duration,
    rotatedToLabel,
    cooldownBasis,
  };
}

export type PoolRotationReason =
  | 'rotate'
  | 'no_pool'
  | 'all_exhausted'
  | 'guard_tripped';

export interface PoolRotationPlan {
  /** True when the caller must restart on another token and skip the breaker. */
  rotate: boolean;
  reason: PoolRotationReason;
  rotatedToId?: string;
  /** Restarts already spent in the current window, set on guard_tripped. */
  recentRestarts?: number;
  restartLimit?: number;
}

/**
 * Decide, after the active token was cooled, whether to rotate or to arm the
 * provider-wide breaker. Consumes one restart from the guard when rotating.
 */
export function planPoolRotation(now: number = Date.now()): PoolRotationPlan {
  if (!oauthTokenPool.isConfigured()) return { rotate: false, reason: 'no_pool' };
  const rotatedToId = oauthTokenPool.firstHealthyId();
  if (!rotatedToId) return { rotate: false, reason: 'all_exhausted' };

  while (restartStamps.length > 0 && now - restartStamps[0] >= POOL_RESTART_WINDOW_MS) {
    restartStamps.shift();
  }
  const restartLimit = Math.max(1, oauthTokenPool.size);
  if (restartStamps.length >= restartLimit) {
    logger.warn('OAUTH', 'Pool restart guard tripped; arming the provider breaker instead of rotating', {
      recentRestarts: restartStamps.length,
      restartLimit,
      windowMs: POOL_RESTART_WINDOW_MS,
    });
    return {
      rotate: false,
      reason: 'guard_tripped',
      recentRestarts: restartStamps.length,
      restartLimit,
    };
  }
  restartStamps.push(now);
  return { rotate: true, reason: 'rotate', rotatedToId };
}

/**
 * True while the restart guard sits at its limit for the current window.
 * planPoolRotation arms the provider breaker in that state, so a caller must
 * not clear that breaker on the strength of a healthy pool token. Consumes no
 * restart.
 */
export function isPoolRestartGuardTripped(now: number = Date.now()): boolean {
  if (!oauthTokenPool.isConfigured()) return false;
  const live = restartStamps.filter(stamp => now - stamp < POOL_RESTART_WINDOW_MS).length;
  return live >= Math.max(1, oauthTokenPool.size);
}

/** Test seam: forget recorded restarts. */
export function resetPoolRestartGuard(): void {
  restartStamps.length = 0;
}
