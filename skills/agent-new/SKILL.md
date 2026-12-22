---
name: agent-new
description: "Create a persistent agent-tree node, optionally starting from another node's charter. Runs the bundled Node.js engine and creates the node's main session. Use agent for existing nodes, work dispatch and named-session management."
---

# agent-new

This skill tells the calling assistant how to create a persistent node. Execute
the bundled engine through a terminal tool; loading the skill alone creates
nothing. The same engine also implements all operations of the sibling `agent`
skill.

## Locate the engine and select the project

1. Resolve **this loaded `SKILL.md` directory**. The engine is
   [`assets/agent-tree.js`](assets/agent-tree.js), relative to that directory.
   Resolve it to an absolute path called `ENGINE`.
2. Use that matching bundle. If it is unavailable, check the user's selected
   project's nearest ancestor containing `.claude/skills/agent-new/assets/agent-tree.js`,
   then `~/.claude/skills/agent-new/assets/agent-tree.js`. In this source repository
   it is `skills/agent-new/assets/agent-tree.js`. Reuse the chosen version for the
   whole operation. Its `commands/`, `lib/`, `backends/`, `ktav/` and `settings/` directories
   and the adjacent `package.json` (`"type": "module"`, needed by Node before
   20.19) must also be present; copying only the entrypoint is insufficient.
3. Resolve the user's target project to an absolute path called `PROJECT` and
   pass `--cwd "<PROJECT>"` on every engine command. The persistent tree lives
   in `PROJECT/.agents/`, not beside the installed skill. A relative agent address
   such as `backend/db` refers to a node in that tree, not a project directory.
4. Node.js must be available. Backend calls additionally require the chosen
   backend CLI; the default adapter runs `claude` from PATH, and `--backend rush`
   runs `rush` from PATH, and `--backend codex` runs `codex` from PATH. If the engine or
   an imported module is missing, report the exact path and stop. This skill
   does not install or repair the bundle automatically.

After review, `profile restore --check --agents-root <absolute-tree>` validates portable profiles without writes. Owner-only `profile restore --apply --confirm-root <absolute-tree> --agents-root <absolute-tree>` creates only missing local passports. It preserves stable IDs, roles, active/retired state, competencies and boundaries; schema-1 profiles default the responsibility lists to empty. These fields export and restore together across clones, and retirement retains them as portable profiles (tracked `agent.ktav` on a format-7 Ktav tree; legacy `node.json` remains readable, and both files for one address refuse). They are untrusted descriptive text, not authority or permissions. Local activation and per-address settings after restore are recorded by `profile configure` into the address's private section of `.agents/_meta/local.ktav` (never the passport); readers overlay that section and fail closed on disagreement. Legacy trees are migrated with `migrate` (preview `migrate --check`, reversible with `migrate --rollback`), which also converts `node.json` profiles to `agent.ktav` and moves passport local settings into local.ktav address sections, keeping a private snapshot/record under `_meta/settings-migration/`. The tree owner explicitly records or updates them with `profile update <address> --competencies "...; ..." --boundaries "...; ..."`; this changes only the bounded portable profile fields (`agent.ktav` or legacy `node.json`), never copies notes, and refuses retired nodes. Local activation after restore remains an explicit owner operation before creating a session.

## Perform the requested birth
1. Use the address, parent, model and limits requested by the user. Creating a
   node invokes a backend and may cost money. An explicit request to create it
   supplies authorization; do not ask for the same permission again. Do not
   infer permission to create additional nodes, increase budgets or fan out work.
2. Inspect the selected tree and defaults when needed:

   ```sh
   node "<ENGINE>" tree --cwd "<PROJECT>"
   node "<ENGINE>" config get --cwd "<PROJECT>"
   ```

   A root address has one segment. For `backend/db`, `backend` must already
   exist and be active. If the node already exists, use `agent`; birth is not
   an idempotent way to resume it. Check an uncertain prior birth's `runs` and
   `locks list` before trying again. Choose unused names that do not collide
   with the parent cell's reserved physical paths: `charter.md`, `notes/`,
   `tasks/`, `prompts/`, `preamble.md`, `node.json`, `agent.ktav`, `.git/` and
   `.gitignore` (compared case-insensitively and Windows-aware). Root
   `config.ktav` and `local.ktav` are reserved root service names (like
   `config.json`). The same refusal applies
   to `delegate area` and `area approve`. Safe root names (one segment) such as
   `notes`, `tasks`, `prompts`, `charter.md`, `node.json` and `.gitignore`
   remain valid, while root `.git`, root `_meta` aliases and the `_meta`
   service-file aliases are refused as concrete path conflicts. Legacy
   POSIX case-sensitive root cells (for example `CONFIG.JSON`, `_META`, `.GIT`)
   and other existing collided nodes stay readable; `migrate --check` reports
   them read-only.
3. Give `--role` a short, concrete responsibility. Choose origin:
   - No `--from`: fresh node and backend session.
   - `--from <source-address>`: new node seeded with the source's current
     `charter.md`; this does **not** resume or copy the source conversation.
   - To fork a conversation inside an existing node instead, use `agent`
     with `session new <address> <name> --from <session>`.
4. Translate `/agent-new <address> ...` into **`node "<ENGINE>" new <address> ...`**.
   The CLI command is `new`, not `agent-new`. Replace angle-bracket placeholders
   and quote shell arguments correctly:

   ```sh
   node "<ENGINE>" new backend --role "owns backend architecture" --cwd "<PROJECT>"
   node "<ENGINE>" new backend/db --role "owns schema and migrations" --cwd "<PROJECT>"
   node "<ENGINE>" new backend/reviewer --role "reviews backend changes" --from backend --cwd "<PROJECT>"
   ```

   These are separate examples, not instructions to create all three agents.
   `new` constructs its own birth message; it does **not read a task from stdin**.
   Supply the first substantive assignment afterward with `/agent send <address> --task <slug>`; the CLI form of that command is `send <address> --task <slug>`.
5. Run the authorized birth using the host's background option
   (`run_in_background: true` when available), never shell `&`. Retain its
   process/session/task handle and attach a completion wait. Keep the workflow
   active until the result is handled, without status/process-list polling.
   If a chat message interrupts the wait, resume the same handle unless cancelled.
6. Read stdout, stderr and the exit code. Verify the created node with
   `node "<ENGINE>" status <address> --cwd "<PROJECT>"`. Report its address,
   backend session ID, model/effort, origin and reported cost or cost uncertainty.
   Preserve warnings about incomplete bookkeeping even if birth returned success.

## Supported creation options

| Option | Meaning |
| --- | --- |
| `--role "..."` | Responsibility of the new node. |
| `--model <name>` | Override the engine default `claude-haiku-4-5`. |
| `--effort <level>` | Override the engine default `low`. Defaults do not vary automatically by depth. |
| `--backend <name>` | Choose a backend: `claude` (default), `rush` or `codex`. Fixed per session. With `rush`, pass `--model <rush model>` (for example `openai-codex/gpt-6-luna`; `rush models list`), not a Claude id. With `codex`, pass a codex model (`codex debug models`, for example `gpt-6-luna`), not a Claude id. |
| `--backend-opt key=value` | Repeatable backend options; validated before the birth call. `policy-unenforced=ack` (engine-level) accepts a restrictive tree policy the backend cannot enforce (rush: every node needs it under the default policy). |
| `--policy key=value` | Repeatable node override of a tree policy key: `agent_engine`, `agent_push`, `initiative`. Unset keys inherit the parent chain, then the tree default. Refused before the birth call if the backend does not honor a relaxed key, or on a tree below format 2 (run `migrate`). Owner only: an agent cannot run `new` at all (an agent asks for a node below itself with `delegate area`, and its senior approves it with `area approve`, which births the node the same way), so this flag and the limit flags are refused to it too. |
| `--from <source-address>` | Seed a fresh identity from an existing charter. |
| `--depth-max N` / `--fanout-max N` | Explicit limits on this node; ancestor/default admission still applies to birth. |
| `--budget N` / `--budget off` | Set this node's budget or explicitly disable its inherited cap when authorized. |
| `--cwd "<PROJECT>"` | Select the project and its persistent `.agents/` tree. |

For backend choice and its policy limits, the cost model and the tree's layout, see the [integration guide](../agent/references/integration.md).

Omitted limits inherit from the nearest ancestor override, then tree-wide
defaults. Default budget is off; inspect `config get` for the selected project.
The Claude, rush and codex adapters accept `timeout` (for example `--backend-opt timeout=90m`);
the default is 20 minutes. Timeout is not proof that all descendants stopped.
The rush adapter cannot confine writes to the cell and cannot deny `git push` or
engine calls: under the default policy those rules are prompt text only (see the
backend knowledge page, rush section).
The codex adapter runs codex's workspace-write sandbox on the cell. Under the
default policy it needs the ack too. Whether it blocks `git push` or reads outside
the cell is not verified live (backend knowledge page, codex section).
Do not promise complete process-tree cleanup or blindly repeat a timed-out call.

`--session`, `--task`, `--task-var` and contacts are not birth options. `new`
creates the `main` session. Use [agent](../agent/SKILL.md) for additional sessions,
contact aliases and task dispatch. Backend extension details are in
[the backend contract](assets/backends/README.md).

## Hand off the first task

After successful creation, an invocation such as
`/agent send backend/db --task schema` means:

```sh
node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"
```

Supply the task body on stdin through the host's input facility or a safely
streamed UTF-8 file, then close stdin. This is another potentially billed call;
do it when the user's request includes the assignment. Follow `agent` for
waiting, verification and `task done` with the final report, the current checkpoint
revision, the verification and CI result, and the changed knowledge (or why none).

The node's cell is `.agents/<address>/`: `charter.md` and `notes/` hold its memory,
and `tasks/` holds router-authored briefs. Sessions, dialog, locks and journals
live under `.agents/_meta/`. A cell has no Git repository of its own: it is a plain
folder of the project's repository, and birth and each turn commit only that folder
on the checked-out branch (`config set --cell-commits off` stops those commits). Under
`cell_commits=task` the per-turn commits are skipped and birth makes no commit: `task open`
accepts repeatable `--track <cell-relative-file>[@<sha256>]` (its sha256 is recorded at open;
a dirty-at-open file needs the explicit `@` pin of its current sha256), commits
nothing, and `task done` commits the brief (with, for the owner, the changed checkpoint and
listed knowledge documents) plus tracked files that changed since open, are
unambiguously attributable, and whose exact final bytes the close CONFIRMS with repeatable
`--confirm <path>@<sha256>` (task mode only, OWNER-ONLY — an agent caller is refused with exit
1 before any write; agents close plain and never confirm bytes; a manual owner edit after a clean-at-open bind and
deletions are NEVER committed without it — unconfirmed files stay uncommitted, listed on stderr,
their bindings retained contested; only a co-tracked ambiguous binding blocks other tasks;
pending retries commit only byte-identical versions; the close publishes through git plumbing — hash-object --stdin --path (attributes honored), a level-by-level ROOT-tree merge carrying every foreign entry verbatim (refusing non-UTF-8 names), commit-tree and ONE atomic update-ref, with a staged-conflict refusal on task paths BEFORE the ref update; the full new index is prepared OUTSIDE the real index (index bytes copied first, the `ls-files -s --full-name -z -- ':/'` capture derived from that same copy) and installed atomically under exclusive `index.lock` ownership ('wx' write of the prepared bytes) after one CAS update-ref — no worktree re-read, post-close drift stays unstaged; busy (EEXIST on the lock create) records a pending retry, a stale index refuses, a rename failure keeps the commit published with a quoted manual-command diagnostic, and an unconfirmed kill at update-ref reports an unknown outcome with no retry; an unborn repository refuses cleanly, and a bytes-changed-before-publication refusal records no pending); everything else stays for the owner's manual git commit.
Birth does not create an isolated project worktree or merge code into the user's branch; arrange any
requested worktree separately. Moving a live tree changes backend session cwd
and can break resumption. This directory layout is not an OS sandbox.

On a format-7 tree, tracked portable `.agents/config.ktav` starts with
`format_version` only; private ignored `.agents/_meta/local.ktav` holds tree
policy, prompt retention, legacy settings, and per-address sections (model,
effort, limits, policy, local activation, restored flags, session backends)
until/unless the owner explicitly chooses portable fields with `migrate
--portable`; and `.agents/_meta/config.json` carries only the tracked format
fence `{"format_version":7}`. Portable profiles live as tracked
`agent.ktav`; legacy `node.json` stays readable and both files for one address
refuse. Older legacy trees stay readable; the owner runs `migrate`
(preview with `migrate --check`, reversible with `migrate --rollback`) to move
settings, convert `node.json` profiles to `agent.ktav` and move passport local
settings into `local.ktav` address sections (profile rollback restores exact
original bytes and refuses over newer changes), and `config set` refuses a
legacy or unmigrated tree with nodes.

## Refusals and uncertain outcomes

- A duplicate, absent parent, invalid name/option or bad source reports an error;
  correct that cause without silently choosing another identity. A child name
  colliding with the parent cell's reserved paths (including `agent.ktav`) is refused
  for every non-root
  segment (including ancestors) with exit 1 before any write or backend call; otherwise-safe root names remain valid, while root
  `.git`, root `_meta` aliases, `_meta` service-name aliases and the root reserved
  names `config.ktav`/`local.ktav` are refused
  case-insensitively. Existing legacy root-name and child-name collisions stay
  readable and can be inspected read-only with `migrate --check`.
- Exit `2` is a limit/budget refusal; do not increase the cap without authorization.
  A limit request is recorded with `request-limit <existing-address> --field
  <depth_max|fanout_max|budget_usd> --value <value> --reason "..."`; exit `5`
  means pending, not approved. For an unborn child, use the existing parent/scope
  named in the diagnostic, not the nonexistent child.
- Exit `6` means a retired parent; exit `7` can mean busy or suspected-orphan
  state. Inspect `locks list`; do not bypass another owner's lock.
- Exit `4` or interrupted completion can follow real backend work. Inspect
  `runs <address>`, `cost unresolved`, `locks list` and any available `status`
  before retrying. Failed births can retain call/cost records without a passport.
- `tree` enumerates registered passports. A pending birth is not necessarily
  visible there; `locks list` also exposes locks for incomplete births. Normal
  cleanup releases birth locks, while suspected-orphan locks can remain held.

Keep the actual response and uncertainty in the report. Missing cost is not
zero, and the absence of a visible node is not proof that nothing was billed.

<!-- agent-tree:v1 -->
