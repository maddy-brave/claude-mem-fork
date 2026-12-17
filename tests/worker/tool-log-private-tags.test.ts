import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionManager } from '../../src/services/worker/SessionManager.js';
import { logger } from '../../src/utils/logger.js';

// The queue line names the tool and its input. #6902 fixed the PostToolUse hook
// line to strip <private> blocks after redacting; this one ran redaction alone,
// so a Bash command carrying a private block reached the log, the viewer and a
// bug-report bundle. Same rule now: redact, then strip.

const CANARY = 'private-canary-2f4c';

let infoLines: string[] = [];
let spies: ReturnType<typeof spyOn>[] = [];

beforeEach(() => {
  infoLines = [];
  spies = ['info', 'debug', 'warn', 'error'].map((method) =>
    spyOn(logger, method as 'info').mockImplementation((...args: unknown[]) => {
      if (method === 'info' || method === 'debug') infoLines.push(String(args[1]));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

describe('the queue log line keeps <private> tool input out of the log', () => {
  it('does not write the private block to the ENQUEUED line', () => {
    const root = mkdtempSync(join(tmpdir(), 'cm-queue-private-'));
    const store = new SessionStore(join(root, 'memory.db'), { syncOpsEnabled: false });
    const id = 'session-queue-private';
    const sessionDbId = store.createSDKSession(id, 'project', 'Ship it.', undefined, 'claude');
    store.saveUserPrompt(id, 1, 'Ship it.', sessionDbId);

    const dbManager = { getSessionStore: () => store, getSessionById: (key: number) => store.getSessionById(key) };
    const sessionManager = new SessionManager(dbManager as never);

    sessionManager.queueObservation(sessionDbId, {
      tool_name: 'Bash',
      tool_input: { command: `echo <private>${CANARY}</private>` },
      tool_response: 'ok',
      prompt_number: 1,
      cwd: root,
    });

    const log = infoLines.join('\n');
    expect(log).toContain('ENQUEUED');
    expect(log).not.toContain(CANARY);
    store.close();
  });
});

// A hook that gave up waiting can still have been stored. The hook warning names the
// tool use id, the content session id and the enqueue time, so the ENQUEUED line
// carries the same three keys and a log join can tell skipped from stored.
describe('the queue log line carries the keys the hook warning names', () => {
  function openSession(id: string) {
    const root = mkdtempSync(join(tmpdir(), 'cm-queue-keys-'));
    const store = new SessionStore(join(root, 'memory.db'), { syncOpsEnabled: false });
    const sessionDbId = store.createSDKSession(id, 'project', 'Ship it.', undefined, 'claude');
    store.saveUserPrompt(id, 1, 'Ship it.', sessionDbId);
    const dbManager = { getSessionStore: () => store, getSessionById: (key: number) => store.getSessionById(key) };
    return { root, store, sessionDbId, sessionManager: new SessionManager(dbManager as never) };
  }
  const enqueued = () => infoLines.filter(line => line.startsWith('ENQUEUED'));

  it('adds toolUseId, enqueuedAt and contentSessionId to an observation line', () => {
    const { root, store, sessionDbId, sessionManager } = openSession('session-keys-observation');
    sessionManager.queueObservation(sessionDbId, {
      tool_name: 'Bash',
      tool_input: { command: `echo <private>${CANARY}</private>` },
      tool_response: `result ${CANARY}`,
      prompt_number: 1,
      cwd: root,
      toolUseId: 'toolu_keys_1',
    }, 1765000000123);
    const [line] = enqueued();
    expect(enqueued()).toHaveLength(1);
    expect(line).toMatch(/\| depth=\d+ \| toolUseId=toolu_keys_1 \| enqueuedAt=1765000000123 \| contentSessionId=session-keys-observation$/);
    expect(line).not.toContain(CANARY);
    store.close();
  });

  it('renders a missing toolUseId and a missing enqueue time as null', () => {
    const { root, store, sessionDbId, sessionManager } = openSession('session-keys-null');
    sessionManager.queueObservation(sessionDbId, {
      tool_name: 'Read', tool_input: { file_path: 'a' }, tool_response: 'ok', prompt_number: 1, cwd: root,
    });
    expect(enqueued()[0]).toMatch(/\| toolUseId=null \| enqueuedAt=null \| contentSessionId=session-keys-null$/);
    store.close();
  });

  it('adds enqueuedAt and contentSessionId to a summarize line and no tool use id', () => {
    const { store, sessionDbId, sessionManager } = openSession('session-keys-summary');
    sessionManager.queueSummarize(sessionDbId, `summary ${CANARY}`, 1, 1765000000456);
    const [line] = enqueued();
    expect(line).toContain('type=summarize');
    expect(line).toMatch(/\| depth=\d+ \| enqueuedAt=1765000000456 \| contentSessionId=session-keys-summary$/);
    expect(line).not.toContain('toolUseId');
    expect(line).not.toContain(CANARY);
    store.close();
  });

  it('renders a missing enqueue time as null on a summarize line', () => {
    const { store, sessionDbId, sessionManager } = openSession('session-keys-summary-null');
    sessionManager.queueSummarize(sessionDbId, 'done', 1);
    expect(enqueued()[0]).toMatch(/\| enqueuedAt=null \| contentSessionId=session-keys-summary-null$/);
    store.close();
  });
});
