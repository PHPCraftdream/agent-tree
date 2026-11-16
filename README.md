# Agent Tree

[![CI](https://github.com/PHPCraftdream/agent-tree/actions/workflows/ci.yml/badge.svg)](https://github.com/PHPCraftdream/agent-tree/actions/workflows/ci.yml)

Agent Tree provides a persistent sub-agent engine, the Claude Code `/agent` and
`/agent-new` skills, and the `subagent-tree` skill installer. The skills are
instructions for Claude Code; the installer copies them into a Claude Code skills
directory. The engine source is in `skills/agent-new/assets/` and is shared by
both skills. The [`/agent` skill](skills/agent/SKILL.md) operates existing nodes;
`/agent-new` creates them. Read the [`agent` skill](skills/agent/SKILL.md) and
[`agent-new` skill](skills/agent-new/SKILL.md) for their workflows.

## Status

Early (0.x) and developed in the open. The code was rebuilt from earlier sources;
that history is in the [changelog](dev/docs/CHANGELOG.md) and the notes under
`dev/docs/design/`, and `dev/archive/system-install.zip` is an older monolithic
installation kept as reference, not current source. The package is marked
`private` and is not published to npm; there is no release workflow yet.

## What it looks like

Once the skills are installed, you work through them from Claude Code. Each agent
is a node in `.agents/` inside your project, with its own charter, notes, and
cost and depth limits, and it keeps its Claude session between calls:

```text
/agent-new backend --role "owns backend architecture"
/agent-new backend/db --role "owns schema and migrations"
/agent send backend/db --task schema
/agent tree
/agent cost
```

Creating an agent and sending it work call a real model and can cost money; the
[`agent` skill](skills/agent/SKILL.md) lists every command.

## Requirements and backend calls

Node.js >= 18.17.0 is required. Runtime code uses Node builtins only; there are
no package dependencies. Engine operations that call the default Claude backend
also require Git and the real Claude Code CLI (`claude`) on `PATH`. Those calls
can incur charges. Inspection and other engine commands that do not invoke a
backend do not make backend calls.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT), at your option (SPDX: `MIT OR Apache-2.0`).

Unless you explicitly state otherwise, any contribution intentionally submitted
for inclusion in this project, as defined in the Apache-2.0 license, shall be
dual licensed as above, without any additional terms or conditions.

## Installer

From a source checkout, these examples target a disposable directory outside the
repository. They are examples only; no installer command is run as part of this
documentation:

```sh
node installer/bin/subagent-tree.js install --cwd ../agent-tree-sandbox
node installer/bin/subagent-tree.js list --cwd ../agent-tree-sandbox --json
node installer/bin/subagent-tree.js doctor --cwd ../agent-tree-sandbox
node installer/bin/subagent-tree.js uninstall --cwd ../agent-tree-sandbox
```

The installer CLI is separate from the engine CLI. `--cwd PATH` selects
`PATH/.claude/skills/` and implies local scope; it may create `.claude/` there.
`--local` is stricter and refuses unless the selected directory already has a
`.claude/` directory. Without a scope flag, the installer defaults to the global
`~/.claude/skills/` directory. `--global` conflicts with `--local` and `--cwd`;
`--global` and `--local` cannot be combined.

Ownership is marked by a sentinel in each skill's `SKILL.md`. A foreign skill is
skipped, never overwritten. For a skill marked as owned, bundled files are
atomically overwritten; extra user files are preserved. `doctor` exits `0` when
healthy, `1` when expected files are missing, or `2` when a foreign manifest
blocks installation; foreign status takes precedence. It checks the ownership
marker and file presence, not file content integrity or whether a real backend
works.

## Development

```sh
npm test
npm run test:unit
npm run test:e2e
npm run test:coverage
npm run check:tests
npm run check:embedded
npm run check:structure
```

The runner recursively discovers `*.test.js` under `dev/test/`; tests need no
separate registration. Unit tests exercise modules and injected failures. E2E
and process tests use temporary projects and stub backends, not the real Claude
CLI, so they do not incur backend charges; the process tests start the real
engine as child processes and are slower (see `dev/test/process/README.md`).
`check:tests` lists the discovered files.

On Node.js 22 and later, the complete coverage run enforces 100% line and function
coverage for JavaScript under `skills/`, `dev/scripts/`, and `installer/lib/`.
Embedded worker code stored inside strings and the `installer/bin/` entry point
are not measured; branch coverage is reported separately. Older supported Node
versions run coverage without that full-run threshold.

CI runs on Ubuntu and Windows with Node 18.17, 20, 22, and 24 (see the badge and
the Actions tab). Windows is necessary for the Windows-specific process-tree,
executable-hijack, and orphan handling tests; some tests are platform-specific.

`check:structure` enforces limits on code: at most 500 physical lines per
JavaScript/TypeScript file and seven folders and code files per directory. Docs,
configs, licenses, and other data files do not count toward the entry limit.
Generated files and local root `.rush/`, `worktrees/`, `.claude/`, `.agents/`, and
`docs/` data are excluded.

## Source layout

- `skills/agent/SKILL.md` and `skills/agent-new/SKILL.md`: Claude Code instructions.
- `skills/agent-new/assets/agent-tree.js`: shared engine entry point.
- `skills/agent-new/assets/commands/`: command dispatch.
- `skills/agent-new/assets/lib/`: state, coordination, lifecycle, views, and work.
- `skills/agent-new/assets/backends/`: backend contract and Claude implementation,
  including its worker modules.
- `installer/bin/` and `installer/lib/`: installer entry point and scope, source,
  sentinel, filesystem, installation, and CLI modules.
- `dev/test/` and `dev/scripts/`: tests and repository checks.
- `dev/docs/`: changelog, historical design notes, and `knowledge/`,
  per-area pages (coordination, backend, tests) to read before changing that area.
- `.github/`: CI, contribution and security guidance, code of conduct, and issue
  and pull request templates.

See [contributing](.github/CONTRIBUTING.md), [security](.github/SECURITY.md),
[code of conduct](.github/CODE_OF_CONDUCT.md), and [changelog](dev/docs/CHANGELOG.md).
