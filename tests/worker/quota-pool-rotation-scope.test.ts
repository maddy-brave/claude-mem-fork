/**
 * Fork P4 review follow-ups, tests that reach the two behaviours of commit
 * a89fb8a48 that no other test covers.
 *
 * S2: after a quota refusal rotates the observer to a healthy pool token,
 * tryQuotaRotation clears the quota hold with the session's own scope. With
 * CLAUDE_MEM_OBSERVER_ACCOUNT=session that removes this seat's hold and leaves
 * another seat's hold in place.
 *
 * S4: the SessionRoutes pre-admission clear leaves a breaker alone while the
 * pool restart guard is tripped, and clears it when the guard is not tripped.
 *
 * Drives SessionRoutes.ensureGeneratorRunning for real, as
 * prose-auth-pool-rotation.test.ts does. Tokens are fake strings.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ActiveSession } from '../../src/services/worker-types.js';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';
import {
  getQuotaCooldown,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
} from '../../src/shared/quota-cooldown.js';
import { resetDependencyStatusesForTesting } from '../../src/shared/dependency-health.js';
import * as observerHealth from '../../src/shared/observer-health.js';
import { sessionObserverProfileKey } from '../../src/shared/observer-account.js';
import { clearKeychainCooldown, readClaudeOAuthToken } from '../../src/shared/oauth-token.js';
import { oauthTokenPool } from '../../src/shared/oauth-token-pool.js';
import { coolActiveToken, planPoolRotation, resetPoolRestartGuard } from '../../src/shared/quota-pool-rotation.js';
import { logger } from '../../src/utils/logger.js';

const { SessionRoutes } = await import('../../src/services/worker/http/routes/SessionRoutes.js');

function makeSession(): ActiveSession {
  return {
    sessionDbId: 79,
    contentSessionId: 'content-79',
    memorySessionId: 'memory-79',
    project: 'project',
    platformSource: 'claude',
    userPrompt: 'prompt',
    abortController: new AbortController(),
    generatorPromise: null,
    lastPromptNumber: 3,
    startTime: Date.now(),
    cumulativeInputTokens: 0,
    cumulativeOutputTokens: 0,
    earliestPendingTimestamp: null,
    claimedMessageIds: [],
    conversationHistory: [],
    currentProvider: null,
    consecutiveRestarts: 0,
    consecutiveInvalidOutputs: 0,
    consecutiveContextOverflows: 0,
    lastGeneratorActivity: Date.now(),
  };
}

/** Let the deferred resume timer (setTimeout 0) run. */
function nextTick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 5));
}

// One buffered message until something discards it, as in production.
let pendingCount = 1;

function buildRoutes(session: ActiveSession, startSession: (s: ActiveSession) => Promise<void>) {
  pendingCount = 1;
  let active: ActiveSession | undefined = session;
  const sessionManager = {
    getSession: () => active,
    getMessageBuffer: () => ({ getPendingCount: () => pendingCount, getParkedMessages: () => [], peekTypes: () => [] }),
    removeSessionImmediate: () => { active = undefined; },
    discardBufferedWork: () => {
      const cleared = pendingCount;
      pendingCount = 0;
      return cleared;
    },
  };
  return new SessionRoutes(
    sessionManager as any,
    {} as any,
    { startSession: () => startSession(session) } as any,
    { startSession: async () => {} } as any,
    { startSession: async () => {} } as any,
    {} as any,
    {} as any,
    { finalizeSession: async () => {} } as any,
  );
}

describe('quota pool rotation scope and restart guard skip (fork P4 review follow-ups)', () => {
  const saved = {
    poolFile: process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE,
    prefer: process.env.CLAUDE_MEM_OAUTH_PREFER_POOL,
    envToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  };
  let tempDir: string;
  let settingsSpy: ReturnType<typeof spyOn<typeof SettingsDefaultsManager, 'loadFromFile'>>;

  function restoreEnv(key: keyof typeof saved, name: string): void {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }

  function armPool(tokens: string[]): void {
    const file = join(tempDir, '.oauth_tokens');
    writeFileSync(file, tokens.join('\n') + '\n', 'utf-8');
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = file;
    oauthTokenPool.resetForTests();
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'claude-mem-quota-scope-'));
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = join(tempDir, 'no-pool-file');
    delete process.env.CLAUDE_MEM_OAUTH_PREFER_POOL;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    settingsSpy = spyOn(SettingsDefaultsManager, 'loadFromFile').mockReturnValue({
      ...SettingsDefaultsManager.getAllDefaults(),
      CLAUDE_MEM_CLAUDE_CONFIG_DIR: '',
      CLAUDE_MEM_OBSERVER_CLAUDE_CONFIG_DIR: '',
      CLAUDE_MEM_OBSERVER_ACCOUNT: 'session',
    });
    oauthTokenPool.resetForTests();
    resetPoolRestartGuard();
    clearKeychainCooldown();
    resetQuotaCooldownsForTesting();
    resetDependencyStatusesForTesting();
    observerHealth.recordObserverSuccess();
  });

  afterEach(() => {
    settingsSpy.mockRestore();
    restoreEnv('poolFile', 'CLAUDE_MEM_OAUTH_TOKENS_FILE');
    restoreEnv('prefer', 'CLAUDE_MEM_OAUTH_PREFER_POOL');
    restoreEnv('envToken', 'CLAUDE_CODE_OAUTH_TOKEN');
    oauthTokenPool.resetForTests();
    resetPoolRestartGuard();
    clearKeychainCooldown();
    resetQuotaCooldownsForTesting();
    observerHealth.recordObserverSuccess();
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(() => {
    resetQuotaCooldownsForTesting();
  });

  it('S2: a quota rotation clears the session seat hold and leaves another seat hold', async () => {
    armPool(['pool-token-refused', 'pool-token-spare']);
    const seatA = mkdtempSync(join(tempDir, 'seat-a-'));
    const seatB = mkdtempSync(join(tempDir, 'seat-b-'));
    const profileA = sessionObserverProfileKey({ observerClaudeConfigDir: seatA });
    const profileB = sessionObserverProfileKey({ observerClaudeConfigDir: seatB });
    expect(profileA).toBeDefined();
    expect(profileB).toBeDefined();
    expect(profileB).not.toBe(profileA);

    const session = makeSession();
    session.observerClaudeConfigDir = seatA;
    let starts = 0;
    const routes = buildRoutes(session, async s => {
      starts += 1;
      process.env.CLAUDE_MEM_OAUTH_PREFER_POOL = '1';
      const result = await readClaudeOAuthToken();
      expect(result.kind === 'present' && result.source).toBe('file-fallback');
      // The refusal cools the token it ran on, then both seats hold the provider.
      const poolId = result.kind === 'present' ? result.poolId : undefined;
      coolActiveToken('quota_exhausted', undefined, { selection: { origin: 'pool', poolId } });
      recordQuotaExhausted('claude', 'seat A used up', undefined, undefined, profileA, undefined, undefined, { claudeProfile: profileA });
      recordQuotaExhausted('claude', 'seat B used up', undefined, undefined, profileB, undefined, undefined, { claudeProfile: profileB });
      expect(getQuotaCooldown('claude', { claudeProfile: profileA })).not.toBeNull();
      expect(getQuotaCooldown('claude', { claudeProfile: profileB })).not.toBeNull();
      s.abortReason = 'quota:observer_text';
    });

    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await session.generatorPromise;
    await nextTick();

    expect(starts).toBe(1);
    // Rotated: this seat's hold is gone, the other seat's hold stays.
    expect(getQuotaCooldown('claude', { claudeProfile: profileA })).toBeNull();
    expect(getQuotaCooldown('claude', { claudeProfile: profileB })).not.toBeNull();
  });

  it('S4: the pre-admission clear is skipped while the restart guard is tripped', async () => {
    armPool(['pool-token-a', 'pool-token-b']);
    recordQuotaExhausted('claude', 'quota used up');
    expect(planPoolRotation().rotate).toBe(true);
    expect(planPoolRotation().rotate).toBe(true);
    expect(oauthTokenPool.hasHealthyToken()).toBe(true);

    const session = makeSession();
    let starts = 0;
    const routes = buildRoutes(session, async () => {
      starts += 1;
      await new Promise<void>(() => {});
    });

    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await nextTick();

    expect(starts).toBe(0);
    expect(getQuotaCooldown('claude')).not.toBeNull();
  });

  it('S4: the pre-admission clear runs when the restart guard is not tripped', async () => {
    armPool(['pool-token-a', 'pool-token-b']);
    recordQuotaExhausted('claude', 'quota used up');
    expect(oauthTokenPool.hasHealthyToken()).toBe(true);

    const session = makeSession();
    let starts = 0;
    const routes = buildRoutes(session, async () => {
      starts += 1;
      await new Promise<void>(() => {});
    });

    void routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await nextTick();
    await nextTick();

    expect(getQuotaCooldown('claude')).toBeNull();
    expect(starts).toBe(1);
  });
});

// P18: coolActiveToken cools the caller's own selection, until the window reset.
describe('P18 coolActiveToken uses the session selection and the reset time', () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 3_600_000;
  const saved = {
    poolFile: process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE,
    prefer: process.env.CLAUDE_MEM_OAUTH_PREFER_POOL,
    envToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  };
  const originalPlatform = process.platform;
  let tempDir: string;
  let settingsSpy: ReturnType<typeof spyOn<typeof SettingsDefaultsManager, 'loadFromFile'>>;
  let nowSpy: ReturnType<typeof spyOn<typeof Date, 'now'>> | undefined;

  function restoreEnv(key: keyof typeof saved, name: string): void {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }

  function armPool(lines: string[]): string[] {
    const file = join(tempDir, '.oauth_tokens');
    writeFileSync(file, lines.join('\n') + '\n', 'utf-8');
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = file;
    oauthTokenPool.resetForTests();
    return oauthTokenPool.loadPool().map(e => e.id);
  }

  function cooldownOf(id: string): number | undefined {
    return oauthTokenPool.statusSnapshot().find(s => s.id === id)?.cooldownUntil;
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'claude-mem-p18-cool-'));
    process.env.CLAUDE_MEM_OAUTH_TOKENS_FILE = join(tempDir, 'no-pool-file');
    delete process.env.CLAUDE_MEM_OAUTH_PREFER_POOL;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    settingsSpy = spyOn(SettingsDefaultsManager, 'loadFromFile').mockReturnValue({
      ...SettingsDefaultsManager.getAllDefaults(),
      CLAUDE_MEM_CLAUDE_CONFIG_DIR: join(tempDir, 'claude-config'),
    });
    oauthTokenPool.resetForTests();
    clearKeychainCooldown();
  });

  afterEach(() => {
    nowSpy?.mockRestore();
    nowSpy = undefined;
    settingsSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    restoreEnv('poolFile', 'CLAUDE_MEM_OAUTH_TOKENS_FILE');
    restoreEnv('prefer', 'CLAUDE_MEM_OAUTH_PREFER_POOL');
    restoreEnv('envToken', 'CLAUDE_CODE_OAUTH_TOKEN');
    oauthTokenPool.resetForTests();
    clearKeychainCooldown();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('cools the selection pool token, not lastSelectedId', () => {
    const [a, b] = armPool(['acct-a: fake-p18-tok-a', 'acct-b: fake-p18-tok-b']);
    expect(oauthTokenPool.selectToken()?.id).toBe(a);
    expect(oauthTokenPool.lastSelectedId).toBe(a);
    const result = coolActiveToken('quota_exhausted', undefined, { selection: { origin: 'pool', poolId: b } });
    expect(result.cooledId).toBe(b);
    expect(result.cooledOrigin).toBe('pool');
    expect(result.cooledLabel).toBe('acct-b');
    expect(cooldownOf(b)).toBeDefined();
    expect(cooldownOf(a)).toBeUndefined();
    expect(result.rotatedToId).toBe(a);
    expect(result.rotatedToLabel).toBe('acct-a');
  });

  it('a null selection cools nothing but reports the healthy token', () => {
    const [a, b] = armPool(['fake-p18-null-a', 'fake-p18-null-b']);
    const result = coolActiveToken('quota_exhausted', undefined, { selection: null });
    expect(result.cooledId).toBeUndefined();
    expect(result.rotatedToId).toBe(a);
    expect(cooldownOf(a)).toBeUndefined();
    expect(cooldownOf(b)).toBeUndefined();
    const unset = coolActiveToken('quota_exhausted', undefined, { selection: undefined });
    expect(unset.cooledId).toBeUndefined();
  });

  it('cools until the reset plus margin', () => {
    const [a] = armPool(['fake-p18-reset-a', 'fake-p18-reset-b']);
    nowSpy = spyOn(Date, 'now').mockReturnValue(NOW);
    const result = coolActiveToken('quota_exhausted', undefined, {
      selection: { origin: 'pool', poolId: a },
      resetsAtMs: NOW + 48 * HOUR,
    });
    expect(cooldownOf(a)).toBe(NOW + 48 * HOUR + 60_000);
    expect(result.cooldownBasis).toBe('reset');
    expect(result.cooledUntil).toBe(NOW + 48 * HOUR + 60_000);
  });

  it('a missing, past or over-cap reset falls back to one hour', () => {
    const ids = armPool(['fake-p18-def-a', 'fake-p18-def-b', 'fake-p18-def-c']);
    nowSpy = spyOn(Date, 'now').mockReturnValue(NOW);
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const resets: Array<number | undefined> = [undefined, NOW - 1, NOW + 30 * 24 * HOUR];
      resets.forEach((resetsAtMs, i) => {
        const result = coolActiveToken('quota_exhausted', undefined, {
          selection: { origin: 'pool', poolId: ids[i] },
          resetsAtMs,
        });
        expect(cooldownOf(ids[i])).toBe(NOW + HOUR);
        expect(result.cooldownBasis).toBe('default');
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('an explicit retryAfterMs beats resetsAtMs', () => {
    const [a] = armPool(['fake-p18-retry-a']);
    nowSpy = spyOn(Date, 'now').mockReturnValue(NOW);
    const result = coolActiveToken('quota_exhausted', 5_000, {
      selection: { origin: 'pool', poolId: a },
      resetsAtMs: NOW + 48 * HOUR,
    });
    expect(cooldownOf(a)).toBe(NOW + 5_000);
    expect(result.cooldownBasis).toBe('retry_after');
  });

  it('a reset is ignored for kinds other than quota_exhausted', () => {
    const [a] = armPool(['fake-p18-kind-a']);
    nowSpy = spyOn(Date, 'now').mockReturnValue(NOW);
    const result = coolActiveToken('rate_limit', undefined, {
      selection: { origin: 'pool', poolId: a },
      resetsAtMs: NOW + 48 * HOUR,
    });
    expect(cooldownOf(a)).toBe(NOW + 15 * 60_000);
    expect(result.cooldownBasis).toBe('default');
  });

  it('a stored login cools through the keychain cooldown until the reset', async () => {
    Object.defineProperty(process, 'platform', { value: 'aix', configurable: true });
    armPool(['fake-p18-keychain-pool']);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-p18-env-token';
    const first = await readClaudeOAuthToken();
    expect(first.kind === 'present' && first.source).toBe('env-fallback');

    const realNow = Date.now();
    const result = coolActiveToken('quota_exhausted', undefined, {
      selection: { origin: 'env-fallback' },
      resetsAtMs: realNow + 6 * HOUR,
    });
    expect(result.cooledId).toBe('env-fallback');
    expect(result.cooldownBasis).toBe('reset');

    const during = await readClaudeOAuthToken();
    expect(during.kind === 'present' && during.source).toBe('file-fallback');

    nowSpy = spyOn(Date, 'now').mockReturnValue(realNow + 5 * HOUR);
    const stillCooling = await readClaudeOAuthToken();
    expect(stillCooling.kind === 'present' && stillCooling.source).toBe('file-fallback');

    nowSpy.mockReturnValue(realNow + 6 * HOUR + 120_000);
    const after = await readClaudeOAuthToken();
    expect(after.kind === 'present' && after.source).toBe('env-fallback');
  });

  it('a credentials-file selection reports the legacy keychain id', () => {
    const result = coolActiveToken('quota_exhausted', undefined, {
      selection: { origin: 'credentials-file', label: 'default' },
    });
    expect(result.cooledId).toBe('keychain');
    expect(result.cooledOrigin).toBe('credentials-file');
    expect(result.cooledLabel).toBe('default');
  });

  it('claude-mem-env cools nothing', async () => {
    Object.defineProperty(process, 'platform', { value: 'aix', configurable: true });
    armPool(['fake-p18-cmenv-pool']);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-p18-env-token';
    const result = coolActiveToken('quota_exhausted', undefined, {
      selection: { origin: 'claude-mem-env' },
      resetsAtMs: Date.now() + 6 * HOUR,
    });
    expect(result.cooledId).toBeUndefined();
    const read = await readClaudeOAuthToken();
    expect(read.kind === 'present' && read.source).toBe('env-fallback');
  });
});
