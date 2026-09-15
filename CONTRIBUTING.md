# Contributing

This repository is a new starting point from surviving engine and skill files.
It has no installer CLI, former runtime suite or release workflow. Keep changes
consistent with what is actually present, and add regression tests for new
behavior before treating the engine as production-ready.

Node.js >= 18.17.0 is required. Runtime code and tests use Node builtins only.
There are no package dependencies, build step or lockfile.

```sh
npm test
npm run check:tests
npm run check:embedded
```

Register each new `test/*.test.js` file explicitly in `package.json`'s `test`
script. `check:tests` catches missing registrations. Fix any failing or flaky
test in the same change.

The engine source is `skills/agent-new/assets/`; the default backend is
`assets/backends/claude.js`. Its contract is documented in
`skills/agent-new/assets/backends/README.md`. The system-install snapshot under
`recovery/` is historical reference material, not code to edit in place.
