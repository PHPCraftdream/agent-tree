# Contract: backend

Role: owns the backend layer of the engine: the Claude CLI adapter (backends/claude.js, backends/claude/), the rush adapter (backends/rush.js, backends/rush/), the codex adapter (backends/codex.js, backends/codex/), the shared supervision helpers (backends/shared/), process supervision and tree kill, the Git runner and the shared project-repository git path (lib/foundation/git/: runner.js, repository.js, orphan.js, legacy.js), the detached-call starter and child (lib/lifecycle/wake/detach.js, runs-wait.js), run descriptors (lib/foundation/state/runs.js), and dev/docs/knowledge/backend.md (under 300 lines, line citations kept current).

Source: skills/agent-new/assets/ (backends at skills/agent-new/assets/backends/). Tests: dev/test/ (unit, process, e2e, helpers). Structure gate (dev/scripts/structure.js): at most 500 lines per code file, at most 7 folders plus code files per directory, counted in every folder of the repository, dev/test included.

Parent: none (up is the user). Children: none. No contacts.

## Status

- Frozen engine in main: #37 tree policy (format 2), #38a caller identity and agent environment, #41 shared git (format 3), #33 `delegate task`, #34 `delegate area` (format 4), prompt journal, #39 detached calls (084571f, no format bump).
- #43 rush backend, #44 codex backend, #53 backend part: earlier branches, parent merged or owns them. Open: `runs cancel` (#54, deferred).
- Task #55 (bugfix/policy-advisory, worktrees/policy-advisory): `initiative` is advisory (POLICY_ADVISORY, POLICY_RULE_KEYS in state/policy.js). Advisory keys never need the ack and are a contract error in policyEnforced. Claude's policyEnforced is `agent_engine`, `agent_push`. Engine-managed .gitignore block gets `.agents/_meta/` at birth or migration (not at every start). Format unchanged.
- Task #45 (coverage, bugfix/coverage-backend): round 1 committed (d2c5e63). Round 2 uncommitted and partly staged (git add -A, no commit): seams `detachDeps {spawn, sleep}` in detach.js; `dev/test/unit/lifecycle/wake/detach.test.js` (15 tests); `lifecycle/wake.test.js` moved to `lifecycle/wake/wake.test.js` (folder limit); CHANGELOG line. Measured per file (lines / functions): detach.js 100 / 100 (branch 92.59); repository.js 100 / 100 over 16 in-process files (branch 92.00); run-via-worker.js 100 / 100 over 9 backend unit files (branch 96.15). Process tests that run engine copies are not counted by coverage.
- Test-seam rule: a seam is an exported object with the real default (repositoryDeps.realpath, runsDeps.kill, detachDeps.spawn/sleep, inject.platform for rush). Behavior unchanged.
- Race (task #45, detach-runs process test): the second `--detach` now waits for the first child's session lock file (poll, 30 s deadline). The handshake already implies the lock (acquireLock writes wx before the child writes "admitted"); the real cause of the original failure under load was not reproduced.

## Promises outward

- Backend contract (skills/agent-new/assets/backends/README.md): exports `name`, `permissionModel` (path-scoped | sandbox | tool-scoped | none; `none` = no restriction enforced by the adapter), `call(opts)`; optional `validateOpts`, `timeoutMs`, `policyKeys` (relaxed values the adapter can realize), `policyEnforced` (RULE keys whose restrictive value it enforces; an advisory key here is a contract error), `envKeys`. Backends are discovered from backends/*.js; a broken module is reported by name only when requested.
- Restrictive defaults: a restrictive default of a rule key not in `policyEnforced` is refused at `new` and `session new` (exit 1, nothing created or billed) unless `--backend-opt policy-unenforced=ack`. The ack is engine-level: validated (only `ack`), stored with the session, shown by `session list`, never passed to validateOpts or call. Advisory keys never need it.
- Tree policy keys: `agent_engine`, `agent_push` (rule keys), `initiative` (advisory: a system-prompt sentence). Defaults deny, deny, reactive. A non-default key not in `policyKeys` is refused at admission (exit 1, nothing billed).
- `call(opts)` receives `cwd` (cell), `addDir`, `agentsRootAbs`, model, effort, `systemPrompt`, resume/fork ids, `message` (stdin), `backendOpts` (ack removed), `policy`, and `env` only under agent_engine=allow. Returns `isError`, `result`, `sessionId` (required on success), `costUsd`/`costAvailable`, `cacheReadTokens`, `launchFailed`, `orphanPossible`. Throws only for pre-call input errors; a backend that already spawned returns isError + orphanPossible.
- Claude adapter: `claude -p --output-format json`; timeout through the shared supervised worker; typed verdicts (`launchFailed`, `orphanPossible`, explicit `orphanPossible:false` on confirmed kill). policyKeys: all three; policyEnforced: agent_engine, agent_push.
- Rush adapter: `rush run --json`, message on stdin, `--role fast`, `--model` (rush spec). Read-only `rush models efforts <model>` resolves the provider before each call (cached per process); `local-cli` provider or unresolved model refused before any turn. Continuity via `sessions show` probe before `--session`; lost session throws. Store pinned to `<cell>/.rush`. Cost booked only when positive. policyKeys all three, policyEnforced none, envKeys all four AGENT_TREE_*. Agent's shell tool not scoped by the adapter.
- Codex adapter (unreleased): `codex exec --json` (also `exec resume <id>`, `exec fork <id>`), message on stdin via `-`, `-m <model>`, `-c model_reasoning_effort=`, `-c developer_instructions=<raw engine prompt>`, `-c sandbox_mode="workspace-write"`, `-c sandbox_workspace_write.network_access=` (true only under agent_push=allow), `--skip-git-repo-check`, `-C <cell>` (exec only). Session id = `thread.started.thread_id`; answer = last `item.completed` agent_message text. permissionModel `sandbox`; policyKeys agent_push and initiative; agent_engine not listed (refused at admission); policyEnforced none (agent_engine and agent_push need the ack). Cost: tokens only, costAvailable false, except a zero refusal before any turn. Exit before `turn.started` = nothing billed. Unknown resume id: exit 1, refused before any turn.
- Agent environment (agent_engine=allow only): AGENT_TREE_ENGINE (absolute engine entry, module-relative), AGENT_TREE_PROJECT, AGENT_TREE_ADDRESS, AGENT_TREE_CALLER. Under the default policy: no env key; spawn, argv and prompt unchanged.
- Caller identity (lib/foundation/state/caller.js, `resolveCaller`): AGENT_TREE_CALLER if set (invalid or nonexistent exits 1, never falls back to owner), else a cwd inside an existing cell (deepest wins), else owner. Owner-only for an agent (exit 1): `new`, `session new` (creation), `config set`, `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, `contacts add|remove`, any `--policy`. Guard rail, not a security boundary.
- Node reach (state/caller.js reachOf): strict descendants, own-or-descendant, own-only, or subtree read message, per command. `runs wait|result` take no node: readable by the starter and by an agent above a strict descendant it ran on; the owner any run.
- Shared project repository (format 3): a cell is a plain folder of the project's git repository. Birth and each turn commit only the cell's folder (pathspec `.` minus child cells) with `commit --only`, authored as the node's address, never taking what the owner staged elsewhere. Config `cell_commits` (`current` default; `off` never touches git; invalid or unreadable = off). Traps, each before any `add`: index.lock retry then soft skip; merge/rebase/cherry-pick/revert in progress, or unmerged or gitlinked cell paths: skip with one note; detached HEAD: commit with one note; project not a git repo or repo not the project folder: no commit, no repo created, one warning; owner .gitignore hiding cell files: reported once, never force-added. Engine commits take the cell mutex, then `_meta/locks/_git.mutex`.
- Turn commit subject: `turn <calls> [<session>]: YYYY-MM-DD HH:MM:SS+HH:MM` (local time, same clock as the prompt journal). Older commits keep their UTC `HH:MM` subject.
- Migration 2 -> 3 (lib/foundation/git/legacy.js): each cell's nested `.git` moves to `_meta/<address>/legacy-cell.git` after its pending work is committed there; refuses (nothing committed or moved) when mid-merge, unmerged, not a folder, or a history already exists there; idempotent; history never deleted.
- Engine-managed project .gitignore block (repository.js ensureProjectGitignore): `.agents/_meta/` plus narrower lines; written at a birth or a migration, not at every start.
- Detached calls (no format bump): `send --detach` and `delegate task --detach` return at once with `run <id> started on <address>` (`--json`: `{schema, run_id, address, session, status:"started"}`). Descriptor `_meta/runs/<run-id>.json` (never inside a cell); per-node ledger stays `<address>/runs.jsonl`. `runs wait <run-id> [--timeout s]` (default 90, max 600) prints output, exits with the call's code; `runs result <run-id>` reads without waiting. Exit codes: 0 done; call's own code for failed or refused run; 1 usage, out of reach, or child refusal before admission; 3 unknown run id; 4 lost or start unconfirmed; 7 busy, nothing started; 10 still running, nothing stopped. Protocol: notes/detached-runs.md.
- Unconfirmed git kill writes a cell git-orphan marker and halts Git work on that cell until `locks clear-git-orphan`. The marker protects that cell's git work only.
- dev/docs/knowledge/backend.md describes all of the above with line citations.

## Children map

None. The former children (probe, helper, rushprobe, codexprobe) are not part of this tree now. No direct channel to siblings.

## Key decisions (with reasons)

1. Tree policy (#37): `policy` in _meta/config.json, per-node override in the passport (`new --policy`). Resolution per key: own override, nearest ancestor passport, tree default (meta/impl.js resolvePolicy). Parsing in state/policy.js; honor check in state/registry.js assertPolicyHonored; admission in admitCallPolicy before any lock or journal intent.
2. Advisory keys (#55): a key that no tool applies is not a rule. Keeping `initiative` in policyEnforced claimed enforcement it did not have. POLICY_RULE_KEYS is the set the ack and the refusal message consider. Listing an advisory key in policyEnforced is a load-time contract error.
3. Tree format: 1 -> 2 (policy), 2 -> 3 (shared repository), 3 -> 4 (area requests in passports). Each step is a stamp an older engine would misread or ignore. The wake gate refuses below the engine's format only when the tree HAS a node.
4. The system prompt is built by the engine (lib/foundation/backend-call/prompt.js), not the adapter, so every backend gets the same policy text.
5. Contract extension is strict: a backend without `policyKeys` honors no key; malformed `policyKeys`, `policyEnforced` or `envKeys` fails the load-time check. Reason: a prompt-only restriction must not look like a rule.
6. Agent environment and caller identity: env built in backend-call/agent-env.js, merged by the adapter over process.env. One caller function, one owner-only list.
7. Shared git (#41): cells lose their nested `.git`, so project history carries node memory. Per-cell locks cannot serialize two nodes sharing one index, hence the tree-wide git mutex inside the cell mutex (order: cell, then git).
8. Killed-git supervision and the per-cell orphan marker unchanged. Residual: a surviving git can still hold `index.lock` for other cells; they skip softly.
9. Detached calls (084571f): a second engine process. The starter runs read-only refusals, writes descriptor state `starting`, spawns the child detached with env marker AGENT_TREE_DETACHED_RUN. The child takes the session lock and budget intent inside wake(), writes `admitted`; the starter writes brief and prompt record and sets `go`; the child runs the call and writes the terminal state. The internal `--run-detached` switch is refused without the marker. Lost rule: terminal state wins; otherwise running while the pid lives; a reused pid reads running.
10. Rush (#43): `permissionModel` `none` because rush's tools reach paths above the cell and rush has no per-run permission flags. Harness refusal by resolved provider, not name lists, because short codes map to local CLIs.
11. Codex (#44): `permissionModel` `sandbox`: workspace-write is directory-level and the adapter adds no path rules. Only agent_push is realized. agent_engine is not listed: it would need `--add-dir` for the whole agents tree. The engine prompt goes RAW into `-c developer_instructions=`; the adapter refuses a prompt that could parse as TOML, a newline, `%`, and on Windows an unbalanced double quote.
12. Codex cost: tokens only, so every completed turn is costAvailable false; under a budget cap the engine permits one such call, then refuses further calls. Accepted; stated to the parent.
13. Coverage seams (#45): an exported object holds a real dependency with its real default (repositoryDeps.realpath, runsDeps.kill, detachDeps.spawn/sleep, inject.platform). Tests replace it and restore it. Dead code is deleted, not ignored (runViaWorkerForTests removed). Tests that run an engine copy in a sandbox do not count toward coverage, so coverage gaps are closed with in-process tests.
14. Folder cap: dev/test/unit/ and most of its subfolders are at 7 entries. New in-process tests go into an existing folder with room, or a split folder (lifecycle/wake/ holds wake and detach tests).

## Verification state (honest)

- This agent runs only its own test files, one at a time, through `capc 10`, when asked. The parent runs the full suite. Never run the whole suite or `npm test` from here.
- Task #55: advisory-key tests and the ignore-line tests pass (policy 16/16, rush-units 33/33, codex-units 22/22, git-runner 17/17; process and e2e fixture files green); check:artifacts, check:structure, check:embedded OK.
- Task #45 round 2: detach.test.js 15/15; wake.test.js 18/18 after the move; repository.js measured with 16 files (150 tests, 150 pass); run-via-worker.js with 9 files (118 tests, 116 pass, 2 skipped).
- Not verified live: rush with a real `rush.cmd` shim, codex workspace-write containment and network blocking, a real codex or rush tree kill.
- Open: Windows path comparison (samePath, resolveCaller case-insensitive match) has no test on a real filesystem.
- Open: EPERM on rename during migration covered only by an injected fake.
- Open: detached child on Windows: "no console window" and "outlives the parent" not checked separately.
- Open: claude and rush pass the engine prompt raw through cmd.exe; safe only while the prompt keeps balanced double quotes. Not guarded there; report to the parent.
- Open: the real cause of the detach-runs busy-session failure under load (see Status) is not proven.
- Open: `runs cancel` (#54, deferred).

## Working agreements (project)

- Branch names: `feature/`, `bugfix/`, `dev/` only. Worktrees are removed after merge.
- Do not commit or push without explicit request. Do not run the whole suite; run only own test files, one at a time, through `capc 10`.
- Live codex probes are bounded: one codex process at a time, no bypass flags, no edits to ~/.codex, per-run `-c` only, probe output to a mktemp folder outside the repository; record every command and its usage.
- Measure coverage per file with `capc 10 node --test --experimental-test-coverage --test-coverage-include="<path>" <test files>`; report lines and functions (branch is not gated).
- Parent compacts this agent after each big task.
