# Tests infrastructure

This page describes the current test runner and its guardrails, not product behavior. Read
[Contributing](../../../.github/CONTRIBUTING.md#L9-L50) first for repository-wide Node, check, and structure expectations.

Source baseline: `main` at `c882d71`; this worktree was at `07085fc`, so some linked lessons describe later changes.

## Entry points and discovery

Package scripts map `test`, `test:unit`, `test:e2e`, `test:coverage`, `test:serial`, and `check:tests`
to `dev/scripts/tests.js`; the other checks invoke `check-embedded-src.js` and `structure.js`
([package.json](../../../package.json#L24-L34)). CI runs full coverage, the test inventory, embedded
source, structure, and artifact checks on pushes to `main`, pull requests, and manual dispatch. Its matrix is
Ubuntu/Windows × Node 18.17.0/20/22/24, with a 30-minute job timeout; the Ubuntu/Node 24 job runs first and
the other seven start only after it passes, so a red change does not queue the whole matrix
([CI](../../../.github/workflows/ci.yml#L3-L53)). Configuration is not evidence that a job passed; the first runs on merged `main` were reported green on all eight jobs (run ids not recorded here).

There is no registration list: discovery recursively sorts files, rejects symlinks, and selects
paths ending exactly in `.test.js` ([files.js](../../scripts/files.js#L4-L14)). The default runner
selects all of `dev/test/`; `--unit` and `--e2e` select only their respective subtrees. Thus the
process tree and top-level `smoke.test.js` are omitted from either scoped run
([tests.js](../../scripts/tests.js#L6-L39), [smoke](../../test/smoke.test.js#L20-L56)).
`--list` prints the inventory without launching the runner. Unknown options, empty scope, and
combined `--unit` + `--e2e` are errors; so is `--serial` on Node older than 20.10 unless `--list` is
also given. `--serial` adds `--test-concurrency=1` (one file at a time) and combines with the scope
and coverage options. The runner launches the current Node executable with `--test`, discovered
files, inherited stdio/environment, and returns the child's exit code (or 1 for a null code)
([tests.js](../../scripts/tests.js#L22-L30), [launch](../../scripts/tests.js#L41-L49)).
`npm run promote` (`dev/scripts/promote.js`) is not a test; it moves the stable engine copy, and first runs the artifact check on the main checkout HEAD (the candidate), refusing with up to ten findings. Rollback skips that check on purpose. See
[Contributing](../../../.github/CONTRIBUTING.md#working-from-the-stable-engine-copy).

Unit tests live in `dev/test/unit/`, CLI workflows in `dev/test/e2e/`, real-engine child processes
in `dev/test/process/`. E2E and process fixtures use stub backends and temporary projects; testing
against a user's agent tree or a paid backend is forbidden ([Contributing](../../../.github/CONTRIBUTING.md#L29-L36),
[process README](../../test/process/README.md#L1-L16)).

`npm run check:artifacts` (`dev/scripts/artifacts.js`) checks `git ls-files` for command-table rows against the dispatcher, relative links and `#L` ranges, `npm run` names, drive and home paths, tree migration steps, the skill registry, and that the dispatcher's unknown-command message lists exactly the switch commands. Agent memory under `.agents/` is split rule by rule: task briefs (`.agents/**/tasks/*`, verbatim router messages) skip the prose rules (relative links, `#L` ranges, `npm run` names); charters and notes keep those rules; the drive and home path rule applies to every tracked file, briefs included. `npm test` runs the same functions on the real repository (`dev/test/unit/tooling/artifacts.test.js`); exceptions are in `dev/scripts/artifacts-allowlist.js`. It also verifies the vendored Ktav provenance manifest, file hashes, both upstream licenses and relative-only vendored imports, shipped hashes, upstream hashes verified by restoring the stripped trailing `//# sourceMappingURL=<basename>.map` line, and the absence of `sourceMappingURL` in shipped JS.

## Coverage and static checks

The declared minimum is Node >=18.17.0. Coverage always requests Node's experimental coverage;
only Node 22+ receives include patterns for `skills/**/*.js`, `dev/scripts/*.js`, and
`installer/lib/**/*.js`. Only an unscoped full run also applies 100% line and function thresholds
([package.json](../../../package.json#L44-L46), [tests.js](../../scripts/tests.js#L31-L37)). CI runs
coverage on each configured Node version, but Node 18/20 do not receive those include patterns or
thresholds. Branch coverage is reported separately; `installer/bin/` and embedded worker strings
are outside the documented coverage set ([CI](../../../.github/workflows/ci.yml#L25-L38),
[Contributing](../../../.github/CONTRIBUTING.md#L38-L44)). The coverage include set adds `--test-coverage-exclude=skills/agent-new/assets/ktav/vendor/ktav-0.9.0/**/*.js`, which removes only the vendored third-party subtree; the wrapper modules under `skills/agent-new/assets/ktav/*.js` stay under the 100% line/function gate. The upstream `.js.map` files are not shipped and only the trailing `//# sourceMappingURL=<basename>.map` line was stripped from each vendored JS (executable bytes unchanged), so Node 20's coverage reporter never follows that comment into maps whose `sourcesContent` is absent and whose `sources` point at unshipped TS; `check:artifacts` verifies shipped hashes, restored-upstream hashes and the absence of `sourceMappingURL`.

`check:embedded` parses JavaScript stored in string arrays, which ordinary source parsing cannot
inspect. Both Git supervisor and Claude worker are required targets; missing, malformed, or
unsupported array content fails the check. This is syntax validation, not coverage instrumentation
([checker](../../scripts/check-embedded-src.js#L6-L27),
[embedded tests](../../test/unit/tooling/embedded.test.js#L10-L18)).

The top-level smoke test's syntax scan covers JavaScript in `skills/` and `dev/scripts/` only. Its
separate checks resolve static relative imports in skills and independently initialize engine
modules to detect import-cycle failures; do not read the syntax-scan scope as all-source parsing
([smoke.test.js](../../test/smoke.test.js#L27-L55)).

Query-suffixed imports create a second module instance. Commit `d1977d3` records a partly executed
`sessions.js?name` copy (99.33% lines overall; `sessions.js` 75.6%); its regression tests use plain URLs
([commit](https://github.com/PHPCraftdream/agent-tree/commit/d1977d3c0c3a64d4f7a7e7a9a8e166403d139ccf),
[session tests](../../test/unit/lifecycle/session-bookkeeping.test.js#L5-L13)). See Host independence, item 7.

## Structure guard

`check:structure` walks the filesystem, not the Git index. It ignores `.git`, `node_modules`, and
`coverage` at every depth; checks each directory's immediate folders and code files against 7 (docs, configs, licenses, and other data files are not counted); and checks
`.js`, `.cjs`, `.mjs`, and `.ts` files against 500 physical lines. A final newline adds no line;
empty files count as zero. Symlinks produce an error and are not traversed
([structure.js](../../scripts/structure.js#L5-L40),
[structure tests](../../test/unit/tooling/structure.test.js#L15-L34)). Only `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/` is exempt from the own-code line and directory limits, while symlinks inside it are still reported.

`.rush`, `worktrees`, `.claude`, `.agents`, and `docs` are excluded only as immediate children of
the repository root; same-named folders deeper down are inspected. These root-only exclusions keep
ignored local tool data from making filesystem scans fail on otherwise clean local trees, unlike
clean CI ([structure.js](../../scripts/structure.js#L6-L32),
[structure tests](../../test/unit/tooling/structure.test.js#L46-L56),
[b289c031](https://github.com/PHPCraftdream/agent-tree/commit/b289c0318190c56694fd5c77865eca3240e4db42),
[c532e427](https://github.com/PHPCraftdream/agent-tree/commit/c532e427f1c8158f96d6feb7496527e537caacb4)). Only folders and code files
are counted, so a root-level license or doc file needs no free slot
([Contributing](../../../.github/CONTRIBUTING.md#L46-L50)).

## Area handoff contract and CI coverage

The focused safe-fixture regressions are `dev/test/e2e/memory/handoff.test.js` and `dev/test/e2e/memory/handoff.adapter.test.js`. The former covers canonical plans, sender/recipient and direct-child authorization, immutable IDs, selected path/hash/link constraints, symlink and drift refusals, delegated approval through safe stub backends (single birth, selected-only copies, one first task, retry idempotence), model-free private status, one-way receipts, owner-map finalization after acceptance, rejection without an owner map, and fail-closed refusal of an uncertain first task whose durable `task_intent` lacks its `task_sent` marker (including when the pending area request has already been consumed, so no birth or task can be replayed). The receipt timing regression asserts that an accepted receipt may persist inside `wakeImpl`, but finalization is refused while that synchronous paid call's result is still unknown; after successful return, approval durably records `task_sent` and automatically finalizes exactly once. The same safe fixture verifies early rejection produces no owner map, a thrown call after early receipt remains uncertain with no replay/map, and completed approval retry adds no markers or duplicate map. Since the task outcome is known only after the synchronous call returns, the fixture does not inject `task_sent` or claim finalization while the call remains unresolved. Temporary files written during a handoff attempt use unique attempt-owned names, so cleanup can never remove another attempt's sentinel files. The adapter file covers the command layer: `snapshotHandoffNote` digest/unsafe-path refusal, `cmdAreaHandoff` routing of status/accept/reject/finalize with usage errors, and `cmdDelegateAreaHandoff` — pending-request publication with no child created, refusal of a destination already reserved by another operation ID with no manifest published for the refused command, and exact same-ID retries staying idempotent. New lifecycle coverage must use safe stub backends and test through `delegate area --handoff`, `area approve --handoff`, child acceptance/rejection, owner-map finalization and fail-closed recovery; never invoke a paid service. It must cover retry and conflict boundaries, exact selected-only copy publication and original-note immutability. CI-only evidence remains the protected matrix (`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`, `npm run check:structure` with 500 lines / 7 entries, `npm run check:artifacts`). These commands were not run locally and no tests are claimed passed.

## Protection / focused checks

Focused tests protect tooling contracts; this maps assertions, not runs.

- [runner.test.js](../../test/unit/tooling/runner.test.js#L19-L32) protects discovery/scope and
  invalid-option behavior; [lines 34–64](../../test/unit/tooling/runner.test.js#L34-L64) protect
  Node-version coverage flags, exit-code propagation, and launch errors.
- [structure.test.js](../../test/unit/tooling/structure.test.js#L15-L44) protects file/directory
  limits, what counts toward them, and ignored metadata; [lines 46–84](../../test/unit/tooling/structure.test.js#L46-L84)
  cover root-only exclusions, deterministic discovery, symlinks, and command results.
- [embedded.test.js](../../test/unit/tooling/embedded.test.js#L10-L45) protects parsing failures,
  required production targets, and checking both embedded workers.
- [promote.test.js](../../test/unit/tooling/promote.test.js) uses a fake git/engine runner (no real repository): every `npm run promote` refusal, lock statuses, format gate before any move, the artifact gate (findings, ten-line cap, `--to` rule, no tag on refusal), rollback target and its live-lock refusal, and the rollback exemption from the artifact check.
- [cli.test.js](../../test/unit/tooling/cli.test.js#L9-L21) protects that development command
  entrypoints invoke their checked implementations and return expected output.
- [process-cleanup.test.js](../../test/process/accounting/process-cleanup.test.js#L37-L53) covers
  cleanup waiting for child `close`; [lines 55–108](../../test/process/accounting/process-cleanup.test.js#L55-L108)
  cover late registration and no signaling after exit. The other four tests cover repeated stop
  after close (one kill only), failed-spawn cleanup, simulated `ESRCH` without probing/signaling a
  reused PID, and consuming a live PID ref before one termination attempt
  ([lines 110–244](../../test/process/accounting/process-cleanup.test.js#L110-L244)).

## Process suite: policy, platform, and timing

Process tests launch the real engine in temporary sandboxes with a stub backend, real Git, and a
real filesystem. Groups cover kill trees, locks, accounting, cost, post-call behavior, and other
integration contracts. The suite is cross-platform—not all process tests are Windows-only; only
cases requiring native Windows mechanisms need Windows evidence
([process README](../../test/process/README.md#L1-L23)).

### Platform-specific proof

Windows-only guards are per case. Some proofs need native Windows mechanisms a POSIX fixture cannot provide:
the Claude hijack case proves real `cmd.exe` cwd-before-PATH lookup
([claude-exe-hijack.test.js](../../test/unit/backend/claude/claude-exe-hijack.test.js#L29-L60)), and the Git
taskkill cases use Robocopy and rundll32 as native fixtures ([lib-git.kill-confirmation.test.js](../../test/process/kill-tree/lib-git.kill-confirmation.test.js#L175-L194)).
Some cases skip when their Windows fixture is missing.

There is a specific sysdir caveat: its Git supervisor assertion skips off Windows, but the worker
case is not skipped ([runtime.sysdir-resolution.test.js](../../test/process/kill-tree/runtime.sysdir-resolution.test.js#L74-L90),
[Git supervisor case](../../test/process/kill-tree/runtime.sysdir-resolution.test.js#L154-L177)). The embedded worker
branches to `taskkill` on `win32`, but otherwise calls `process.kill(-pid, 'SIGKILL')`
([worker-src.js](../../../skills/agent-new/assets/backends/shared/worker-src.js#L81-L106)).
So a non-Windows run of that case exercises the portable harness, not Windows loader-derived
taskkill resolution; the actual Git/taskkill behavior still needs Windows evidence. This is a
source-level limitation, not a claim about observed CI results.

### Cleanup invariants

Cleanup is ownership-based: track only spawned `ChildProcess` handles, and take descendant PIDs
only from verified fixture pidfiles. Exit/close state prevents later signals; cleanup waits for
`close`; PID references are consumed before one terminating attempt; unknown liveness does not
authorize a kill. Windows descendant cleanup targets the tracked PID with taskkill, not an image
name; a confirmed-dead PID is forgotten/consumed and must never be signaled again, including in
`finally` ([process-cleanup.js](../../test/helpers/process-cleanup.js#L19-L48),
[L144-L162](../../test/helpers/process-cleanup.js#L144-L162),
[L213-L285](../../test/helpers/process-cleanup.js#L213-L285),
[readPidFile](../../test/helpers/process-cleanup.js#L165-L181),
[process README](../../test/process/README.md#L25-L31)). For holder fixtures, wait for numeric pidfile
contents, not mere file existence.

### Timing and known timing risk

Commit `675f9db` records runs under a 10% CPU cap taking 50–170 seconds and raised 15 targeted process
describe budgets to 900,000ms. This did not set every process test to 900,000ms: for example,
`process-cleanup.test.js` retains a 20,000ms describe timeout, and other tests use different values
([commit](https://github.com/PHPCraftdream/agent-tree/commit/675f9db18624f6e044577a0b608a9dffe34eba7d),
[cleanup timeout](../../test/process/accounting/process-cleanup.test.js#L37-L38)). The same change
raised cleanup confirmation from 5,000ms to 30,000ms and Windows taskkill's cap from 2,000ms to
15,000ms; healthy cleanup returns early ([helper](../../test/helpers/process-cleanup.js#L9-L11),
[helper](../../test/helpers/process-cleanup.js#L228-L259)). These are hang guards, not speed assertions:
they tolerate starvation/load rather than require a test to finish quickly
([commit](https://github.com/PHPCraftdream/agent-tree/commit/675f9db18624f6e044577a0b608a9dffe34eba7d)).
In particular, the 2,500ms worker-call timeout in `runtime.sysdir-resolution.test.js` remains
intentionally unchanged because it is the timeout kill that case exercises
([source](../../test/process/kill-tree/runtime.sysdir-resolution.test.js#L117-L120)).

The post-call birth/session-new cases hold a mutex for 45 seconds: the 30-second fail-closed
deadline plus a 15-second margin. Earlier 1.5-second and 4-second margins released the holder
before the real deadline under load, so the assertion could miss the intended retry. The extra
margin covers scheduling delay between the stub's end log and actual mutex acquisition
([postcall test](../../test/process/postcall/postcall-birth-session-compact.test.js#L125-L144),
[session-new](../../test/process/postcall/postcall-birth-session-compact.test.js#L191-L203)).
Compact's 91.5-second hold spans its sequential 30/60/90-second deadlines: two internal wake
bookkeeping deadlines, then the compact history-write deadline whose retry must land
([compact timeline](../../test/process/postcall/postcall-birth-session-compact.test.js#L248-L268)).
These fixed waits create the intended contention window; making them arbitrarily shorter can stop
the test from exercising the deadline/retry it asserts.

A separate timing-sensitive known risk is `wake-fresh-id.test.js`: it rewrites the passport after
150ms while a garbage lock is polled for about 220ms. If process startup is slow enough that the
snapshot occurs after the rewrite, broken old code can pass because the snapshot already contains
the new ID. The test uses a temporary sibling plus atomic rename to avoid unrelated torn writes
while racing the active engine ([setup](../../test/process/misc/wake-fresh-id.test.js#L9-L20),
[atomic write](../../test/process/misc/wake-fresh-id.test.js#L26-L36),
[rewrite](../../test/process/misc/wake-fresh-id.test.js#L77-L85)).

Commit `3fbdbea` records slow Git filters being killed before pidfile creation. Targeted timeout
windows rose from 3,000 to 20,000ms, and in `runtime.p3-polish` from 1,200 to 8,000ms with its
elapsed upper bound raised from 20,000 to 80,000ms. Assertions still require filter startup and
bounded/dead process behavior ([commit](https://github.com/PHPCraftdream/agent-tree/commit/3fbdbeaea469910a1e09fbb2805123f8f631fd0e),
[Git filter](../../test/process/kill-tree/lib-git.kill-confirmation.test.js#L196-L210),
[p3-polish](../../test/process/kill-tree/runtime.p3-polish.test.js#L241-L284)).

### Lessons from the first CI runs

- **CI deadlines:** `d053662` raised the job limit from 10 to 30 minutes after 10-minute jobs were canceled
  (Linux/Node 24: 583 seconds; Windows reported 14–17 minutes). Size deadlines from the slowest supported job,
  not an idle sample ([commit](https://github.com/PHPCraftdream/agent-tree/commit/d053662aa0e45ed2e937f4c7aac203c90bc60b63),
  [workflow](../../../.github/workflows/ci.yml#L16-L24)).
- **PID publication is not atomic with file creation:** an empty pidfile reads as `Number('')` = 0. Wait for
  contents with `readPidFile` ([process-cleanup.js](../../test/helpers/process-cleanup.js#L170-L181)), not for existence
  ([9c6b0f0](https://github.com/PHPCraftdream/agent-tree/commit/9c6b0f030929aee29801c42e87e207220e56cd3c)).
- **Assertions must target real state:** `fc9e2a7` fixed a “released” check that read `.agents/a/_meta/locks`
  instead of `.agents/_meta/a/locks/main.json`, so it passed vacuously. Negative assertions need real expected
  paths and the preconditions that make them meaningful
  ([commit](https://github.com/PHPCraftdream/agent-tree/commit/fc9e2a71c1f601f014064706a18b493c848fe6ed)).
- **New discovery changes structure headroom:** `c882d71` put `dev/test/unit/core/` at its seven-folder limit.
  Restructure the subtree instead of adding an eighth sibling ([guard](../../scripts/structure.js#L13-L24)).

A stale comment remains: the post-call file says “300000ms leaves real headroom,” but its describe
timeout is 900,000ms ([comment and value](../../test/process/postcall/postcall-birth-session-compact.test.js#L94-L102)).
Trust the executable timeout until the comment is corrected.

The process README recommends that process files never run in parallel and documents the
sequential `capc 10` wrapper ([README](../../test/process/README.md#L18-L23)). The default `npm test`
does not serialize files ([runner](../../scripts/tests.js#L6-L39)); `npm run test:serial` adds
`--test-concurrency=1` ([serial](../../scripts/tests.js#L22-L30)). Recorded `capc 10` runs (not
repeated here) confirm the parallel-files mechanism for exactly two files: `accounting/process-cleanup`
passes alone in 1.9 s but takes 22 s and fails in-suite; `kill-tree/runtime.p3-polish` passes alone in
80 s but takes 628 s and fails in-suite. Every other deadline-based failure is unknown until a serial
run says otherwise.

## Host independence

The first CI runs (Ubuntu and Windows, Node 18.17 to 24, 100% gate) needed five fix rounds, none in engine logic;
each failure was a test assuming its host. [Contributing](../../../.github/CONTRIBUTING.md) states the author rule.

1. **Time zone.** A UTC host gives `getTimezoneOffset() === 0`. `-0` and `0` differ under `Object.is`
   (`strictEqual`, `deepStrictEqual`); `assert.equal` coerces. Add `+ 0`
   ([git-turn-subject.test.js](../../test/process/kill-tree/git-turn-subject.test.js#L29)). Build local
   dates with the local constructor ([prompt-journal.test.js](../../test/unit/entry/prompt-journal.test.js#L12-L21)).
2. **Git identity.** A CI runner has no `user.name` or `user.email`; a test commit without them fails with
   "Author identity unknown" before hooks run. Pass `-c user.name=… -c user.email=…` on every test commit
   ([legacy-migrate.test.js](../../test/unit/core/git/legacy-migrate.test.js#L22),
   [shared-git.test.js](../../test/unit/core/git/shared-git.test.js#L23)). The engine passes its own identity
   ([git-runner.test.js](../../test/unit/core/git/git-runner.test.js#L31)).
3. **Line endings.** `actions/checkout` on Windows gives CRLF. `readTracked` in
   [artifacts.js](../../scripts/artifacts.js#L252) normalizes CRLF to LF; a test matching multi-line text from
   a checkout normalizes too ([settle-dedupe.test.js](../../test/process/accounting/settle-dedupe.test.js#L32)).
   Single-line anchors need no change.
4. **Platform branches.** Code guarded by `process.platform === 'win32'` runs on one host only, so the platform
   is a parameter: `inject.platform || process.platform` in
   [rush/call.js](../../../skills/agent-new/assets/backends/rush/call.js#L117) and
   [codex/call.js](../../../skills/agent-new/assets/backends/codex/call.js#L88). Tests pass `'win32'`
   explicitly ([claude-units.test.js](../../test/unit/backend/claude/claude-units.test.js#L74-L81)). Injection does
   not virtualize the filesystem: `accessSync(..., X_OK)` checks the host, so fixtures need mode `0o755` and
   lowercase PATHEXT entries ([resolve-exe.js](../../../skills/agent-new/assets/backends/shared/resolve-exe.js#L17)).
   `samePath` in `repository.js` takes `platform` likewise ([test](../../test/unit/core/git/repository-commit-paths.test.js)).
5. **Process reaping.** On Linux a killed process answers signal 0 until its parent or init reaps it. After a
   tree kill, `waitUntil` (in `dev/test/helpers/process-cleanup.js`, 10 s cap, 100 ms steps) polls before the
   grandchild is asserted gone ([codex-backend.test.js](../../test/process/codex/codex-backend.test.js#L217)).
   Pid files wait with `readPidFile`. One probe is not proof.
6. **Sandbox removal on Windows.** An exiting detached child can hold its sandbox; removal fails with EBUSY, EPERM
   or ENOTEMPTY. `removeSandbox` ([backend-harness.js](../../test/helpers/backend-harness.js#L57)) retries for 30 s;
   process-test directories use it. Wait for the child pid first, as [detach-runs.test.js](../../test/process/misc/detach-runs.test.js) does.
7. **One instance per module.** The gate measures only code run in the test process from the repository path;
   sandbox copies and child processes add no coverage. A module imported with a `?query` suffix and again plainly
   is two instances; the merged row can hide the partial one while the total counts both. Import each module
   with one URL; thin facade re-exports are harmless. `node --test --test-reporter=lcov` shows per-instance `SF:`
   records. Entry-point guards are tested in [entry.test.js](../../test/unit/tooling/entry.test.js) for this reason.
8. **Local runs.** Parallel files miss process deadlines under a CPU cap: use `capc 10 npm run test:serial`
   (Node 20.10 or later). The full local gate is `node dev/scripts/tests.js --coverage --serial` (about 22 minutes
   under `wnice -c 10`). CI does not use serial mode.

When a test passes locally and fails on CI, check in this order: identity (does each commit pass `-c user.name`
and `-c user.email`?); zone (any `getTimezoneOffset()` or local `Date` arithmetic without a fixed clock or
`+ 0`?); line endings (multi-line text from a checkout, compared without CRLF normalization?); platform (is the
other branch reached through the injected `platform`, and does a `process.platform` skip explain the host gap?);
timing (a bounded poll, not one probe, and no assumption of parallel files?); cleanup (does removal wait for every
child pid?); coverage (is the module imported under two URLs? compare `SF:` records); Node (20.10 for `--serial`,
22 for thresholds).

## Historical limits and documented commands

`dev/docs/design/` holds recovered Russian historical notes; they are not the runner contract
([design README](../design/README.md#L1-L11)). The process README inventory is incomplete and partly stale, so
do not infer that a listed gap is closed ([process README](../../test/process/README.md#L35-L44),
[retire race](../../test/process/locks/runtime.retire-race.test.js#L62-L105)).

Documented verification commands (not run for this page) are `npm test`, `npm run test:unit`,
`npm run test:e2e`, `npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`, and
`npm run check:structure`, `npm run check:artifacts` ([Contributing](../../../.github/CONTRIBUTING.md#L12-L22)). For slow/load-sensitive
work, run one process file at a time; process files can take about 200 seconds, and compact
includes roughly 100 seconds of timeout/retry work ([process README](../../test/process/README.md#L18-L23)).
The commands below are documentation only; do not run them as part of editing this page:

```sh
npm run test:coverage
node --test dev/test/process/postcall/postcall-birth-session-compact.test.js
node --test dev/test/process/kill-tree/lib-git.kill-confirmation.test.js
node --test dev/test/process/kill-tree/runtime.p3-polish.test.js
# Windows CPU-capped alternatives, one file at a time:
capc 10 node --test dev/test/process/postcall/postcall-birth-session-compact.test.js
capc 10 npm run test:serial
```

No tests, builds, linters or CI were run for this page; configuration and commit messages are evidence, not
pass claims ([Contributing](../../../.github/CONTRIBUTING.md#L74-L77),
[CI](../../../.github/workflows/ci.yml#L12-L53)).

## Maintenance

When runner behavior, test paths, coverage flags, workflow matrix, cleanup, or timing budgets
change, update this page with source line links and commit rationale. Recheck scoped selection,
Windows skip granularity, and history-based statements; keep design notes labeled non-normative.
