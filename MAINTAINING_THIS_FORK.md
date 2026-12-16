# Maintaining this fork

This is a personal fork of `thedotmack/claude-mem`, pinned so Claude Code loads it
instead of upstream. It carries a small set of cross-platform + Windows patches on
top of a tagged upstream base. This file is the single source of truth during an
upstream rebase: what each patch is for, whether upstream now covers it, and how to
bring the fork forward without re-introducing already-fixed bugs.

## Current line: 17.4.1 source merge (2026-12-16)

`stable-v17.4.1` is upstream tag `v17.4.1` (commit `b7bdad16b`) plus the fork source patches. It was cut
fresh from the tag. Each source commit of the 15.7.0-fork.4 line was replayed with `git cherry-pick -n`,
resolved by hand where it conflicted, and committed as its own commit with a new message. It is not a merge
of `stable-v15.7.0`. This line is the source half only. No bundle, manifest, lockfile or README was
regenerated, no `17.4.1-fork.N` version was set, and no build or test ran at this stage. The next step
rebuilds the bundles, sets `17.4.1-fork.1` through `scripts/sync-plugin-manifests.js`, fixes the README
badge and runs the test lanes. Local rollback tag `rollback/2026-12-16-pre-v17.4.1-rebase` marks
`stable-v15.7.0` at `607b99542aae` and is not pushed.

Procedure note. The branch strategy in the 15.7.0-fork.4 section below (new branch from the new tag,
cherry-pick the source commits in order, rebuild the bundles, never hand-merge bundles) is what was followed.
The older `Rebase procedure (merge, not rebase)` section belongs to the `stable-v13.x` lines and does not
apply. Where this doc and the 2026-12-16 conflict map differed, this doc won. P8 is the removal of
`deadlineTimer.unref?.()`, not its restoration, and D1 stays a carried patch, narrowed to the root file.
F09 was dropped by decision.

### Patch table at 17.4.1 (source merge)

| Patch | Status | Where |
|---|---|---|
| P4 OAuth pool and rotation | Carried, hand merged | Same files and hooks as the 15.7.0-fork.4 table below, including the opt-in `CLAUDE_MEM_OAUTH_PREFER_POOL=1` block and the prose auth rotation (`coolRefusedCredential`, `tryAuthRotation`). v17.4.1 specifics. `SessionRoutes.ts` passes upstream's `scopeContext` to `getQuotaCooldown` and `clearQuotaCooldown` in the stale breaker clear, ahead of upstream's `tryAdmitQuotaProbe`. `ResponseProcessor.ts` keeps the `rotatedToId` line and then calls upstream `resetProcessingFor`. `GeneratorRunner.ts` puts the `tryAuthRotation` branch ahead of upstream's `unreadableLoginReason` booking. `tests/worker/prose-auth-pool-rotation.test.ts` gained `discardBufferedWork` on its session manager mock, because upstream `handleGeneratorExit` calls it on a quota or auth abort. Rotation now takes effect on the next fresh event and does not replay the aborted batch, because upstream is live-only |
| P8 shutdown timer | Carried | `src/services/worker-shutdown.ts`. v17.4.1 still calls `deadlineTimer.unref?.()`. The fork removes it and keeps the explanatory comment, as before |
| P11 DB scripts | Carried | `scripts/batch-import-from-db.ts`, `scripts/dump-backup-to-import-json.ts` |
| P13 fork doc | Carried | This file only |
| P14 version strings and bundles | Pending | Not done in this source merge. The build step sets `17.4.1-fork.2` in every manifest that `scripts/sync-plugin-manifests.js` writes, plus `package.json`, `plugin/package.json` and the README badge, and regenerates the bundles. The 8-file release checklist further down is out of date, use the script output |
| F09 get_observations string ids | Dropped at 17.4.1 | Upstream coerces numeric string ids on the batch route (`numericStringToNumber`, #5336). The MCP half had no upstream twin and is redundant once the worker route coerces. `src/shared/observation-ids.ts` and its test are not carried. The named-value error text is lost |
| F10 observation type recovery | Carried, narrowed | New `src/sdk/observation-type.ts`. `parser.ts` keeps upstream's stray closer recovery in `extractTypeField` (#5221) and adds the fork fallback for a `<type>` with no closing tag, capped by `MAX_UNCLOSED_TYPE_CHARS`. `resolveEmittedType`, `inferTypeFromContent` and the `plugin/modes/code.json` `type_guidance` sentence are unchanged |
| P15 chroma pydantic pin | Not carried | Unchanged. Chroma is still present at v17.4.1 and is retired upstream at v17.5.0 |
| D1 dependency overrides | Carried, root only | Root `package.json` overrides for dompurify, proxy-addr, hono, zod, fast-uri, esbuild, minimatch and adm-zip, with floors for `@modelcontextprotocol/sdk` ^1.31.0, dompurify ^3.4.17 and zod ^4.6.6. `plugin/package.json` and `scripts/build-hooks.js` are upstream's, which already carry shell-quote 1.11.0 exact, zod ^4.6.6 and the `adm-zip ^0.6.1` override. The shell-quote override and range are not carried, they would fight the exact pin |
| P16 worktree sweep root hint | Carried | `src/utils/project-name.ts` and `src/services/infrastructure/WorktreeAdoption.ts`. `getProjectContext`, `getProjectContextWithRoot` and `getPathModeProjectContext` take an optional trailing `knownRepoRoot` that replaces the `git rev-parse --show-toplevel` spawn. `knownCheckoutRoot` in `WorktreeAdoption.ts` returns a checkout that holds its own `.git` entry, and the adoption sweep passes it for every live worktree, submodule and merged target, so the sweep no longer spawns git once per worktree. `listOrphanProjectKeys` and `wasWrittenUnderRepository` are async, and the sweep yields to the event loop between checkouts. Why: at 17.4.1-fork.1 one sweep of a repository with 436 worktrees made about 1,290 blocking git spawns and silenced the worker for about five minutes. Tests: `tests/utils/project-name-root-hint.test.ts` and `tests/services/infrastructure/worktree-adoption-spawn-count.test.ts`. Spawns that remain by design: two for the main repository, one per worktree of a bare repository inside the sync transaction, and one `git remote get-url origin` per checkout in git-remote mode. On conflict, keep upstream's version of the function and reapply the hint parameter |
| Hub deletion rules, ensure-launcher and skill trim S1 | Rule | Reapply rules in the hub, not git deletions. This branch deletes nothing and the fork never deleted a tracked file. `plugin/scripts/ensure-launcher.cjs` is still shipped and built from `src/launcher/ensure-launcher.ts`, and every upstream skill directory is present, so the reapply rules still run at deploy |

Upstream conflict surface for P16, measured against upstream `v17.10.0`. `src/utils/project-name.ts` has a
small upstream diff that does not touch the hunks of this patch, so a conflict there is unlikely.
`src/services/infrastructure/WorktreeAdoption.ts` has a larger upstream diff, mostly deletions for the
Chroma removal, and `listOrphanProjectKeys` loses its `includeAlreadyAdopted` parameter, so its signature and
its call site conflict directly. On conflict take upstream's function and reapply the async change, the
`await` at the call and the hint parameter.

Gate notes for the build step. `tests/infrastructure/version-consistency.test.ts` stays an accepted
fork-expected failure. Run the fork pool tests with an isolated `CLAUDE_MEM_DATA_DIR` and with
`CLAUDE_MEM_OAUTH_TOKENS_FILE` unset or pointed at a missing file. KEEP literals to check in the rebuilt
`worker-service.cjs`: `.oauth_tokens`, `Pool token marked cooling`, `Quota guard cooled active token`,
`rotating to token`, `CLAUDE_MEM_OAUTH_PREFER_POOL`, `Auth refused on one credential`.

### Build and test notes at 17.4.1-fork.1

- Version `17.4.1-fork.1` is set in root `package.json`, then `scripts/sync-plugin-manifests.js` copies it into the 14 manifests, the build writes `plugin/package.json` and `plugin/server-runtime/package.json`, and the README badge is edited by hand (`17.4.1--fork.1`, shields escapes a hyphen by doubling it). The bundles are regenerated by `npm run build`, never by hand.
- F10 unclosed type fallback in `src/sdk/parser.ts` accepts one bare id only (`[A-Za-z][\w-]*`, at most `MAX_UNCLOSED_TYPE_CHARS`). A short sentence in the type slot is prose and returns null, which upstream test `does not take prose as the type when no </type> follows` requires.
- P4 follow-ups after review. `tryQuotaRotation` takes the session and clears the quota hold with its scope. The `SessionRoutes.ts` pre-admission clear leaves a breaker alone while `isPoolRestartGuardTripped()` is true, so a breaker armed by the restart guard is not undone by a pool token that was never cooled. Rotation applies on the next fresh event, because upstream discards the aborted batch. `tests/worker/prose-auth-pool-rotation.test.ts` models that with a pending count and a `capture()` helper.
- Known issue. Upstream `EnvManager.ts` injects a non-expired `CLAUDE_CODE_OAUTH_TOKEN` from the data dir `.env` at spawn, before `readClaudeOAuthToken` runs. While that key is present the pool and the prefer-pool flag are bypassed and rotation is inert. Check the key names in that `.env` before deploying. Not patched, the file is upstream owned.
- Known issue. The `quota:observer_text` abort cools no token, so `planPoolRotation` can still plan a rotation for a token that was never cooled. The restart guard bounds it to the pool size per window, and the guard breaker now holds.
- Fork-expected test failures: `tests/infrastructure/version-consistency.test.ts` (bare semver) and the rsync helper test. About 50 other test files fail the same way on pristine `v17.4.1` on this Windows machine and are upstream.

## Previous line: 15.7.0-fork.4 (2026-11-12), historical record

`stable-v15.7.0` is upstream tag `v15.7.0` (commit `35d855784`) plus the smallest patch set,
built fresh from the tag, not merged from `stable-v13.28.0`. Every behaviour that can be a
settings key, a reapply rule on the cached plugin files, a guard script or an additive file
lives outside the source tree. Rollback tag for the previous line is
`rollback/2026-10-31-pre-v15.7.0-rebase` at `3b4bbbf2d`. Annotated tag `v15.7.0-fork.4` sits
on the branch head; `v15.7.0-fork.3`, `v15.7.0-fork.2` and `v15.7.0-fork.1` stay in place on earlier commits.
Rollback tag `rollback/2026-11-12-pre-v15.7.0-fork.4` marks fork.3 at `ae45df412`. The older `stable-v13.28.0` line below is kept as the rollback record and
its patch inventory is historical.

Branch strategy for the next rebase: create the new branch from the new upstream tag,
cherry-pick the source commits of this line in order (additive files, call-site patches,
dependency overrides, version bump), then rebuild the bundles. Never hand-merge bundles.

### Patch table at 15.7.0-fork.4

| Patch | Status | Where |
|---|---|---|
| P4 OAuth pool and rotation | Carried | New `src/shared/oauth-token-pool.ts` (also `KEYCHAIN_AUTH_REFUSED_COOLDOWN_MS`, 15 min, beside the cooldown table), `src/shared/quota-pool-rotation.ts`. Call sites: `oauth-token.ts` (cooldown state, pool after stored and env sources, and the opt-in `CLAUDE_MEM_OAUTH_PREFER_POOL=1` block that returns a healthy pool token before the stored login is read), `ClaudeProvider.ts` (quota guard cooling, pool-aware catch), `session/GeneratorRunner.ts` (rotation instead of breaker, resume, and `tryAuthRotation` for an in-band auth refusal), `agents/ResponseProcessor.ts` (`coolRefusedCredential` on the prose auth branch, upstream-owned so it widens the carry surface), `SessionRoutes.ts` (stale breaker clear), `RateLimitStore.ts` (`clear()`). The two prose-auth files and the prefer-pool block are carried after fork.3 and are not in a released tag yet |
| P5 in-band rate-limit throw | Retired | Upstream pauses on quota prose (`isQuotaLimitedObserverOutput`) and aborts with a `quota:` reason, and `GeneratorRunner` rotates through `tryQuotaRotation`. The old assistant-text throw preempted that path and broke upstream test `claude-provider-response-pacing` (25 restarts after quota pauses). The `classifyClaudeError` text branch and the hard-rejection throw are dropped with it |
| P1 port walk, B1 gate | Retired | Replaced by the fast-start guard walk. Residual: MCP server and viewer read settings and use 37777 |
| P2 HKCU env bootstrap | Retired | `~/.claude-mem/settings.json` pointer |
| P3 lazy-spawn `sanitizeEnv` | Retired | `CLAUDE_MEM_WORKER_AUTOSTART=false`, guard sanitises the spawn env |
| P6 D4 batch and cap | Retired | Dormant in live settings |
| P7 identity mismatch warning | Retired | Guard compares `/api/health` `workerPath` |
| P8 bun 1.3.13 `unref` workaround | Carried at 15.7.0-fork.2 | `src/services/worker-shutdown.ts`. T7 proved the unref'd deadline timer never fires on bun 1.3.13 on Windows, so shutdown hangs. The fork drops `deadlineTimer.unref?.()` and keeps an explanatory comment. Take only this hunk; the other fork.5 hunks revert upstream idle-exit work |
| P9, P10, P12 | Retired | Test and merge-conflict helpers only |
| P11 DB management scripts | Carried | `scripts/batch-import-from-db.ts`, `scripts/dump-backup-to-import-json.ts` |
| P13 fork tooling and docs | Carried | This file only. The cozempic `.claude/settings.json` and the `.gitignore` additions are dropped; the `hardened-options.ts` comment is dropped |
| P14 version strings and bundles | Carried | `15.7.0-fork.4` in the 8 manifests of RUN Step 2a, plus the manifests `scripts/sync-plugin-manifests.js` writes from `package.json`, then bundles rebuilt |
| F09 get_observations string ids | Carried at 15.7.0-fork.3 | New `src/shared/observation-ids.ts`. `DataRoutes.ts` coerces numeric string ids on the batch route and names the bad value. `mcp-server.ts` coerces and validates before any HTTP call, and the worker-runtime tool schema declares integer items |
| F10 observation type recovery | Carried at 15.7.0-fork.3 | New `src/sdk/observation-type.ts`. `parser.ts` `extractTypeField` accepts a stray closer in place of `</type>`, maps undeclared types to the closest declared one and infers a missing one from the content. `plugin/modes/code.json` `type_guidance` gains one sentence on concepts versus types |
| P15 chroma pydantic pin | Not carried | Upstream `<2.14`; T7 prewarm test decides whether a fork pin returns |
| D1 dependency overrides | Carried | `package.json`, `plugin/package.json` and the generator in `scripts/build-hooks.js`: shell-quote, dompurify, proxy-addr, hono, zod, fast-uri, esbuild, minimatch from fork.5, plus `adm-zip >=0.6.1` for the onnxruntime-node chain. `bun audit` reports no vulnerabilities at root and in `plugin/` |
| S1 skill trim | Rule | Reapply rule, not a source patch |

### Upstream files touched at 15.7.0-fork.1

| File | Why |
|---|---|
| `package.json`, `plugin/package.json`, `scripts/build-hooks.js` | Version bump and D1 overrides. The generator edit keeps the regenerated `plugin/package.json` equal to the checked-in one |
| `plugin/bun.lock` | Regenerated by the build |
| `src/shared/oauth-token.ts` | P4 call site: pool after stored and env sources, cooldown state |
| `src/services/worker/ClaudeProvider.ts` | P4 call sites: quota guard cooling and the pool-aware catch |
| `src/services/worker/agents/ResponseProcessor.ts` | P4: cool the credential refused by an in-band `Failed to authenticate` reply, then let `GeneratorRunner` rotate to the pool. Upstream-owned file, so on conflict keep upstream and re-apply the `coolRefusedCredential` hunk and its call in the `isAuthFailureObserverOutput` branch |
| `src/services/worker/session/GeneratorRunner.ts` | P4 rotation call site. Upstream moved the quota booking out of `SessionRoutes.ts` into this file, so the section 7 `SessionRoutes.ts` hunk lands here |
| `src/services/worker/http/routes/SessionRoutes.ts` | P4: clear a stale breaker when a healthy pool token exists |
| `src/services/worker/RateLimitStore.ts` | P4: `clear()` so a rotated token is not re-aborted by the old token's snapshots |
| Manifests written by `sync-plugin-manifests.js` | Version string only |
| `README.md` | Version badge, so no bare `15.7.0` string survives. Shields escapes the hyphen as `--` |
| Bundles under `plugin/scripts/`, `plugin/skills/request-progress/scripts/request-groups.mjs` | Rebuilt, never hand-edited |

Gate notes: `tests/infrastructure/version-consistency.test.ts` stays an accepted fork-expected
failure because of the `-fork.N` suffix. KEEP literals checked in the bundles: `.oauth_tokens`,
`Pool token marked cooling`, `Quota guard cooled active token`, `rotating to token`,
`CLAUDE_MEM_OAUTH_PREFER_POOL`, `Auth refused on one credential`.

## Branch + tag layout

- `stable-v17.4.1` is the **current canonical branch** (2026-12-16), source merge only. Base: upstream **v17.4.1** (`b7bdad16b`), fresh from the tag, fork source patches replayed. The version bump and rebuilt bundles are a later step. Rollback tag `rollback/2026-12-16-pre-v17.4.1-rebase` at `607b99542aae`, local only.
- `stable-v15.7.0` — prior canonical branch (2026-11-01), now the rollback record. Base: upstream **v15.7.0**, fresh from the tag. Released as `15.7.0-fork.1`, head `607b99542aae` at `15.7.0-fork.4`.
- `stable-v13.28.0` — prior canonical branch, rollback record (2026-10-03). Base: upstream **v13.28.0**,
  merged on top of the `stable-v13.17.0` line at `d894c7b7`. Released as `13.28.0-fork.1`.
- `stable-v13.17.0` — prior canonical branch. Base: upstream **v13.17.0**, merged on
  top of the `stable-v13.10.2` line. Head `d894c7b7` is `13.17.0-fork.2`. The 2026-10-03
  `13.28.0-fork.1` merge of upstream `v13.28.0` is cut from this head. Rollback tag
  `rollback/2026-10-03-pre-v13.28.0-rebase` at `d894c7b7`.
- `stable-v13.10.2` — prior canonical branch. Base: upstream **v13.10.2**, merged
  on top of the prior `stable-v13.6.1` line (which was at `v13.6.1-fork.3` plus the D4
  observer batch/throttle commit). Merge-based history (see "Rebase procedure"). Mac- and
  Windows-compatible. Rollback tag `rollback/2026-07-11-pre-v13.10.2-rebase` (pre-merge
  fork.3 head `6428eaf9`).
- `stable-v13.6.1` — prior canonical branch (base v13.6.1, last released
  `v13.6.1-fork.3`). Kept as the rollback record; do not delete.
- `stable-v13.5.5` — prior canonical branch (base v13.5.5, last released `v13.5.5-fork.3`).
  Kept as the rollback record; do not delete.
- `mac-v13.5.5` — identical to `stable-v13.5.5` (zero divergence). Kept as a named
  pointer for the Mac workstation. Historically the Mac branch carried an extra
  `bash -c` hook wrap; that wrap is no longer needed (see below), so the branches have
  converged.
- `v13.5.5-fork.1` — annotated tag at the merge commit (the first released fork build).
- `v13.5.5-fork.2` — dependency-maintenance release on `stable-v13.5.5`: `@anthropic-ai/claude-agent-sdk` `^0.2.138` -> `^0.3.172` (resolved 0.3.172). No source changes beyond the version pin + provenance comment; worker bundle rebuilt. See "Dependency maintenance" below.
- `v13.5.5-fork.3` — file-based OAuth token POOL (`src/shared/oauth-token-pool.ts`, `oauth-token.ts`, `ClaudeProvider.ts`) for Claude-Code-only machines (keychain absent). Rides along on `stable-v13.6.1`; inert on Windows (keychain present).
- `v13.6.1-fork.1` — annotated tag at the v13.6.1 merge commit. Base upstream **v13.6.1**; carries all fork.1–fork.3 patches minus `spawn-lock.ts` (dropped → upstream `worker-spawn-gate.ts`). Rollback tag `rollback/2026-06-17-pre-v13.6.1-rebase`.
- `v13.6.1-fork.2` — OAuth Option A: expired keychain falls through to the token pool.
- `v13.6.1-fork.3` — observer poison-loop durable fix (respawn decouple + rate-limit pool
  rotation + prompt guard). Fix A (respawn decouple) DROPPED at v13.10.2 → upstreamed
  (see patch table); Fix B (pool rotation) and Fix C (prompt XML guard) carried forward.
- `v13.10.2-fork.1` — annotated tag at the v13.10.2 merge commit. Base upstream
  **v13.10.2**. Adds the D4 observer batch/throttle levers (default-off) and RESTORES the
  daemon-side port-walk that was silently lost at the v13.6.1 rebase ("Option A" kept only
  pidfile discovery — ledger bug B1 recurred 2026-07-11 as a direct result). Also fixes B1
  itself: the daemon duplicate gate now health-probes before refusing, so a dead-PID ghost
  LISTEN socket no longer blocks startup (it is walked past instead).
- `v13.10.2-fork.2` — dependency-maintenance release on `stable-v13.10.2` (2026-07-12).
  In-range refresh of the full tree via `bun update` (notably `@anthropic-ai/claude-agent-sdk`
  `^0.3.172` -> `^0.3.207`, `bullmq` 5.80.2, `better-auth` 1.6.23, `dompurify` 3.4.12,
  `esbuild` 0.28.1, `shell-quote` 1.10.0 root + plugin, `tree-sitter-cli` 0.26.10,
  `@types/node` ^26 major). Security: `hono` forced to 4.12.29 via a new `overrides`
  entry (`^4.12.21` floor) — clears 1 high + 8 moderate advisories in the
  `@modelcontextprotocol/sdk › @hono/node-server › hono` chain that is esbuild-inlined
  into the shipped worker/mcp bundles. Known-accepted exposures (no in-range fix,
  dev-only, nothing ships): `tsup › bundle-require › esbuild@0.27.x` (low, GHSA-g7r4-m6w7-qqqr,
  tsup pins `^0.27.0`) and `np › cosmiconfig › js-yaml@4.1.1` (moderate DoS,
  GHSA-h67p-54hq-rp68, fix is the 5.x major). Deferred major: `typescript` 7.0.2
  (TS7 removed `moduleResolution=node10`, which upstream `tsconfig.json` still uses —
  migration is upstream's; fork stays on `^6.0.3`). Gates: `tsc --noEmit` 0 errors,
  build clean, 7/7 hooks `sh -n`, KEEP literals verified, segmented `bun test`
  worker+sdk equal to the pre-refresh baseline (only the known environmental
  worker-spawn status failure; CORS one-offs characterized as port-race flakes,
  0/8 failures in isolated repeats).
- `v13.12.4-fork.1` — fork release on the v13.12.4 line (2026-08-01). Commit `6eca8973a`.
  Newest fork tag found in the clone before the 13.17.0 merge.
- `v13.17.0-fork.1` — upstream **v13.17.0** merge (2026-08-29). Merge commit `fe0306b3`
  joins `6eca8973a` with upstream base `7a767820b`; version commit `fe3859e6a`. Rollback tag
  `rollback/2026-08-29-pre-v13.17.0-rebase`.
- `v13.17.0-fork.2` — follow-up release on `stable-v13.17.0` (2026-08-29). Head `d894c7b7`.
  Tag `v13.17.0-fork.1` exists on origin; fork.2 shipped by branch promotion with no tag, so
  `d894c7b7` is identified by the rollback tag above.
- `v13.28.0-fork.1` — upstream **v13.28.0** merge (2026-10-03). Merges tag `v13.28.0`
  (commit `57c38303`) into `stable-v13.17.0` at `d894c7b7`; common base `7a767820b`. Rollback
  tag `rollback/2026-10-03-pre-v13.28.0-rebase` at `d894c7b7`. Drops the `isPortInUse` bind-probe
  signature patch, removes four rows that were already upstream, and adds the port-reclaim
  composition (see "Patch inventory"). Merge the TAG, not `upstream/main`, which was 233
  commits past it.
- `v13.28.0-fork.5` — dependency-security micro-release on `stable-v13.28.0` (2026-10-31), no upstream rebase. Adds package.json `overrides` floors for shell-quote (>=1.11.0, root and plugin, advisory GHSA-pqg4-j6r4-53mv), dompurify, proxy-addr, hono, zod, fast-uri, esbuild and minimatch. Raises `@modelcontextprotocol/sdk` to `^1.31.0`, `dompurify` to `^3.4.17`, `zod` to `^4.6.6`, `shell-quote` to `^1.11.0` (also in `scripts/build-hooks.js`, which generates `plugin/package.json`). `better-auth` resolves 1.7.14 inside the existing `^1.6.16` range. `bun audit` reports no vulnerabilities. Rollback tag `rollback/2026-10-31-pre-fork5` at `8af42d6ce`. No source behaviour change; bundles rebuilt.
- `v13.28.0-fork.4` — pool-aware quota handling on `stable-v13.28.0` (2026-10-16). A quota refusal now cools only the active OAuth pool token and restarts the generator on a healthy one. The provider-wide breaker arms only when the pool is exhausted, no pool is configured, or the restart guard trips. Touches `ClaudeProvider.ts`, `SessionRoutes.ts`, `RateLimitStore.ts`, `oauth-token-pool.ts` and the new `quota-pool-rotation.ts`.
- `v13.28.0-fork.3` — skill trim on `stable-v13.28.0` (2026-10-16). Deletes 17 plugin skills and keeps `babysit`, `knowledge-agent`, `mem-search`, `smart-explore`. Deleted: agent-cost-report, ccs-align, cloud-sync, design-is, do, how-it-works, learn-codebase, make-plan, mode-creator, oh-my-issues, pathfinder, standup, timeline-report, version-bump, weekly-digests, what-the, wowerpoint. KEEP: every future upstream merge must classify modify/delete conflicts on these directories and on any new upstream skill.
- `v13.28.0-fork.2` — patch release on `stable-v13.28.0` (2026-10-10). Adds the `pydantic<2.12`
  runtime pin to `CHROMA_MCP_DEP_OVERRIDES` in `src/services/sync/ChromaMcpManager.ts`, so the
  chroma-mcp 0.2.6 prewarm no longer dies with an ImportError on pydantic 2.14. Verified with
  uvx 0.11.16 on macOS. Version bumped in the 8 release-file manifests and the bundles rebuilt.
- Older: `stable` (base v13.3.0), `mac-sh-hook-wrapper-2026-05-28` (v13.3.0 + the old
  Mac wrap), tag `v13.3.1-fork.2`, and `rollback/2026-06-11-pre-v13.5.5-rebase`
  (pre-rebase rollback point). Do not delete; they are the rollback record.

Fork version string is bumped to `<upstream>-fork.N` on every rebase so the plugin
cache key changes and Claude Code lands fresh content in a new cache dir.

## Patch inventory (status at 13.28.0-fork.1, 2026-10-03)

P-numbers match the 2026-10-03 merge conflict report. Rows without a P-number are DROPPED or
ALREADY UPSTREAM and are kept as the record of what not to reintroduce.

| Area | Origin | Platform | Status at 13.28.0-fork.1 |
|---|---|---|---|
| P1 Worker port-walk on EADDRINUSE + pidfile-authoritative `getWorkerPort` | `src/services/worker-service.ts`, `worker-spawner.ts`, `src/shared/worker-utils.ts` | cross (Windows phantom-listener primary) | **KEEP, carried forward at 13.28.0-fork.1.** The `HealthMonitor.isPortInUse(port, host)` bind-probe signature is DROPPED, see the next row. Re-derived at v13.10.2 as follows. The daemon-side walk loop in `WorkerService.start()` was silently LOST at the v13.6.1 rebase (only pidfile discovery was kept — "Option A") and is RESTORED here, walk base `getConfiguredWorkerPort()`, actual bound port written to the pidfile + `clearPortCache()`. NEW (ledger B1 fix): the `--daemon` duplicate gate health-probes (`waitForHealth`) before refusing — bound-but-unresponsive (ghost/foreign) falls through to the walk instead of `exit 0`. Fork-side `isProcessAlive` re-pointed to upstream's `supervisor/process-registry.isPidAlive`. All fork blocks tagged `// WINDOWS-FORK:`. |
| `HealthMonitor.isPortInUse(port, host)` kernel bind-probe signature | `src/services/infrastructure/HealthMonitor.ts` | cross | **DROPPED at 13.28.0-fork.1 → upstreamed.** Upstream `isPortInUse(port, timeoutMs?)` is bounded (`155fefce7`) and already falls through to a bind probe (`11518bc09`). Take upstream's function whole. Fork call sites in `worker-utils.ts` and `worker-spawner.ts` now pass `(port)` only. If the old `(port, host)` signature survives, upstream's `waitForPortFree` passes a number as `host`. |
| Observer poison-loop Fix A: respawn only on `poisoned` output class | was `src/services/worker/agents/ResponseProcessor.ts` (fork.3) | cross | **DROPPED → upstreamed (v13.9.0, `ad4bd6f7`).** Upstream went further than Fix A: the `poisoned` class, `respawnPoisonedSession`, and invalid-output respawn are REMOVED entirely; quota-limit prose now pauses the generator and preserves the queued batch (`isQuotaLimitedObserverOutput`), other non-XML output drops-and-confirms. Do NOT reintroduce the fork block — its symbols no longer exist. |
| P4 OAuth token pool + Fix B: `classifyClaudeError` `rate_limit` → pool rotation + keychain cooldown, Option A fall-through | `src/shared/oauth-token-pool.ts`, `src/shared/oauth-token.ts`, `src/services/worker/ClaudeProvider.ts`, `src/cli/handlers/context.ts` (hint text) | cross (Claude-Code-only machines primary) | **KEEP** — fork-only (the token pool does not exist upstream). After upstream `aa8ac2e79` and `fb755ce3c`, check that the pool still slots after env-fallback. Coexists with upstream's quota-pause: the provider throw fires first during streaming; upstream's `ResponseProcessor` quota branch is defense-in-depth behind it. |
| P5 In-band rate-limit throw: usage-limit assistant text → classified `rate_limit` throw | `src/services/worker/ClaudeProvider.ts` | cross | **KEEP.** Upstream `40bb3a663` moved the SDK quota signal to `rate_limit_event`. After each merge confirm the throw still reaches the `classifyClaudeError` catch before upstream's `isQuotaLimitedObserverOutput` pause can swallow it. |
| P6 D4 observer batch/throttle: `CLAUDE_MEM_OBSERVATION_BATCH_SIZE` + `CLAUDE_MEM_MAX_OBSERVATIONS_PER_SESSION` | `src/sdk/prompts.ts`, `src/services/worker/ClaudeProvider.ts`, `SessionManager.ts`, `worker-types.ts`, `SettingsDefaultsManager.ts`, `tests/worker/observation-batch-throttle.test.ts` | cross | **KEEP (fork-only, default-off), re-implemented at 13.28.0-fork.1 onto upstream's paced `createMessageGenerator(session, cwdTracker, activeResponseContext, worker, compressField, pacer, observationBatchSize, maxObservationsPerSession)`.** Coalesces N buffered observation events into one observer SDK turn; per-session observation cap with drop-and-confirm. Defaults (1 / 0) preserve upstream behavior byte-identically. A flushed batch is one yield plus one answer wait, and the batched prompt builder must apply `compressField` and `stripImagePayloads`. |
| Spawn-lock around lazy-spawn | was `src/shared/spawn-lock.ts` (fork-only) | cross | **DROPPED → upstreamed (v13.6.1).** Upstream v13.5.6 ships `src/shared/worker-spawn-gate.ts` (`acquireSpawnLock(): boolean` + `releaseSpawnLock()`, `wx`-flag `<DATA_DIR>/spawn.lock`, 60s staleness, owner-checked release) — a strict superset. `spawn-lock.ts` deleted; `worker-utils.ts`/`worker-spawner.ts` switched to the gate API (boolean + try/finally `releaseSpawnLock`). No stale build-verify guard referenced it (Gotcha 8 clear). |
| P2 HKCU env bootstrap when the launcher env block is empty | `src/shared/env-bootstrap.ts` (fork-only file), `SettingsDefaultsManager.ts`, `ProcessManager.ts` | Windows | **KEEP** — no upstream equivalent. |
| `sync-marketplace` uses `fs.cpSync` instead of `rsync` | `scripts/sync-marketplace.cjs` | Windows | **DROPPED, ALREADY UPSTREAM before the 13.17.0 base (`bb1db97dd`, build-and-sync without rsync or a POSIX shell).** No fork delta remains. |
| `tree-sitter.exe` resolution | `src/services/smart-file-read/parser.ts` | Windows | **DROPPED, ALREADY UPSTREAM before the 13.17.0 base (`efef7e9e0`, resolve tree-sitter.exe on Windows).** No fork delta remains. Do not re-apply. |
| `CLAUDE_CONFIG_DIR`-aware `build-and-sync` worker:restart | `package.json` scripts | cross (multi-profile) | **DROPPED, no fork delta exists at 13.28.0-fork.1.** The `package.json` fork diff against the 13.17.0 base is the version line only, and no `CLAUDE_CONFIG_DIR` text is present in the sync scripts. Do not re-derive. |
| Mac `bash -c` hook wrap | `plugin/hooks/hooks.json` (was a separate Mac branch) | Mac | **DROPPED** — upstream refactored hook commands to be POSIX `sh`-clean (replaced bash process substitution `< <(...)` with a portable `... \| while read` loop). Each command now parses and runs under `/bin/sh`. Verify after each rebase (see below) before assuming it stays unnecessary. |
| PreToolUse:Read timeout (was 10s) | `plugin/hooks/hooks.json` | cross | **DROPPED** — accept upstream's 60s. The 2000s runaway the 10s addressed no longer exists upstream. |
| chroma: skip `cmd.exe` wrapper for uvx spawn | `src/services/sync/ChromaMcpManager.ts` | Windows | **DROPPED → upstreamed.** Upstream spawns uvx directly on all platforms and adds `resolveUvxCommand()` (absolute uvx path on Windows). Strict superset of the fork fix. |
| mcp-search node launcher (`mcp-launcher.cjs`) + root `.mcp.json` restore | `plugin/.mcp.json`, `plugin/scripts/mcp-launcher.cjs`, `scripts/build-hooks.js` | cross | **DROPPED → upstreamed.** Upstream ships an inline `node -e` launcher in `plugin/.mcp.json`. `mcp-launcher.cjs` deleted; the fork build verification was aligned to upstream's inline launcher. |
| EACCES/EPIPE drain-all hook guard | `plugin/hooks/hooks.json` | cross | **DROPPED → upstreamed** verbatim. |
| Windows `bun.exe` direct-spawn (no `cmd.exe` shell) | `plugin/scripts/bun-runner.js` | Windows | **DROPPED, ALREADY UPSTREAM before the 13.17.0 base (`cb4675a8e`, `91736b492`).** Upstream spawns a resolved `bun.exe` directly and uses `cmd.exe` only for `.cmd` and `.bat` shims. The text below is the historical rationale. Formerly upstream resolved `bun.cmd` and spawns it with `shell:true`, so the chain is `node -> cmd.exe -> bun.exe`; with `windowsHide:true` the `cmd.exe` is hidden but it launches `bun.exe` WITHOUT propagating `CREATE_NO_WINDOW`, so the `bun.exe` grandchild gets a fresh **visible** console — one flash per capture-hook firing (`observation`/`file-context`/`summarize`) on Windows, i.e. effectively per tool use. The patch makes `findBun()` prefer `~/.bun/bin/bun.exe` and spawns it DIRECTLY (no shell) so `windowsHide:true` (`CREATE_NO_WINDOW`) actually suppresses the window; the `shell:true` path is retained only as a fallback for when no real `bun.exe` is resolvable (a `bun.cmd` shim cannot be spawned without a shell). bun-runner.js is copied verbatim (not bundled), so this takes effect on a plain marketplace sync with no rebuild. Do not re-apply after a rebase; upstream carries the equivalent. Origin: 2026-06-16 spawn-flash durable fix, complements the external pyw windowless shim (`claude-mem-hook-windowless.py`) that handles the node-level console. At v13.10.2 upstream's spawn-shim centralization (`83dd5925`) only fixed the `where bun` lookup (direct `where` spawn, `windowsHide:true`) — merged cleanly alongside the fork patch. |
| Marketplace-path lazy-spawn (ledger bug B3) | was fork-open | cross | **CLOSED → upstreamed (v13.10.1/.2, `eeaadb4a` + `c275b340`).** `resolveWorkerScriptPath` is now cache-FIRST (versioned cache dirs, then marketplace, then cwd) with a `CLAUDE_MEM_WORKER_SCRIPT_PATH` override, so hook/MCP/CLI/restart launches converge on one worker bundle and the `node_modules`-less marketplace clone is no longer the lazy-spawn target. |
| P3 Lazy-spawn env through `sanitizeEnv` plus DATA_DIR and PORT injection | `src/shared/worker-utils.ts` | cross | **KEEP.** Strips `CLAUDE_CODE_*` from the detached worker env. Now sits alongside upstream's `cwd: DATA_DIR` in the same `spawnHidden` options object; keep both. |
| P7 Cross-profile worker identity mismatch warning | `src/shared/worker-utils.ts` (`fetchWorkerHealthWorkerPath`, `deriveConfigDirFromWorkerPath`, `warnIfWorkerIdentityMismatched`) | cross (multi-profile) | **KEEP.** Detects and surfaces only. Warns when `/api/health.workerPath` differs from this profile's resolved script. Re-inserted at 13.28.0-fork.1 inside upstream's `if (ready)` branch. Upstream has no `workerPath` consumer. |
| P8 bun 1.3.13 Windows `unref` and AbortSignal workarounds | `src/services/worker-shutdown.ts`, `tests/services/stale-abort-controller-guard.test.ts` | Windows | **KEEP.** Drops `deadlineTimer.unref?.()` so the hard deadline fires, and polls `.aborted` in the test. Upstream still has the `unref` call at v13.28.0. |
| P9 sync-matrix E2E safety test restore | `tests/infrastructure/sync-matrix-e2e-safety.test.ts` | cross | **KEEP.** Puts upstream's test back after the sync-hub exclusion. Net delta against the upstream base is zero. |
| P10 Exclude the `workers/sync-hub` tree | `workers/sync-hub/**` | cross | **KEEP.** The fork does not ship the Cloudflare sync hub. Fork deletion wins every merge, resolved with `git rm -r workers/sync-hub`. Upstream keeps modifying it, so expect modify/delete conflicts. |
| P15 Chroma-mcp prewarm pydantic pin | `src/services/sync/ChromaMcpManager.ts` | cross | **KEEP.** `pydantic<2.12` runtime pin for chroma-mcp 0.2.6 / mcp 1.6.0 on pydantic 2.14, added at 13.28.0-fork.2. Revisit when chroma-mcp releases a version on mcp >= 1.10. |
| P11 DB management scripts | `scripts/batch-import-from-db.ts`, `scripts/dump-backup-to-import-json.ts` | cross | **KEEP.** Operator import and backup tools. No upstream collision. |
| P12 Version-check test hardening | `tests/plugin-version-check.test.ts` | cross | **KEEP.** Adds `CLAUDE_MEM_DISABLE_SELFHEAL` and missing-modules tests. |
| P13 Fork tooling and docs | `.claude/settings.json`, `.gitignore`, `CHANGELOG.md`, `MAINTAINING_THIS_FORK.md`, `src/sdk/hardened-options.ts` | cross | **KEEP.** The `hardened-options.ts` delta is an SDK-version comment only; on conflict take upstream. |
| P14 Fork version strings and rebuilt bundles | 8 manifests, 4 `.cjs` bundles, `plugin/scripts/context-generator.cjs`, `plugin/ui/viewer-bundle.js` | cross | **KEEP.** Version is `13.28.0-fork.2` in the 8 manifests. See "Release-file checklist". Bundles are taken from upstream on conflict and rebuilt. |

### Port-reclaim composition (13.28.0-fork.1)

Upstream `cd5108c1d` added `src/shared/port-reclaim.ts` with `reclaimGhostListeningPort`. It
clears a ghost LISTEN socket only when every owner PID is dead and a chroma sidecar tree
(`uv`, `uvx`, `python`, `chroma-mcp`) is pinning the port. A live owner is never touched.
Upstream calls it in the daemon gate of `worker-service.ts` and in `worker-spawner.ts`, and
refuses to start when it declines (`process.exit(0)` and `return 'dead'` respectively).

This does not obsolete the port walk. Ghosts from `Stop-Process -Force` or from cache dirs
deleted under a running worker have no sidecar, and only a reboot clears them. A refusal when
reclaim declines is the B1 "no worker at all" failure.

KEEP composition: health wait, then upstream reclaim, then fall through to the fork's
EADDRINUSE port walk. Replace upstream's `process.exit(0)` and `return 'dead'` with the
fork's warn-and-continue. Rule: never refuse to start on a ghost listener. Both `readPidFile`
and `probeWorkerBootFailure` must be imported in `worker-spawner.ts`.

Fork-only files that must survive every rebase: `src/shared/env-bootstrap.ts`,
`src/shared/oauth-token-pool.ts` (fork.3 OAuth pool). NOTE: `src/shared/spawn-lock.ts`
was a fork-only file but was DROPPED at v13.6.1 — superseded by upstream
`src/shared/worker-spawn-gate.ts`. Do NOT reintroduce it.

## Dependency maintenance

Every fork release keeps installed dependencies current with latest in-range security and
bug-fix versions, not just enough to make the build resolve (the `npm install --no-audit`
build step is build-correctness only). On each release: `npm outdated`, pull in-range
patch/minor updates, `npm audit` (apply fixes in-range only, never `--force`), re-verify the
security-sensitive set (express, better-auth, dompurify, bullmq, ioredis, pg, shell-quote,
@modelcontextprotocol/sdk), then `npm run build` so the new versions are bundled into
`worker-service.cjs` (a source bump that is not rebuilt never reaches the runtime).

**v13.5.5-fork.2 (2026-06-11) — Agent SDK 0.2.141 -> 0.3.172.** Previously deferred as a
breaking-minor decision; executed as an isolated dependency-maintenance release.
- The SDK consumer surface is `query()` + a hardened `Options` object + the `SDKUserMessage`
  / `SDK* ` types (`src/sdk/hardened-options.ts`, `src/services/worker/ClaudeProvider.ts`,
  `src/services/worker/knowledge/KnowledgeAgent.ts`, `worker-types.ts`, `RateLimitStore.ts`).
- 0.3 breaking changes assessed against that surface and found non-impacting: the
  `unstable_v2_*` session API is unused (`query()` only); `options.env` replace-vs-overlay
  (landed 0.2.113) is already the intended behaviour here (`env: isolatedEnv`, deliberately
  NOT `process.env`); `mcpServers:{}` is empty so the 0.3.142 background-MCP-connect change is
  moot; no `TodoWrite` tool-event parsing; `RateLimitStore` consumes the `{subtype:'rate_limit'}`
  info event, not the `api_retry.error` 529 string that changed to `'overloaded'` in 0.3.150.
- Peer-dep move (0.3.143: `@anthropic-ai/sdk` + `@modelcontextprotocol/sdk` -> peerDependencies)
  is transparent: the SDK self-bundles them, esbuild resolves cleanly, `@modelcontextprotocol/sdk`
  is already a direct dep. `@anthropic-ai/sdk` is intentionally absent from node_modules.
- Validation: `npm run build` clean (bundle 2444 KB, within budget), `tsc --noEmit` 0 errors,
  worker `--version` boot exit 0, fork features present in the rebuilt bundle (port-walk
  EADDRINUSE, spawn-lock, CLAUDE_MEM_DATA_DIR). Runtime `query()` validation (observation
  generation) happens post-deploy.

**v13.6.1-fork.1 (2026-06-17) — upstream v13.6.1 merge.** Merged upstream `v13.6.1` onto the
prior `stable-v13.5.5` line (`v13.5.5-fork.3`) → new `stable-v13.6.1` branch. Conflict surface:
2 source (`worker-utils.ts`, `worker-spawner.ts`), root `package.json`, `scripts/sync-marketplace.cjs`,
6 manifests, 5 build-artifact `.cjs` (took upstream, rebuilt). KEEP-pidfile (Option A) re-derived:
fork's pidfile-authoritative spawn/discovery (`waitForPidfilePort` + `boundPort` + `clearPortCache`
+ `CLAUDE_MEM_WORKER_PORT` spawn env) adapted onto upstream's new `worker-spawn-gate` API; pidfile-first
`getWorkerPort` auto-merged intact; did NOT adopt upstream's settings.json `getWorkerPort` move.
`resolveBunRuntime` dropped → upstream `resolveWorkerRuntimePath` (strict superset). `spawn-lock.ts`
dropped (see table). Dep bumps from upstream: `better-auth`/`@better-auth/api-key` `^1.6.16`,
`dompurify ^3.4.9`, `posthog-node ^5.36.15`; kept fork's higher `bullmq ^5.76.9`. Validation:
`npm run build` clean (worker bundle ~2531 KB), `tsc --noEmit` 0 errors, `npm audit` 0 vulns,
`npm outdated` empty (all latest-in-range), KEEP string-literals confirmed in rebuilt bundles
(port-walk + phantom-listener + `spawn.lock` + `.oauth_tokens` + `reg query` in `worker-service.cjs`,
`tree-sitter.exe` in `mcp-server.cjs`). Runtime validation post-deploy.

**v13.10.2-fork.1 (2026-07-12) — upstream v13.10.2 merge.** Merged upstream `v13.10.2` onto
the prior `stable-v13.6.1` line (`v13.6.1-fork.3` + D4 commit) → new `stable-v13.10.2`
branch. Conflict surface: 5 source files, `package.json` + 6 manifests, 5 build-artifact
`.cjs` (took upstream, rebuilt; `server-beta-service.cjs` deleted upstream → `server-service.cjs`).
Notable upstream pickups (the reason this rebase was worthwhile — v13.6.1→v13.8.1 had been
assessed SKIP on 2026-06-28): observer prose-drop + quota-pause (`ad4bd6f7`, supersedes fork.3
Fix A), cache-first worker resolver closing ledger B3 (`c275b340`/`eeaadb4a`), centralized
Windows spawn shims (`83dd5925`), sqlite migration/settings-write hardening (`22e4325c`),
chroma uvx prewarm + shutdown hardening (`8702c8f3`), removal of client-side context truncation
(`29af0284`), 331-site error-handling sweep (`39dd77d9`), ponytail −10.4k-line cleanup +
worker-restart hardening (`edc5cf7d`), dependency health preflight (`c520c8f2`/`f7aa16d6`).
Upstream dependency reclassification adopted: runtime `dependencies` collapse to
better-auth (+api-key); the bundler-inlined set moves to devDependencies. Fork-side dep
freshness: in-range updates applied (`@clack/prompts` 1.7.0, `bullmq` 5.80.1, `esbuild` 0.28.1,
`ioredis` 5.11.1, `pg` 8.22.0, `react`/`react-dom` 19.2.7, `shell-quote` 1.10.0 — critical
newline-escape advisory GHSA-w7jw-789q-3m8p, `tree-sitter-cli` 0.26.10); `npm audit` clean bar
1 low in tsup's pinned nested esbuild (dev-server-only advisory, devDependency, not shipped;
out of in-range reach without `--force`). Majors deliberately NOT taken mid-rebase:
`@types/node` 26, `typescript` 7 (toolchain majors, separate maintenance release).
Telemetry: consent contract verified intact at v13.10.2 (`telemetry.json` `enabled === false`
→ off; only `DO_NOT_TRACK`/env rank above it) — the deployment's opt-out keeps every new
PostHog rollup/error-tracking path inert. Validation: `npm run build` clean, `tsc --noEmit`
0 errors, 7/7 hook commands parse under `sh -n`, KEEP string-literals confirmed in rebuilt
bundles (`walking to next candidate`, `phantom`, `spawn.lock`, `.oauth_tokens`, `reg query`
in `worker-service.cjs`; `tree-sitter.exe` in `mcp-server.cjs`), no `cmd.exe`+`uvx` pairing.

## Telemetry / privacy (corporate deployment)

Upstream v13.5.0+ ships a PostHog analytics system (`src/services/telemetry/`) and a
v13.4.1 email opt-in prompt during `npx claude-mem install`. Both default ON / on-prompt.

Opt-out is done WITHOUT a source patch (rebase-safe):

- Write `~/.claude-mem/telemetry.json` = `{ "enabled": false, "installId": "<uuid>",
  "decidedAt": "<iso>" }`. The consent resolver reads this for BOTH the worker PostHog
  transport and the CLI direct-POST transport. `installId` MUST be a string or the file
  is ignored and the default (ON) applies.
- Note: `~/.claude-mem/.env` is a strict 5-key credential whitelist
  (`ANTHROPIC_*`/`GEMINI_API_KEY`/`OPENROUTER_API_KEY`) — it will NOT carry
  `CLAUDE_MEM_TELEMETRY`. Use `telemetry.json`, or set `CLAUDE_MEM_TELEMETRY=0` /
  `DO_NOT_TRACK=1` in the actual shell environment that launches Claude Code.
- The email opt-in only fires on interactive `npx claude-mem install`; a marketplace
  pull never triggers it. Before running the installer, set `DO_NOT_TRACK=1` or
  `CLAUDE_MEM_ONLINE_OPTIN=false` in the shell.

## Rebase procedure (merge, not rebase)

`stable*` carries merge commits from prior upstream bring-ups, so a `git rebase` would
replay commits upstream already contains and explode the conflict surface. Always merge:

1. `git fetch upstream` (the `upstream` remote push URL is disabled to prevent
   accidental pushes — keep it that way).
2. New branch off the current canonical branch; `git config rerere.enabled true`.
3. `git merge --no-ff --no-commit <upstream-tag>`.
4. For `plugin/scripts/*.cjs` and `plugin/ui/viewer-bundle.js` conflicts: take upstream
   (`git checkout --theirs`), never hand-merge — they are rebuilt.
5. For `src/**`: keep the KEEP patches above, drop the DROPPED ones. Heavily-refactored
   files (worker-service, worker-utils, worker-spawner) merge cleanly more often than
   expected; resolve per the table.
6. `npm install --no-audit --no-fund` (required — esbuild bundles server-beta +
   posthog-node unconditionally; skipping it = "Could not resolve" errors).
7. `npm run build` (bundles, regenerates manifests + `plugin/package.json` + `bun.lock`,
   and runs a generator-canonical verify on the hook command strings). Bump the fork
   version in `package.json` and `.claude-plugin/marketplace.json` first.
8. Commit the merge, tag `v<upstream>-fork.N`, push branches + tag.

## Rebase gotchas

1. NEVER let a shell's working directory sit inside any claude-mem checkout while Claude Code
   hooks can fire. `src/shared/worker-utils.ts` resolves the worker script and plugin version
   from `process.cwd()` plus `plugin/scripts/worker-service.cjs` when the cwd is a claude-mem
   repo. A hook firing from inside a checkout treats that checkout as the installed plugin,
   detects a version mismatch, kills the live worker and spawns the checkout's worker. On
   2026-10-03 this swapped the live worker for pristine upstream v13.28.0 out of a test
   worktree and applied schema migrations 50 to 52 to the live database before anyone noticed.
   Use `git -C <path>` and subshells such as `( cd <path> && bun install )` so the outer cwd
   never moves.
2. Back up `<CLAUDE_MEM_DATA_DIR>/claude-mem.db` BEFORE any new-version worker can start, not
   merely before deploy. Use the SQLite backup API copy.

## Release-file checklist

All eight files carry the fork version literal and must read `<upstream>-fork.N`, here
`13.28.0-fork.2`. A raw merge with `--theirs` leaves the bare upstream version, so set it by hand:

| # | File |
|---|---|
| 1 | `package.json` |
| 2 | `plugin/package.json` |
| 3 | `.claude-plugin/plugin.json` |
| 4 | `plugin/.claude-plugin/plugin.json` |
| 5 | `.codex-plugin/plugin.json` |
| 6 | `plugin/.codex-plugin/plugin.json` |
| 7 | `.claude-plugin/marketplace.json` |
| 8 | `openclaw/openclaw.plugin.json` |

- In `.claude-plugin/marketplace.json` a separate `0.1.3` on a later line is another entry. Leave it.
- Excluded: `openclaw/package.json` and `.agents/plugins/marketplace.json`.
- Regenerated by `npm run build` and committed: `plugin/scripts/worker-service.cjs`,
  `mcp-server.cjs`, `server-service.cjs`, `transcript-watcher.cjs`, plus the tracked
  `plugin/scripts/context-generator.cjs` and `plugin/ui/viewer-bundle.js`.
- Tag annotated `v<upstream>-fork.N` at the merge commit. Create the rollback tag BEFORE merging.
- After the bump, grep the whole repo for the previous version to catch stragglers. The
  `tests/infrastructure/version-consistency.test.ts` bare-semver failure is an accepted
  fork-expected failure.

## Post-rebase verification (do not skip)

- Hook commands parse under the real shell: for each of the 7 hooks, run the command
  string through `/bin/sh -c` and confirm no `syntax error`. (This is how we know the
  Mac wrap stays unnecessary. If upstream ever reintroduces bash-only syntax, re-derive
  the wrap at the generator `src/build/hook-shell-template.ts`, NOT by hand-editing
  `hooks.json` — the build verify rejects hand-edited command strings.)
- `node -e "require.resolve('zod/v3')"` + `zod/v4` + `shell-quote` resolve in the
  installed cache dir (run `bun install --ignore-scripts` in the cache dir if not).
- Worker `/health` returns ok on its bound port (read `~/.claude-mem/worker.pid` `port`).
- Bundled `worker-service.cjs` contains the port-walk strings ("walk to next available
  port", "phantom listener") and no `cmd.exe`-wrapping of `uvx`.
- Telemetry: `telemetry.json` `enabled:false` present.

## Rollback

The pre-rebase build is preserved: tag `v13.3.1-fork.2`, branches `stable` /
`mac-sh-hook-wrapper-2026-05-28`, and rollback tag `rollback/2026-06-11-pre-v13.5.5-rebase`.
Revert the fork default branch to one of those in the GitHub UI and restart; no history
rewrite needed. A full file-level snapshot of the running build also exists off-repo.
