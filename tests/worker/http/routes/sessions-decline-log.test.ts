// A hook that gave up waiting can still have been stored, and a worker decline is answered
// in the JSON body only, which the hook never reads. The routes log each decline at DEBUG
// with the ids the hook warning names, so a log join can tell a decline from a lost event.
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { Request, Response } from 'express';
import { SessionRoutes } from '../../../../src/services/worker/http/routes/SessionRoutes.js';
import { logger } from '../../../../src/utils/logger.js';

type Handler = (req: Request, res: Response, next: () => void) => void;

function captureChains(): Map<string, Handler[]> {
  const chains = new Map<string, Handler[]>();
  const dummy = {} as never;
  const routes = new SessionRoutes(dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy);
  const mockApp: any = {
    get: () => {},
    post: (path: string, ...handlers: Handler[]) => { chains.set(path, handlers); },
  };
  routes.setupRoutes(mockApp);
  return chains;
}

/** Runs the whole route chain and resolves with the JSON the route answered. */
function post(path: string, body: Record<string, unknown>): Promise<unknown> {
  const chain = captureChains().get(path);
  if (!chain) throw new Error(`route ${path} is not registered`);
  return new Promise(resolve => {
    const res = {
      headersSent: false,
      json: (payload: unknown) => resolve(payload),
      status: () => ({ json: (payload: unknown) => resolve(payload) }),
    } as unknown as Response;
    const req = { ip: '127.0.0.1', body, headers: {}, query: {} } as unknown as Request;
    let index = 0;
    const next = (): void => {
      const handler = chain[index++];
      if (handler) handler(req, res, next);
    };
    next();
  });
}

let spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
});

function captureDebug(): { declines: () => Array<[string, string, Record<string, unknown>]> } {
  const debug = spyOn(logger, 'debug').mockImplementation(() => {});
  spies.push(debug);
  return {
    declines: () => (debug.mock.calls as unknown as Array<[string, string, Record<string, unknown>]>)
      .filter(call => call[0] === 'INGEST' && /not queued/.test(call[1])),
  };
}

describe('the session routes log why an event was not queued', () => {
  it('logs the observation decline with the ids and the reason', async () => {
    const log = captureDebug();
    const answer = await post('/api/sessions/observations', {
      contentSessionId: 'decline-session', tool_name: 'mem_search', toolUseId: 'toolu_decline_1',
      tool_input: { query: 'tool-input-canary' }, tool_response: 'tool-response-canary', enqueuedAtEpochMs: 1765000000999,
    });
    expect(answer).toEqual({ status: 'skipped', reason: 'memory_retrieval' });
    const [line, ...rest] = log.declines();
    expect(rest).toHaveLength(0);
    expect(line[1]).toBe('Observation not queued');
    expect(line[2]).toEqual({
      contentSessionId: 'decline-session', toolUseId: 'toolu_decline_1', enqueuedAt: 1765000000999, reason: 'memory_retrieval',
    });
    expect(Object.keys(line[2])).toEqual(['contentSessionId', 'toolUseId', 'enqueuedAt', 'reason']);
    expect(JSON.stringify(line)).not.toContain('canary');
  });

  it('leaves toolUseId and enqueuedAt out when the request has none', async () => {
    const log = captureDebug();
    await post('/api/sessions/observations', { contentSessionId: 'decline-bare', tool_name: 'mem_search' });
    const [line] = log.declines();
    expect(line[2]).toEqual({ contentSessionId: 'decline-bare', reason: 'memory_retrieval' });
    expect(Object.keys(line[2])).toEqual(['contentSessionId', 'reason']);
  });

  it('accepts the snake_case tool use id the way the ingest does', async () => {
    const log = captureDebug();
    await post('/api/sessions/observations', { contentSessionId: 'decline-snake', tool_name: 'mem_search', tool_use_id: 'toolu_snake' });
    expect(log.declines()[0][2].toolUseId).toBe('toolu_snake');
  });

  it('logs the summarize decline with the content session id, the enqueue time and the reason', async () => {
    const log = captureDebug();
    const answer = await post('/api/sessions/summarize', {
      contentSessionId: 'decline-summary', agentId: 'subagent-1', last_assistant_message: 'summary-text-canary', enqueuedAtEpochMs: 1765000000555,
    });
    expect(answer).toEqual({ status: 'skipped', reason: 'subagent_context' });
    const [line, ...rest] = log.declines();
    expect(rest).toHaveLength(0);
    expect(line[1]).toBe('Summary not queued');
    expect(line[2]).toEqual({ contentSessionId: 'decline-summary', enqueuedAt: 1765000000555, reason: 'subagent_context' });
    expect(Object.keys(line[2])).toEqual(['contentSessionId', 'enqueuedAt', 'reason']);
    expect(JSON.stringify(line)).not.toContain('canary');
  });

  it('leaves enqueuedAt out of the summarize decline when the request has none', async () => {
    const log = captureDebug();
    await post('/api/sessions/summarize', { contentSessionId: 'decline-summary-bare', agentId: 'subagent-1' });
    expect(log.declines()[0][2]).toEqual({ contentSessionId: 'decline-summary-bare', reason: 'subagent_context' });
  });
});
