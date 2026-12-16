// 17.4.1-fork.2: the worktree adoption sweep already knows the root of every
// checkout it resolves (`git worktree list`, `git submodule`), yet each project
// name lookup spawned `git rev-parse --show-toplevel` through a blocking
// execFileSync, about 1,290 spawns for one repository with 436 worktrees. The
// three name functions take an optional trailing `knownRepoRoot` that replaces
// that spawn. These tests pin two things:
//   1. a hinted call returns exactly what the unhinted call returns, for every
//      checkout layout the sweep passes a hint for;
//   2. a hinted call spawns no `rev-parse`, and an unhinted call still spawns one.
//
// A hint is trusted, not validated. The sweep only hints a directory that holds
// its own `.git` entry (WorktreeAdoption.knownCheckoutRoot). The accepted gap:
// a stale `.git` file that also sits under a `.claude-mem-project` marker root
// would key on the marker root when probed and on the folder when hinted.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import * as realChildProcess from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const realChildProcessSnapshot = { ...realChildProcess };
const calls: string[][] = [];

mock.module('child_process', () => ({
  ...realChildProcessSnapshot,
  execFileSync: (file: string, args: readonly string[], options?: unknown) => {
    calls.push([file, ...args]);
    return realChildProcessSnapshot.execFileSync(file, args as string[], options as never);
  },
}));

import {
  getPathModeProjectContext,
  getProjectContext,
  getProjectContextWithRoot,
} from '../../src/utils/project-name.js';

const SOURCE_ENV = 'CLAUDE_MEM_PROJECT_NAME_SOURCE';
const savedSource = process.env[SOURCE_ENV];

const revParseCalls = () => calls.filter(call => call[0] === 'git' && call[1] === 'rev-parse');
const remoteCalls = () => calls.filter(call => call[0] === 'git' && call[1] === 'remote');

function git(cwd: string, ...args: string[]): void {
  realChildProcessSnapshot.execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(path.join(dir, 'README.md'), 'base\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'base');
}

let tmp: string;
let repo: string;
let linked: string;
let submodule: string;
let bareWorktree: string;
let staleWorktree: string;
let nestedPlain: string;
let remoteRepo: string;

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'cm-roothint-')));

  repo = path.join(tmp, 'widgets');
  linked = path.join(tmp, 'widgets-feature');
  initRepo(repo);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);

  const superproject = path.join(tmp, 'react');
  const origin = path.join(tmp, 'peerless-origin');
  initRepo(superproject);
  initRepo(origin);
  realChildProcessSnapshot.execFileSync(
    'git',
    ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'fixture', origin, 'peerless'],
    { stdio: 'ignore' }
  );
  git(superproject, 'commit', '-q', '-m', 'add submodule');
  // The sweep builds submodule paths with path.resolve: backslashes on Windows,
  // while git prints forward slashes for the same toplevel.
  submodule = path.resolve(superproject, 'peerless');

  const seed = path.join(tmp, 'alpha-seed');
  const bare = path.join(tmp, 'alpha.git');
  initRepo(seed);
  realChildProcessSnapshot.execFileSync('git', ['clone', '-q', '--bare', seed, bare], { stdio: 'ignore' });
  bareWorktree = path.join(tmp, 'alpha-trees', 'main');
  mkdirSync(path.dirname(bareWorktree), { recursive: true });
  git(bare, 'worktree', 'add', '-q', bareWorktree);

  // A directory whose `.git` file points at a gitdir that no longer exists.
  staleWorktree = path.join(tmp, 'stale-wt');
  mkdirSync(staleWorktree, { recursive: true });
  writeFileSync(
    path.join(staleWorktree, '.git'),
    `gitdir: ${path.join(tmp, 'gone-repo', '.git', 'worktrees', 'stale-wt').split(path.sep).join('/')}\n`
  );

  // A plain directory inside a repository: no `.git` of its own.
  nestedPlain = path.join(repo, 'nested-checkout');
  mkdirSync(nestedPlain, { recursive: true });

  remoteRepo = path.join(tmp, 'gadgets-checkout');
  initRepo(remoteRepo);
  git(remoteRepo, 'remote', 'add', 'origin', 'git@github.com:acme/gadgets.git');
}, 60_000);

beforeEach(() => {
  delete process.env[SOURCE_ENV];
  calls.length = 0;
});

afterEach(() => {
  if (savedSource === undefined) delete process.env[SOURCE_ENV];
  else process.env[SOURCE_ENV] = savedSource;
});

afterAll(() => {
  mock.module('child_process', () => realChildProcessSnapshot);
  rmSync(tmp, { recursive: true, force: true });
});

const toForwardSlashes = (value: string) => value.split(path.sep).join('/');

describe('root hint parity (path mode)', () => {
  const layouts: Array<[string, () => string, () => string]> = [
    ['a normal repository', () => repo, () => repo],
    ['a linked worktree, hint in native form', () => linked, () => linked],
    ['a linked worktree, hint in the forward-slash form `git worktree list` prints', () => linked, () => toForwardSlashes(linked)],
    ['an initialised submodule, hint in path.resolve form', () => submodule, () => submodule],
    ['a worktree of a bare repository', () => bareWorktree, () => toForwardSlashes(bareWorktree)],
    ['a stale `.git` file whose gitdir is gone', () => staleWorktree, () => staleWorktree],
  ];

  for (const [name, cwd, hint] of layouts) {
    it(`gives the unhinted keys for ${name}`, () => {
      const unhintedPath = getPathModeProjectContext(cwd());
      const unhinted = getProjectContext(cwd());
      expect(revParseCalls().length).toBe(2);

      calls.length = 0;
      const hintedPath = getPathModeProjectContext(cwd(), undefined, hint());
      const hinted = getProjectContext(cwd(), undefined, hint());

      expect(hintedPath).toEqual(unhintedPath);
      expect(hinted).toEqual(unhinted);
      expect(revParseCalls().length).toBe(0);
    });
  }

  it('keeps the composite key of a linked worktree and a submodule', () => {
    expect(getPathModeProjectContext(linked, undefined, linked).primary).toBe('widgets/widgets-feature');
    expect(getPathModeProjectContext(submodule, undefined, submodule).primary).toBe('react/peerless');
    expect(getPathModeProjectContext(bareWorktree, undefined, toForwardSlashes(bareWorktree)).primary).toBe('alpha/main');
    expect(revParseCalls().length).toBe(0);
  });

  it('sees a submodule hint in backslash form and git toplevel in slash form as one key', () => {
    const fromGit = getPathModeProjectContext(submodule);
    const hinted = getPathModeProjectContext(submodule, undefined, submodule);
    expect(hinted.allProjects).toEqual(fromGit.allProjects);
    if (process.platform === 'win32') {
      const toplevel = getProjectContextWithRoot(submodule).repoRoot!;
      expect(toplevel).toContain('/');
      expect(submodule).not.toContain('/');
    }
  });
});

describe('spawn behaviour', () => {
  it('issues exactly one rev-parse for an unhinted call', () => {
    getPathModeProjectContext(repo);
    expect(revParseCalls()).toEqual([['git', 'rev-parse', '--show-toplevel']]);

    calls.length = 0;
    getProjectContext(repo);
    expect(revParseCalls()).toEqual([['git', 'rev-parse', '--show-toplevel']]);
  });

  it('issues no execFileSync call at all for a hinted path-mode call', () => {
    getPathModeProjectContext(linked, undefined, linked);
    getProjectContext(linked, undefined, linked);
    getProjectContextWithRoot(linked, undefined, linked);
    expect(calls).toEqual([]);
  });

  it('returns the hint as repoRoot from getProjectContextWithRoot', () => {
    const hint = toForwardSlashes(linked);
    const hinted = getProjectContextWithRoot(linked, undefined, hint);
    // The probe would return the same string as the hint, so count the spawns.
    expect(revParseCalls().length).toBe(0);
    expect(hinted.repoRoot).toBe(hint);
    expect(hinted.context).toEqual(getProjectContext(linked));
  });

  it('ignores the hint for an empty or missing cwd', () => {
    for (const cwd of ['', '   ', null, undefined]) {
      const unhinted = getProjectContextWithRoot(cwd);
      calls.length = 0;
      const hinted = getProjectContextWithRoot(cwd, undefined, repo);
      expect(hinted).toEqual(unhinted);
      expect(hinted.repoRoot).toBeNull();
      expect(revParseCalls().length).toBe(0);
    }
  });

  it('trusts the hint: a directory with no `.git` of its own is keyed on its folder, not its parent repository', () => {
    // This is why the sweep must not hint such a directory. The probe walks up
    // to the enclosing repository; the hint does not.
    const probed = getPathModeProjectContext(nestedPlain);
    const hinted = getPathModeProjectContext(nestedPlain, undefined, nestedPlain);
    expect(probed.primary).toBe('widgets');
    expect(hinted.primary).toBe('nested-checkout');
  });
});

describe('git-remote mode with a hint', () => {
  it('still reads the origin remote once and never runs rev-parse', () => {
    process.env[SOURCE_ENV] = 'git-remote';

    const context = getProjectContext(remoteRepo, undefined, remoteRepo);

    expect(context.primary).toBe('acme/gadgets');
    expect(context.keySource).toBe('git-remote');
    expect(revParseCalls().length).toBe(0);
    expect(remoteCalls()).toEqual([['git', 'remote', 'get-url', 'origin']]);

    getProjectContext(remoteRepo, undefined, remoteRepo);
    expect(remoteCalls().length).toBe(1);
  });

  it('keeps the path-mode key readable for a hinted checkout', () => {
    process.env[SOURCE_ENV] = 'git-remote';
    const hinted = getProjectContext(remoteRepo, undefined, remoteRepo);
    const probed = getProjectContext(remoteRepo);
    expect(hinted).toEqual(probed);
    expect(hinted.allProjects).toEqual(['gadgets-checkout', 'acme/gadgets']);
  });
});
