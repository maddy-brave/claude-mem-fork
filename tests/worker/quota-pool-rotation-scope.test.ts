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
      coolActiveToken('quota_exhausted');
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
