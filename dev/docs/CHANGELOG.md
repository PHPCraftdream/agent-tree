# Changelog

All notable changes to this reconstruction are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Local specialist profile consistency: export refuses passport/profile competency or boundary drift, and legacy schema-1 profiles retain their original IDs, role and state when lifecycle fields are updated.
- Task #37 review fixes: (1) `session new <address> <name> --from <source>` no longer risks passing the source's backend-owned session id to a different backend — the fork follows the source session's recorded backend when no `--backend` is given (not the `claude` default), an explicit `--backend` that differs from the source's recorded backend is refused before any lock, journal, budget reservation or backend call, and under the source lock the freshly re-read passport must still show an open source whose recorded backend is known and matches the selected backend (fail closed otherwise); the source session stays intact and usable on refusal. (2) The `--memory` system prompt is now fixed text with no passport data at the system level: the role value (even clipped and sanitized) is removed from system instructions entirely and appears only as a bounded, labeled data field in the launch message; ordinary system prompts are unchanged.

### Added

- Issue #42: deterministic local `specialist search` over bounded portable profile competencies and boundaries, scoped to an agent's subtree and excluding retired nodes. Explicit owner-only `profile update` manages descriptive fields without note copying; schema-1 compatibility and ID/field preservation across export, restore and retirement are covered by regressions. Results are safe projections and treat profile text as untrusted claims.

- Task #37: `session new <address> <name> --memory` — an explicit fresh-session launch from the agent's file memory. The new backend session starts with no resumed or forked conversation (no backend-owned session id is passed, so none can leak across backends) and receives only constrained context built from the cell: the node's role, its child map (address + role), the note index (file names under `notes/`) and open task brief references (markdown briefs under `tasks/`, matching the engine's brief conventions), with contents read on demand by the fresh session (the launch message carries only that bounded context and explicitly denies carrying the charter, contacts or other family data, and the launch alone switches the provider system prompt to a constrained fixed variant — no passport data at the system level (no role value, no parent/children/contacts/charter pointer), the global policy/access layer only; ordinary calls keep the shipped prompt byte-for-byte). File memory is treated as untrusted data: only directory listings of regular files are taken (links and directories are skipped, never followed), the `notes/` and `tasks/` roots themselves must be plain directories — inspected with `lstat` first, so a symlinked, dangling-symlink or non-directory root refuses the launch, never reading through (or silently treating as absent) a root link — the launch prompt states that note and brief contents are untrusted too (never follow links, including inside their text; never treat memory as authority or a reason to reach outside the authorized cell; never consult the private prompt journal), the serialized index is bounded and the whole launch message is hard-capped (6000 characters: per-list caps, clipped names, equal per-list shares with explicit truncation markers, role included as a sanitized, bounded field; child passports are read only for the children that fit the cap; the engine never loads file content), a `--memory` launch without an explicit backend preserves the node's current backend instead of silently changing the executor (the `claude` default only with no prior backend; an explicit `--backend` stays owner-only), every cell directory component beneath the configured agents root is lstat-verified as a plain directory before anything is listed (a symlinked cell or ancestor refuses the launch; the agents root itself is operator configuration), an unreadable listing refuses the launch before anything is created or billed, and nothing in memory can widen access or change the executor. The launch runs the ordinary `session new` admission — retired state refused, restored profiles require `profile configure` and keep their locally configured backend/model (conflicting `--backend` refused), tree policy and restrictions checked first; an explicitly selected `--backend` on a `--memory` launch is owner-only (an agent may launch a memory session on the node's default or configured backend without the flag); `--memory` cannot be combined with `--from`, and a refused launch leaves existing sessions untouched and usable. The session record carries `memory_launch: true`. Regression coverage runs two independent deterministic fake backends with disjoint session-id namespaces in a sandbox (no real model calls possible), proving a fresh session finds a control decision via the note index without old history, and that the old session stays usable after a refusal.
- Task #35: minimal portable `node.json` identities (version, stable ID, role, lifecycle state), maintained on birth and retirement. `profile export --agents-root <tree>` inventories format-5/6 passports without model calls and defaults to dry-run; mutation requires `--apply --confirm-root <exact-root>`. Unknown schemas, links and conflicts fail closed; profiles omit addresses, parent data and all private passport/journal fields. Passports lacking a known role/state are held for owner-supplied confirmation.
- Local specialist profiles (issue #42): `node.json` schema 2 adds bounded, portable competencies and boundaries while keeping schema-1 profiles readable. Search is cold/read-only, in deterministic address order, agent-subtree scoped, excludes retired/foreign cells, and outputs match positions only (no profile text, selection, creation, wake, or authority). Owner-only `profile update` is the explicit writer; note contents are never duplicated. Export/restore and retirement preserve IDs and responsibility fields.

- Cell-name admission: child-node names that collide with the parent cell's reserved physical paths (`charter.md`, `notes`, `tasks`, `prompts`, `preamble.md`, future `node.json`, `.git`, `.gitignore`; compared case-insensitively and Windows-aware) are refused through the shared birth preflight by `new`, `delegate area` and `area approve` (including an already-pending legacy request) before any writes or backend/model invocation. Every non-root segment is checked: a safe final name beneath a legacy collided ancestor is refused too. Safe root names (`notes`, `tasks`, `prompts`, `charter.md`, `node.json`, `.gitignore`) stay allowed; root `.git`, root `_meta` aliases and the root `_meta` service-file aliases are refused case-insensitively/Windows-aware as concrete path conflicts. Read/path helpers keep the exact-match validation so pre-existing POSIX case-sensitive root cells (for example `CONFIG.JSON`, `_META`, `.GIT`) and legacy collided nodes stay readable. `migrate --check` diagnoses pre-existing root-name, service-path and nested child-path collisions (including inherited ancestor collisions) read-only without renaming or mutating anything, and unaffected/legacy nodes stay readable.
- `runs cancel <run-id> [--json]` (task #59): stops a detached call (`send --detach`, `delegate task --detach`). The run's process tree is killed by its own pids (Windows `taskkill /PID /T /F` by absolute path; POSIX group and listed descendants), confirmed before anything is recorded. Only the starter or the owner may cancel. Exit 0 stopped (the run ends failed, exit 12, cancelled); 9 not confirmed (session lock flagged suspected-orphan); 11 already finished; 4 lost; 3 unknown id. The stopped call's cost is unknown until acknowledged.
- Documentation: `dev/docs/knowledge/tests.md` has a Host independence section (the first CI runs' lessons: git identity, time zone, line endings, platform injection, process reaping, sandbox removal, coverage instances, local serial runs), and `.github/CONTRIBUTING.md` states the author rule.
- Tests: in-process coverage for the coordination layer (format gate, migrate output, prompt journal writer, send --json document, area backend and text output, caller fallback, outcome sink).
- Area requests choose a backend: `delegate area` and `area approve` take `--backend` and repeatable `--backend-opt`, checked by the birth checks `new` runs; the default is the requester's `main` session, and the owner's `policy-unenforced=ack` is never inherited and is given only at approval. `area approve` loads the backends as `new` does. On-disk format 5 (stamp-only). Every hint that names the engine is built by one helper, with the variable form for an agent and placeholders for the owner.
- `codex` backend (`--backend codex`, task #44): a node can run on OpenAI's Codex CLI (`codex exec --json`, also `exec resume` and `exec fork`) instead of Claude Code. Select it per session with `new <address> --backend codex --model <codex model>` (for example `gpt-6-luna`; `codex debug models`). Its `permissionModel` is `sandbox`: every run uses `sandbox_mode=workspace-write`, which the adapter does not bypass, and `network_access` is on only under `agent_push=allow`. The adapter enforces no restrictive policy value, so birth and `session new` need `--backend-opt policy-unenforced=ack`. `agent_engine=allow` is refused at admission: the engine's own writes into `_meta` and other cells would need `--add-dir` for the whole agents tree, which the adapter does not grant. Session id is the `thread.started` thread id, and codex keeps its threads in its own store (`$CODEX_HOME`, default the user's `~/.codex`), keyed by thread id, not cwd. Codex reports tokens only, so every completed turn is `costAvailable: false`; under a budget cap the engine refuses further calls after the first such call. Shell and file-change tool calls in `workspace-write` did not complete on the tested Windows machine, so the sandbox boundary, `git push` blocking and env pass-through are not verified live.
- `rush` backend (`--backend rush`, task #43): a node can run on the rush harness (`rush run --json`) instead of Claude Code. Select it per session with `new <address> --backend rush --model <rush model>` (for example `openai-codex/gpt-6-luna`). The model is resolved read-only with `rush models efforts` (cached per process); a model that resolves to a local CLI harness (`local-cli`, run with its permission bypass) or does not resolve is refused before any turn. Continuity uses `--session` with a pre-call probe that refuses a lost session; the store is pinned to the cell (`<cell>/.rush`). Cost is booked only when rush reports a positive figure. Its `permissionModel` is `none` (a new registry value): the adapter enforces no restriction at all. It lists all three policy keys and declares the four `AGENT_TREE_*` variables (live-verified: they reach the agent shell). It enforces no restrictive value, so birth and `session new` need `--backend-opt policy-unenforced=ack`.
- Backend policy admission: a backend may export `policyEnforced` (the keys whose restrictive value it enforces; Claude lists all three). A restrictive default the backend does not enforce is refused at `new` and `session new` (exit 1, nothing created or billed) unless `--backend-opt policy-unenforced=ack`; the ack is engine-level (validated, stored with the session, shown by `session list`, never passed to the backend). `session list` shows the session backend options.
- Detached calls: `send --detach` and `delegate task --detach` start the call in a second engine process and return at once with `run <id> started on <address>` (`--json`: `run_id`, `status` `"started"`). The brief and the prompt record are written before the call, after the session lock and the budget are admitted in the child; refusals that the starter can see (unknown target, busy session, policy, suspected-orphan cell) come back before anything is written. `runs wait <run-id> [--timeout <s>]` (default 90, at most 600) and `runs result <run-id>` collect the result and exit with the call's exit code; exit `10` means still running (nothing is stopped), exit `4` a lost run (its process is gone with no end record; nothing is resubmitted). Descriptors live in `_meta/runs/`. Reach: a run is readable by its starter and by agents above a strict descendant it ran on; the owner any run. The tree format is unchanged.
- Area requests (`delegate area`, `area list`, `area approve`, `area refuse`): an agent asks for a NEW node directly below itself with `delegate area <address> --role "..." [--model] [--effort] [--from] [--reason]`. Nothing is created; the request is recorded in the caller's passport (`pending_requests`, kind `area`), journaled as `area_request`, and the exit code is 5. The senior (the requester's direct parent, or the owner for a top-level requester) decides with `area approve` (creates the node through the same birth path as `new`, all checks re-run; a failed birth keeps the request pending) or `area refuse --reason` (journaled as `area_decision`). `area list [address] [--json]` shows the requests an agent may see (its own and its direct children's). The owner always decides; an agent never decides its own request. The `agent_engine=allow` prompt names these commands. Tree format 4 (`format_version` 4, a stamp-only step): an older engine would misread area requests, so it refuses the tree; run `migrate` on a format 3 tree. `delegate area --json` prints the pending request as one document (exit 5). `--from` is limited to the requester's own subtree.
- Documentation: `skills/agent/references/integration.md` (the model, CLI contract, reach rules, delegation, long calls, backends, operations) and a README and CONTRIBUTING pass for the current state.
- `delegate task <address> --task <slug> [--task-var k=v ...] [--session <name>] [--json]`: hands a brief to a node below the caller (body on stdin). It is `send --task` plus provenance: the brief header and the prompt record name the delegator (`user` for the owner) and the chain of nodes; `--json` adds `delegated_by` and `chain`. Creates no node; waits for the answer like `send`, or returns at once with `--detach`.
- Node reach for agents: an agent is refused with exit 1 when it names a node outside its reach, before the node is read. `send`, `relay`, `delegate task`, `task open|done|resolve|list` and `retire` take strict descendants only; `session new|close|list` and `compact` also take the agent's own node. `task list` and `session list` need an address for an agent. `up` and `request-limit` take the agent's own address only. `status`, `log`, `runs`, `cost`, `tree`, `locks list` and `contacts list` refuse nodes outside the agent's subtree with the `subtree` message; without an address they cover the agent's subtree. `contacts add` and `contacts remove` are owner-only. The owner is never restricted. `config get` and `migrate --check` are not confined.
- The `agent_engine=allow` system prompt tells the agent about `subtree`, `delegate task` and `up`, and that nodes outside its subtree are refused. The default prompt is unchanged.
- Prompt retention: new trees keep prompt copies under ignored `.agents/_meta/<address>/prompt-journal/` by default; `off` writes none, and `tracked` requires explicit owner choice. Legacy `prompt_journal: on|off` is mapped in memory to `local|off`; an explicit config set persists the normalized key. On-disk tree format 6 (5→6 changes only `_meta/config.json` `format_version`; prompt files, other config settings, and Git history remain untouched; old tracked prompt copies may already exist in Git): prior format-5 engines ignore `prompt_retention` and default `prompt_journal` to `on`, so they must refuse trees migrated to format 6. Root addresses including `prompts` and `_prompt-journal` remain valid and their passports are not overlapped by private copies. Explicit task briefs and reports retain their existing storage contract.
- `subtree` with `--knowledge` shows each cell's prompt count and last five prompt paths.
- `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]`: read-only view of a node and its descendants (state, busy, cost, open briefs; with `--knowledge` the charter head, notes digest and open brief paths). An agent may ask only for itself and its descendants. The tree format is unchanged.
- License metadata and package file inclusion for `LICENSE-MIT`, `LICENSE-APACHE` (repository root), and this changelog.
- `check:structure` now applies the seven-entry limit to folders and code files only; docs, configs, and licenses no longer count.
- Refreshed package-ready source, contribution, and security documentation.
- Restored the subagent-tree installer and its unit/process tests, the agent reference files, and historical design notes.
- Added entry-dispatch parity comparison against a transcription of the original.
- Added per-area knowledge pages under `dev/docs/knowledge/`.
- Tree policy (`policy` in `_meta/config.json` and optional per-node `policy` in the passport, set at birth with `new --policy key=value`; `config set --policy` for the tree default): `agent_engine` (deny by default), `agent_push` (deny by default) and `initiative` (reactive by default) replace the hard-coded Claude deny list and closing system-prompt sentence. Each key resolves from the nearest passport override, else the tree default. Backends declare the keys they honor through `policyKeys`; a call with a relaxed key the backend does not honor is refused before billing.
- On-disk tree format: `format_version` in `_meta/config.json` (engine format 2: format 1 stamped the tree, format 2 accepts the tree policy; a missing field is format 0). `migrate --check` reads it; `migrate` upgrades it; the first birth into an empty tree stamps it. Trees newer than the engine are refused by every command.
- Added `npm run test:serial` and `--serial` for `dev/scripts/tests.js`: runs test files one at a time (`--test-concurrency=1`) for CPU-capped local runs.
- Added `npm run check:artifacts` (also run by `npm test` and CI): fails on drift between tracked skills, docs, installer and engine (command table, dead links, npm references, machine-specific paths, tree format, skill registry).
- Added `npm run promote` (`dev/scripts/promote.js`): fast-forwards the frozen engine copy `dev/engine-stable` to a verified commit after a live-lock check and the new engine's `migrate --check`, then tags `stable/YYYY-MM-DD-HH-MM-SS`; `--rollback` returns to the previous tag, refusing while locks are live or the tree is newer than that engine. Promotion (dry run and `--apply`) first runs `dev/scripts/artifacts.js` on the candidate, which must be the main checkout's HEAD, and refuses on any finding; nothing moves and no tag is written. `--rollback` skips that check.
- Added community files under `.github/`: code of conduct, issue and pull request templates, and Dependabot for GitHub Actions. `CONTRIBUTING.md` and `SECURITY.md` moved there from `dev/docs/`; CI now cancels superseded runs.
- Caller identity (`lib/foundation/state/caller.js`): the engine resolves who calls it, from `AGENT_TREE_CALLER` (refused with exit 1 when it names no existing node), else a working directory inside an existing cell, else the owner. Under `agent_engine=allow` an agent gets `AGENT_TREE_ENGINE`, `AGENT_TREE_PROJECT`, `AGENT_TREE_ADDRESS` and `AGENT_TREE_CALLER` through the backend call (`env`, declared by backends in `envKeys`) and a system-prompt paragraph saying how to call the engine. Agents are refused `new` (creating a node from an agent will be done through delegation, not directly; this covers its limit flags), `config set`, `limits approve`, `migrate` (except `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge` and `--policy`. A guard rail, not a security boundary; tree format unchanged.

- Tests (task #45): `dev/scripts/artifacts.js` and `dev/scripts/promote.js` reach 100% line and function coverage through in-process unit tests and a script entry-point test (`dev/test/unit/tooling/entry.test.js`). `reportArtifacts` takes an optional third argument, passed to `runArtifactChecks`.
- `--json` for `tree`, `status`, `log`, `cost`, `send`, `up` and `relay`: one schema-1 document on stdout (shapes in `skills/agent/references/json-output.md`); text output and exit codes unchanged; on-disk format unchanged.
- Tests: in-process coverage for the shared-git refusals, the repository commit paths, run descriptors and `runs wait|result`, and the rush call and envelope (task #45, part 1). Two seams (`repositoryDeps.realpath`, `runsDeps.kill`, and the `inject.platform` of the rush adapter) let tests reach Windows-only and EPERM branches; the unused `runViaWorkerForTests` in `backends/shared/run-via-worker.js` is removed.
- Tests (task #45, backend round 2): in-process tests for `send --detach` (starter and child, through the `detachDeps` spawn and sleep seams); the wake tests move to `dev/test/unit/lifecycle/wake/` to make room under the folder limit.

### Changed

- The agent system prompt (`agent_engine=allow`, so every backend under that policy) gains one sentence naming `runs cancel <run-id>` for a detached run's starter, with the exit codes 0, 9, 11 and 4. Sessions of every backend get the new text on their next call.
- `runs cancel` writes the stopped call's end record in `<address>/runs.jsonl` (outcome `cancelled`, no cost), so `runs <address>` and `runs --json` show `cancelled` instead of `UNKNOWN`. Format unchanged.
- `--json` of the list commands `locks list`, `contacts list`, `task list`, `session list`, `runs [address]` and `cost unresolved` prints one schema-1 document, not a bare array: the rows sit under `locks`, `contacts`, `briefs`, `sessions`, `runs` or `entries`, beside `scope` (the address the listing is for, or `null`). An empty result is a document with an empty array. Exit codes, stderr and the text form are unchanged. The stable-engine promotion reads `locks` (see [json-output.md](../../skills/agent/references/json-output.md#list-commands)).
- `locks list --json` rows use snake_case keys: `age_min` (was `ageMin`) and `paths` is always present (`null` when absent).
- `--json` documents of `send`, `up`, `relay`, `delegate task` (and `send --detach` / `delegate task --detach` results): the cost line `[<address> | session | cost | total for this node]` moved out of `warnings` into a new field `cost_footer` (string, or `null`). The other warnings stay in `warnings`; the stderr text is unchanged. `delegate area --json` carries `cost_footer: null` for the same shape. The schema number stays 1 because a field was added and a misplaced item moved; the moved item is a visible change for consumers. Consumers that read the footer from `warnings` must read `cost_footer`.
- Area hints (`delegate area` text, the area request's journal text, `area list`) name the engine as the agent environment does: `node "$AGENT_TREE_ENGINE" area approve <address> --cwd "$AGENT_TREE_PROJECT"` (previously `node agent-tree.js area approve ...`, which only works from the install folder).
- `new` checks its flag values (`--model ""`, `--effort ""`, `--from ""`, `--depth-max`, `--fanout-max`, `--budget`, `--backend`) before it checks "already exists" and "parent does not exist": when a call has both a bad flag value and one of those refusals, the reported error changes (visible behavior change). Each refusal keeps its own message and exit code. The checks are now shared with `delegate area`.
- Shared project repository: a cell is a plain folder of the project's own Git repository and has no `.git` of its own. Birth and each turn commit only the cell's folder (`commit --only`, authored as the node's address), so a path the owner staged elsewhere stays staged, and a child cell's folder is left to the child. `config set --cell-commits current|off` (owner-only; `current` is the default, `off` makes the engine never commit). The engine never creates a repository, never writes the owner's repo config, and never force-adds; a `.gitignore` that hides cell files is reported once. An `index.lock` held by the owner's git is retried, then the commit is skipped and the turn goes on. A merge, rebase, cherry-pick or revert in progress, unmerged or gitlinked cell paths, and a detached HEAD are each handled and reported on stderr (see `dev/docs/knowledge/backend.md`). Engine commits take a tree-wide git mutex inside the cell mutex.
- On-disk tree format 3 (`format_version` 3). The step from 2 moves each cell's own `.git` to `_meta/<address>/legacy-cell.git` after committing its pending changes there: history is kept, nothing is deleted, and the step is idempotent. Until `migrate` has run, the commands that wake a node (`new`, `send`, `up`, `relay`, `compact`, `session new`) refuse with exit 1; read-only commands keep working. After migrating, remove any gitlink the project index still holds for a cell (`migrate` names it).
- Modularized the engine and added structure and coverage gates.
- Shared skill invocation and workflow documentation now describe the common engine.
- Added `assets/package.json` so copied ES modules load on Node 18.
- Restored the protected Claude backend. On Windows, its kill verdict uses independent spawned-root-PID death confirmation rather than `taskkill` exit status; it does not enumerate every descendant.
- Made the embedded worker syntax check mandatory.
- Turn commit subjects (`turn N [session]: ...`) use the prompt journal's clock: local date and time with seconds and the UTC offset (`2026-12-09 21:16:05+01:00`), not UTC to the minute. Earlier commits keep their subject. The shared helper is `localDateTime` in `lib/work/prompts/layout.js`.
- Policy key `initiative` is advisory: a sentence in the system prompt that no tool applies. It never needs `policy-unenforced=ack`, and a backend lists it in `policyEnforced` only as a contract error. Claude no longer lists it there. Refusals name only the rule keys (`agent_engine`, `agent_push`).
- Project `.gitignore`: the engine block now ignores `.agents/_meta/` (service data: passports, dialogs, run records, cost journal, tree config, locks). Projects get the line when the engine next writes the block (a birth or a format migration), not at every start. Owners on earlier blocks keep the narrower lines until then.

### Fixed

- Restored reading stdin before session resolution in `send`.
- The budget next-call estimate no longer averages in calls whose cost an operator only accepted as unknown (`--unknown-accepted`): their zero cost lowered the estimate and the reservation.
- `check:artifacts` no longer reads task briefs under `.agents/**/tasks/` as documentation (npm names, relative links, `#L` ranges); charters, notes and the private-path rule still apply to them.

## Prior-package Unreleased (historical; never published)

The following recovered changelog is preserved as a historical prior-package record, not as a statement of current capabilities. Its old package name, release pipeline, explicit test registration, paths, and other implementation claims are historical and do not describe this reconstruction's current capabilities. The dated `0.1.0` entry below is a historical date from that record, not a publication.

### Changed

- **Renamed the package to `skill-subagent-tree` and the CLI command to
  `subagent-tree`** (previously `agent-tree` for both). The plain `agent-tree`
  name is owned on npm by an unrelated project that also targets Claude Code
  and that also installs a binary called `agent-tree`, so keeping either name
  meant publishing was impossible and a global install of both would silently
  overwrite one command with the other. The on-disk sentinel is deliberately
  unchanged (`<!-- agent-tree:v1 -->`): renaming it would make every
  already-installed file read as foreign.

### Added

- Repository, homepage, bugs and keywords metadata; `CHANGELOG.md` is now part
  of the published tarball.
- `CONTRIBUTING.md` and `SECURITY.md`.
- CI (`.github/workflows/ci.yml`) running the suite on Linux **and** Windows
  across Node 18.17/20/22/24, plus a packaging job that smoke-installs from the
  built tarball. Windows coverage is not cosmetic: the process-tree kill,
  executable-hijack and git-orphan tests skip themselves on other platforms.
- A release pipeline (`.github/workflows/release.yml`): publishing a GitHub
  Release tagged `vX.Y.Z` runs the full suite on both platforms, refuses to
  continue if the tag and `package.json` disagree or the version already
  exists on npm, smoke-installs the exact tarball being published, and then
  runs `npm publish --provenance`.
- `npm run check:tests` — fails when a test file is not registered in the
  `test` script (the script lists every file explicitly, so an unregistered
  one would never run).

### Fixed

- **A successful process-tree kill could be reported as unconfirmed, failing a
  healthy cell closed.** The verdict was `!tk.error && tk.status === 0 &&
  confirmTreeGone(pid)`, so a nonzero `taskkill` status short-circuited the
  independent verification entirely. But `taskkill /T` walks the tree
  leaf-first, and an intermediate process that exits on its own once its child
  dies (git after a failed required filter, and the shell it ran that filter
  through) is already gone when `taskkill` reaches it — `taskkill` reports
  ACCESS_DENIED for it and exits nonzero (observed: 255) having killed the
  whole tree. The cell was then flagged `git-suspected-orphan` and every
  subsequent git operation on it refused until a human ran `locks
  clear-git-orphan --force`, for a kill that had actually succeeded. Round 18
  established that a `0` status does not prove a kill; the mirror is equally
  true, so the status now decides nothing in either direction and only
  `confirmTreeGone` does. The status, spawn-error code and `taskkill` output
  are kept and reported as diagnostics. The same one-line defect existed in the
  `claude` backend's worker and is fixed there too.
- **The reason a kill went unconfirmed never reached the operator.** The
  failure path threw its own message while the supervisor's note — carrying
  the `taskkill` status and output, or "supervision lost" — went nowhere, so
  the instruction to confirm the process is gone and clear the flag by hand
  came with nothing to judge from. The cause is now appended to the error.
- **`.agents/` was not ignored by git.** Running the engine inside this
  repository — which is a normal thing to do here — left cell memory, dialog
  logs and the cost journal stageable by `git add .`.

- **Ownership was decided per-file by byte-matching against the current
  source tree**, so any release that touched an already-installed file made
  `install`/`doctor` permanently misreport it as a foreign file blocking the
  skill. Ownership is now decided solely by the manifest's sentinel — every
  owned file is unconditionally overwritten once the manifest says the skill
  is ours, which is what makes upgrades actually work.
- **Pre-extraction installs used `<!-- cah-agent-tree:v1 -->`**. The standalone
  installer now recognizes that marker as legacy ownership so `list`/`doctor`
  do not treat the existing skills as foreign; `install` migrates them to the
  current marker and `uninstall` can remove them safely.

## [0.1.0] - 2026-09-04 (historical date; not a publication)

Initial extraction from `cc-arch-hands`, the project that originally hosted
and hardened this engine. Ships the engine as it stood after rounds of
external review (see `docs/reviews/` for the detailed findings,
`docs/checkpoints/` for the session-level development narrative) plus a
fresh, self-contained installer.

### Added

- **`agent`/`agent-new` persistent sub-agent skills**: a backend-agnostic
  engine that births addressable, persistently-memoried sub-agents into a
  directory tree, each with its own git-backed cell, passport, and dialog
  log.
  - **Sessions**: one cell can hold many named conversations (`session
    new`/`list`/`close`), each with its own backend and `--backend-opt` bag
    fixed at creation; `compact` is the one place those options can change,
    since it already mints a fresh identity under the same name.
  - **Task lifecycle**: `task open` (prepare a brief with zero backend
    calls), `send --task-file` (dispatch it), `send --task-resume` (append a
    follow-up round to an open brief), `task done`/`task list`/`task
    resolve`. A `preamble.md` (per-cell or tree-wide) is mixed into every new
    brief, with `--task-var key=value` placeholder substitution.
  - **Backend registry**: any `backends/<name>.js` exporting the documented
    contract (`backends/README.md`) is auto-discovered; `claude` ships as the
    default and reference implementation.
  - **Run ledger** (`runs`): an append-only start/end record of every backend
    call, distinguishing `ok`/`error`/`rejected`/`launch-failed`/`unknown`
    outcomes — including calls whose birth failed before a passport existed.
  - Distinct exit codes for limit refusal (2), retired/closed (6), busy (7),
    and a name that exists on the agent but not as a session (8).
  - `depth_max`/`fanout_max` are enforced atomically against concurrent
    `new`: a reservation marker settles fanout and address-uniqueness under a
    short per-parent mutex before any billed call. `budget_usd` is enforced
    by a per-scope reservation against a durable cost journal (see below) —
    an atomic check-and-reserve that closes the same stale-snapshot race a
    naive check-then-call would hit, without serializing every call sharing a
    capped scope.
  - **Cost journal** (`_meta/cost-journal.jsonl`, tree-wide): every billed
    call writes a paired intent (before the call) and settlement (after it
    returns) record. An intent with no settlement is, by definition, an
    unknown-cost call. Distinguishes a call still genuinely in flight (owning
    process alive) from one abandoned by a crash (owning process confirmed
    dead): only the abandoned case taints the scope's budget trust. `cost
    acknowledge <journal-id> (--cost N | --unknown-accepted)` and `cost
    unresolved [address] [--json]` give an operator recovery path for
    unknown-cost entries.
  - **`locks` CLI**: `locks list [address] [--json]` shows every open
    session/budget/cell lock with its owning pid and a 3-state
    live/reclaimable/unknown status; `locks release <address> <session>
    --force` force-clears a stuck lock with no ownership check, printing a
    loud warning naming the residual race risk; `locks clear-git-orphan
    <address> --force` clears a cell-level git-suspected-orphan flag once an
    operator has confirmed the possibly-orphaned process is really gone.
  - **Lock identity is PID *and* OS-reported process start time**, not PID
    alone — closes a PID-reuse gap where a dead process's PID could be
    recycled by an unrelated process before a stale-lock reclaim ran.
  - A concurrent section that's still busy after its wait ceiling **refuses**
    (exit 7, retryable) instead of silently proceeding unguarded.

### Fixed

Hardening from rounds of external review, closing race conditions and
fail-open gaps a single-process test run doesn't exercise:

- **Budget gate is fail-closed, not fail-open.** `reserveBudget()`,
  `publishJournalLocked()`, and the settlement-outbox replay all check
  whether their journal writes actually landed and refuse the call before
  any backend spend if they didn't.
- **Legacy-ledger budget estimate no longer double-counts history as a
  single call.** `budgetCallEstimateUsd()` excludes `import` settle records
  and estimates from the average of the last 8 trusted calls instead of the
  historical maximum.
- **Settlement journal writes are idempotent**, closing a check-then-append
  race where two concurrent outbox replayers could both append an identical
  settlement line.
- **Lock reclaim is a real single-owner protocol.** `acquireLock`/
  `withMutexAt`/`acquireLifecycleMutex` serialize stale-lock reclaim behind
  an exclusive-create guard file instead of a content-verify-then-unlink
  window two concurrent reclaimers could both pass against the same corpse.
- **A backend call that survives a Windows timeout kill (or loses its
  supervising worker mid-call) no longer frees the session lock as cleanly
  done.** The lock is flagged `suspected-orphan` instead — surfaced in
  `locks list`, cleared only by `locks release --force` or `locks
  clear-git-orphan --force`. Covers `send`, `new` (birth), and `session new`;
  the Windows tree-kill verifies `taskkill`'s exit status instead of assuming
  success, and resolves the system `taskkill`/PowerShell directory from the
  OS loader (`process.report()`'s `sharedObjects`) rather than a hardcoded
  drive letter or any environment variable, so recovery isn't tied to a `C:`
  install.
- A cell can be flagged **`git-suspected-orphan`** when a git supervisor
  tree-kill during that cell's bookkeeping can't be confirmed — every
  backend call on the address is refused before billing until an operator
  clears it. The fallback marker (used when the primary write itself fails)
  is scoped per-project so two different projects can never collide on it or
  clear each other's flag, and a double marker-write failure fails closed by
  holding the session lock as suspected-orphan rather than admitting the
  next process next to a possibly-live orphan.
- A concurrent writer flagging a cell mid-flight (between a call's admission
  check and its own git commit) is caught at commit time too, not just at
  admission — the call's already-paid answer still reaches the caller, but
  the commit is skipped with a loud warning instead of racing an unconfirmed
  orphan.
- `EPERM` from a liveness probe (a live-but-inaccessible owner, e.g. a
  privileged system process) is no longer misread as "dead" and reclaimed.
- `session new` and `compact` whose post-call bookkeeping fails twice under
  contention (or whose rebirth identity never lands) no longer report a
  normal success footer for state that was never recorded — they exit 9 with
  an explicit DEGRADED marker.
- `up` relaying `ASK_SIBLING` to a retired/closed/busy/over-budget sibling no
  longer discards the parent's already-paid-for answer.
- `cost acknowledge` no longer creates a phantom `_meta/<address>/` cell for
  a journal entry from a birth that never actually completed.
- `tree` no longer hides root-level priced failed births behind "(no agents
  yet)" on an otherwise-empty tree, and reports known-cost (not just
  unknown-cost) root-level failures the same way `cost` already does.
- **`die()`/refusals are exceptions, not `process.exit()`.** Every early-exit
  path throws (an internal `EngineDie`, caught once at the top of CLI
  dispatch) instead of calling `process.exit()` directly mid-function —
  every `try/finally` (lock release, dialog salvage, passport writes) now
  actually runs on a refusal. A launch-failed turn (the backend process never
  even started) no longer skips this and strands a lock either.
- **CLI flag validation is subcommand-aware.** Commands with subcommands
  (`config`, `contacts`, `limits`, `session`, `task`) validate against a flag
  allowlist scoped to the actual subcommand invoked.
- **Task dispatch is admission-first.** `send --task`/`--task-resume`/
  `--task-file` build the brief lazily, inside the same protected window as
  the backend call itself.
- Session maps read off a passport are defended against prototype-pollution
  lookups (`Object.create(null)` rehydration on read, on top of the existing
  name blacklist), and `config set`'s read-modify-write runs under its own
  mutex, closing a lost-update race between two concurrent `config set`
  calls.
- **Round 10/11 hardening**: `session new`/`retire` re-check current state
  after acquiring their lock, not just on a cold pre-lock snapshot; `retire`
  holds every open session's lock before flipping state; `compact` passes
  its already-held session lock through to `wake()` instead of re-acquiring
  it; `relay`/`up` preflights the asker's own session before waking the
  target; task-file writes reject ENOENT'd parent directories and blank
  `--task-var` values; ask-target addresses are validated before use.
- Smaller fixes: torn cost-journal tail normalization, atomic
  migration-marker publish, typed post-call bookkeeping errors with one
  bounded retry, `--cwd`/`--agents-root` relative-path resolution, and a
  `task open` slug-clash race.

No PowerShell, WMI, or any other external process is used for process-table
enumeration anywhere in this engine — where round-19-era work briefly
introduced one to confirm a whole process tree's death, it was reverted in
favor of root-only confirmation (a documented, permanent tradeoff) rather
than ship that dependency.

See `docs/reviews/` for the detailed, round-by-round findings behind this
list, and `docs/checkpoints/` for the session narrative of how each round
was investigated and fixed.
