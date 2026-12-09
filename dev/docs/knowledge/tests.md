# Tests infrastructure

This page describes the current test runner and its guardrails, not product behavior. Read
[Contributing](../../../.github/CONTRIBUTING.md#L9-L50) first for repository-wide Node, check, and structure expectations.

Source baseline: `main` at `c882d71`; this worktree was at `07085fc`, so some linked lessons describe later changes.

## Entry points and discovery

Package scripts map `test`, `test:unit`, `test:e2e`, `test:coverage`, `test:serial`, and `check:tests`
to `dev/scripts/tests.js`; the other checks invoke `check-embedded-src.js` and `structure.js`
([package.json](../../../package.json#L24-L34)). CI runs full coverage, the test inventory, embedded
source, structure, and artifact checks on pushes to `main`, pull requests, and manual dispatch. Its matrix is
Ubuntu/Windows × Node 18.17.0/20/22/24, with a 30-minute job timeout
([CI](../../../.github/workflows/ci.yml#L3-L31)). Configuration is not evidence that a job passed.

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

`npm run check:artifacts` (`dev/scripts/artifacts.js`) checks `git ls-files` for command-table rows against the dispatcher, relative links and `#L` ranges, `npm run` names, drive and home paths, tree migration steps, the skill registry, and that the dispatcher's unknown-command message lists exactly the switch commands. Agent memory under `.agents/` is split rule by rule: task briefs (`.agents/**/tasks/*`, verbatim router messages) skip the prose rules (relative links, `#L` ranges, `npm run` names); charters and notes keep those rules; the drive and home path rule applies to every tracked file, briefs included. `npm test` runs the same functions on the real repository (`dev/test/unit/tooling/artifacts.test.js`); exceptions are in `dev/scripts/artifacts-allowlist.js`.

## Coverage and static checks

The declared minimum is Node >=18.17.0. Coverage always requests Node's experimental coverage;
only Node 22+ receives include patterns for `skills/**/*.js`, `dev/scripts/*.js`, and
`installer/lib/**/*.js`. Only an unscoped full run also applies 100% line and function thresholds
([package.json](../../../package.json#L44-L46), [tests.js](../../scripts/tests.js#L31-L37)). CI runs
coverage on each configured Node version, but Node 18/20 do not receive those include patterns or
thresholds. Branch coverage is reported separately; `installer/bin/` and embedded worker strings
are outside the documented coverage set ([CI](../../../.github/workflows/ci.yml#L20-L29),
[Contributing](../../../.github/CONTRIBUTING.md#L38-L44)).

`check:embedded` parses JavaScript stored in string arrays, which ordinary source parsing cannot
inspect. Both Git supervisor and Claude worker are required targets; missing, malformed, or
unsupported array content fails the check. This is syntax validation, not coverage instrumentation
([checker](../../scripts/check-embedded-src.js#L6-L27),
[embedded tests](../../test/unit/tooling/embedded.test.js#L10-L18)).

The top-level smoke test's syntax scan covers JavaScript in `skills/` and `dev/scripts/` only. Its
separate checks resolve static relative imports in skills and independently initialize engine
modules to detect import-cycle failures; do not read the syntax-scan scope as all-source parsing
([smoke.test.js](../../test/smoke.test.js#L27-L55)).

Query suffixes on ES-module imports create distinct module instances. Commit `d1977d3` records two
partial `sessions.js?name` imports creating a second, partly executed coverage instance (99.33%
lines / 99.79% functions overall; `sessions.js` 75.6%). Those regression tests now use plain URLs
because each test file already executes in a separate process; the suffix bought no isolation in
either regression. This is a specific coverage hazard, not a claim that every query-suffixed import
is wrong ([commit](https://github.com/PHPCraftdream/agent-tree/commit/d1977d3c0c3a64d4f7a7e7a9a8e166403d139ccf),
[session tests](../../test/unit/lifecycle/session-bookkeeping.test.js#L5-L13)). Avoid cache-busting
imports unless isolation is needed and coverage behavior is understood.

## Structure guard

`check:structure` walks the filesystem, not the Git index. It ignores `.git`, `node_modules`, and
`coverage` at every depth; checks each directory's immediate folders and code files against 7 (docs, configs, licenses, and other data files are not counted); and checks
`.js`, `.cjs`, `.mjs`, and `.ts` files against 500 physical lines. A final newline adds no line;
empty files count as zero. Symlinks produce an error and are not traversed
([structure.js](../../scripts/structure.js#L5-L40),
[structure tests](../../test/unit/tooling/structure.test.js#L15-L34)).

`.rush`, `worktrees`, `.claude`, `.agents`, and `docs` are excluded only as immediate children of
the repository root; same-named folders deeper down are inspected. These root-only exclusions keep
ignored local tool data from making filesystem scans fail on otherwise clean local trees, unlike
clean CI ([structure.js](../../scripts/structure.js#L6-L32),
[structure tests](../../test/unit/tooling/structure.test.js#L46-L56),
[b289c031](https://github.com/PHPCraftdream/agent-tree/commit/b289c0318190c56694fd5c77865eca3240e4db42),
[c532e427](https://github.com/PHPCraftdream/agent-tree/commit/c532e427f1c8158f96d6feb7496527e537caacb4)). Only folders and code files
are counted, so a root-level license or doc file needs no free slot
([Contributing](../../../.github/CONTRIBUTING.md#L46-L50)).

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

Windows-only guards are per case, not a blanket suite switch. Some assertions depend on Windows
mechanisms that a POSIX fixture cannot exercise. The Claude hijack case proves actual `cmd.exe`
cwd-before-PATH lookup of a planted `.cmd`, then proves the PATH-resolved executable wins
([claude-exe-hijack.test.js](../../test/unit/backend/claude/claude-exe-hijack.test.js#L29-L60)). A POSIX shell
or fake resolver cannot establish that Windows `cmd.exe` behavior.

Likewise, Git taskkill cases use native Windows binaries as fixtures: Robocopy as a deliberately
non-killing stand-in, and rundll32 as a no-op that exits successfully. Those prove the real Windows
failure/success ambiguity only when the actual binaries and taskkill path are present; a POSIX
substitute cannot prove that mechanism ([lib-git.kill-confirmation.test.js](../../test/process/kill-tree/lib-git.kill-confirmation.test.js#L175-L194),
[no-op case](../../test/process/kill-tree/lib-git.kill-confirmation.test.js#L307-L355)). Some cases
skip if their Windows fixture is unavailable.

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

### Lessons from the first CI run

- **CI deadlines must reflect supported workload:** `d053662` raised the job limit from 10 to 30 minutes after
  10-minute jobs were canceled; Linux/Node 24 took 583 seconds, and Windows took an operator-reported 14–17 minutes. Size the
  deadline from the slowest supported job, including process-test workload—not an idle/local sample
  ([commit](https://github.com/PHPCraftdream/agent-tree/commit/d053662aa0e45ed2e937f4c7aac203c90bc60b63),
  [workflow](../../../.github/workflows/ci.yml#L13-L21)).
- **Reported result, not source-derived status:** the operator's CI report says the run at
  `07085fc` was 7/8 green; only Windows/Node 18.17 failed because a holder pidfile existed before
  its PID was written. The next run's result is unknown. Commit `9c6b0f0` adds a content-waiting
  helper ([source](../../test/helpers/process-cleanup.js#L170-L180)).
- **Injected Windows resolver still uses host filesystem rules:** `platform: 'win32'` selects the
  PATHEXT branch, but `accessSync(..., X_OK)` still checks host permissions; Linux fixtures without
  executable mode fail, and mode `0o755` fixes this. Platform injection does not virtualize hostFS:
  provide executable fixtures and matching lowercase PATHEXT entries, since `.EXE` yielded
  `claude.EXE` and missed the lowercase fixture on Linux
  ([839e96f](https://github.com/PHPCraftdream/agent-tree/commit/839e96fe49aa752b55171a7a638b74a8181a148c),
  [executable-fixture fix](https://github.com/PHPCraftdream/agent-tree/commit/869dfb314e4b11bc2cd6f61b5b1c1c8f14485550),
  [resolver](../../../skills/agent-new/assets/backends/shared/resolve-exe.js#L17-L36),
  [test](../../test/unit/backend/claude/claude-units.test.js#L100-L116)).
- **CRLF patch anchors:** with `autocrlf`, an LF multiline anchor matched zero times in sandbox `orphan.js`.
  Normalize CRLF to LF before `patchOnce`
  ([07085fc](https://github.com/PHPCraftdream/agent-tree/commit/07085fccbc365643dd99f189e2454175298e8b7b),
  [test](../../test/process/kill-tree/runtime.git-orphan-double-fail.test.js#L64-L85)).
- **PID publication is not atomic with file creation:** `Number('')` is zero, so polling only for
  existence produced an ownerless pin-lock fixture and a `reclaimable` result instead of `unknown`.
  Wait for contents with `readPidFile`; remaining kill-tree pollers retry falsy `0`, and `trackPid` rejects
  zero, so an empty read is harmless as a signal target but can still hit the same publication race
  ([9c6b0f0](https://github.com/PHPCraftdream/agent-tree/commit/9c6b0f030929aee29801c42e87e207220e56cd3c),
  [helper](../../test/helpers/process-cleanup.js#L165-L181),
  [remaining readers](../../test/process/kill-tree/lib-git.kill-confirmation.test.js#L120-L125),
  [PID validation](../../test/helpers/process-cleanup.js#L165-L168),
  [also](../../test/process/kill-tree/runtime.p3-polish.test.js#L253-L261),
  [and](../../test/process/kill-tree/runtime.sysdir-resolution.test.js#L54-L61)).
- **Assertions must target real state:** Before `fc9e2a7`, the test checked `.agents/a/_meta/locks`, not the
  actual `.agents/_meta/a/locks/main.json`, making “released” assertions vacuous. Negative assertions
  need real expected paths and the preconditions that make them meaningful
  ([commit](https://github.com/PHPCraftdream/agent-tree/commit/fc9e2a71c1f601f014064706a18b493c848fe6ed),
  [corrected test](../../test/unit/backend/claude/claude-orphan-verdict.test.js#L73-L83)). `b209379` requires
  forgetting/consuming the PID after confirmed death and forbids any later signal, including in
  `finally`, to avoid signaling a reused PID
  ([commit](https://github.com/PHPCraftdream/agent-tree/commit/b209379b8dd607410a05b1c0d076b791c6a86c98),
  [watchdog test](../../test/unit/backend/claude/claude-watchdog.test.js#L301-L318)).
- **New discovery changes structure headroom:** [c882d71](https://github.com/PHPCraftdream/agent-tree/commit/c882d71c2fbc75cbf82d6f07d0e791e0164452c6)
  adds a budget-estimate regression test; `dev/test/unit/core/` now has seven immediate children,
  its structure limit. Restructure the existing subtree rather than adding an eighth sibling
  ([test](../../test/unit/core/budget-estimate.test.js#L1-L17),
  [guard](../../scripts/structure.js#L13-L24)).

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

## Historical limits and documented commands

`dev/docs/design/` contains recovered Russian historical notes. Its index warns that paths,
commands, and implementation details can be outdated; the old test plan is historical evidence,
not the current runner contract ([design README](../design/README.md#L1-L11),
[test plan](../design/test-plan-agent-tree.md#L1-L5)). Process-test recovery is incomplete, and
its README inventory is stale in places: current tests cover durable orphan-marker failure and a
retire/session-new race. The README's own recovered-test inventory also records unrecoverable and
partial cases, so this is an incomplete recovery inventory rather than an exhaustive gap list
([process README](../../test/process/README.md#L35-L44)). Do not infer that every listed gap is closed
([orphan test](../../test/process/kill-tree/runtime.git-orphan-double-fail.test.js#L58-L60),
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

This page's research did not execute tests, builds, linters, or CI. Configuration and commit
messages are source/history evidence, not new pass claims ([Contributing](../../../.github/CONTRIBUTING.md#L74-L77),
[CI](../../../.github/workflows/ci.yml#L12-L31)).

## Maintenance

When runner behavior, test paths, coverage flags, workflow matrix, cleanup, or timing budgets
change, update this page with source line links and commit rationale. Recheck scoped selection,
Windows skip granularity, and history-based statements; keep design notes labeled non-normative.
