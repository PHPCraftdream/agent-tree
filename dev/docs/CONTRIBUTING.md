# Contributing

Thanks for helping improve Agent Tree. The repository reconstructs a persistent
sub-agent engine, its Claude Code skills, and the `subagent-tree` installer from
surviving source and recovered history. Preserve the current module boundaries,
add regression tests for behavior changes, and do not treat historical material
as the current implementation.

Node.js >= 18.17.0 is required. Runtime code and tests use Node builtins only;
keep runtime and tests dependency-free and do not add lockfiles.

## Checks

```sh
npm test
npm run test:unit
npm run test:e2e
npm run test:coverage
npm run check:tests
npm run check:embedded
npm run check:structure
```

Tests are discovered recursively under `dev/test/` by the `*.test.js` suffix;
there is no separate registration list. Put unit tests in `dev/test/unit/`,
CLI workflows in `dev/test/e2e/`, and tests that run the real engine as child
processes (tree kill, locks, accounting) in `dev/test/process/`; see its
README. `check:tests` lists the files the runner finds. E2E and process tests use
local stub backends and temporary projects. Fixtures signal only processes they
started, through `dev/test/helpers/process-cleanup.js`. Never run tests against a
user's agent tree or invoke a paid backend.

`check:embedded` parses JavaScript embedded in strings; that source is not
included in coverage. On Node 22 and later, the full `test:coverage` run enforces
100% line and function coverage across `skills/**/*.js`, `dev/scripts/*.js`, and
`installer/lib/**/*.js`. It does not measure `installer/bin/` or embedded worker
strings. Branch coverage is reported separately. CI is configured for Ubuntu and
Windows on Node 18.17, 20, 22, and 24; configuration is not evidence that every
matrix job has completed successfully.

Keep JavaScript and TypeScript files within 500 physical lines and directories
within seven immediate entries. The root is at its seven-entry limit, so place
new material in an appropriate existing subtree. Run `npm run check:structure`
before handing off changes. The checker excludes generated directories and the
ignored local tool-data directories at the repository root.

## Source layout

- `skills/agent/SKILL.md` and `skills/agent-new/SKILL.md` are Claude Code
  instructions. The `agent` skill operates existing nodes; `agent-new` creates
  one. Both use the shared engine at `skills/agent-new/assets/agent-tree.js`.
- `skills/agent-new/assets/commands/` contains command dispatch.
- `skills/agent-new/assets/lib/` contains `foundation/` (state, backend calls,
  and Git), `coordination/` (locks, journals, metadata), `lifecycle/` (birth,
  wake, and sessions), `views/` (display), and `work/` (tasks). Domain facades
  keep exports centralized; avoid initialization cycles and preserve shared
  singleton state.
- `skills/agent-new/assets/backends/` contains backend implementations. The
  default Claude backend has submodules for options, argument quoting, executable
  resolution, worker supervision, and calls. Its contract is in
  `skills/agent-new/assets/backends/README.md`.
- `installer/bin/` is the `subagent-tree` CLI entry point. `installer/lib/`
  contains CLI, scope, bundled source, sentinel/ownership, filesystem, and
  install/inspect/doctor logic.
- `dev/scripts/` contains test discovery and repository checks; tests live under
  `dev/test/`. `dev/archive/system-install.zip` and the design notes in
  `dev/docs/design/` are historical references.
- `dev/docs/knowledge/` has one page per area (coordination, backend, tests):
  invariants, traps, decisions, and how to check a change. Read the page before
  changing that area and update it with the change; its README lists the rules.

## Verification record

The following are records in project history, not new checks performed for a
documentation update:

- Commit `a2c6666` records a Windows/Node 24 full-suite run under a 10% CPU cap:
  298 tests, 296 passed, 2 POSIX-only skipped, 0 failed, and 100% line and
  function coverage. Embedded worker strings were not measured by coverage.
- Commit `f237ed9` records 73 installer tests passing on Windows/Node 24.
- Commit `a2c6666` restored the protected Claude backend recovered from session
  transcripts, split into modules under `skills/agent-new/assets/backends/`.
- Commit `c0ee772` records installer checks in a scratch project, including
  `doctor` detecting a removed installed `assets/package.json`, then reinstall
  repairing it, followed by launching the installed engine and using the real
  Claude CLI to create and message a node. That recorded check incurred a small
  charge and did not install into `~/.claude/`.
- Commit `a2c6666` also reports selected real-Claude checks from its implementing
  agent: session continuity after changing cwd, restricted paths, a reported
  cost, `launchFailed`, and `orphanPossible: false` after a forced kill. These
  are the commit's agent-reported checks, not an independent rerun or complete
  backend certification.

CI is configured to run the checks across Ubuntu/Windows and Node 18.17/20/22/24.
Other OS/Node 18/20/22 verification was delegated to CI; its logs were not
inspected here. This contribution does not assert that all backends or every
item in the [backend due-diligence checklist](../../skills/agent-new/assets/backends/README.md)
has been empirically verified. No tests or backend checks were run for this
documentation update.
