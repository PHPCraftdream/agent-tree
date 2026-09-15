# Contributing

This repository is a new starting point from surviving engine and skill files.
It has no installer CLI or release workflow. Add regression tests for new
behavior and keep changes consistent with the current module boundaries.

Node.js >= 18.17.0 is required. Runtime code and tests use Node builtins only.
There are no package dependencies, build step or lockfile.

```sh
npm test
npm run test:unit
npm run test:e2e
npm run test:coverage
npm run check:tests
npm run check:embedded
```

Tests under `dev/test/` are discovered recursively. Use `*.test.js` names;
`check:tests` lists everything the runner discovers. Fix failing or flaky tests
in the same change. Keep each code file at most 500 lines and each directory at
most 7 entries. Run `npm run check:structure` before handing off a change.

The engine source is `skills/agent-new/assets/`; the default backend is
`assets/backends/claude.js`. Its contract is documented in
`skills/agent-new/assets/backends/README.md`. The system-install snapshot under
`dev/archive/system-install.zip` is historical reference material.

## Module layout

- `commands/`: CLI validation, dispatch and task-send routing.
- `lib/foundation/`: state, backend dispatch and Git operations.
- `lib/coordination/`: locks, journal and metadata persistence.
- `lib/lifecycle/`: birth, waking, session transitions and retirement.
- `lib/views/`: command handlers and lock display.
- `lib/work/`: task briefs and preamble substitution.

Facades keep each domain's exports in one place. Implementation modules share
the same singleton state; avoid cycles in modules that perform initialization
or use top-level await. Tests verify independent module initialization.

Put unit tests in `dev/test/unit/` and CLI workflows in `dev/test/e2e/`.
Production subprocesses and filesystem failures are injected in unit tests.
E2E backends are local stubs in temporary copies of the engine. Configure
`--agents-root` before importing modules that capture command-line state, and
clean up temporary files in test teardown. Never run tests against a user's
agent tree or invoke a paid backend.
