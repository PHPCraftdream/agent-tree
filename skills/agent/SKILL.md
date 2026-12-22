---
name: agent
description: "Operate an existing persistent agent tree: inspect nodes, send work, relay messages, manage task briefs and sessions, compact or retire agents. Uses the shared Node.js engine shipped in the sibling agent-new skill. Creating a new node is agent-new."
---

# agent

This skill is instructions for the calling assistant, not a standalone program.
On invocation, translate the requested operation into a Node.js command below,
run it through the host's terminal tool, and interpret its result.

## Find the shared engine and the project

1. Resolve the directory containing **this loaded `SKILL.md`**. The engine is
   [`../agent-new/assets/agent-tree.js`](../agent-new/assets/agent-tree.js), relative
   to that directory. `agent` has no separate JS implementation: **all commands,
   including `tree`, `send`, `task` and `session`, execute this sibling file**.
2. Prefer that matching bundle. If it is unavailable, check the selected
   project's nearest ancestor containing `.claude/skills/agent-new/assets/agent-tree.js`,
   then `~/.claude/skills/agent-new/assets/agent-tree.js`. In this source repository
   the path is `skills/agent-new/assets/agent-tree.js`. Resolve the chosen file to
   an absolute path and reuse it for the operation; do not mix installed versions.
3. Call this resolved path `ENGINE`. The whole matching `agent-new/assets/` tree
   is required: the entrypoint uses `commands/`, `lib/` and `backends/`, the shared
   Ktav layer lives in `ktav/`, and `package.json` (`"type": "module"`) must sit
   beside it, or Node before 20.19 rejects the ES-module sources.
   If the engine or its imports are missing, report the exact missing path and
   stop. Invoking `/agent-new` cannot install or repair missing engine files.
4. Call the user's target project directory `PROJECT`. Use an explicit absolute
   `--cwd` on every command. The tree is `PROJECT/.agents/`, independently of where
   the skills are installed. Do not use the skill directory as the project.
   `--agents-root` is a testing override, not the normal project-selection flag.

For the full model (cells, `_meta`, exit codes, reach rules, backends, budgets, migrations) read the [integration guide](references/integration.md).

Node.js must be available. The selected backend CLI is needed only for commands
that invoke an agent. For example, the default backend runs `claude` from PATH; a node
created with `--backend rush` runs `rush` from PATH; one created with `--backend codex` runs `codex` from PATH.

## Translate the invocation into a command

`/agent` is a skill invocation, not a shell executable. Drop that prefix and put
the remaining command after `ENGINE`. Angle-bracket names below are placeholders
to replace with actual values; quote paths and multiword arguments for the shell.

```sh
# /agent tree
node "<ENGINE>" tree --cwd "<PROJECT>"

# /agent status backend/db
node "<ENGINE>" status backend/db --cwd "<PROJECT>"

# /agent send backend/db --task schema
node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"

# /agent relay backend --to db
node "<ENGINE>" relay backend --to db --cwd "<PROJECT>"
```

For `send`, `up`, `relay`, `task open` and `task done`, supply the requested
message/brief/report on **stdin**, not as another positional argument. Use the
terminal tool's input facility or safely stream a UTF-8 file; do not interpolate
arbitrary user text into a shell command. `send --task-file` instead reads an
existing brief: provide empty stdin and EOF. Close stdin after supplying input.

## Choose the operation

Every row below is appended to `node "<ENGINE>"` and followed by `--cwd "<PROJECT>"`.
Names are exact; do not invent flags. Optional operands are in square brackets.

| Command | Purpose / input |
| --- | --- |
| `specialist search <area> [--json]` | Cold, local-only lookup over portable node profiles, limited to the caller's own subtree for an agent. Lists every active match in deterministic address order with field-level match explanations; boundaries are warnings, never a reason to suppress a candidate. Ambiguity is explicit, and no address is selected, created, or woken. Profile text and notes are not returned. `--json` is schema 1; `--output-format json-v2` returns the versioned safe projection. |
| `tree [address] [--json]` | Show the whole tree or one subtree. An agent gets its own subtree (no address) or any node inside it. |
| `tree [address] [--json]` | Show the whole tree or one subtree. An agent gets its own subtree (no address) or any node inside it. |
| `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]` | Read-only: structure, state, busy, cost and open briefs of a node and its descendants; `--knowledge` adds each cell's charter head (default 40 lines), notes digest and open brief paths. An agent may ask only for itself and its descendants; the owner for any node. |
| `status <address> [--json]` | Show passport, sessions and recent dialog. An agent may name only itself or a node below it. |
| `log <address> [--n N] [--json]` | Read exchanges; `--n 0` means all. Same agent rule as `status`. |
| `runs [address] [--n N] [--json]` | Inspect recorded backend calls and their outcomes. An agent without an address gets its own subtree. |
| `cost [address] [--json]` | Show recorded cost and unknown-cost warnings. An agent without an address gets its own subtree total. |
| `events [address] [--limit N] [--cursor C] --output-format json-v2` | Cold read of the safe-event journal: one bounded page of status-only events with an opaque signed `next_cursor`; an agent sees only its own subtree. Schema 2 only; see `references/json-output.md`. |
| `cost unresolved [address] [--json]` | Inspect unresolved cost records before reconciling them. Same agent rule as `cost`. |
| `send <address> [--session <name>] [--json] [--detach]` | Send stdin to that node; session defaults to `main`. `--detach` starts the call in the background and returns at once with `run <id>` (see "Waiting, routing and accepting results"). |
| `runs wait <run-id> [--timeout <seconds>] [--json]` | Wait for a detached call to end (default 90 s, at most 600). Prints what the foreground call would have printed and exits with its code; exit 10 = still running, wait again; nothing is stopped. An agent may wait for runs it started and for runs on its strict descendants. |
| `runs cancel <run-id> [--json]` | Stop a detached call: its process tree is killed by the run's own pids. Only its starter or the owner; any other agent exits 1 before anything is touched. Exit 0 stopped and confirmed (the run ends failed, exit 12); 9 not confirmed (its session lock is flagged suspected-orphan, nothing released); 11 already finished; 4 lost (no live process proven, nothing killed); 3 unknown run id. The cost of a stopped call is unknown until acknowledged. |
| `runs result <run-id> [--json]` | Read a detached call that has ended, without waiting: its result and exit code; exit 10 = not finished yet. Same reach as `runs wait`. |
| `up <address> [--session <name>] [--json]` | Forward stdin to its parent; a root forwards to the user without a backend call. An agent may name only its own address (it forwards its own message to its parent). |
| `relay <address> --to <child-or-contact> [--session <name>] [--json]` | Ask the peer using stdin, then feed its answer back through the caller. |
| `delegate task <address> --task <slug> [--task-var key=value ...] [--session <name>] [--json] [--detach]` | Hand a brief to a node below the caller (brief body on stdin). Same as `send --task`, plus provenance: the brief and the prompt record name the delegator and the chain of nodes; `--json` adds `delegated_by` and `chain`. An agent may name only a strict descendant; the owner any node. |
| `delegate area <address> --role "..." [--model <name>] [--effort <level>] [--from <address>] [--backend <name>] [--backend-opt key=value ...] [--reason "..."] [--json] [--handoff --operation <UUID> --topic <text> --overview <text> --boundaries "a;b" --notes <path,...>]` | An agent asks for a NEW node directly below itself. Nothing is created: the request is recorded in the caller's passport and journaled, and the exit code is 5 (pending); `--json` prints the pending request as one document. Backend and options default to the caller's `main` session (the owner's `policy-unenforced=ack` is never inherited); a Claude id is the default model, another backend needs its own `--model`. The same refusals as `new` are checked now, so an impossible backend or a child name colliding with the parent cell's reserved path (any non-root segment, including ancestors) is refused with nothing recorded. Safe-looking descendants beneath a legacy collided ancestor are also refused. `--from` must lie in the requester's own subtree (the requester and the nodes below it), so a charter is never taken from outside it. `--handoff` selects a separate handoff request and requires `--operation <UUID> --topic <text> --overview <text> --boundaries "a;b" --notes <path,...>`; the first task is read from stdin, and `--role` defaults to `Specialist: <topic>`. The immutable ID/plan may be retried only exactly. The recipient may accept or reject during processing of the first task; owner-map finalization is held until the paid first-task call returns successfully and a durable `task_sent` is recorded. It snapshots selected notes and journals to the sender's senior; no child is created and exit 5 means pending. Ordinary request backend, option, limit, and `--from` checks still apply. The owner creates ordinary nodes with `new`. |
| `area list [address] [--json]` | Pending area requests, with the backend each one asks for. An agent sees its own and its direct children's (no address = its own view); the owner sees all, or the requests of `<address>` and its direct children. `--json`: schema 1. |
| `area approve <address> [--model <name>] [--effort <level>] [--backend <name>] [--backend-opt key=value ...] [--handoff <operation-id>]` | An ordinary request births a node through the same checks as `new`, all re-checked now, and is removed on success. For a handoff reservation, the exact required `--handoff <operation-id>` routes through journaled birth/copy/first-task delivery; missing or wrong IDs are refused before birth. `--backend` / `--backend-opt` override ordinary request values. Only the owner may pass `policy-unenforced=ack` (it accepts a restrictive policy the backend cannot enforce); an agent decider is refused and the message names the keys. The owner may always decide; an agent only as the requester's direct parent, never its own request. Any colliding non-root segment or ancestor is refused before any write or backend call (an already-pending legacy request stays pending). |
| `area handoff diagnose [address] | status|accept|reject|finalize <operation-id> [--reason "..."]` | Status is model-free: no backend call, and only the sender/recipient can read private operation state. `diagnose` is the read-only knowledge diagnostics pass (no model call, no writes; findings exit 4; `private_state_absent` is informational — dev/docs/knowledge/area-handoff-diagnostics.md) and is the only action that accepts `--json` (the schema-1 findings document). The recipient accepts/rejects after task delivery; only the senior finalizes an explicitly accepted receipt. Unknown paid-call outcomes (birth or first-task delivery) fail closed; do not retry charged work and resolve from durable evidence. |
| `area refuse <address> --reason "..."` | The senior removes the request; no node is created. Same decider rule as `area approve`. The requester is told in its own prompt journal. |
| `area return preview <address> --notes <path,...> [--to <parent>] [--topic <text>] [--on-conflict fail\|skip] [--resolve <path>=skip\|<path>] [--json]` / `area return request <address> --operation <UUID> --notes <path,...> [--to <parent>] [--topic <text>] [--on-conflict fail\|skip] [--resolve <path>=skip\|<path>] [--json]` (aliases `prepare`/`propose`; shorthand `area return <address>` with `--operation`/`--notes` flags; `--resolve` is repeatable) / `area return status\|accept\|reject\|resume\|rollback <operation-id> [--reason "..."] [--json]` (aliases `approve`/`confirm` → accept, `refuse`/`decline` → reject, `apply`/`finalize`/`continue` → resume) | Model-free the whole way: no backend call, no paid stage. `preview` is read-only. `request` records an immutable plan in the specialist's private `_meta/area-returns` and exits 5 pending — the exact same ID and plan retry idempotently, a different plan under the same ID is an operation conflict (exit 4). Only the specialist itself (or the tree owner) may request; accept/reject only by the direct parent or the tree owner; status/resume/rollback by either party or the owner. Hard blockers refuse with exit 4 (live children, open handoff operations, pending requests, unsafe paths, note conflicts, a changed source note, identity drift); the requester's own live session lock, open briefs or detached runs ride the pending request as visible findings without blocking fixation and keep blocking accept/resume until cleared. On acceptance the selected notes are copied create-only to the parent's `notes/` (the specialist originals are never deleted or changed), a portable owner map is published at `<parent>/notes/area-handoffs/<operation-id>.md`, and the former specialist's passport and portable profile (`agent.ktav` on a format-7 tree, legacy `node.json` otherwise) become retired through the shared retire/unretire primitive (`lib/lifecycle/session-lifecycle/cell-retire.js`: lifecycle mutex, open-session locks, passport `node_id`/`competencies`/`boundaries`, profile rollback on passport failure) — memory and history kept, nothing deleted. Every portable result is committed per the cell commit policy before its done journal row (`area return: <id> returned notes`, `area return: <id> owner map`, `retire: mark cell retired`, `area return: <id> rollback` on rollback), including on retry after an interruption and when the files already exist uncommitted. `resume` reconciles an interrupted apply from the per-operation journal and re-attempts any commit a crash skipped; at most one unfinished return exists per specialist (request and fresh accept of a second ID refuse `area_return_operation_conflict` without touching the running one); `rollback` reverses an UNCOMPLETED apply after a byte-exact preflight (completed, rejected and pending operations are refused where applicable; refusals report `work_started`/`partial` honestly when durable work already exists). Specialist write/commit failures and refused parent commits are typed too (`area_return_conflict`/`area_return_locked` with honest `work_started`/`partial`) and the next resume completes them. `--json` is accepted for EVERY action (schema 1); `--output-format json-v2` follows [json-output.md](references/json-output.md). `area handoff diagnose` also verifies portable return evidence. See `dev/docs/knowledge/area-return.md`. |
| `move preview <src-address> [new-parent-address] [--json]` | Read-only preview of moving a subtree (no new-parent = move under the `.agents` root; owner-only scope rules like diagnose). Never moves anything: lists the old -> new address map, address collisions, child-limit pressure, external parent/child/contact links, open handoff operations, active detached runs, pending requests and cwd-bound sessions. Blocker findings exit 4; `--json` is schema 1. Applying the move is `move apply` (#46), below. |
| `move apply <src-address> [new-parent-address] [--json] [--resume]` / `move rollback <src-address> [--json]` | Owner-only, and they DO change the tree: apply executes the verified preview plan resumably (`--resume` is a `move apply`-only flag and continues an interrupted run), rollback reverses an UNCOMPLETED apply run (a completed move is never rolled back here); apply re-stitches external links, closes moved open sessions terminally (`moved to <new>`) and removes the moved leaf's short name from the old parent's `children[]`. Apply/rollback also carry the address's private `_meta/local.ktav` section with the subtree (destination/conflict refusal before any writes; rollback returns the current section, preserving fresh edits; no nested config mutex). |
| `contacts list [address] [--json]` | Inspect directional contact aliases. An agent gets its own subtree (no address) or any node inside it. |
| `contacts add <address> --name <alias> --peer <peer-address>` | Add an existing peer. Owner only. |
| `contacts remove <address> --name <alias>` | Remove an alias. Owner only. |
| `task list [address] [--json]` | Inspect open and closed briefs. |
| `task resolve <address> <slug-or-name>` | Resolve one open brief unambiguously. |
| `task done <address> <brief-name-or-slug> --checkpoint <sha256> --verification <text> --ci <passed\|failed\|absent> [--knowledge <doc-id>@<sha256>] [--no-knowledge <reason>] [--claim <token>] [--confirm <cell-relative-file>@<sha256>]` | Model-free acceptance of a task by its delegator, verification report on stdin. All of these are required: the CURRENT revision of `<address>/checkpoint.md` (saved with `checkpoint save`; that record is kept as the executor's claim), what you verified, the CI result (`absent` is recorded as NOT verified by CI; `failed` refuses), and exactly one of repeatable `--knowledge` (a changed charter/note/decision of that node at its current revision) or `--no-knowledge <reason>` (a small fix needs no empty note). Missing or stale values refuse before any write. Repeating the identical request after an interruption only finishes the commit. See `dev/docs/knowledge/task-close.md`. |
| `task update <address> <brief-name-or-slug> [--goal <text>] [--criteria <list>] [--depends-on <list>] [--status <planned\|in_progress\|blocked\|handoff\|review>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]` | Model-free: extend an existing OPEN task brief with the stable assignment fields (goal, criteria, dependency task doc IDs, status, next step, knowledge links) stored in a managed Ktav body region plus a deterministic stable task ID/metadata (legacy briefs adopted in place, author text preserved); repeated identical call is an exact no-op, new `--attempt` records only private executor/worktree/attempt state under ignored `_meta/<address>/task-memory.json`; `--links` updates metadata links; never creates, moves or closes a brief (see `dev/docs/knowledge/task-memory.md`). A slug, filename or `tasks/<name>` reference is resolved to the existing brief filename before validation; an agent may name its own node or a descendant, the owner any node; metadata owner is the trusted caller (never the target address) and a deterministic-id collision refuses `id_conflict`. |
| `recovery show <address>` | Model-free, read-only summary for a (new) leader: checkpoint goal, next step, decisions, blockers, last confirmation, open tasks, indexes, claims, attempts, Git and executor state of the node's subtree. Takes no control, launches nothing; a clean clone states that local state is unavailable. See [recovery.md](references/recovery.md). |
| `recovery claim <address> [<brief>] [--attempt <id>] [--take-over <epoch>]` | Take control of one open task brief, or of the area checkpoint without `<brief>`. Prints a one-time claim token (text output only; the MCP tool `recovery_claim` returns the same text). A held claim moves only with `--take-over` naming the observed epoch (exit 7 otherwise). |
| `recovery release <address> [<brief>] --claim <token>` | Hand control back. The target stays fenced: the next writer claims it. |
| `checkpoint save [--area <area>] [--goal <text>] [--done <list>] [--decisions <list>] [--blockers <list>] [--verification <text>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]` | Model-free: save the agent-formulated checkpoint (goal, done, decisions, blockers, verification, next step, knowledge links) into `<area>/checkpoint.md` metadata plus a managed Ktav body region, preserving author text; deterministic doc ID for legacy/absent files; navigation/index/Git policy through the unchanged knowledge publication service; executor/worktree/attempt kept only in ignored private `_meta/<area>/task-memory.json`; repeated identical call is an exact no-op; no stdin. A specialist defaults to its own area (other areas refused); the owner must pass `--area`; trusted author context (owner, explicit agent, worktree) is validated in the shared service before access. See `dev/docs/knowledge/task-memory.md`. |
| `session list [address] [--json]` | Inspect session names, backend and state. |
| `session new <address> <name> [--from <session>] [--memory] [--title "..."] [--backend <name>] [--backend-opt key=value]` | Make a named session; may invoke the backend. `--memory` starts a fresh session from the cell's file memory (role, child map, note index, task references, bounded recovery summary) with no resumed or forked conversation; see [sessions-and-compact.md](references/sessions-and-compact.md). |
| `session close <address> <name>` | Close a session while preserving history. |
| `compact <address> [--session <name>] [--backend-opt key=value]` | Condense the charter and create a fresh backend session; normally two calls. |
| `retire <address>` | Make a node unwakeable; retain memory and history. |
| `locks list [address] [--json]` | Inspect busy, stale and suspected-orphan state, including incomplete births. An agent gets its own subtree (no address) or any node inside it. |
| `config get` | Read tree-wide default limits and the tree policy: engine defaults overlaid with the tracked portable `.agents/config.ktav`, then the private ignored `.agents/_meta/local.ktav` (tree keys, then the per-address section), on a format-7 tree. Legacy `_meta/config.json` is normalized in memory read-only. |
| `config set [--depth-max N] [--fanout-max N] [--budget N\|off] [--hand-worker <alias>] [--policy key=value] [--prompt-retention local\|off\|tracked] [--cell-commits current\|task\|off]` | Values go to the Ktav layers: portable keys (`--depth-max`, `--fanout-max`, `--budget`, `--hand-worker`, `--cell-commits`) are written to tracked `config.ktav`; private keys (`--policy`, `--prompt-retention`) are written to ignored `_meta/local.ktav`; per-address local settings (model, effort, limits, activation, session backends) go to that address's section in `_meta/local.ktav`, not the passport. Requires a format-7 tree: a legacy layout or a tree with nodes below format 7 is refused before any lock or write — run `migrate --check`, then `migrate`; an empty tree bootstraps format 7 first. A portable-key set also updates the same key in an existing migrated `_meta/local.ktav` override (comments preserved) so the explicit owner change takes effect. Prompt retention defaults to `local`; `tracked` explicitly publishes raw prompt text and revealing names to Git. Legacy `--prompt-journal on\|off` remains accepted with a warning (`on` maps to local). Legacy config is mapped in memory on read and is written back only by a subsequent explicit `config set` on a migrated tree. |
| `request-limit <address> --field <field> --value <value> --reason "..."` | Record a request; it does not raise the limit. An agent may name only its own address. |
| `limits approve <address> --field <field> --value <value>` | Apply an authorized limit change. Fields: `depth_max`, `fanout_max`, `budget_usd`. |
| `migrate --check [--portable <field,field>]` | Read-only: print the tree format and the engine format, and report any pre-existing node address colliding with a reserved root name, service path, or parent cell's reserved path (including nested paths) without renaming or changing anything. Also read-only validates the settings move: unsupported legacy fields, mixed layout, and an interrupted in-progress settings migration record (`migration needed: an interrupted settings migration record is still in progress; run "migrate"`). It also reports pending profile migration (legacy `node.json` profiles to convert to `agent.ktav`, and passport local settings to move into `_meta/local.ktav` address sections) without changing anything. Exit 1 when a migration is needed, the tree is newer than the engine, or a collision exists. An optional owner-chosen `--portable depth_max,fanout_max,budget_usd,hand_worker,cell_commits` previews publishing only those legacy fields; without it legacy settings stay private. |
| `migrate [--portable <field,field>]` | Upgrade the tree to the engine's format. Format 7 turns `_meta/config.json` into a tracked format fence only; tracked portable `config.ktav` starts with only `format_version`; ALL legacy settings stay in private ignored `_meta/local.ktav` unless the owner explicitly chooses portable fields with `--portable depth_max,fanout_max,budget_usd,hand_worker,cell_commits` (only chosen legacy fields move to `config.ktav`). Before writing the private snapshot/record/local layer, the project `.gitignore` is first refreshed to the Ktav private-path rules while the legacy fence stays ignored, and private snapshot/record/local paths must be untracked and ignored under those target rules (so `git add -A` cannot publish them). Original legacy bytes are kept as a private snapshot under `_meta/settings-migration/`; effective settings equality is verified before switching; each write (config/local/fence) is hash-verified before continuing; the run is resumable; project `.gitignore` refreshed to `.agents/_meta/*` plus `!.agents/_meta/config.json`, with the fence exception `!.agents/_meta/config.json` added only after the format fence is switched; exit 7 on live node locks; no-op when current. After the tree reaches format 7 the same run also migrates profiles: legacy `node.json` becomes `agent.ktav` (schema version and identity preserved, round-trip validated) and moved passport local settings become `_meta/local.ktav` address sections, with a private snapshot+record under ignored `_meta/settings-migration/` (`original-profiles.json`, `profiles-record.json`); private paths are git-protected before writing; the profile stage is resumable (`in_progress`) and hash-verified. |
| `migrate --rollback` | Owner-only: undo the recorded settings migration. Profile migration is rolled back first: an explicit resumable `rolling_back` phase verifies the files still match the planned post-migration state and refuses over newer changes (record untouched); the exact original `node.json`/passport/`local.ktav` bytes are restored with permissions 0644/0600/0600 (or created files are removed), then the settings rollback proceeds if its record exists. The rollback records an explicit resumable `rolling_back` phase before deleting/restoring anything, so a crash between deletions/restoration and the final `rolled_back` record is retried idempotently by running rollback again; own deletion is accepted only after `rolling_back` (external missing/changed files refuse); forward `migrate` refuses while a rollback is unfinished. Restores exact original legacy `_meta/config.json` bytes when snapshot/current hashes match and writes that restored private original with private permissions (0600); idempotent (`settings rollback is already complete`); exit 7 while any node lock is live. Git privacy preconditions (untracked `config.ktav`/fence, ignored fence when original present) apply on both switched and pre-switch branches; Git checks fail closed (unexpected status such as 128 is never treated as untracked/ignored; a parent repository is detected); a failed restore-bytes check leaves the record in `rolling_back` for retry. |
| `index sync [--output-format json-v2]` | Owner-only, model-free: bind the stored snapshot revision first (an unsafe stored snapshot path refuses before discovery), then discover ALL structurally allowed memory areas (clean-clone safe — no `_meta`/passports needed; allowed dot names such as `.team` and `root/.team` are included while known private/service/tool directories are skipped before any probe; legacy `node.json` and Ktav `agent.ktav` are recognized by filename only, any multiple/case-variant profile is a conflict, and a decisions-tree directory with a profile but no `charter.md` refuses as ambiguous), then diff-and-publish the derived Markdown index snapshot with `completeAreas: true` and the bound revision. A concurrent writer that changes the snapshot after binding is refused `stale_write`, leaving the newer snapshot intact; discovery/validation refusals never publish. The snapshot lives at the ignored `.agents/_meta/markdown-index.json`; documents and `verified` are never edited. `--json` is not accepted; `--output-format json-v2` returns a safe schema-2 projection (areas, allowlisted change rows, revisions only). |
| `index rebuild [--output-format json-v2]` | Owner-only, model-free: the same revision binding and fail-closed discovery as `index sync`, then rebuild the index snapshot from scratch over the complete discovered area list (works after snapshot loss or corruption; never edits documents or `verified`). Same `stale_write` refusal against a concurrent newer snapshot, same ignored `.agents/_meta/markdown-index.json` snapshot, no `--json`, `--output-format json-v2` safe projection. |
| `integrity check [--owners <list>] [--sources <list>] [--output-format json-v2]` | Owner-only, model-free, read-only: re-reads the full bytes of every discovered memory document (never size/mtime) and independently checks them against the stored derived snapshot. Reports the findings matrix with codes and severities (`duplicate_id`, `path_case_conflict`, `invalid_document`, `stale_link`/`ambiguous_link`, `stale_superseded_by`/`ambiguous_superseded_by`, `unknown_owner`, `missing_source` (warn-only), `index_mismatch`): warnings-only still exits 0, any error exits 1. Clean-clone safe (no `_meta`/passports needed). No `--json`; `--output-format json-v2` returns a safe schema-2 projection. |
| `integrity repair [--confirm <plan-id>] [--owners <list>] [--sources <list>] [--output-format json-v2]` | Owner-only, model-free: without `--confirm`, a read-only repair PREVIEW (plan id, change list, findings — writes nothing). With `--confirm <plan-id>`, applies the CURRENT plan: a stale plan is refused without writing; the snapshot revision is bound before discovery and re-checked after discovery and after preview, so a concurrent publish is refused `stale_write`; only the derived snapshot is repaired and author documents/`verified` are untouched; unchanged applies write nothing. `--owners`/`--sources` (comma-separated; absent = facts unavailable, empty string = authoritative empty list) must be consistent between preview and apply. Exit 0 on success; exit 1 on errors; `snapshot_locked` exit 7. |
| `doctor [--owners <list>] [--sources <list>] [--output-format json-v2]` | Owner-only, model-free, read-only portable-memory summary: snapshot status, area/document counts, error/warning counts and whether a repair is needed (distinct from the installer's `subagent-tree doctor`). Same absent-vs-empty `--owners`/`--sources` semantics, clean-clone safe; errors exit 1, warnings-only exits 0, `snapshot_locked` exit 7; no `--json`. |
| `knowledge impact --base <ref> [--owners <list>] [--sources <list>] [--output-format json-v2]` | Owner-only, model-free, read-only: map tracked working-tree changes since `<ref>` to portable notes/owners (renames both endpoints, copies destination only, deletions included) and list discovered areas without a declared owner. Structural document errors exit 1 (blocking); `possibly_stale`/`missing_source` are warnings (exit 0). Never reads or writes the local snapshot, never edits documents or `verified`, never starts agents/models; a clean clone without `_meta`/passports works. Missing `--base` or an unresolved base refuses explicitly, never a clean pass. `--owners`/`--sources` are comma-separated (absent = facts unavailable, `""` = authoritative empty list). No `--json`; `--output-format json-v2` returns a safe schema-2 projection. |
| `knowledge save [--area <area>] --id <doc-id> [--key <key>] [--kind <kind>] [--expected-revision <sha256\|null>] [--links <list>] [--sources <list>] [--superseded-by <doc-id\|null>] [--verified <json>] [--output-format json-v2]` | Model-free: create or update a knowledge document by stable ID. Optional `--key`/`--kind` select the destination (`notes/<key>.md`, `decisions/<key>.md`, `tasks/<key>.md`, `charter.md`, `checkpoint.md`); `--expected-revision` is the CAS content hash (literal `null` for a create). `--links`/`--sources` are comma-separated (or a JSON array; `""` = empty list); `--superseded-by` accepts `<doc-id>` or `null`; `--verified` is a JSON object or null. The markdown body is raw UTF-8 stdin (untrimmed; empty stdin omits the body, so a metadata-only update preserves the author body — an empty body cannot delete a body through this CLI, and a create/decision without a body is refused). A specialist writes only its own area (`--area` defaults to its address; another area refuses); the owner must name `--area`. No `--json`, no `--path`/`--owner`/`--body`. Exit 0 published/unchanged, 1 partial or refusal, 7 `publication_locked`; see `dev/docs/knowledge/knowledge-write-cli.md`. |
| `knowledge link [--area <area>] --source <doc-id> --target <doc-id> [--expected-revision <sha256\|null>] [--output-format json-v2]` | Model-free: append the target's stable ID to the source document's `links`. Same area authority as `knowledge save` (the target may live in another area, read-only); same exit codes; stdin is not read. |
| `knowledge archive [--area <area>] --id <doc-id> --superseded-by <doc-id> [--expected-revision <sha256\|null>] [--output-format json-v2]` | Model-free: mark a document superseded by a unique replacement ID (metadata-only; no move/rename). `--superseded-by` is required; `--superseded-by <doc-id>` names the unique replacement (a null/empty value is refused). Clearing an existing `superseded_by` is a `knowledge save` update with `--superseded-by null`. Same area authority and exit codes; stdin is not read. |
| `decision record [--area <area>] --id <doc-id> --key <key> [--links <list>] [--sources <list>] [--superseded-by <doc-id\|null>] [--verified <json>] [--output-format json-v2]` | Model-free, create-only: record a decision at `decisions/<key>.md` with a stable ID. Body on raw UTF-8 stdin (a body is required). An identical retry is an exact no-op; any divergence refuses `already_exists`. Same area authority and exit codes. |
| `knowledge move preview\|apply\|resume\|rollback [--id <doc-id>] [--to <area>] [--area <area>] [--plan <sha256>] [--operation <uuid>] [--output-format json-v2]` | Model-free, preview read-only and returns a plan id; `apply` requires the current `--plan` id. Moves ONE note document (`notes/`) between areas keeping its stable ID, recomputing relative body links and both navigation indexes; state lives in the journal `_meta/knowledge-moves/`; `resume`/`rollback` take `--operation <uuid>` (rollback only an interrupted operation). Authority: tree owner any area, specialist its own area only, so a move between areas is the owner's; a destination or incoming link outside the caller's authority surfaces as a `blocked` obstacle before any write. Shared §8 publication mutex; git policy respected; exit codes 0/1/7; no `--json`; see `dev/docs/knowledge/knowledge-move.md`. |
| `mcp` | Optional stdio MCP server, started by a harness that the user configured, not from a turn (it runs until stdin closes): tools `checkpoint_save`, `task_update`, `knowledge_save`, `knowledge_link`, `knowledge_archive`, `decision_record`, `knowledge_move_preview`, `knowledge_move_apply`, `knowledge_move_resume`, `knowledge_move_rollback`, `task_done`, `recovery_show`, `recovery_claim`, `recovery_release` run the commands above with the same access rules, codes and `json-v2` document (`recovery_claim` also returns the CLI text with the one-time token, only there). Takes `--cwd`/`--agents-root` only; installing connects nothing and the CLI needs no MCP. See `dev/docs/knowledge/mcp.md`. |
| `profile export --agents-root <tree> [--dry-run]` | Inspect format-5/6/7 passports and propose minimal portable profiles without model calls: `agent.ktav` on a format-7 Ktav tree, legacy `node.json` on format-5/6 trees; updates keep the existing file kind. Dry-run is default; writes require `--apply --confirm-root <exact-root>`. Unknown schemas, conflicts or links stop export; missing role/state requires owner-supplied confirmation. |
| `profile restore --check --agents-root <tree>` | Read-only validation; owner-only `--apply --confirm-root <exact-root>` creates missing local passports from stable ID, role, state and portable competencies/boundaries (schema 1 imports the two new lists as empty). Profiles may be `agent.ktav` (format-7 trees) or legacy `node.json`; having both for one address refuses. IDs and fields stay matched across clone export/restore. |
| `profile configure <address> --backend <name> --model <name> --depth-max N --fanout-max N --budget N` | Owner-only local activation for an active restored profile; no backend call. Local activation/settings go to the address's private section in `_meta/local.ktav`, not `passport.json` (readers overlay the section; a disagreement fails closed). After any required `migrate`, run this before `session new`; it stores the local model and safe default effort (`low`), then pins both backend and model for its first explicit session and rejects conflicting overrides. |
| `profile update <address> --competencies "a; b" --boundaries "c; d" [--json]` | Owner-only explicit update of portable search fields. Both flags are required; an empty value clears a list. Values are short plain-text entries, not notes or authority. Writes the existing portable profile kind (`agent.ktav` or legacy `node.json`). Does not modify charter/notes or call/wake a backend. |

Inspection commands make no backend calls, although some reconcile journals or
lock bookkeeping. Answer from them when possible. `send`, `up`, `relay`,
`delegate task`, `area approve` (it births a node), `session new` and `compact` can incur cost. Honor the user's selected node,
session and spending authorization; do not create extra agents or raise limits
to get around a refusal. New nodes use [agent-new](../agent-new/SKILL.md).

Who may run what. The engine decides the caller (`lib/foundation/state/caller.js`):
`AGENT_TREE_CALLER` in the environment if set, else a working directory inside an
existing cell, else the owner (the user or the harness). Under tree policy
`agent_engine=allow` an agent is told to run the engine itself, with
`AGENT_TREE_ENGINE`, `AGENT_TREE_PROJECT`, `AGENT_TREE_ADDRESS` and
`AGENT_TREE_CALLER` set. An agent is refused with exit 1: `new` (an agent asks for a
node with `delegate area` instead; this covers the `--budget`, `--depth-max` and
`--fanout-max` flags too), `config set`,
`limits approve`, `migrate` (not `migrate --check`), `index sync`,
`index rebuild` (`index` is local-only: it never calls a backend or a model),
`integrity`, `doctor`, and `knowledge impact` (`integrity check|repair`, `doctor`
and `knowledge impact` are the portable-memory commands; they never call a
backend or a model). The other knowledge/decision commands — `knowledge save`,
`knowledge link`, `knowledge archive`, `knowledge move` and `decision record` —
are NOT owner-only: a specialist may run them for its own area and the tree
owner for any area, and the knowledge module itself enforces that authority
(see the module-authority note below).
`locks release`,
`locks clear-git-orphan`, `cost acknowledge`, `contacts add`, `contacts remove`, and any `--policy`.

Node reach: an agent is refused with exit 1, before the node is read, when it names a
node outside its reach (the message names the rule). The owner is never restricted.
- Strict descendants only, never its own node: `send`, `relay` (the asked node, and
  the contact if `--to` names one), `delegate task`, `delegate area` (a direct child only),
  `area approve`, `area refuse` (the caller must also be the requester's direct parent),
  `task open`, `task done`, `task resolve`, `task list`, `retire`. `task done` on its
  own brief stays refused: the delegator verifies the work and closes the brief.
- Its own node or a descendant: `session new`, `session close`, `session list`,
  `compact`, `task update`, `recovery show`, `recovery claim`, `recovery release` (an
  area checkpoint is claimed only by the area itself or the owner).
- Its own node only: `up`, `request-limit`, and `area list` (no address: its own requests
  and its direct children's). An agent forwards its own message to its parent and asks
  for its own limits.
- A detached run (`runs wait`, `runs result`): the run's starter may read it, and so may
  an agent above a strict descendant the run ran on; the owner any run. The refusal is the usual reach message.
- Its own node or a descendant, refused with the `subtree` message ("is outside your
  subtree"): `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`,
  `contacts list`. Without an address, `tree`, `runs`, `cost`, `cost unresolved`,
  `locks list` and `contacts list` cover the agent's own subtree.
- `task list` and `session list` need an address for an agent.

`subtree` has the same rule. Not confined: `config get` (tree-wide defaults, no node)
and `migrate --check` (format only). Some commands enforce their scope inside their own
module rather than through this shared reach gate: `area return` checks preview against the
caller's subtree, restricts `request` to the specialist itself, `accept`/`reject` to the
direct parent (or the tree owner), and `status`/`resume`/`rollback` to the operation's two
parties or the owner. The same applies to `knowledge save|link|archive`,
`knowledge move` and `decision record`: authority is enforced inside the
knowledge module (a specialist defaults `--area` to its own address and any
other area refuses `forbidden`; for `knowledge move` the source area comes
from `--area` and the destination and every incoming-link area are checked per
real discovered area — a specialist may write only its own area, not its
descendants, and the tree owner must name `--area`),
so no reach-table row is needed for them; `knowledge impact` stays owner-only.
`task update` names the target cell directly (reach: the agent's own node or a
descendant, the owner any node); the shared service re-checks the same
own/descendant rule before any lock or read and uses the trusted caller
context (`{ owner, agent, worktree }`, with `agent: null` only for the tree
owner) as the document metadata owner — never the target address and never the
raw brief reference. `checkpoint save` follows the knowledge module area
authority (a specialist defaults `--area` to its own area; the owner must
pass `--area`).

This is a guard rail against accidents, not a security boundary: an agent with a
shell can still edit files, and leaving its cell with `cd` makes the engine see
the owner.

## Durable tasks

Use a task brief for substantial work. All commands still need `--cwd "<PROJECT>"`.

```sh
# Create and immediately dispatch a new brief; brief body on stdin.
node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"

# Or prepare first (no backend call), then dispatch; empty stdin for the second command.
node "<ENGINE>" task open backend/db --slug schema --cwd "<PROJECT>"
node "<ENGINE>" send backend/db --task-file "tasks/<printed-filename>.md" --cwd "<PROJECT>"

# Continue the same open brief; follow-up message on stdin.
node "<ENGINE>" send backend/db --task-resume schema --reason "address review findings" --cwd "<PROJECT>"

# The executor records its claim (the output prints the checkpoint revision).
node "<ENGINE>" checkpoint save --area backend/db --done "schema added" --verification "unit tests in CI" --cwd "<PROJECT>"

# After verifying the work, accept it; verification report on stdin.
node "<ENGINE>" task done backend/db schema --checkpoint <revision> --verification "reviewed the diff" --ci passed --no-knowledge "no reusable knowledge changed" --cwd "<PROJECT>"
```

`task open` prints the created `tasks/...` path on stdout and a status message
on stderr; use that actual path. Read the brief file if its contents need review.
`--task`, `--task-file` and `--task-resume` are
mutually exclusive. An existing open slug requires resume, not another creation.
Closing moves the brief into `tasks/done/` and records the report, the executor's
claim (the pinned checkpoint) and your acceptance as separate sections; include what
the agent delivered and what you verified. Do not mark it done solely on the
agent's claim, and never report `--ci passed` without a CI result you actually saw.
Under `cell_commits=task` the owner's close also commits the changed `checkpoint.md`
and `--knowledge` documents (plus `index.md` when `--confirm index.md@<sha256>` is
given); an agent's close leaves them uncommitted for the owner. Task writes/closure and agent turns can create commits in the
project repository, limited to the agent's own folder (`config set --cell-commits off` stops them). Under `cell_commits=task` nothing commits per turn, at `task open` or at birth: `task open` accepts repeatable `--track <cell-relative-file>[@<sha256>]` (at most 8 per task; cell-relative, forward-slashed, safe segments, at most 200 chars, not `tasks/…` or `_meta/…`, not inside a child cell, an existing regular non-symlink file; the file's sha256 is recorded at open; a file with uncommitted changes at open is refused in the plain form — the engine cannot attribute pre-existing changes — unless the owner pins the exact baseline with `@<64-hex sha256>`), and `task done` commits the brief (post-move `tasks/done/<name>`, pre-move `tasks/<name>` only if it still exists and holds no staged version) plus tracked files whose content changed since open, whose attribution is unambiguous, and whose exact final bytes the close CONFIRMS with repeatable `--confirm <path>@<64-hex-sha256>` (OWNER-ONLY — an agent caller is refused with exit 1 before any write; agents close plain and never confirm bytes; task mode only; refused before any write under `current`/`off`, and for a path no open binding tracks) — the open-time `--track` hash proves only the baseline, so a manual owner edit after a clean-at-open bind, a hash that does not match the current content, and deletions are NEVER committed: they are reported on stderr ("unconfirmed by the close, kept uncommitted …") and their bindings stay retained flagged `contested`-unconfirmed (never pruned; they do not block other tasks — only a co-tracked ambiguous binding does; a brief path with staged content is excluded and a refused shared file keeps its binding flagged `contested` so closing both overlapping tasks refuses both), the close publishes through git plumbing (hash-object --stdin --path — bytes as git would store them, attributes honored → level-by-level mktree merge of the ROOT tree preserving every foreign entry and mode, refusing non-UTF-8 names → commit-tree → ONE atomic update-ref; a staged change on a task path whose blob differs from HEAD refuses BEFORE publication with no pending; the full new index is PREPARED OUTSIDE the real index (the current index bytes are copied first and the `ls-files -s --full-name -z -- ':/'` capture is derived from that same copy, so the capture and the bytes can never disagree), then installed atomically under EXCLUSIVE ownership of `<gitDir>/index.lock` ('wx' write of the prepared bytes) after ONE CAS update-ref — drift after the close shows as unstaged, never staged; a TEMPORARILY busy index (the exclusive create hits an existing lock) records a pending retry at the next close, a stale (meanwhile-changed) index refuses with no pending, a rename failure leaves the commit published but the index unaligned with a quoted manual-command diagnostic, and an unconfirmed kill at update-ref is reported as an unknown outcome with no retry; an unborn repository refuses cleanly with no pending; a bytes-changed-before-publication refusal records no pending), and pending retries commit only byte-identical versions with an unchanged index; anything else is reported on stderr and left for the owner's manual git commit; they do not merge changes into the user's branch.

### Checkpoints

- Update the checkpoint (`checkpoint save`) on a stage change, when a blocker
  appears or resolves, at handoff, and before normal task completion when the
  state changed.
- The engine records only observed facts (IDs, revisions, attempt timestamps);
  the agent formulates the meaning (goal, done, decisions, blockers,
  verification, next step, knowledge links). Unreported thoughts can be lost
  on a crash; only explicitly reported state is persisted.
- No model or backend call is made, and the installer and the commands create
  no active background job, timer, cron or daemon — for long work the
  supporting harness calls `checkpoint save` at its own interval.
- Recovery reads the published Markdown and manifests without an original
  TaskList; clean clones lack the private `_meta` state. Retries are
  idempotent. See `dev/docs/knowledge/task-memory.md`.

### Taking over from a previous leader

Run `recovery show <address>` first. Do not repeat a launch or external action
whose outcome is unknown. Then `recovery claim`, write with `--claim`, and
before handing over `checkpoint save` and `recovery release`. The same CLI
serves Claude Code, Codex, OpenCode and Rush; see
[recovery.md](references/recovery.md).

New briefs can render `{{variables}}` from `.agents/<address>/preamble.md`, falling
back to `.agents/_meta/preamble.md`. Pass repeatable `--task-var key=value` only
with `send --task`, `delegate task` or `task open`. Missing and unused variables are refused.

`delegate task` is for handing work down the tree: the brief names the delegator
(`user` for the owner, else the caller's node) and the chain of nodes it passes
through, and the prompt journal copies it into each node of that chain. It waits for
nothing and creates no node: a busy target answers with exit 7.
`--task-file` and `--task-resume` use already-rendered rules and reject this flag.

## Prompt journal

Every prompt sent to a node through `send`, `up`, `relay` or `delegate task`, every
area request and decision (`delegate area`, `area approve`, `area refuse`; kinds
`area_request` and `area_decision`), and every ASK_SIBLING question the engine routes
through `up`, is written to disk before the backend runs. A decision is written into
the requester's copies, so the requester learns the outcome from its own cell.
Each node on the tree path from sender to recipient gets its own copy at
`.agents/_meta/<address>/prompt-journal/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` by default (local
mode; `.` for `/`; `user` for the owner). Thus root `prompts` stores its passport at
`_meta/prompts/passport.json` and copies below `_meta/prompts/prompt-journal/`; root
`_prompt-journal` remains a valid address with its passport at
`.agents/_meta/_prompt-journal/passport.json`. The header gives kind, sender, chain,
session, time with UTC offset, caller and, for a task brief, the brief file. Answers
are not journaled. A copy that cannot be written is a stderr warning; the message
still goes.

Prompts are not committed in local mode; `tracked` explicitly writes raw text and
revealing file names into Git. On a format-7 tree private retention lives in ignored
`.agents/_meta/local.ktav`; the project `.gitignore` ignores `.agents/_meta/*` while
keeping the tracked fence `!.agents/_meta/config.json` committable. Legacy `config set
--prompt-journal on|off` remains accepted with a warning; `on` maps to `local`, never
tracked. Legacy config is mapped in memory on read and written back only by a subsequent
explicit `config set` after migration. Existing prompt copies/history remain unchanged; no prompt files
are moved, deleted or rewritten. Explicit saved task briefs and reports remain in tracked
`tasks/` by contract and may independently contain raw prompt text.

## Waiting, routing and accepting results

- Run long backend operations with the host's background option
  (`run_in_background: true` when offered), not a shell `&`. If the host yields
  a process/session/task handle, retain it and attach its completion wait.
  Keep the workflow active until completion is handled; use event-driven waits,
  not repeated status/process-list polling. Resume the same handle after a chat
  interruption unless the user cancelled the work.
- Read stdout, stderr and the exit code. Preserve the actual answer and identify
  its node/session. A zero exit code can still carry `PARTIAL` or bookkeeping
  warnings; report them and verify the requested work before accepting it.
- With `--json` (after the address) the commands print one document with the
  same facts as data: exit, answer, cost, asks, partial and warnings. The list
  commands (`locks`, `contacts`, `task`, `session`, `runs`, `cost unresolved`)
  print one document too, with their rows under one plural key. See [json-output.md](references/json-output.md).
- Under `send`, `ASK(name)` or `ASK_SIBLING(name)` only prints a suggested next
  command. Under `up`, one valid `ASK_SIBLING(name)` can automatically consult a
  sibling and feed its answer back. Under `relay`, a name matching both a child
  and a contact is refused. Peer consultation targets the peer's `main` session;
  `--session` selects the caller/parent session.
- If a consultation is partial, keep the already-paid answer. Repeating the
  same `up`/`relay` calls the peer again; it does not deliver the saved answer. See [partial-results.md](references/partial-results.md).
- Detached calls (`send --detach`, `delegate task --detach`) keep running after the
  command returns, so a long call does not die with the shell tool's timeout. The
  command prints `run <id> started on <address>` (with `--json`: `run_id`, `status`
  `"started"`). Collect it with `runs wait <id>` (repeat while it exits 10) or
  `runs result <id>`. The run is one `runs <address>` line like any other call. Refusals
  (unknown or busy target, budget, policy) come back at once, before anything is written.
  `runs cancel <id>` stops it (its starter or the owner; exit codes in the command table). A stopped call's cost is unknown until acknowledged.
- After uncertain completion, inspect `runs`, `log`, `status` and `locks list`
  before resubmitting. `UNKNOWN` means no terminal record, not proof of failure.
  A failed birth may have runs and cost records without a visible node in `tree`.

## Errors and recovery

| Exit | Interpretation and next action |
| --- | --- |
| `1` | Usage, conflict or other error: read stderr and correct the stated cause. A tree newer than the engine also exits `1` on every command: upgrade the engine, do not work around it. |
| `2` | Limit/budget refusal or task conflict: resolve it without speculative retries. |
| `3` | Requested agent not found: check the project and address. |
| `4` | Backend failure: files may have changed; inspect the recorded outcome. For `runs wait` / `runs result`: the run is `lost` (its process is gone with no end record). Absence of a terminal record is not proof of failure: inspect `runs`, `log` and `locks list` before resubmitting; nothing is resubmitted automatically. |
| `5` | Limit or area request recorded and pending; relay it for a decision. The decision comes later, through a later command; nothing waits. |
| `6` | Retired node or closed session; do not silently recreate it. |
| `7` | Busy mutex/session or suspected orphan; inspect locks and wait for the known owner. |
| `8` | Session not found: inspect `session list`; create one only if requested. |
| `9` | Paid work completed with degraded bookkeeping: keep its answer and reconcile state. |
| `10` | Only from `runs wait` and `runs result`: the detached run is still running. Nothing was stopped; wait again later. |

Do not equate a timeout with proof that all descendants stopped. The current
Claude adapter can leave process termination uncertain. Do not blindly repeat
the call or force-release its lock. Administrative recovery, after the relevant
owner is confirmed gone and the action is authorized, uses
`locks release <address> <session-or-mutex> --force` or
`locks clear-git-orphan <address> --force`; read the specific diagnostic first. Details: [recovery.md](references/recovery.md).

Unknown cost is not zero: totals are a lower bound and a capped scope can refuse
further calls. Reconcile only with evidence using
`cost acknowledge <id> --cost <amount>` or explicitly accepted uncertainty via
`cost acknowledge <id> --unknown-accepted`. A failed call with a reported price
can still be counted. Never invent a price to unblock a budget. Details: [cost-and-limits.md](references/cost-and-limits.md).

Backend choice is fixed per session. A new named session can choose another
backend; `compact --backend-opt` can change options for the reborn session. See [sessions-and-compact.md](references/sessions-and-compact.md).
Do not edit live passports or locks by hand. Use the engine's inspection and
mutation commands. Node cells are Git-backed working directories, not a hard
OS sandbox: backend shell access is not confined by the directory layout.

<!-- agent-tree:v1 -->
