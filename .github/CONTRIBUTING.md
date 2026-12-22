# Contributing

Thanks for helping improve Agent Tree, a persistent sub-agent engine with its
Claude Code skills and the `subagent-tree` installer. Preserve the current
module boundaries, add regression tests for behavior changes, and treat
`dev/docs/design/` and `dev/archive/` as history, not as the current
implementation. Open an issue before a large change.

Node.js >= 18.17.0 is required. Runtime code and tests use Node builtins only;
keep runtime and tests dependency-free and do not add lockfiles or depend on a
user project's `node_modules`. The only third-party code is the vendored
`@ktav-lang/ktav/pure` 0.9.0 subset (runtime JS with only the trailing upstream
`//# sourceMappingURL=` comment stripped, plus licenses; upstream `.js.map` files
are not shipped) inside `skills/agent-new/assets/ktav/vendor/`; never edit it by
hand — update it with its provenance manifest and let CI verify the hashes.

## Checks

```sh
npm test
npm run test:unit
npm run test:e2e
npm run test:coverage
npm run check:tests
npm run check:embedded
npm run check:structure
npm run check:artifacts
```

`check:artifacts` (also run by `npm test`) checks tracked files for drift: command
table vs dispatcher, dead links, npm references, machine-specific paths, tree
format and skill registry. Exceptions are listed in `dev/scripts/artifacts-allowlist.js`.
`check:artifacts` also verifies the vendored Ktav provenance manifest, shipped
file hashes, upstream hashes reproduced by restoring the stripped trailer line,
both upstream license files, that every vendored import stays inside the
vendored subtree and that shipped JS contains no `sourceMappingURL` reference.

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
100% line and function coverage across `skills/**/*.js` (except the vendored Ktav
subtree `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/**/*.js`), `dev/scripts/*.js`, and
`installer/lib/**/*.js`; the vendored third-party runtime is checked by
`check:artifacts` instead of own-code thresholds, and its `sourceMappingURL`
trailer comments must stay stripped (maps not shipped) so coverage tooling never
remaps into missing TS. It does not measure `installer/bin/` or embedded worker
strings. Branch coverage is reported separately. CI is configured for Ubuntu and
Windows on Node 18.17, 20, 22, and 24; the Actions tab shows the current
results of that matrix.

Keep JavaScript and TypeScript files within 500 physical lines and each
directory within seven folders and code files; docs, configs, and licenses do not
count toward that limit. Run `npm run check:structure` before handing off
changes. The checker excludes generated directories and the ignored local
tool-data directories at the repository root. It also exempts the vendored Ktav subtree
`skills/agent-new/assets/ktav/vendor/ktav-0.9.0/` from those own-code limits
while still reporting symlinks inside it.

## Source layout

- `skills/agent/SKILL.md`, `skills/agent-memory/SKILL.md` and
  `skills/agent-new/SKILL.md` are Claude Code instructions, at most 8 KB each
  (`check:artifacts`); details go to `references/`. `agent` operates existing
  nodes, `agent-memory` saves and recovers project memory, `agent-new` creates a
  node. All use the shared engine at `skills/agent-new/assets/agent-tree.js`.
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
- `skills/agent-new/assets/ktav/` and its `vendor/ktav-0.9.0/` subset: the shared
  Ktav layer and the third-party runtime it wraps (see
  [third-party notices](../THIRD-PARTY-NOTICES.md) and
  [knowledge/ktav.md](../dev/docs/knowledge/ktav.md)).
- `installer/bin/` is the `subagent-tree` CLI entry point. `installer/lib/`
  contains CLI, scope, bundled source, sentinel/ownership, filesystem, and
  install/inspect/doctor logic.
- `dev/scripts/` contains test discovery and repository checks; tests live under
  `dev/test/`. The design notes in `dev/docs/design/` are historical references.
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

CI runs the checks across Ubuntu/Windows and Node 18.17/20/22/24; the Actions
tab shows the current results and is the record for those jobs, not this file.
Nothing here asserts that all backends or every item in the
[backend due-diligence checklist](../skills/agent-new/assets/backends/README.md)
has been empirically verified.

## Pull requests

- Open an issue first for a large or behavior-changing proposal.
- Add or update tests for the change; fix any failing or flaky test in the same
  change, and find the mechanism rather than raising a timeout blindly.
- Keep tests host-independent: no reliance on a global git identity (pass `-c user.name` and `-c user.email` to every test commit), on the local time zone, or on CRLF line endings (normalize before comparing multi-line text); reach platform branches through an injected `platform` parameter; import each module with one URL. See [host independence](../dev/docs/knowledge/tests.md#host-independence).
- Run `npm test` and `npm run check:structure`; run `npm run test:coverage` on
  Node 22 or later. Process tests that kill process trees are Windows-specific.
- On a CPU-capped machine, parallel test files can make deadline-based process tests
  miss their deadlines (confirmed for two files; see `dev/docs/knowledge/tests.md`).
  Run the suite one file at a time with `capc 10 npm run test:serial` (Node 20.10 or later).
- Update the matching page in `dev/docs/knowledge/` when you change an invariant,
  a platform behavior, a timing, or a gate.
- Do not add dependencies, lockfiles, machine-specific paths, or secrets.
- Do not bump versions or publish; releases are the maintainer's decision.
- Contributions are dual licensed under MIT OR Apache-2.0, as stated in the README.
- Branch names start with `feature/`, `bugfix/` or `dev/`; no other prefix is used.
- Commit messages follow `type(scope): summary` (for example `fix(budget): ...`).
- Report suspected vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## Working from the stable engine copy

The project's own agent tree runs from a frozen copy of the engine: the worktree
`worktrees/engine-stable` on branch `dev/engine-stable`. Commits on `main` or in feature
worktrees reach that copy only when it is promoted:

```sh
npm run promote                        # dry run: runs the checks, prints the plan, changes nothing
npm run promote -- --apply             # fast-forward dev/engine-stable, verify, tag stable/YYYY-MM-DD-HH-MM-SS
npm run promote -- --apply --migrate   # also run migrate when the new engine reports one is needed
npm run promote -- --rollback --apply  # move dev/engine-stable back to the previous stable/* tag
```

`--to <commit>` promotes a commit other than `main`. Promotion refuses a dirty stable worktree or
main checkout, a target that is not a fast-forward, live locks (read from the current stable engine
with `locks list --json`), and a tree newer than the engine. Before anything moves, promotion runs
`dev/scripts/artifacts.js` (the candidate's own copy) on the candidate; any finding refuses the
promotion (dry run too) and prints the first ten findings with the count. The check runs in the main
checkout, so the candidate must be that checkout's HEAD: a target that is not HEAD is refused, which
includes `main` while the main checkout sits on another branch. `--rollback` skips the artifact check, so a rollback stays
possible while the tree is red. `--rollback` applies the same live-lock
refusal, and the same format check against the earlier engine. The tree's data stays in `.agents/`.

Branch prefixes: `feature/` for new behavior, `bugfix/` for fixes, `dev/` for a layer's maintenance
branch (for example `dev/engine-stable`, the stable engine copy).

## Developing with the agent tree

Maintainers who develop this project with its own agent tree follow the working
rules in section 8 of the [integration guide](../skills/agent/references/integration.md):
one worktree and branch per task, a written brief per task, nodes that write only
in their worktree, a serial suite run under a CPU cap, and a status note after each
merge.
