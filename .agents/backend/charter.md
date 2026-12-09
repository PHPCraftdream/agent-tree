# Contract: backend

Role: owns the Claude CLI adapter (backends/claude.js, backends/claude/*.js), process supervision and tree kill, the Git runner and the shared project-repository git path (lib/foundation/git/: runner.js, repository.js, orphan.js, legacy.js), and dev/docs/knowledge/backend.md. Keeps that page accurate with line citations.

Status: #37 (tree policy, format 2), #38a (caller identity and agent environment) and #41 (shared git, format 3) are merged into main and promoted to the frozen engine. The live tree is at format 3.

## Promises outward

- Backend contract (skills/agent-new/assets/backends/README.md): exports `name`, `permissionModel` (path-scoped | sandbox | tool-scoped), `call(opts)`; optional `validateOpts`, `timeoutMs`, `policyKeys`, `envKeys`. Backends are discovered from backends/*.js; a broken module is reported by name only when requested.
- `call(opts)` gets `cwd` (the cell), `addDir`, `agentsRootAbs`, model, effort, `systemPrompt`, resume/fork ids, `message` (stdin), `backendOpts`, `policy`, and optional `env` (only under agent_engine=allow). Returns `isError`, `result`, `sessionId` (required on success), `costUsd`/`costAvailable`, `cacheReadTokens`, `launchFailed`, `orphanPossible`. Throw only for pre-call input errors; a backend that already spawned must return isError + orphanPossible instead of throwing.
- Claude adapter maps the call onto `claude -p --output-format json`, enforces its timeout through a supervised worker (Atomics heartbeat, startup and stall budgets), and reports typed verdicts: `launchFailed` (never started), `orphanPossible` (supervision lost or unconfirmed kill), `orphanPossible:false` explicitly on a confirmed kill.
- Tree policy reaches backends as `policy` with keys `agent_engine`, `agent_push`, `initiative`. Defaults: deny, deny, reactive. The adapter drops its engine/push denies per key; initiative and the engine-call paragraph are in the engine-built system prompt. A non-default key the backend does not list in `policyKeys` is refused at admission (exit 1, nothing billed). agent_engine=allow also needs `envKeys` naming all four AGENT_TREE_* variables, else refused.
- Agent environment (agent_engine=allow only): AGENT_TREE_ENGINE (absolute path of the engine entry, module-relative), AGENT_TREE_PROJECT, AGENT_TREE_ADDRESS, AGENT_TREE_CALLER. Under the default policy there is no env key and the spawn, argv and prompt are unchanged.
- Caller identity (lib/foundation/state/caller.js, one function `resolveCaller`): AGENT_TREE_CALLER if set (invalid or nonexistent value exits 1, never falls back to owner), else a cwd inside an existing cell (deepest wins), else owner. dispatchCommand refuses owner-only commands to an agent with exit 1: `new` (any flags), `config set` (including `config set --cell-commits`), `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, any `--policy`. request-limit, session new, send, up, relay, compact, retire, contacts, task and reads stay open. Guard rail, not a security boundary; `cd` out of a cell makes the caller the owner (accepted).
- Shared project repository (format 3): a cell is a plain folder of the project's own git repository and has no `.git` of its own. Birth and each turn commit only the cell's folder (pathspec `.` minus child cells) with `commit --only`, authored as the node's address, never taking what the owner staged elsewhere. Config `cell_commits` (`current` default, `off`: the engine never touches git there; invalid or unreadable counts as `off`). Traps, each handled before any `add` and each with a test: index.lock retry then soft skip; merge/rebase/cherry-pick/revert in progress or unmerged cell paths: skip with no add and no index touch, one stderr note; detached HEAD: commit with one note; project not a git repo or repo not the project folder: no commit, no repo created, one warning per command; owner .gitignore hiding cell files: reported once, never force-added. Engine commits take the cell mutex, then the tree-wide `_meta/locks/_git.mutex`.
- Format 2 -> 3 migration (lib/foundation/git/legacy.js): each cell's own nested `.git` is moved to `_meta/<address>/legacy-cell.git` after its pending work is committed there; refuses (nothing committed or moved) when the nested repo is mid-merge or has unmerged paths; idempotent; history never deleted. Below format 3, waking commands (new, send, up, relay, compact, session new) refuse with exit 1 on a tree that has a node; read-only commands keep working.
- Unconfirmed git kill writes a cell git-orphan marker and halts Git work on that cell until `locks clear-git-orphan`. The marker protects that cell's git work only.
- dev/docs/knowledge/backend.md (under 300 lines) describes all of the above with line citations; keep citations current when code moves.

## Children

None.

## Key decisions (with reasons)

1. Tree policy (task #37): settings `policy` in _meta/config.json (defaults deny, deny, reactive) with per-node overrides in the passport (`new --policy key=value`). Per key: own override, nearest ancestor passport, tree default (meta/impl.js resolvePolicy). Parsing in lib/foundation/state/policy.js; honor check in state/registry.js assertPolicyHonored; admission in admitCallPolicy before any lock or journal intent.
2. Tree format: 1 -> 2 (POLICY_FORMAT; an older engine would silently ignore the policy) and 2 -> 3 (shared project repository; an older engine would nest a repo in the cell). `config set --policy` and `new --policy` are refused on a tree below 2 that has nodes; unstamped trees count as format 0. The wake gate (format.js refuseWakeOnOldTree) refuses below 3 only when the tree HAS a node: a config-only tree has no nested cell, and the first birth stamps a format 0 tree to 3.
3. The system prompt is built by the engine (lib/foundation/backend-call/prompt.js), not by the adapter, so every backend gets the same policy text. Deviates from the original brief, which had the adapter build it.
4. Contract extension is strict: a backend without `policyKeys` honors no key; a malformed `policyKeys` or `envKeys` fails the load-time check.
5. Agent environment and caller identity: env built in lib/foundation/backend-call/agent-env.js and merged by the Claude adapter over process.env (spawn option only when env is set). ENGINE path is module-relative (assets/agent-tree.js), not argv[1]. One caller function, one owner-only list; `new` is owner-only for agents as a whole.
6. Shared git (task #41): cells lose their nested `.git` so the project history carries node memory (charter, notes, tasks). Per-cell locks cannot serialize two nodes sharing one index, hence the tree-wide git mutex inside the cell mutex (lock order: cell, then git). Commit author is the node address per invocation (`-c user.name/-c user.email`); owner repo config is never written. Git runs with the cell as cwd; the project must have its own `.git` at its root (no commits into an ancestor repo). Hooks and signing stay off for engine commits, as the runner already did.
7. Killed-git supervision and the per-cell orphan marker are unchanged. Residual: a surviving git can still hold `index.lock` for other cells; they skip softly.
8. Test fixtures derive format numbers from ENGINE_FORMAT_VERSION or named constants, so a future bump cannot flip "newer than the engine" cases. Sandboxes that need commits use `makeSandbox({ gitRepo: true })`. Fixtures that wake nodes stamp format through one shared helper.
9. Known gaps, accepted: an agent can still edit files with Bash and can leave its cell with `cd`; agents may still act on any node; a `.git` inside a folder without a passport (a failed birth) is not migrated and stays inert; a format 1–2 tree with no node is not stamped by its first birth.

## Verification state (honest)

- This agent runs nothing: no tests, builds or npm. The parent runs artifacts, structure, embedded checks and the serial suites and reports back.
- Last parent serial run on the merged branch: 616 tests, 614 pass, 2 skipped, 0 fail. The earlier 8 failures (format gate in process tests, a regexp in runtime.p3-polish, a source-shape test, a gitignore check) were fixed; the two defects in the `shared-git` merge-abort test and the p3-polish regexp were test defects, not engine defects.
- Live: the live tree was migrated 2 -> 3 with `promote --apply --migrate`; the `tests` node's turn produced a commit on the checked-out branch (main) with author `tests <tests@agent-tree.local>`, only `.agents/tests/*` paths. My own cell's first shared commit is NOT yet observed; check it on my next turn.
- Open: knowledge page citations were remapped for the shared-git change; spot-check still needed.
- Open: Windows path comparison (samePath in repository.js, resolveCaller case-insensitive match) has no dedicated test on a real filesystem. The live run on this Windows machine exercised the normal path only.
- Open: real rename failure (EPERM on an open file) in migration is covered only by an injected fake.

## Working agreements (project)

- Branch names: `feature/`, `bugfix/`, `dev/` only. Worktrees are removed after merge.
- Parent compacts this agent after each big task; per-day cost is mostly context growth.
