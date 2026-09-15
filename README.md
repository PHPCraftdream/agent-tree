# Agent Tree

This is a new repository built from the surviving Claude Code skills and engine
sources. Its history and former npm installer were not recovered. The project is
private and is not configured for publication.

The engine entry point is `skills/agent-new/assets/agent-tree.js`. Its modules
live in `assets/lib/`; the default backend is `assets/backends/claude.js`.
`skills/agent/SKILL.md` and `skills/agent-new/SKILL.md` are the Claude Code skill
instructions. A byte-for-byte snapshot of the system installation is kept in
`recovery/system-install/skills/`. That installation contains an older monolithic
engine, so the snapshot is a reference, not the current engine source.

## Development

Requires Node.js >= 18.17.0. There are no package dependencies.

```sh
npm test
npm run check:tests
npm run check:embedded
```

The current tests are a baseline integrity check, not the former runtime test
suite. Do not treat a green run as proof that agent births, sessions, budgets or
process supervision work end-to-end. The former installer CLI, its tests and
release history are absent; this repository does not publish or install skills.
