import { describe, it, expect, afterEach, afterAll, spyOn } from 'bun:test';
import * as fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  oauthTokenPool,
  quotaCooldownFromReset,
  credentialTag,
  credentialFields,
  QUOTA_RESET_MARGIN_MS,
  MAX_QUOTA_COOLDOWN_MS,
} from '../../src/shared/oauth-token-pool.js';
import { logger } from '../../src/utils/logger.js';
import { planPoolRotation, resetPoolRestartGuard, POOL_RESTART_WINDOW_MS } from '../../src/shared/quota-pool-rotation.js';

/**
 * Unit coverage for the multi-subscription OAuth token pool rotation logic.
 *
 * The module exports only the process-level singleton, and cooldown state is
 * in-memory and persists across loadPool() calls. To keep cases independent we
 * give each case a disjoint set of token *values* (cooldowns key on the sha256
 * id of the value, so disjoint values => disjoint ids => no cross-talk).
 *
 * The real ~/.claude-mem/.oauth_tokens is never touched: every case points
 * CLAUDE_MEM_OAUTH_TOKENS_FILE at a temp fixture it writes itself.
 */

const ORIGINAL_FILE_ENV = process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE;
const tmpRoot = fs.mkdtempSync(join(tmpdir(), 'oauth-pool-test-'));

function writeFixture(name: string, lines: string[]): string {
  const p = join(tmpRoot, name);
  fs.writeFileSync(p, lines.join('\n'), 'utf-8');
  process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = p;
  return p;
}

// The pool is a process-level singleton with no reset method; loadPool() caches
// entries for the worker's life. Empty it after every case (point at a missing
// file and reload) so cached fixture tokens cannot leak into other test files
// via readClaudeOAuthToken()'s shared file-fallback branch.
afterEach(() => {
  process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = join(tmpRoot, '__nonexistent__');
  oauthTokenPool.loadPool();
});

afterAll(() => {
  if (ORIGINAL_FILE_ENV === undefined) delete process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE;
  else process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = ORIGINAL_FILE_ENV;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe('OAuthTokenPool parsing', () => {
  it('skips comments/blanks, strips label prefix, de-dupes preserving order', () => {
    writeFixture('parse.tokens', [
      '# a comment',
      '',
      'sk-ant-oat-parse-A',
      '   sk-ant-oat-parse-B   ',     // surrounding whitespace trimmed
      'subscription1: sk-ant-oat-parse-C', // label stripped
      'sk-ant-oat-parse-A',           // duplicate -> removed
      '   ',                          // whitespace-only -> skipped
      '# trailing comment',
    ]);
    const entries = oauthTokenPool.loadPool();
    expect(entries.map(e => e.token)).toEqual([
      'sk-ant-oat-parse-A',
      'sk-ant-oat-parse-B',
      'sk-ant-oat-parse-C',
    ]);
    // ids are 12-char hex, stable, non-reversible
    for (const e of entries) expect(e.id).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(entries.map(e => e.id)).size).toBe(3);
  });

  it('returns empty + undefined selection for a missing file', () => {
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = join(tmpRoot, 'does-not-exist.tokens');
    expect(oauthTokenPool.loadPool()).toEqual([]);
    expect(oauthTokenPool.size).toBe(0);
    expect(oauthTokenPool.selectToken()).toBeUndefined();
  });
});

describe('OAuthTokenPool rotation', () => {
  it('selects first healthy, rotates past a cooled token, and reports another-healthy', () => {
    const entries = writeAndLoad('rotate.tokens', [
      'sk-ant-oat-rot-1',
      'sk-ant-oat-rot-2',
      'sk-ant-oat-rot-3',
    ]);
    const [t1, t2] = entries;

    // first selection = first healthy
    expect(oauthTokenPool.selectToken()!.id).toBe(t1.id);
    expect(oauthTokenPool.lastSelectedId).toBe(t1.id);
    expect(oauthTokenPool.hasAnotherHealthyToken()).toBe(true);

    // cool t1 -> next selection rotates to t2
    oauthTokenPool.markCooldown(t1.id, 'rate_limit');
    expect(oauthTokenPool.selectToken()!.id).toBe(t2.id);
    expect(oauthTokenPool.allExhausted()).toBe(false);
  });

  it('applies the correct cooldown TTL per kind', () => {
    const entries = writeAndLoad('ttl.tokens', [
      'sk-ant-oat-ttl-rl',
      'sk-ant-oat-ttl-auth',
    ]);
    const [rl, auth] = entries;

    const before = Date.now();
    oauthTokenPool.markCooldown(rl.id, 'rate_limit');       // 15 min
    oauthTokenPool.markCooldown(auth.id, 'auth_invalid');   // 6 h
    const after = Date.now();

    const snap = Object.fromEntries(
      oauthTokenPool.statusSnapshot().map(s => [s.id, s.cooldownUntil]),
    );
    expect(snap[rl.id]!).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(snap[rl.id]!).toBeLessThanOrEqual(after + 15 * 60_000);
    expect(snap[auth.id]!).toBeGreaterThanOrEqual(before + 6 * 60 * 60_000);
    expect(snap[auth.id]!).toBeLessThanOrEqual(after + 6 * 60 * 60_000);
  });

  it('honours an explicit retry-after override', () => {
    const entries = writeAndLoad('retryafter.tokens', ['sk-ant-oat-ra-1']);
    const [t] = entries;
    const before = Date.now();
    oauthTokenPool.markCooldown(t.id, 'rate_limit', 5_000); // override default 15m
    const after = Date.now();
    const until = oauthTokenPool.statusSnapshot()[0].cooldownUntil!;
    expect(until).toBeGreaterThanOrEqual(before + 5_000);
    expect(until).toBeLessThanOrEqual(after + 5_000);
  });

  it('when every token is cooled, still returns the soonest-expiring (no hard fail)', () => {
    const entries = writeAndLoad('exhaust.tokens', [
      'sk-ant-oat-ex-1',
      'sk-ant-oat-ex-2',
    ]);
    const [a, b] = entries;
    oauthTokenPool.markCooldown(a.id, 'quota_exhausted', 60_000); // expires sooner
    oauthTokenPool.markCooldown(b.id, 'auth_invalid');            // 6h, later
    expect(oauthTokenPool.allExhausted()).toBe(true);
    expect(oauthTokenPool.hasAnotherHealthyToken()).toBe(false);
    // soonest-expiring is a (60s) over b (6h)
    expect(oauthTokenPool.selectToken()!.id).toBe(a.id);
  });
});

/** load a fresh fixture and return its parsed entries. */
function writeAndLoad(name: string, lines: string[]) {
  writeFixture(name, lines);
  return oauthTokenPool.loadPool();
}

describe('pool-aware quota rotation planning', () => {
  afterEach(() => {
    resetPoolRestartGuard();
  });

  it('reports a healthy token while at least one is not cooling', () => {
    const entries = writeAndLoad('rot-healthy.tokens', ['sk-rot-healthy-A', 'sk-rot-healthy-B']);
    expect(oauthTokenPool.isConfigured()).toBe(true);
    oauthTokenPool.markCooldown(entries[0].id, 'quota_exhausted');
    expect(oauthTokenPool.hasHealthyToken()).toBe(true);
    expect(oauthTokenPool.firstHealthyId()).toBe(entries[1].id);
    oauthTokenPool.markCooldown(entries[1].id, 'quota_exhausted');
    expect(oauthTokenPool.hasHealthyToken()).toBe(false);
    expect(oauthTokenPool.firstHealthyId()).toBeUndefined();
  });

  it('rotates when one of two tokens is cooled', () => {
    const entries = writeAndLoad('rot-one.tokens', ['sk-rot-one-A', 'sk-rot-one-B']);
    oauthTokenPool.markCooldown(entries[0].id, 'quota_exhausted');
    const plan = planPoolRotation();
    expect(plan.rotate).toBe(true);
    expect(plan.rotatedToId).toBe(entries[1].id);
  });

  it('arms the breaker when every token is cooled', () => {
    const entries = writeAndLoad('rot-all.tokens', ['sk-rot-all-A', 'sk-rot-all-B']);
    for (const e of entries) oauthTokenPool.markCooldown(e.id, 'quota_exhausted');
    const plan = planPoolRotation();
    expect(plan.rotate).toBe(false);
    expect(plan.reason).toBe('all_exhausted');
  });

  it('arms the breaker when no pool is configured', () => {
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = join(tmpRoot, '__nonexistent__');
    oauthTokenPool.loadPool();
    const plan = planPoolRotation();
    expect(plan.rotate).toBe(false);
    expect(plan.reason).toBe('no_pool');
  });

  it('trips the restart guard after pool-size restarts in the window', () => {
    writeAndLoad('rot-guard.tokens', ['sk-rot-guard-A', 'sk-rot-guard-B']);
    const t0 = 1_000_000;
    expect(planPoolRotation(t0).rotate).toBe(true);
    expect(planPoolRotation(t0 + 1).rotate).toBe(true);
    const tripped = planPoolRotation(t0 + 2);
    expect(tripped.rotate).toBe(false);
    expect(tripped.reason).toBe('guard_tripped');
    // Restarts age out of the window.
    expect(planPoolRotation(t0 + POOL_RESTART_WINDOW_MS + 2).rotate).toBe(true);
  });
});

describe('P18 labels and reset cooldown', () => {
  it('keeps a safe label and exposes it through labelOf', () => {
    const entries = writeAndLoad('p18-label.tokens', ['claude-bravecorp: fake-p18-token-label']);
    expect(entries).toHaveLength(1);
    expect(entries[0].token).toBe('fake-p18-token-label');
    expect(oauthTokenPool.labelOf(entries[0].id)).toBe('claude-bravecorp');
    expect(oauthTokenPool.labelOf('000000000000')).toBeUndefined();
  });

  it('drops a label that starts with sk- or is over 40 characters', () => {
    const longPrefix = 'a'.repeat(41);
    const entries = writeAndLoad('p18-unsafe.tokens', [
      'sk-ant-oat-bad:fake-p18-rest',
      `${longPrefix}:fake-p18-long`,
    ]);
    expect(entries).toHaveLength(2);
    // Token values are unchanged from the pre-P18 parser so pool ids stay stable.
    expect(entries[0].token).toBe('fake-p18-rest');
    expect(entries[1].token).toBe('fake-p18-long');
    expect(oauthTokenPool.labelOf(entries[0].id)).toBeUndefined();
    expect(oauthTokenPool.labelOf(entries[1].id)).toBeUndefined();
  });

  it('statusSnapshot and the load log carry the label and never the token', () => {
    const infoSpy = spyOn(logger, 'info').mockImplementation(() => {});
    try {
      writeFixture('p18-status.tokens', ['acct-one: fake-p18-secret-one', 'fake-p18-secret-two']);
      const entries = oauthTokenPool.loadPool();
      const snapshot = JSON.stringify(oauthTokenPool.statusSnapshot());
      expect(snapshot).toContain('acct-one');
      expect(snapshot).not.toContain('fake-p18-secret-one');
      expect(snapshot).not.toContain('fake-p18-secret-two');
      oauthTokenPool.markCooldown(entries[0].id, 'rate_limit');
      const logged = JSON.stringify(infoSpy.mock.calls);
      expect(logged).toContain('acct-one');
      expect(logged).toContain('Pool token cooled: id=');
      expect(logged).not.toContain('fake-p18-secret');
    } finally {
      infoSpy.mockRestore();
    }
  });

  // S2: hostile line shapes for the label parser. Each case loads one line,
  // checks the parsed token and label, then cools the token and checks that no
  // token text reached the status snapshot or any log call.
  describe('hostile label lines', () => {
    const label40 = 'a'.repeat(40);
    const label41 = 'a'.repeat(41);
    const cases: Array<{
      name: string;
      line: string;
      token: string;
      label: string | undefined;
      forbidden: string[];
    }> = [
      { name: 'a CRLF line ending', line: 'lab: fake-p18-crlf\r', token: 'fake-p18-crlf', label: 'lab', forbidden: ['fake-p18-crlf'] },
      { name: 'an empty label', line: ':fake-p18-lead', token: ':fake-p18-lead', label: undefined, forbidden: ['fake-p18-lead'] },
      { name: 'a label of exactly 40 characters', line: `${label40}:fake-p18-l40`, token: 'fake-p18-l40', label: label40, forbidden: ['fake-p18-l40'] },
      { name: 'a label of 41 characters', line: `${label41}:fake-p18-l41`, token: 'fake-p18-l41', label: undefined, forbidden: ['fake-p18-l41', label41] },
      { name: 'a prefix with whitespace', line: 'a b:fake-p18-ws', token: 'a b:fake-p18-ws', label: undefined, forbidden: ['fake-p18-ws', 'a b'] },
      { name: 'a remainder that holds a colon', line: 'lab: fake-p18-a:fake-p18-b', token: 'fake-p18-a:fake-p18-b', label: 'lab', forbidden: ['fake-p18-a', 'fake-p18-b'] },
      { name: 'a label that starts with sk-', line: 'sk-ant-oat-fake:fake-p18-sk', token: 'fake-p18-sk', label: undefined, forbidden: ['fake-p18-sk', 'sk-ant-oat-fake'] },
    ];

    for (const [index, c] of cases.entries()) {
      it(`parses ${c.name} and keeps token text out of labels and logs`, () => {
        const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
          spyOn(logger, level).mockImplementation(() => {}),
        );
        try {
          const entries = writeAndLoad(`p18-hostile-${index}.tokens`, [c.line]);
          expect(entries).toHaveLength(1);
          expect(entries[0].token).toBe(c.token);
          expect(entries[0].token).not.toContain('\r');
          expect(entries[0].label).toBe(c.label);
          expect(oauthTokenPool.labelOf(entries[0].id)).toBe(c.label);
          oauthTokenPool.markCooldown(entries[0].id, 'rate_limit');

          const snapshot = JSON.stringify(oauthTokenPool.statusSnapshot());
          const logged = JSON.stringify(spies.map(spy => spy.mock.calls));
          if (c.label !== undefined) expect(snapshot).toContain(c.label);
          expect(logged).toContain('Token pool loaded');
          for (const text of c.forbidden) {
            expect(snapshot).not.toContain(text);
            expect(logged).not.toContain(text);
          }
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      });
    }
  });

  it('quotaCooldownFromReset returns time to reset plus margin', () => {
    const now = 1_800_000_000_000;
    expect(quotaCooldownFromReset(now + 3_600_000, now)).toBe(3_600_000 + 60_000);
    expect(QUOTA_RESET_MARGIN_MS).toBe(60_000);
  });

  it('quotaCooldownFromReset returns undefined for bad input', () => {
    const now = 1_800_000_000_000;
    expect(quotaCooldownFromReset(undefined, now)).toBeUndefined();
    expect(quotaCooldownFromReset(Number.NaN, now)).toBeUndefined();
    expect(quotaCooldownFromReset(Number.POSITIVE_INFINITY, now)).toBeUndefined();
    expect(quotaCooldownFromReset(now - 1, now)).toBeUndefined();
    expect(quotaCooldownFromReset(now, now)).toBeUndefined();
  });

  it('quotaCooldownFromReset honours the cap', () => {
    const now = 1_800_000_000_000;
    const atCap = now + MAX_QUOTA_COOLDOWN_MS - QUOTA_RESET_MARGIN_MS;
    expect(MAX_QUOTA_COOLDOWN_MS).toBe(7 * 24 * 60 * 60_000 + 60 * 60_000);
    expect(quotaCooldownFromReset(atCap, now)).toBe(MAX_QUOTA_COOLDOWN_MS);
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(quotaCooldownFromReset(atCap + 1, now)).toBeUndefined();
      expect(warnSpy.mock.calls.some(c => String(c[1]).includes('Quota reset beyond cap'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('credentialTag and credentialFields', () => {
    expect(credentialTag({ origin: 'pool', poolId: '5da7153a6047' })).toBe('pool:5da7153a6047');
    expect(credentialTag({ origin: 'credentials-file' })).toBe('credentials-file');
    expect(credentialTag({ origin: 'keychain' })).toBe('keychain');
    expect(credentialTag({ origin: 'env-fallback' })).toBe('env-fallback');
    expect(credentialTag({ origin: 'claude-mem-env' })).toBe('claude-mem-env');
    expect(credentialTag(undefined)).toBeUndefined();
    expect(credentialTag(null)).toBeUndefined();
    expect(credentialFields(undefined)).toEqual({});
    expect(credentialFields(null)).toEqual({});
    expect(credentialFields({ origin: 'pool', poolId: 'abc', label: 'acct' }))
      .toEqual({ credential: 'pool:abc', credentialLabel: 'acct' });
    expect(credentialFields({ origin: 'keychain' })).toEqual({ credential: 'keychain' });
  });
});
