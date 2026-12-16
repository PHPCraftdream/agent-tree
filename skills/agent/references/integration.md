# Agent tree: integration guide

For harness authors (who write a backend) and tree operators (who run `.agents/` in a project). It describes the engine at tree format 6. Command names, flags, exit codes and file paths are taken from `skills/agent-new/assets/commands/dispatch.js`, `COMMAND_FLAGS` in `skills/agent-new/assets/lib/foundation/state/args.js`, and the modules those call. `--json` shapes are in [json-output.md](json-output.md) and are not repeated here.

The command set also includes `specialist search <area>`: it is a cold read, scoped to the caller's subtree, and returns only addresses and match explanations. Profile claims are not authority.

Evidence labels used below: **live** (observed in this repository on the stated version), **test** (only in fake or stub tests), **documentation** (help text or docs, not observed), **unknown**.

## 1. The model

- **Node.** An address (`backend/db`), a role and a charter. A node's parent is its address without the last segment. A root has no parent; its `up` goes to the user.
- **Cell.** `.agents/<address>/` holds the node's memory: `charter.md`, `notes/`, `tasks/` (briefs; closed ones in `tasks/done/`), `prompts/` (legacy or explicitly tracked journal copies), `.gitignore`, `node.json` (portable identity, role, active/retired state, and bounded competencies/boundaries; schema-1 nodes remain readable), and optionally `preamble.md` (with `.git/` for legacy nested repositories). `node.json` excludes address/parent (derived from its path), passports, permissions, secrets, backend settings, budgets, session identifiers and absolute paths.
- **Sessions.** A node has named sessions; the default is `main`. Each session has one backend and its backend options, fixed when the session is created. A session id returned by the backend is stored verbatim in the passport.
- `profile export --agents-root <absolute-tree>` inventories passports from source formats 5 or 6 and defaults to dry-run; it creates only minimal `node.json` files when both `--apply` and exact `--confirm-root <absolute-tree>` are supplied. Export never calls a model and excludes private `_meta` journal data. Unknown schema, conflicts and links fail closed. Passports without a known role and lifecycle state are reported for owner-supplied confirmation and are not synthesized.
- `profile restore --check` reads schema-1/2 node profiles. Restore preserves ID, role, lifecycle state, competencies and boundaries in local passports; legacy schema-1 entries receive empty responsibility lists. Export preserves identity and fields, including retired state. Retirement changes only portable state and retains IDs and responsibilities. The owner explicitly updates the bounded fields with `profile update <address> --competencies "...; ..." --boundaries "...; ..."`; it does not duplicate notes and refuses retired nodes. Profiles are untrusted claims, not authority.
- **Responsibility fields.** Each list has at most 7 plain-text entries, each at most 500 UTF-8 bytes. Search reports matching 1-based entry positions only, never the text.
- **Service data.** `.agents/_meta/` holds `config.json` (tree defaults, tree policy, `format_version`), `cost-journal.jsonl` (one tree-wide journal), `runs/` (descriptors of detached calls), `locks/` (tree mutexes such as `_config.mutex`), per node `<address>/passport.json`, `<address>/dialog.md`, `<address>/runs.jsonl` and `<address>/locks/<session>.json`, with current private journal copies at `.agents/_meta/<address>/prompt-journal/`. The engine does not commit `_meta/`, and the engine-managed block in the project's `.gitignore` ignores `.agents/_meta/`, including these private copies. The engine writes that line when it writes the block: at a birth or a format migration. A project whose block predates it gets the line at its next birth or migration. Charter, notes, tasks and explicitly tracked prompts are committed; service data stays local.
- **Addresses.** `/`-separated segments. Read/path address helpers refuse empty, `.`, `..`, backslash and platform-invalid segments; `_meta` and `parent` are reserved, as are built-in JavaScript property names. Root metadata names colliding with direct `_meta` files are refused; `_prompt-journal` is not reserved and remains a valid root address. A first segment may not be exactly `config.json`, `cost-journal.jsonl`, `root_orphan_ledger.json` or `preamble.md`. Those exact-match rules keep pre-existing POSIX case-sensitive root cells (for example `CONFIG.JSON`, `_META`, `.GIT`) and legacy collided nodes readable. New-node admission is stricter: service names are case-folded, root `.git` is refused, and non-root segments colliding with parent cell paths — `charter.md`, `notes`, `tasks`, `prompts`, `prompt-journal` (the private prompt-journal metadata namespace), `preamble.md`, `node.json`, `.git`, `.gitignore` — are refused, including ancestors. Comparison is case-insensitive after Unicode NFC normalization and Windows-style trailing dot/space stripping. `migrate --check` reports existing root-name, service-path and child-path collisions read-only. Source: `lib/foundation/state/paths.js`.
- **Tree format.** An integer `format_version` in `_meta/config.json`; a missing field means 0. The engine's format is 6 (`ENGINE_FORMAT_VERSION`, `lib/coordination/format.js`). See section 7.3.

## 2. The CLI contract

Call form:

```sh
node "<ENGINE>" <command> [<subcommand>] [<address>] [flags] --cwd "<PROJECT>"
```

- `<ENGINE>` is `skills/agent-new/assets/agent-tree.js`, or the same file in an installed copy. The whole `assets/` folder must travel with it: `commands/`, `lib/`, `backends/` and the adjacent `package.json` (`"type": "module"`).
- `--cwd` selects the project; the tree is `<PROJECT>/.agents/`. Pass it on every call. `--agents-root` is a test override, not a normal flag.
- Message bodies go on **stdin**, never in argv: `send`, `up`, `relay`, `delegate task`, `task open` (brief body), `task done` (report). `send --task-file` dispatches an existing brief and needs empty stdin, closed at once.
- Flags are `--name value` pairs; a bare `--flag` reads as `true`. Repeatable: `--backend-opt key=value`, `--policy key=value`, `--task-var key=value`. An unknown flag is refused with exit 1 before anything runs.
- `--json` is the legacy schema 1 switch; it is a bare switch placed after the address. Written before the address it is refused with exit 1. `--output-format json-v2` explicitly opts into the versioned outcome envelope; it does not change `--json` or text behavior. Use one selector only.

Exit codes:

| Exit | Meaning |
| --- | --- |
| `0` | Success. A partial consultation result is also `0`; read `partial`. |
| `1` | Usage error, refusal, reach or owner-only refusal, unknown flag, newer tree, bad value. |
| `2` | Limit or budget refusal, fanout or depth limit, brief conflict or clash, a cost journal that cannot be written. |
| `3` | Agent, run, area request or contact not found. |
| `4` | Backend failed after a call ran, launch failed, or a detached run was lost (also `runs cancel` on a lost run: nothing killed). Nothing is resubmitted automatically. |
| `5` | Recorded and pending: an area request (`delegate area`) or a limit request (`request-limit`). Nothing waits. |
| `6` | Retired node, closed session, or a fork from a closed session. |
| `7` | Busy: session, mutex or fanout reservation, suspected-orphan lock, live node locks during `migrate`. |
| `8` | Session not found. |
| `9` | Paid work finished but bookkeeping is degraded (a `DEGRADED` message). Keep the answer. Also `runs cancel`: the kill was not confirmed; the session lock is flagged suspected-orphan and nothing was released. |
| `10` | Detached run still running (`runs wait`, `runs result` only). Nothing was stopped. |
| `11` | Only from `runs cancel`: the run had already finished. Nothing was stopped; its final state is shown. |
| `12` | Only from `runs wait` and `runs result`: the detached run was stopped by `runs cancel`. Its cost is unknown until acknowledged. |

With `--json`, a successful command prints one document with `"schema": 1` on stdout. A failure after at least one backend call also prints a document, with a nonzero `exit`. A refusal before the first call prints nothing on stdout; the reason is on stderr. stderr is the same in both modes. With `--output-format json-v2`, stdout contains exactly one schema-2 envelope including selector conflicts and command results; stderr is suppressed. Normal return means command success (partial only when explicitly marked). Backend response failures and partial results use observer evidence. In schema 2, no backend-start event alone does **not** establish refusal: `pre_call_refusal` requires an explicit `admission_refusal` event before any backend start, or `backend_refused` after a start and before any response. A refusal following an observed response is `failure_after_work`. `work_started` is true only with an observed backend response/failure, false for an explicitly evidenced refusal (including a thrown backend rejection after `backend_started`), and null otherwise; a start without response remains null. For a `backend_refused` without prior response, `paid_stage` is `not_started` because rejection proves no work; a started call with no response or rejection uses `backend_started_outcome_unknown`. Other `EngineDie` errors without observed backend phase are `unknown`, with `work_started: null` and `paid_stage: not_started` (the observer proves no backend invocation), and `inspect_state_no_retry`; the envelope does not claim whether local filesystem work happened. The same conservative unknown classification applies to lifecycle, cancellation, and recovery command errors. Started calls without response, opaque non-engine errors, timeouts, cancellations, or uncertain multi-call sequences remain unknown and must use `inspect_state_no_retry`; codes/prose do not infer phase. Coverage marks creation, area decisions, knowledge handoff, and session lifecycle details not instrumented. Selected cancellation, recovery, and pending-area machine outcomes are exposed only as selected outcomes; they do not imply full family support. `subtree --knowledge` belongs to the broad `knowledge_handoff` coverage family, while other subtree invocations are general; backend calls expose phase only. Schema 2 `result` is a per-command safe projection of the command's actual return (precise fields in [json-output.md](json-output.md#version-selection-and-boundaries)): `send`/`up`/`relay`/`delegate task` and `runs wait`/`runs result` include the designated caller-facing `answer` (a stored partial answer included), which is public to the invoking caller; prompts, backend session IDs, internal error prose, raw documents, passports/dialog, and absolute roots never appear.

`specialist search <area> [--json]` is a cold, read-only lookup against portable profile `role` and `competencies`. Agent results are confined to the caller's subtree. It lists every active match in sorted address order; boundary overlap is flagged for human review, not filtered. Results contain addresses and field/entry-index explanations only—never private profile text, notes or authority claims. It never selects, creates or wakes a node. `--json` is schema 1; `--output-format json-v2` is a safe schema-2 result projection.

Commands that print a schema-1 document: `tree`, `subtree`, `specialist search`, `status`, `log`, `cost`, `send`, `up`, `relay`, `delegate task`, `delegate area`, `area list`, `locks list`, `contacts list`, `task list`, `session list`, `runs` (listing), `cost unresolved`, and the `runs wait|result` results. The list commands put their rows under one plural key (`locks`, `contacts`, `briefs`, `sessions`, `runs`, `entries`) next to `scope`; see [json-output.md](json-output.md#list-commands).

## 3. Who may do what

### 3.1 Who is calling

`resolveCaller()` in `lib/foundation/state/caller.js` decides, in order:

1. `AGENT_TREE_CALLER` is set (even to an empty string): that agent. A value that does not name an existing node exits 1. A stale value is never taken for the owner.
2. Otherwise the working directory is inside an existing cell: that node.
3. Otherwise the owner (the user or the harness).

### 3.2 Environment an agent receives

- Default policy `agent_engine=deny`: the agent gets no engine variables, and its system prompt has no engine paragraph.
- Policy `agent_engine=allow`: the backend merges four variables into the spawned process. The backend must list all four in `envKeys`, or the call is refused before billing.
  - `AGENT_TREE_ENGINE`: absolute path of the running engine entry.
  - `AGENT_TREE_PROJECT`: the project directory.
  - `AGENT_TREE_ADDRESS`: the node's own address.
  - `AGENT_TREE_CALLER`: the same address; the engine resolves the caller from it.
- The same policy adds one paragraph to the system prompt (`ENGINE_CALL_PARAGRAPH` in `lib/foundation/backend-call/prompt.js`) and lets the Claude adapter drop its two engine-call denies.
- Hints. Every hint in the engine that tells someone how to run it is built by one helper, `engineHint` (`lib/foundation/hint.js`). An agent is shown `node "$AGENT_TREE_ENGINE" <command> --cwd "$AGENT_TREE_PROJECT"`; the owner is shown `node "<ENGINE>" <command> --cwd "<PROJECT>"`, with placeholders to fill in. The caller decides which form.
- A detached child process carries an internal marker, `AGENT_TREE_DETACHED_RUN`. Only the process that started the run sets it, so a bare invocation cannot run the child entry point.

### 3.3 Owner-only commands

An agent that runs these gets exit 1 (`ownerOnlyName()` in `caller.js`):

`new`; `config set`; `limits approve`; `migrate` (not `migrate --check`); `locks release`; `locks clear-git-orphan`; `cost acknowledge`; `contacts add`; `contacts remove`; any command with `--policy`.

`area approve` is the one agent path that creates a node. It goes through the internal birth path, with the senior's checks, not through `new`.

### 3.4 Reach for an agent

Reach is checked in the dispatcher (`reachOf` and `refuseOutOfReach` in `caller.js`) before the node is read. The owner is never restricted.

| Reach rule | Commands |
| --- | --- |
| Strict descendant only; never its own node | `send`, `relay` (the asked node, and a `--to` contact), `retire`, `delegate task`, `delegate area` (the new node must be a direct child), `area approve`, `area refuse` (also: the caller must be the requester's direct parent), `task open`, `task done`, `task resolve`, `task list` (address required) |
| Own node or a descendant | `session new`, `session close`, `session list` (address required), `compact` |
| Own node only | `up`, `request-limit`, `area list` (no address: its own view) |
| Read: own node or descendant, refused with "is outside your subtree"; no address = own subtree | `tree`, `subtree` (start defaults to the caller), `status`, `log`, `runs`, `cost`, `cost unresolved`, `locks list`, `contacts list`, `specialist search` |
| The run's starter, or an agent above a strict descendant the run ran on | `runs wait`, `runs result` |
| Not confined | `config get`, `migrate --check` |

`task done` on its own brief stays refused: the delegator checks the work and closes the brief.

Guard rail, not a sandbox. An agent with a shell can edit files anywhere. It can also clear `AGENT_TREE_CALLER` or run the engine from outside its cell, and then the engine sees the owner. The Claude adapter's Bash denies (`node agent-tree.js`, `git push`) are text matches on the command line.

## 4. Delegation, areas and the prompt journal

### 4.1 Briefs and delegation

- `send <address> --task <slug>` writes `tasks/<date>-<time>-<slug>.md` and dispatches it. `task open <address> --slug <slug>` writes it without a backend call. `send --task-file <name>` dispatches a prepared brief. `send --task-resume <name> --reason "..."` appends a round to an open brief.
- `task done <address> <name>` closes a brief with a report on stdin and moves it to `tasks/done/`. The report is committed with the cell.
- `delegate task <address> --task <slug>` is `send --task` plus provenance. The brief opens with `Delegated by <by> (chain: a -> b -> c).`, where `by` is `user` for the owner. The prompt copy has kind `delegate`. Only a strict descendant may be named by an agent. A refused delegation writes no brief and no record. A busy target exits 7.
- `--task-var key=value` fills `{{key}}` placeholders from `preamble.md` (the cell's, then the tree-wide one). A missing or unused variable is refused with exit 2.

### 4.2 Area requests

- An agent asks for a new node directly below itself: `delegate area <address> --role "..." [--model M] [--effort E] [--from <address>] [--backend <name>] [--backend-opt key=value ...] [--reason "..."]`. `--from` must lie in the requester's own subtree. Nothing is created. The request goes into the requester's passport (`pending_requests`, kind `area`, with `backend` and `backend_opts`) and into the journal (`area_request`). Exit 5.
- **Backend rule.** Without `--backend`, the request asks for the backend and options of the requester's `main` session. `--backend-opt` given explicitly replaces the inherited options; inherited options apply only to the same backend. The owner's `policy-unenforced=ack` is never inherited and never accepted in a request. A Claude id is the default model; another backend needs its own `--model`, unless the requester runs that same backend (then its model is the default). Admission is `preflightBirth`, the function `new` runs, with the acknowledgement check deferred to the decision. A request that cannot pass is refused before anything is recorded.
- With `--json`, the same document as `delegate task`, plus `pending_request`.
- The senior decides. The owner always decides. An agent decides only as the requester's direct parent, never its own request. A top-level request is decided by the owner only.
- `area approve <address> [--model M] [--effort E] [--backend <name>] [--backend-opt key=value ...]` births the node through the internal birth path. `--backend` and `--backend-opt` override the requested backend. Every check `new` makes runs again, including the reserved child-name check; an already-pending legacy request with a colliding name is refused before any write or backend call and stays pending. A failed birth keeps the request. A busy target exits 7. The journal gets `area_decision` with the backend.
- **Acknowledgement.** `--backend-opt policy-unenforced=ack` is the owner's decision: it accepts a restrictive tree policy that the backend cannot enforce. An agent decider is refused, and the message names the keys. Without the ack, the birth checks refuse a backend that needs it (rush, codex under the default policy); the request stays pending.
- `area refuse <address> --reason "..."` removes the request and creates nothing. The journal gets `area_decision`.
- Nothing waits. The requester learns the outcome from its own prompt copies and from `subtree`; nothing wakes it.
- An approved node takes the request's role, model, effort and charter source, and the backend and options the request carries (a request written before format 5 has none: it is claude, as before). The code is `lib/lifecycle/area/decide.js` and `lib/lifecycle/area/backend.js`.

### 4.3 Prompt retention

- New trees default to `config.prompt_retention: local`. Raw prompt copies, including area messages and routed prompts, are stored below `.agents/_meta/<address>/prompt-journal/...`; the existing `_meta/` ignore keeps both contents and text-derived file names out of ordinary Git add/commit operations. This leaves node passports intact, including for root addresses `prompts` and `_prompt-journal`.
- **Format gate.** Format 6 adopts prompt-retention semantics. A format 5 engine ignores `prompt_retention` and defaults legacy `prompt_journal` to `on`, so it could resume tracked prompt writes; it refuses a format-6 tree as newer. The 5→6 migration changes only `_meta/config.json` `format_version`; prompt files, other config settings, and Git history remain untouched. Old tracked prompt copies may already exist in Git. Existing trees with nodes must run `migrate` before wake commands resume. To prevent a config rewrite from leaving normalized format-5 config readable by an old engine, every `config set` on a nonempty tree below format 6 is refused before the config mutex is created or config is read/written; run `migrate --check`, then `migrate` after active locks clear. The exception is a tree with no nodes, which may configure settings and gets stamped format 6 on its first successful birth.

- `config set --prompt-retention off` writes no new journal copies. `local` retains them privately. `tracked` is an explicit owner choice that stores copies at `.agents/<address>/prompts/...` and can publish raw text and revealing names in normal cell commits. Existing cell-local files and history are never moved or rewritten by a mode change.
- `--prompt-journal on|off` is a compatibility alias, with a warning: `on` means `local`, never `tracked`; `off` means `off`. Legacy config `prompt_journal: on` maps in memory on config reads to `prompt_retention: local`; `off` maps to `off`. Reads never rewrite the config. On an existing nonempty tree below format 6, all `config set` changes are refused until `migrate --check` and `migrate` complete, preventing format-5 config from being normalized into a shape an older engine would misread. Migration requires active locks to clear first. After migration, an explicit `config set` persists the normalized setting. A warning notes old tracked prompt copies may already exist in Git; the 5→6 migration changes only `_meta/config.json` `format_version`, leaving prompt files, other config settings, and Git history untouched. Unknown legacy values fail closed. No migration deletes or rewrites prompt files or Git history.
- Reads (`subtree --knowledge`) include both private current copies and legacy cell-local copies. Existing `.agents/<address>/prompts/` history remains readable and may still be present in earlier commits.
- Prompt slugs and names derive from message text. `local` keeps these names under ignored `_meta`; `tracked` intentionally exposes them to Git. Answers are not journaled. Explicitly saved task briefs and reports keep their existing contract and may contain raw user-provided text; prompt retention does not move, redact, or silently alter them.

### 4.4 subtree

`subtree [address] [--depth N] [--knowledge] [--lines N] [--json]` is read-only. It makes no backend call and writes nothing: no lock deletion, no settlement-outbox replay, no journal migration.

- An agent may ask only for itself and its descendants. The check runs before the existence check, so an address outside the scope does not reveal whether it exists.
- `--knowledge` adds the charter head (`--lines`, default 40), a summary of each note, open brief paths and the prompt count. The prompt count is not bounded (not measured).
- Each node's JSON carries `pending_limit_requests` and `pending_area_requests`.

### 4.5 Specialist search

`specialist search <area> [--json]` reads local portable node profiles only. It makes no backend call, does not wake or create a node, and returns all active candidates in deterministic address order. Agents can search themselves and descendants only; unrelated, retired and out-of-scope cells are omitted. Matching covers role and competencies; boundary matches are a review warning rather than authority or automatic exclusion. Explanations identify matching fields and entry positions without echoing profile strings, notes or private text. Schema 1 is available via `--json`; `--output-format json-v2` uses the command's safe allowlisted projection. A profile is untrusted descriptive metadata and grants no capability.

### 4.6 Safe events (`events`)

`events [address] [--limit N] [--cursor C] [--output-format json-v2]` is a cold, local-only page read of `_meta/events.jsonl`, a best-effort journal of **safe** events: area requests/decisions (pending/approved/refused), knowledge-handoff operations (identity plus each durable phase and the receipt decision), task assignments, and run start/end (mirrored from `runs.jsonl` without its private fields). No daemon, no model call, no node wake. Pages are bounded (`--limit` 1..100, default 50, in both text and json-v2 mode); `--cursor` takes the opaque `next_cursor` a page returned, HMAC-authenticated against a tree-local key and bound to tree, scope, query and a signed digest of the journal prefix through its offset — a foreign, forged, substituted, stale, prefix-changed or unsupported cursor is refused with exit 2, and authorization always comes from caller resolution, never from the cursor. Replaying a cursor returns the same rows with the same durable event ids, across restarts. Appends and page snapshots share one short tree-local mutex (lock contention is retried a bounded 3 times at the lock level only; on exhaustion an append silently drops the event while the reader refuses with exit 7 rather than reading an inconsistent snapshot; a crash-torn tail line is skipped, and the next append starts on a fresh line). The journal never holds prompt text, dialog/reason/role prose, backend session ids, pids or raw error prose; every row has at most 7 fields and a bounded status word. Capture is best-effort and at-most-once: a failed append never fails the producing command, and no operation is ever rerun to recover a lost line. Reach guards apply but are guardrails, not a security boundary — `_meta/` is filesystem-readable. Full contract and guarantee boundaries: [events.md](events.md).

## 5. Long calls

**Timeout.** Every shipped adapter defaults to a 20-minute call timeout. Set it per session, not per send:

- `new <address> --backend-opt timeout=90m`
- `session new <address> <name> --backend-opt timeout=…`
- `compact <address> --backend-opt timeout=…`

`send`, `up`, `relay` and `delegate task` refuse `--backend-opt` (exit 1). The value is a number with an optional unit: `ms`, `s`, `m` or `h`. A bare number means minutes, and decimals are allowed. The maximum is 24 hours; anything else is refused before the call. The engine uses the timeout as the session lock's staleness ceiling, plus a 5-minute grace, so a long configured call is not taken for dead (`lib/coordination/locks-core/session.js`).

A timed-out call may still have written files. If the adapter cannot confirm that the process tree is gone, the session lock stays flagged suspected-orphan and admission refuses with exit 7. Only `locks release <address> <session> --force` clears it, after a person confirms the process is gone.

**Detached calls.** `send <address> --detach` and `delegate task … --detach` start the call in a second engine process and return at once:

```text
run <run-id> started on <address>
```

With `--json`: `run_id` and `status: "started"`. Refusals (unknown or busy target, budget, policy) come back at once, before anything is written.

- `runs wait <run-id> [--timeout S] [--json]`: waits up to `S` seconds (default 90, maximum 600) and prints what the foreground call would have printed. Exit 10 while running. Nothing is stopped; wait again.
- `runs result <run-id> [--json]`: reads without waiting. Exit 10 while running.
- A run whose process has gone without an end record is `lost`: exit 4, with an instruction to inspect `runs`, `log` and `locks list` before any resubmission.
- `runs cancel <run-id> [--json]` stops a detached call. Only its starter or the owner may cancel it; any other agent exits 1 before anything is touched, and an agent above the run node may still read it. Exit 0: the process tree is gone (confirmed), the run ends failed with exit 12 and `cancelled`, and the session lock it held is released. Exit 9: the kill is not confirmed; the session lock is flagged suspected-orphan (admission refuses it until `locks release --force`), nothing is released, and the message names what to inspect. Exit 11: already finished. Exit 4: lost, nothing killed. Exit 3: unknown run id. The stopped call did not finish; if it reached the backend its cost is unknown until acknowledged (`cost unresolved`).

**Compact after large tasks.** A session resumes its whole history on every call, so the context each call carries grows with the session. The engine prints `consider compact` when the last call read more than 60000 cache tokens (`lib/lifecycle/wake/commands.js`). Compact the node after a large task:

```sh
node "<ENGINE>" compact <address> [--session <name>] [--backend-opt key=value] --cwd "<PROJECT>"
```

The exact cost curve per backend is unknown. See [sessions-and-compact.md](sessions-and-compact.md).

## 6. Backends

A node's identity (charter, notes, contacts, role) does not depend on the backend. The backend is chosen per session with `--backend <name>` on `new` or `session new`, and is fixed for that session. Each adapter is a file in `skills/agent-new/assets/backends/`.

| | `claude` (default) | `rush` | `codex` |
| --- | --- | --- | --- |
| `permissionModel` | `path-scoped` | `none` | `sandbox` |
| `policyKeys` | `agent_engine`, `agent_push`, `initiative` | all three | `agent_push`, `initiative` |
| `policyEnforced` | `agent_engine`, `agent_push` (see note) | none | none |
| `envKeys` | all four `AGENT_TREE_*` | all four | none |
| Cost reporting | `total_cost_usd` is known when numeric, zero included | booked only when positive; zero is `costAvailable: false` | tokens only: every completed turn is `costAvailable: false` |
| Evidence | **test**; the commit `a2c6666` lists real-CLI checks by its implementing agent (not re-run here); model actually used is **unknown** | **live** (rush 0.3.0-alpha.1, Windows, 2026-12-09) | **live** for resume and fork on codex-cli 0.163.0 in an earlier round; sandbox containment and env pass-through **unknown** (shell and file calls did not complete on Windows) |

Notes:

- `none` means no write containment and no tool gating. Live probes showed rush's write, bash and view tools reach paths above the cell.
- `sandbox` is codex's `workspace-write` mode. The adapter adds no path rules, so it cannot keep an agent out of `_meta/` or sibling cells on its own.
- `path-scoped` (Claude): `Read`, `Glob` and `Grep` are denied on `_meta/**`. `Bash` is allowed on purpose, and its denies are guard rails.
- `initiative` is advisory: only a system-prompt sentence, which no tool applies. No backend lists it in `policyEnforced`, and it never needs the ack.
- Every adapter's `timeout` option: default 20 minutes; grammar and 24-hour maximum as in section 5.

**Policy admission.**

- A relaxed key that the backend does not list in `policyKeys` is refused before anything is billed, on every call.
- A restrictive default of a rule key (`agent_engine=deny`, `agent_push=deny`) that the backend does not list in `policyEnforced` is refused at `new` and `session new` (exit 1, nothing created or billed). The operator accepts that with `--backend-opt policy-unenforced=ack`. Only the value `ack` is accepted. It is stored with the session, shown by `session list`, and never passed to the backend. The advisory key `initiative` is never refused this way.
- For `rush` and `codex` both `agent_engine` and `agent_push` defaults therefore need the ack at birth.

**Writing an adapter.** Read [backends/README.md](../../agent-new/assets/backends/README.md): the contract, the required return fields, the orphan and cost rules, and the five due-diligence checks. Drop `backends/<name>.js` into the folder. The engine finds it on the commands that can wake a node. Declare only what you verified.

## 7. Operating the tree

### 7.1 Budgets and limits

- Limits: `depth_max` and `fanout_max` are always enforced. `budget_usd` is off by default.
- Tree defaults (owner): `config set --depth-max N --fanout-max N --budget N|off`. A node can carry its own at birth: `new --depth-max`, `--fanout-max`, `--budget`.
- An agent records a change with `request-limit <address> --field <field> --value <v> --reason "..."` (exit 5). The owner applies it with `limits approve <address> --field <field> --value <v>`. Fields: `depth_max`, `fanout_max`, `budget_usd`.
- A budgeted call reserves its estimate in the cost journal first. An unknown-cost call inside a capped scope refuses further calls in that scope until it is resolved.
- `cost [address]`, `cost unresolved [address]`. The owner resolves unknowns with `cost acknowledge <journal-id> --cost N` (evidence of the amount) or `--unknown-accepted`. Never invent a price. Totals with unknown cost are a floor.

### 7.2 Cell commits and the shared git

- Birth, every turn and `task done` commit the cell folder to the checked-out branch, authored as the node's address. The engine never creates a repository, never writes the owner's git config and never force-adds.
- `config set --cell-commits current|off` (owner; default `current`). `off` makes the engine commit nothing.
- A commit is skipped with a stderr line when: there is no project repository, or git finds another repository from the cell; a merge, rebase, cherry-pick or revert is in progress; cell paths are unmerged or gitlinks; a `.gitignore` hides cell files (reported once). An `index.lock` held by the owner's git is retried, then the commit is skipped.
- Commits take the cell mutex, then the tree-wide `_git.mutex`.
- A git process whose kill cannot be confirmed flags the cell with a git orphan marker under `_meta/<address>/`. The cell refuses git work until the owner runs `locks clear-git-orphan <address> --force`. This marker is separate from the session lock flags.
- Format 3 moved each cell's old nested `.git` to `_meta/<address>/legacy-cell.git`. History is kept.

### 7.3 Tree format and migrate

| Format | Change |
| --- | --- |
| 0 | No `format_version` field. |
| 1 | Removes legacy per-cell `lock.json` files; stamps 1. |
| 2 | Accepts the optional tree policy block; stamp only. |
| 3 | Shared git: each cell's `.git` moves to `_meta/<address>/legacy-cell.git`. |
| 4 | Accepts pending area requests (`pending_requests`, kind `area`); stamp only. |
| 5 | Pending area requests carry `backend` and `backend_opts`; stamp only. A format 4 engine would approve such a request as claude, so it refuses this tree. |
| 6 | Prompt-retention semantics; changes only `_meta/config.json` `format_version`. Prompt files, other config settings, and Git history remain untouched; old tracked prompt copies may already exist in Git. Format 5 ignores `prompt_retention` and defaults `prompt_journal` to `on`, so it refuses this tree. |

- `migrate --check` (read-only): prints the tree and engine formats and reports pre-existing root-name, service-path and child-name collisions (including nested paths and nodes below a legacy collided ancestor) without renaming, moving or changing anything. It exits 1 with `migration needed` when a migration is due, or with `child-name collision(s) found` / `path-name collision(s) found` when a collision exists, and prints `up to date` when none is.
- `migrate` (owner): runs under `_meta/locks/_config.mutex`, applies each step in order, each one idempotent. It refuses with exit 7 while any node lock is live or a git orphan marker exists.
- A tree newer than the engine is refused by every command (exit 1). An older tree gets one warning on stderr. On an older tree that has nodes, the commands that wake a node are refused with exit 1: `new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new` and `area approve`.
- The first successful birth into an empty tree stamps the engine's format. A birth into a tree that has nodes never stamps.

### 7.4 Backups

The engine has no backup or export command. Cell folders are committed to the project's git (section 7.2), but the engine does not commit `_meta/`, so passports, dialog logs, the cost journal and run descriptors exist only on disk. Back them up yourself, when `locks list` shows no busy node. Whether a given backup is complete is unknown to the engine.

### 7.5 Promotion of the engine

The project's own tree runs from a frozen engine copy, the worktree `worktrees/engine-stable` on branch `dev/engine-stable`. Changes on `main` reach it only by promotion:

```sh
npm run promote                        # dry run: checks, prints the plan, changes nothing
npm run promote -- --apply             # fast-forward dev/engine-stable, verify, tag stable/YYYY-MM-DD-HH-MM-SS
npm run promote -- --apply --migrate   # also run migrate when the new engine needs it
npm run promote -- --rollback --apply  # move dev/engine-stable back to the previous stable/* tag
```

`--to <commit>` promotes another commit. Promotion refuses a dirty stable or main checkout, a target that is not a fast-forward, live locks, a tree newer than the engine, and any finding of `dev/scripts/artifacts.js`. `--rollback` skips the artifact check and applies the live-lock and format checks.

## 8. Developing this project with its own tree

These are the working rules that have held in this repository. The engine enforces only the reach and commit rules; the rest is practice.

1. One git worktree and one branch per task, under `worktrees/<name>`. Branch names start with `feature/`, `bugfix/` or `dev/`.
2. A written brief per task, in the node's `tasks/` folder (`task open` or `send --task`). It names the worktree, the branch, the deliverables and what is out of scope.
3. A node writes only in its own worktree, and does not commit or push. The parent reviews the work.
4. The parent runs the suite serially under a CPU cap, for example `capc 10 npm run test:serial`; parallel process tests miss their deadlines on a capped machine. Quick gates are `npm run check:structure` and `npm run check:artifacts`.
5. The parent merges the branch, promotes the engine (section 7.5) when the engine changed, and closes the brief with `task done <address> <brief>` and a report on stdin. An agent cannot close its own brief.
6. The parent then sends the node a status note, so its charter stays true to what the layer now promises.
