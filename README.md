# Agent Tree

[![CI](https://github.com/PHPCraftdream/agent-tree/actions/workflows/ci.yml/badge.svg)](https://github.com/PHPCraftdream/agent-tree/actions/workflows/ci.yml)

Agent Tree is an engine for trees of persistent sub-agents. Each node keeps its
memory (charter, notes, task briefs, prompt journal) in `.agents/` inside your
project, runs on a harness of your choice, and can delegate work to the nodes
below it. The engine offers tools and records; it does not limit the harness.

It ships as Claude Code skills (`/agent`, `/agent-memory`, `/agent-new`), as a shared command-line
entry point (`skills/agent-new/assets/agent-tree.js`) that any harness can call,
and as the `subagent-tree` installer for the skills.

**For harness authors and tree operators:** read the
[integration guide](skills/agent/references/integration.md). It covers the model,
the CLI contract, who may do what, delegation, long calls, backends and
operations.

## Status

Early (0.x) and developed in the open. The package is marked `private` and is
not published to npm; there is no release workflow yet. History is in the
[changelog](dev/docs/CHANGELOG.md) and the notes under `dev/docs/design/`.

What is in place:

- Nodes with memory in `.agents/<address>/`, committed to the project's own git
  (the engine commits only each node's folder). Charter, notes and explicitly saved
  task briefs/reports remain tracked. Prompt copies default to private local storage;
  `tracked` is an explicit owner opt-in. Legacy tracked prompt history remains readable.
  Service data under `.agents/_meta/` stays local and is ignored by the project's `.gitignore`.
- Named sessions per node, each with its own backend.
- Limits on depth, fanout and budget, and a cost journal that records unknown costs.
- Delegation: `delegate task` with provenance, `send --detach` and `runs wait|result`
  for long calls, and `delegate area` so an agent can ask for a new node below itself.
- Prompt journal: raw copies are stored locally under ignored `.agents/_meta/` by default;
  `tracked` is an explicit owner opt-in. Saved task briefs/reports remain tracked by contract.
- Tree policy (`agent_engine`, `agent_push`, `initiative`), set per tree and per node. `initiative` is advisory: a prompt sentence no tool enforces.
- Read-only `subtree`, and `--json` documents (schema 1) for the main commands.
- Tree format versions with `migrate`, and a frozen engine copy promoted with `npm run promote`.

Limits, stated as the evidence shows them:

- **Claude Code** (default): the reference backend. Covered by unit, process and
  stub-backend tests; the real CLI was exercised in a few recorded checks, not on
  every change. Which model actually ran a call is not reported (unknown).
- **rush**: probed live on rush 0.3.0-alpha.1 (Windows). It enforces no restriction
  of its own: an agent's file and shell tools reach paths above its cell.
- **Codex**: resume and fork were observed live on codex-cli 0.163.0 in an earlier
  round. Its workspace-write sandbox is not verified: on Windows, shell and
  file-change calls did not complete, so containment and `git push` blocking are
  unknown.
- The agent guard rails (reach rules, owner-only commands, the Bash denies on
  Claude) stop accidents. They are not a security boundary.
- Budgets are enforced only from the cost a backend reports. Codex reports tokens
  but no price, so under a budget cap it permits one such call and then refuses.

## What it looks like

Once the skills are installed, you work through them from Claude Code:

```text
/agent-new backend --role "owns backend architecture"
/agent-new backend/db --role "owns schema and migrations"
/agent send backend/db --task schema
/agent tree
/agent cost
```

Each command is also a plain CLI call from any harness:

```sh
node "<ENGINE>" new backend --role "owns backend architecture" --cwd "<PROJECT>"
node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"   # brief body on stdin
node "<ENGINE>" subtree backend --json --cwd "<PROJECT>"
```

Creating an agent and sending it work call a real model and can cost money.
Inspection commands do not call a backend.

## Backends

A node chooses its backend per session (`--backend <name>` on `new` or
`session new`). Each backend is a file in `skills/agent-new/assets/backends/`.

| Backend | Command it runs | Permission model | Evidence |
| --- | --- | --- | --- |
| `claude` (default) | `claude -p` | `path-scoped`: `_meta` denied, Bash allowed | tests, plus recorded real-CLI checks |
| `rush` | `rush run --json` | `none` | live probes, rush 0.3.0-alpha.1 |
| `codex` | `codex exec --json` | `sandbox` (workspace-write) | live resume and fork, codex-cli 0.163.0; sandbox not verified |

Writing another adapter is one file; see
[backends/README.md](skills/agent-new/assets/backends/README.md).

## Requirements and backend calls

Node.js >= 18.17.0 is required. Runtime code uses Node builtins only and declares
no npm package dependencies. Ktav parsing and writing use the vendored
`@ktav-lang/ktav/pure` 0.9.0 subset under
`skills/agent-new/assets/ktav/vendor/ktav-0.9.0/` (MIT OR Apache-2.0), with only
the trailing upstream `//# sourceMappingURL=` comment stripped (upstream
`.js.map` files are not shipped): pure JavaScript globals only, with no native
binary, WASM, FFI or network at runtime;
see [third-party notices](THIRD-PARTY-NOTICES.md). Engine operations that call a
backend also need Git and that backend's CLI (`claude`, `rush` or `codex`) on
`PATH`. Those calls can incur charges. Inspection and other engine commands
that do not invoke a backend do not make backend calls.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT), at your option (SPDX: `MIT OR Apache-2.0`).

Third-party components are recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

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
npm run test:serial
npm run check:tests
npm run check:embedded
npm run check:structure
npm run check:artifacts
```

The runner recursively discovers `*.test.js` under `dev/test/`; tests need no
separate registration. Unit tests exercise modules and injected failures. E2E
and process tests use temporary projects and stub backends, not the real Claude
CLI, so they do not incur backend charges; the process tests start the real
engine as child processes and are slower (see `dev/test/process/README.md`).
`check:tests` lists the discovered files. On a CPU-capped machine, run
`npm run test:serial` one file at a time.

On Node.js 22 and later, the complete coverage run enforces 100% line and function
coverage for JavaScript under `skills/`, `dev/scripts/`, and `installer/lib/`.
Embedded worker code stored inside strings and the `installer/bin/` entry point
are not measured; branch coverage is reported separately. Older supported Node
versions run coverage without that full-run threshold.

The vendored Ktav subtree is excluded from the own-code coverage and structure
limits; `npm run check:artifacts` verifies its provenance, shipped and
restored-upstream file hashes, licenses, relative-only imports and that no
`sourceMappingURL` reference is shipped instead.

CI runs on Ubuntu and Windows with Node 18.17, 20, 22, and 24 (see the badge and
the Actions tab). Windows is necessary for the Windows-specific process-tree,
executable-hijack, and orphan handling tests; some tests are platform-specific.

`check:structure` enforces limits on code: at most 500 physical lines per
JavaScript/TypeScript file and seven folders and code files per directory. Docs,
configs, licenses, and other data files do not count toward the entry limit.
Generated files and local root `.rush/`, `worktrees/`, `.claude/`, `.agents/`, and
`docs/` data are excluded.

Contributors who develop this project with its own agent tree: see
[CONTRIBUTING](.github/CONTRIBUTING.md) and the section "Developing this project
with its own tree" in the [integration guide](skills/agent/references/integration.md).

## Source layout

- `skills/agent/SKILL.md`, `skills/agent-memory/SKILL.md` and `skills/agent-new/SKILL.md`: Claude Code instructions, at most 8 KB each; details are in `references/`.
- `skills/agent/references/`: the command reference, the integration guide and reference notes (JSON output, recovery, cost, sessions, partial results).
- `skills/agent-new/assets/agent-tree.js`: shared engine entry point.
- `skills/agent-new/assets/commands/`: command dispatch.
- `skills/agent-new/assets/lib/`: state, coordination, lifecycle, views, and work.
- `skills/agent-new/assets/backends/`: backend contract, the Claude, rush and codex adapters, and their worker modules.
- `skills/agent-new/assets/ktav/`: shared Ktav parse/serialize/schema-validation
  and comment-preserving edit layer, with the vendored pure runtime (upstream
  source-map trailer comments stripped, maps not shipped).
- `installer/bin/` and `installer/lib/`: installer entry point and scope, source,
  sentinel, filesystem, installation, and CLI modules.
- `dev/test/` and `dev/scripts/`: tests and repository checks.
- `dev/docs/`: changelog, historical design notes, and `knowledge/`,
  per-area pages (coordination, backend, tests) to read before changing that area.
- `.github/`: CI, contribution and security guidance, code of conduct, and issue
  and pull request templates.

See [contributing](.github/CONTRIBUTING.md), [security](.github/SECURITY.md),
[code of conduct](.github/CODE_OF_CONDUCT.md), and [changelog](dev/docs/CHANGELOG.md).
