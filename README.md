# Agent Tree

This is a new repository built from the surviving Claude Code skills and engine
sources. Its history and former npm installer were not recovered. The project is
private and is not configured for publication.

The engine entry point is `skills/agent-new/assets/agent-tree.js`. Its modules
live in `assets/lib/`; the default backend is `assets/backends/claude.js`.
`skills/agent/SKILL.md` and `skills/agent-new/SKILL.md` are the Claude Code skill
instructions. A byte-for-byte snapshot of the system installation is kept in
`dev/archive/system-install.zip`. That installation contains an older monolithic
engine, so the snapshot is a reference, not the current engine source.

## Development

Requires Node.js >= 18.17.0. There are no package dependencies.

```sh
npm test
npm run test:unit
npm run test:e2e
npm run check:tests
npm run check:embedded
npm run check:structure
npm run test:coverage
```

Tests are discovered recursively under `dev/test/`. Unit tests cover command
handlers, state, budgets, journals, locks, process outcomes and lifecycle
transitions. E2E tests invoke the real engine in temporary projects with a stub
backend. They do not call the real Claude CLI or incur API charges.

On Node.js 22+, the complete `test:coverage` run requires 100% line and function
coverage for engine code and development scripts. Branch coverage is reported
separately. Older supported Node versions still run tests and report coverage.

Each code file is limited to 500 physical lines and each source directory to
7 immediate entries. `check:structure` enforces both limits; Git metadata,
dependencies, generated coverage files and the root-level `.rush/`,
`worktrees/`, `.claude/` and `.agents/` folders (local tool data, ignored by
Git) are excluded. See
[development notes](dev/docs/CONTRIBUTING.md) for the module layout and checks.

The former installer CLI and release history are absent; this repository does
not publish or install skills.
