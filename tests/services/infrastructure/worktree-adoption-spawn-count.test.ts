// 17.4.1-fork.2: one adoption sweep of a repository with 436 worktrees spawned
// about 1,290 blocking `git rev-parse --show-toplevel` probes, silenced the
// worker for 307 s and froze its heartbeat. The sweep already knows each
// checkout's root, so it now passes it to the project-name functions and the
// probes are gone, and it yields to the event loop between checkouts.
//
// This file pins four things:
//   - the sync probe count no longer grows with the number of worktrees;
//   - the adoption result is the one fork.1 produced for the same fixture;
//   - a live checkout is never mistaken for an orphan (the data-impact risk of
//     a wrong hint: live rows adopted into the parent and queued for sync);
//   - the event loop serves requests while the sweep still has probes to run.
//
// Probes are counted through a `mock.module('child_process')` wrapper around
// execFileSync, the call project-name.ts makes. spawnGit uses `spawn` and is not
// counted. Run against the fork.1 tree the count tests must be red and the
// parity tests green.
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test';
import * as realChildProcess from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import * as realChromaMcpManager from '../../../src/services/sync/ChromaMcpManager.js';

const realChildProcessSnapshot = { ...realChildProcess };
const realChromaMcpManagerSnapshot = { ...realChromaMcpManager };

const probes: string[][] = [];
/** How long each counted call held the thread, delay included. */
const probeDurations: number[] = [];
let probeDelayMs = 0;

mock.module('child_process', () => ({
  ...realChildProcessSnapshot,
  execFileSync: (file: string, args: readonly string[], options?: unknown) => {
    probes.push([file, ...args]);
    const started = performance.now();
    if (probeDelayMs > 0) {
      const until = started + probeDelayMs;
      while (performance.now() < until) { /* hold the thread like a blocking git spawn */ }
    }
    try {
      return realChildProcessSnapshot.execFileSync(file, args as string[], options as never);
    } finally {
      probeDurations.push(performance.now() - started);
    }
  },
}));

mock.module('../../../src/services/sync/ChromaMcpManager.js', () => ({
  ChromaMcpManager: {
    getInstance: () => ({ callTool: async () => ({}) })
  }
}));

import { adoptMergedWorktrees } from '../../../src/services/infrastructure/WorktreeAdoption.js';
import { SessionStore } from '../../../src/services/sqlite/SessionStore.js';
import { ChromaSyncState } from '../../../src/services/sync/ChromaSyncState.js';
import { logger } from '../../../src/utils/logger.js';

const PARENT = 'parent-repo';
const ORPHAN_KEY = `${PARENT}/orphan-wt`;

let tempRoot: string | undefined;
let repoTemplate: string;

function git(cwd: string, ...args: string[]): void {
  realChildProcessSnapshot.execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

beforeAll(() => {
  repoTemplate = mkdtempSync(path.join(tmpdir(), 'cm-spawncount-template-'));
  git(repoTemplate, 'init', '-q', '-b', 'main');
  git(repoTemplate, 'config', 'user.email', 'test@example.com');
  git(repoTemplate, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repoTemplate, 'README.md'), 'base\n');
  git(repoTemplate, 'add', 'README.md');
  git(repoTemplate, 'commit', '-q', '-m', 'base');
}, 30_000);

afterEach(() => {
  probeDelayMs = 0;
  ChromaSyncState.resetCacheForTests();
  rmSync(path.join(process.env.CLAUDE_MEM_DATA_DIR!, 'chroma-sync-state.json'), { recursive: true, force: true });
  if (tempRoot) {
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
  tempRoot = undefined;
});

afterAll(() => {
  if (repoTemplate) rmSync(repoTemplate, { recursive: true, force: true });
  mock.module('child_process', () => realChildProcessSnapshot);
  mock.module('../../../src/services/sync/ChromaMcpManager.js', () => realChromaMcpManagerSnapshot);
});

function newRoot(): string {
  tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'cm-spawncount-')));
  return tempRoot;
}

const revParseProbes = () => probes.filter(call => call[0] === 'git' && call[1] === 'rev-parse');

function seedObservation(store: SessionStore, memoryId: string, project: string): number {
  return store.importObservation({
    memory_session_id: memoryId,
    project,
    text: `work in ${project}`,
    type: 'discovery',
    title: `work in ${project}`,
    subtitle: null,
    facts: null,
    narrative: null,
    concepts: null,
    files_read: null,
    files_modified: null,
    prompt_number: 1,
    discovery_tokens: 0,
    created_at: new Date(1_700_000_000_000).toISOString(),
    created_at_epoch: 1_700_000_000_000,
  }).id;
}

/** One session recorded in `checkout` under `project`, and one observation under the same key. */
function seedCheckout(store: SessionStore, name: string, project: string, checkout: string): number {
  const sessionDbId = store.createSDKSession(`content-${name}`, project, 'prompt');
  store.ensureMemorySessionIdRegistered(sessionDbId, `memory-${name}`);
  store.setSessionCwd(sessionDbId, checkout, 'path');
  return seedObservation(store, `memory-${name}`, project);
}

function mergedInto(dbPath: string, obsId: number): string | null {
  const verify = new SessionStore(dbPath);
  try {
    const row = verify.db.prepare('SELECT merged_into_project FROM observations WHERE id = ?').get(obsId) as { merged_into_project: string | null };
    return row.merged_into_project;
  } finally {
    verify.close();
  }
}

function remappedProjects(dbPath: string): string[] {
  const verify = new SessionStore(dbPath);
  try {
    return (verify.db.prepare('SELECT body FROM sync_outbox').all() as Array<{ body: string }>)
      .map(op => JSON.parse(op.body))
      .filter(op => op.op === 'remap_project')
      .map(op => op.where.project as string)
      .sort();
  } finally {
    verify.close();
  }
}

interface Fixture {
  root: string;
  mainRepo: string;
  dataDirectory: string;
  dbPath: string;
  /** Observation id per seeded key. */
  observations: Map<string, number>;
}

/**
 * `merged` linked worktrees whose branch sits at the main tip, so every one is
 * merged, plus `orphanCwds` recorded checkouts under one orphan key. The
 * orphan cwds are existing folders inside the main repository: each one is a
 * probe that must resolve into the repository, so each is counted.
 * `--no-checkout` still writes the linked `.git` file and keeps the fixture fast.
 */
function buildFixture(merged: number, orphanCwds: number): Fixture {
  const root = newRoot();
  const mainRepo = path.join(root, PARENT);
  const dataDirectory = path.join(root, 'data');
  cpSync(repoTemplate, mainRepo, { recursive: true });
  mkdirSync(dataDirectory, { recursive: true });
  mkdirSync(path.join(root, 'wt'), { recursive: true });

  const dbPath = path.join(dataDirectory, 'claude-mem.db');
  const store = new SessionStore(dbPath);
  const observations = new Map<string, number>();
  for (let i = 0; i < merged; i++) {
    const checkout = path.join(root, 'wt', `merged-${i}`);
    git(mainRepo, 'worktree', 'add', '-q', '--no-checkout', '-b', `merged-${i}`, checkout);
    observations.set(`${PARENT}/merged-${i}`, seedCheckout(store, `merged-${i}`, `${PARENT}/merged-${i}`, checkout));
  }
  for (let i = 0; i < orphanCwds; i++) {
    const checkout = path.join(mainRepo, `orphan-sub-${i}`);
    mkdirSync(checkout, { recursive: true });
    if (i === 0) {
      observations.set(ORPHAN_KEY, seedCheckout(store, 'orphan-0', ORPHAN_KEY, checkout));
    } else {
      const sessionDbId = store.createSDKSession(`content-orphan-${i}`, ORPHAN_KEY, 'prompt');
      store.setSessionCwd(sessionDbId, checkout, 'path');
    }
  }
  store.close();
  return { root, mainRepo, dataDirectory, dbPath, observations };
}

async function sweep(fx: Fixture) {
  probes.length = 0;
  probeDurations.length = 0;
  const result = await adoptMergedWorktrees({ repoPath: fx.mainRepo, dataDirectory: fx.dataDirectory });
  return { result, syncProbes: revParseProbes().length };
}

describe('sweep probe count (fork.2 root hint)', () => {
  it('does not grow with the number of worktrees', async () => {
    const small = await sweep(buildFixture(4, 0));
    const large = await sweep(buildFixture(12, 0));

    expect(small.result.scannedWorktrees).toBe(4);
    expect(large.result.scannedWorktrees).toBe(12);
    // The counter must reach project-name.ts: the main repository is still probed.
    expect(small.syncProbes).toBeGreaterThanOrEqual(1);
    // fork.1 gave 2 + 3N: 14 and 38.
    expect(small.syncProbes).toBe(large.syncProbes);
    expect(large.syncProbes).toBeLessThanOrEqual(2);
  }, 120_000);

  it('probes each existing recorded checkout of an orphan key once', async () => {
    const orphanCwds = 10;
    const fx = buildFixture(4, orphanCwds);
    const { result, syncProbes } = await sweep(fx);

    expect(result.orphanedWorktrees).toEqual([ORPHAN_KEY]);
    expect(syncProbes).toBeGreaterThanOrEqual(orphanCwds);
    // fork.1 gave 2 + 3N + C = 24.
    expect(syncProbes).toBeLessThanOrEqual(2 + orphanCwds);
  }, 120_000);

  it('reports how many live checkouts were hinted and how many probed, at debug level', async () => {
    const debug = spyOn(logger, 'debug');
    try {
      await sweep(buildFixture(4, 0));
      const evidence = debug.mock.calls.filter(call => call[1] === 'Worktree adoption resolved live checkouts');
      expect(evidence.length).toBe(1);
      expect(evidence[0][2]).toMatchObject({ checkouts: 4, hinted: 4, probed: 0 });
    } finally {
      debug.mockRestore();
    }
  }, 60_000);
});

describe('sweep result parity with fork.1', () => {
  // Literals taken from a run of this fixture on the fork.1 tree.
  it('adopts the same merged branches, orphan and rows', async () => {
    const fx = buildFixture(4, 3);
    const { result } = await sweep(fx);

    expect(result.errors).toEqual([]);
    expect(result.parentProject).toBe(PARENT);
    expect(result.scannedWorktrees).toBe(4);
    expect([...result.mergedBranches].sort()).toEqual(['merged-0', 'merged-1', 'merged-2', 'merged-3']);
    expect(result.orphanedWorktrees).toEqual([ORPHAN_KEY]);
    expect(result.adoptedObservations).toBe(5);
    expect(result.adoptedSummaries).toBe(0);
    expect(result.rekeyedSessions).toBe(0);
    for (const [key, id] of fx.observations) {
      expect([key, mergedInto(fx.dbPath, id)]).toEqual([key, PARENT]);
    }
    expect(remappedProjects(fx.dbPath)).toEqual([...fx.observations.keys()].sort());
  }, 120_000);
});

describe('checkouts the hint must not be trusted for', () => {
  it('still keys a prunable worktree whose directory is gone, with a probe, and does not throw', async () => {
    const fx = buildFixture(3, 0);
    const gone = path.join(fx.root, 'wt', 'gone');
    git(fx.mainRepo, 'worktree', 'add', '-q', '--no-checkout', '-b', 'merged-gone', gone);
    const store = new SessionStore(fx.dbPath);
    const goneObservation = seedCheckout(store, 'gone', 'gone', gone);
    store.close();
    rmSync(gone, { recursive: true, force: true });

    const { result, syncProbes } = await sweep(fx);

    expect(result.errors).toEqual([]);
    expect(result.scannedWorktrees).toBe(4);
    expect(result.mergedBranches).toContain('merged-gone');
    // Main repository: 2. The missing directory misses the `.git` guard and is
    // probed for the live key set (2) and as a merged target (1). Never one
    // probe only (review N3). fork.1 gave 2 + 3 * 4 = 14.
    expect(syncProbes).toBe(2 + 3);
    // No `.git`, no repository above it: the folder name is the key, as before.
    expect(mergedInto(fx.dbPath, goneObservation)).toBe(PARENT);
  }, 120_000);

  it('probes a worktree-shaped folder with no `.git` that sits inside the repository, and keeps its parent key', async () => {
    // The folder exists but has lost its `.git` file. Git run there walks up to
    // the enclosing repository, so its key is the repository's own and the sweep
    // adopts nothing for it. A hint would name the folder and adopt `inner`'s rows.
    const fx = buildFixture(2, 0);
    const inner = path.join(fx.mainRepo, '.nested-worktrees', 'inner');
    mkdirSync(path.dirname(inner), { recursive: true });
    git(fx.mainRepo, 'worktree', 'add', '-q', '--no-checkout', '-b', 'merged-inner', inner);
    rmSync(path.join(inner, '.git'), { force: true });
    const store = new SessionStore(fx.dbPath);
    const innerObservation = seedCheckout(store, 'inner-folder', 'inner', inner);
    store.close();

    const { result, syncProbes } = await sweep(fx);

    expect(result.errors).toEqual([]);
    expect(result.mergedBranches).toContain('merged-inner');
    expect(syncProbes).toBe(2 + 3);
    expect(mergedInto(fx.dbPath, innerObservation)).toBeNull();
  }, 120_000);
});

describe('a wrong hint would adopt live work: live checkouts stay live (M1)', () => {
  // The harm path of a bad hint: a live checkout's key drops out of the live
  // set, the orphan sweep lists it, its recorded cwd resolves into the
  // repository, and its rows are adopted and queued for sync. It needs an
  // UNMERGED live worktree (a merged one is adopted anyway) and an initialised
  // submodule. Both must keep their rows. Proven red once by hinting a wrong
  // folder name by hand; see the build record.
  it('adopts nothing for an unmerged linked worktree and an initialised submodule', async () => {
    const root = newRoot();
    const superproject = path.join(root, 'react');
    const origin = path.join(root, 'peerless-origin');
    const dataDirectory = path.join(root, 'data');
    mkdirSync(dataDirectory, { recursive: true });
    for (const repo of [superproject, origin]) {
      cpSync(repoTemplate, repo, { recursive: true });
    }
    realChildProcessSnapshot.execFileSync(
      'git',
      ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'fixture', origin, 'peerless'],
      { stdio: 'ignore' }
    );
    git(superproject, 'commit', '-q', '-m', 'add submodule');

    // A live worktree with a commit of its own: not an ancestor of main.
    const live = path.join(root, 'react-live');
    git(superproject, 'worktree', 'add', '-q', '-b', 'live-feature', live);
    writeFileSync(path.join(live, 'feature.txt'), 'unmerged\n');
    git(live, 'add', 'feature.txt');
    git(live, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'unmerged work');

    const submodule = path.resolve(superproject, 'peerless');
    const dbPath = path.join(dataDirectory, 'claude-mem.db');
    const store = new SessionStore(dbPath);
    const liveObservation = seedCheckout(store, 'live-wt', 'react/react-live', live);
    const submoduleObservation = seedCheckout(store, 'live-sub', 'react/peerless', submodule);
    store.close();

    probes.length = 0;
    const result = await adoptMergedWorktrees({ repoPath: superproject, dataDirectory });

    expect(result.errors).toEqual([]);
    expect(result.mergedBranches).toEqual([]);
    expect(result.orphanedWorktrees).toEqual([]);
    expect(result.adoptedObservations).toBe(0);
    expect(mergedInto(dbPath, liveObservation)).toBeNull();
    expect(mergedInto(dbPath, submoduleObservation)).toBeNull();
    expect(remappedProjects(dbPath)).toEqual([]);
  }, 120_000);
});

describe('the sweep keeps the event loop turning between probes', () => {
  it('serves a loopback HTTP request promptly while it still has blocking probes to run', async () => {
    const orphanCwds = 10;
    const fx = buildFixture(12, orphanCwds);
    probeDelayMs = 20;

    const server = http.createServer((_request, response) => { response.end('ok'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    // The first request pays one-time connection setup; measure the sweep, not that.
    await (await fetch(`http://127.0.0.1:${port}/`)).text();

    let sweeping = true;
    let requests = 0;
    let slowest = 0;
    let slowestTickGap = 0;
    let lastTick = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      slowestTickGap = Math.max(slowestTickGap, now - lastTick);
      lastTick = now;
    }, 5);
    const client = (async () => {
      while (sweeping) {
        const started = performance.now();
        await (await fetch(`http://127.0.0.1:${port}/`)).text();
        slowest = Math.max(slowest, performance.now() - started);
        requests++;
      }
    })();

    try {
      const { syncProbes } = await sweep(fx);
      // The orphan result is asserted in the count tests. Under machine load it
      // is not a stable premise here, so this test only needs real probes to bound.
      // The delay was applied to real probes, so the yield had something to bound.
      expect(syncProbes).toBeGreaterThanOrEqual(1);
    } finally {
      sweeping = false;
      await client;
      clearInterval(ticker);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    const longestProbe = Math.max(...probeDurations);
    expect(requests).toBeGreaterThan(0);
    // A real git spawn takes 100 ms or more here, so the bound is relative to the
    // longest probe the sweep made. The main repository takes two probes in a
    // row, so two probes plus scheduling noise is the most the loop may be held.
    // fork.1 held it for every worktree probe at once, about 36 probes.
    expect(slowest).toBeLessThan(longestProbe * 2 + 100);
    expect(slowestTickGap).toBeLessThan(longestProbe * 2 + 100);
  }, 120_000);
});
