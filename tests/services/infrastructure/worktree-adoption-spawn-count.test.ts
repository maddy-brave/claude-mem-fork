// 17.4.1-fork.2: one adoption sweep of a repository with 436 worktrees spawned
// about 1,290 blocking `git rev-parse --show-toplevel` probes, silenced the
// worker for 307 s and froze its heartbeat. The sweep already knows each
// checkout's root, so it now passes it to the project-name functions and the
// probes are gone, and it yields to the event loop between checkouts.
//
// This file pins five things:
//   - the sync probe count no longer grows with the number of worktrees;
//   - the main repository takes no probe either, unless it is bare;
//   - the adoption result is the one fork.1 produced for the same fixture;
//   - a live checkout is never mistaken for an orphan (the data-impact risk of
//     a wrong hint: live rows adopted into the parent and queued for sync);
//   - the event loop serves requests while the sweep still has probes to run,
//     and turns between the probes the sweep controls, one yield at a time.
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
/** The `cwd` option of each counted call, in the order of `probes`. */
const probeCwds: string[] = [];
/** The event loop turn each counted call ran in, in the order of `probes`. */
const probeTurns: number[] = [];
/** How long each counted call held the thread, delay included. */
const probeDurations: number[] = [];
let probeDelayMs = 0;

/** Turns of the event loop since `startTurnCounter`, one per `setImmediate` pass. */
let loopTurns = 0;
let countingTurns = false;

function startTurnCounter(): void {
  countingTurns = true;
  const tick = (): void => {
    if (!countingTurns) return;
    loopTurns++;
    setImmediate(tick);
  };
  setImmediate(tick);
}

function stopTurnCounter(): void {
  countingTurns = false;
}

mock.module('child_process', () => ({
  ...realChildProcessSnapshot,
  execFileSync: (file: string, args: readonly string[], options?: unknown) => {
    probes.push([file, ...args]);
    probeCwds.push((options as { cwd?: string } | undefined)?.cwd ?? '');
    probeTurns.push(loopTurns);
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

/** Every `git rev-parse` probe in call order, with its folder and the loop turn it ran in. */
const revParseRuns = () => probes
  .map((call, index) => ({ call, cwd: probeCwds[index], turn: probeTurns[index] }))
  .filter(run => run.call[0] === 'git' && run.call[1] === 'rev-parse');

function resetProbes(): void {
  probes.length = 0;
  probeCwds.length = 0;
  probeTurns.length = 0;
  probeDurations.length = 0;
}

/** The probes that ran in the recorded checkouts of the orphan key. */
const orphanProbes = (fx: Fixture) =>
  revParseRuns().filter(run => run.cwd.startsWith(path.join(fx.mainRepo, 'orphan-sub-')));

/**
 * The probes that ran in the worktree folders deleted after creation. Git
 * prints these paths with forward slashes on Windows, so compare resolved paths.
 */
const goneProbes = (fx: Fixture) => {
  const gone = fx.goneFolders.map(folder => path.resolve(folder).toLowerCase());
  return revParseRuns().filter(run => gone.includes(path.resolve(run.cwd).toLowerCase()));
};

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
  /** Folders of the merged worktrees that were deleted after creation. */
  goneFolders: string[];
}

/**
 * `merged` linked worktrees whose branch sits at the main tip, so every one is
 * merged, plus `orphanCwds` recorded checkouts under one orphan key. The
 * orphan cwds are existing folders inside the main repository: each one is a
 * probe that must resolve into the repository, so each is counted.
 * `gone` more merged worktrees have their folder deleted after creation. Git
 * still lists them as prunable, they hold no `.git` entry, so the sweep cannot
 * hint them: each is probed twice for the live key set and once as a merged target.
 * `--no-checkout` still writes the linked `.git` file and keeps the fixture fast.
 */
function buildFixture(merged: number, orphanCwds: number, gone = 0): Fixture {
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
  // Create every worktree before deleting any folder, so git has nothing to prune on the way.
  const goneFolders: string[] = [];
  for (let i = 0; i < gone; i++) {
    const checkout = path.join(root, 'wt', `gone-${i}`);
    git(mainRepo, 'worktree', 'add', '-q', '--no-checkout', '-b', `gone-${i}`, checkout);
    goneFolders.push(checkout);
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
  for (const folder of goneFolders) rmSync(folder, { recursive: true, force: true });
  return { root, mainRepo, dataDirectory, dbPath, observations, goneFolders };
}

async function sweep(fx: Fixture) {
  resetProbes();
  const result = await adoptMergedWorktrees({ repoPath: fx.mainRepo, dataDirectory: fx.dataDirectory });
  return { result, syncProbes: revParseProbes().length };
}

describe('sweep probe count (fork.2 root hint)', () => {
  it('does not grow with the number of worktrees', async () => {
    const small = await sweep(buildFixture(4, 0));
    const large = await sweep(buildFixture(12, 0));

    expect(small.result.scannedWorktrees).toBe(4);
    expect(large.result.scannedWorktrees).toBe(12);
    // The main repository is hinted too, so a sweep of hinted checkouts spawns
    // nothing. The tests below show that the counter reaches project-name.ts.
    // fork.1 gave 2 + 3N: 14 and 38.
    expect(small.syncProbes).toBe(0);
    expect(large.syncProbes).toBe(0);
  }, 120_000);

  it('probes each existing recorded checkout of an orphan key once', async () => {
    const orphanCwds = 10;
    const fx = buildFixture(4, orphanCwds);
    const { result, syncProbes } = await sweep(fx);

    expect(result.orphanedWorktrees).toEqual([ORPHAN_KEY]);
    // One probe per recorded folder and none for the main repository.
    // fork.1 gave 2 + 3N + C = 24.
    expect(syncProbes).toBe(orphanCwds);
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
    // The main repository is hinted: 0. The missing directory misses the `.git`
    // guard and is probed for the live key set (2) and as a merged target (1),
    // never one probe only. fork.1 gave 2 + 3 * 4 = 14.
    expect(syncProbes).toBe(3);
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
    expect(syncProbes).toBe(3);
    expect(mergedInto(fx.dbPath, innerObservation)).toBeNull();
  }, 120_000);
});

describe('a wrong hint would adopt live work: live checkouts stay live', () => {
  // The harm path of a bad hint: a live checkout's key drops out of the live
  // set, the orphan sweep lists it, its recorded cwd resolves into the
  // repository, and its rows are adopted and queued for sync. It needs an
  // UNMERGED live worktree (a merged one is adopted anyway) and an initialised
  // submodule. Both must keep their rows. It goes red when `knownCheckoutRoot`
  // returns a folder with another name than the checkout.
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

    resetProbes();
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
    const unhinted = 5;
    const fx = buildFixture(12, orphanCwds, unhinted);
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
      await sweep(fx);
      // Premise: the probes the bound is about really ran, so the test cannot
      // pass on an idle loop. A probe that timed out would stop the orphan check
      // after its first folder, and this fails on that. Each unhinted checkout is
      // probed twice for the live key set and once as a merged target.
      expect(orphanProbes(fx).length).toBeGreaterThanOrEqual(3);
      expect(goneProbes(fx).length).toBe(unhinted * 3);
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
    // longest probe the sweep made. A yield separates every two probes, so one
    // probe is the most the loop is held. Two more for scheduling noise and a
    // fixed margin keep the test steady. fork.1 held it for every probe at once,
    // so the bound still fails by a wide margin without the yields.
    expect(slowest).toBeLessThan(longestProbe * 3 + 100);
    expect(slowestTickGap).toBeLessThan(longestProbe * 3 + 100);
  }, 120_000);
});

describe('the sweep turns the event loop between its blocking probes', () => {
  // The latency bound above cannot see one missing yield: two probes in a row
  // already fit under it. This test records the loop turn of every probe, so
  // each yield is checked on its own. Two probes in one turn mean no yield ran
  // between them. The main repository is hinted and takes no probe, so no pair
  // may share a turn.
  it('runs no two probes in one loop turn', async () => {
    const orphanCwds = 3;
    const unhinted = 3;
    const fx = buildFixture(3, orphanCwds, unhinted);

    startTurnCounter();
    try {
      await sweep(fx);
    } finally {
      stopTurnCounter();
    }

    // Premise: the folders that the yields separate were really probed. The
    // orphan check, the live key set and the merged targets each have probes.
    expect(orphanProbes(fx).length).toBe(orphanCwds);
    expect(goneProbes(fx).length).toBe(unhinted * 3);

    const runs = revParseRuns();
    const sameTurn: string[] = [];
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].turn === runs[i - 1].turn) {
        sameTurn.push(`${path.basename(runs[i - 1].cwd)} then ${path.basename(runs[i].cwd)}`);
      }
    }
    expect(sameTurn).toEqual([]);
  }, 120_000);
});

describe('the main repository hint', () => {
  // The two lookups for the main repository run once per repository in a sweep
  // and were the only probes left on the normal path. A repository that holds its
  // own `.git` names itself as its toplevel, so they are skipped. A bare
  // repository has no `.git` and gets no hint, so it keeps its probe. A
  // non-bare repository with an unknown root is the same case: both conditions
  // read the same `.git` entry, so the bare test covers it.
  const probesIn = (folder: string) => revParseRuns()
    .filter(run => path.resolve(run.cwd).toLowerCase() === path.resolve(folder).toLowerCase());

  it('spawns no lookup for a non-bare main repository and keeps its key', async () => {
    const fx = buildFixture(2, 0);
    const { result, syncProbes } = await sweep(fx);

    expect(result.errors).toEqual([]);
    expect(result.parentProject).toBe(PARENT);
    expect(probesIn(fx.mainRepo)).toEqual([]);
    expect(syncProbes).toBe(0);
  }, 120_000);

  it('still probes a bare main repository', async () => {
    const root = newRoot();
    const bare = path.join(root, 'alpha.git');
    const dataDirectory = path.join(root, 'data');
    mkdirSync(dataDirectory, { recursive: true });
    realChildProcessSnapshot.execFileSync('git', ['clone', '-q', '--bare', repoTemplate, bare], { stdio: 'ignore' });
    git(bare, 'worktree', 'add', '-q', '-b', 'topic', path.join(root, 'alpha-topic'));
    new SessionStore(path.join(dataDirectory, 'claude-mem.db')).close();

    resetProbes();
    const result = await adoptMergedWorktrees({ repoPath: bare, dataDirectory });

    expect(result.errors).toEqual([]);
    // No `.git` in the bare folder: the layout names the project, and the folder
    // takes the one lookup for the current key, as before.
    expect(result.parentProject).toBe('alpha');
    expect(probesIn(bare).length).toBe(1);
  }, 120_000);
});
