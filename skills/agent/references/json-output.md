# Machine-readable output (`--json` and `--output-format json-v2`)

When this applies: a harness or an agent reads engine results as data instead of parsing the human text.

## Version selection and boundaries

- `--json` remains the legacy schema 1 contract below; its shapes, refusal behavior, stderr, and exit codes are unchanged.
- `--output-format json-v2` explicitly selects an additive generic schema 2 outcome envelope; it is not combined with `--json`. Normal return reports command success; backend failure and partial outcomes use explicit observer events. Errors before a backend invocation are `pre_call_refusal` only when an explicit admission-refusal or backend-rejection event proves refusal and event ordering shows no earlier response/work; this does not assert that local writes did not occur. Other `EngineDie` errors without a backend phase are `unknown` with `inspect_state_no_retry` (including cancellation, recovery, and lifecycle commands). Cancellation, run recovery, and pending area requests can emit explicit machine outcome evidence; missing evidence remains unknown and never implies `not_started` for a potentially detached paid run. Stderr is suppressed and exactly one JSON document is written on stdout.
- On `EngineDie`, absence of backend-start/response events alone does not prove refusal or absence of local writes. An `admission_refusal` before any backend start, or a `backend_refused` event after a start with no earlier response, is explicit refusal evidence; if a response was already observed, a later refusal is `failure_after_work`. Started-only calls and errors with no explicit refusal evidence remain unknown unless completed response/failure evidence establishes failure-after-work. Unknown outcomes use `inspect_state_no_retry`. Any backend start without a subsequent terminal event forces `unknown` / `inspect_state_no_retry`, even when an earlier step of the same command reported success; prior success never masks a later unresolved stage. The envelope-level machine outcome is a fixed field allowlist (`outcome`, `reason_code`, `exit_code`, `work_started`, `partial`, `paid_stage`, `ids`, `safe_next_action`); extra observer detail reaches callers only through the per-command result projection, and `exit_code` always equals the observed CLI process exit (including the exit-12 cancelled run and the exit-11 already-finished cancel paths).
- `work_started` is true only when an observed backend response/failure establishes work, false for an explicitly evidenced refusal (including a backend throw rejection after `backend_started`), and null otherwise; a start without response is unknown. `paid_stage: not_started` means the observer saw no backend invocation begin or an explicit `backend_refused` proves the attempted invocation was rejected before work; `backend_started_outcome_unknown` means an invocation began without a response or explicit rejection; lifecycle outcome events lacking backend-cost evidence use `unknown`. Backend completion states report whether its cost was known. This says nothing about whether local filesystem writes occurred.
- `coverage` reports family command gaps (`command_gaps`), an aggregate `lifecycle_gap_commands`, and family status. Backend-call commands have `command_gaps: []` and `backend_phase_only`; `subtree --knowledge` is classified in the broad `knowledge_handoff` family (other `subtree` invocations are `general`). The `creation` family covers `new` and `delegate area`; `area approve`, `area refuse`, and `area handoff` always report the `area_decisions` family. Requested creation, area decision, knowledge handoff, and session lifecycle detail remains `not_instrumented`; cancellation and recovery report `selected_outcomes` only, not full lifecycle coverage. Missing evidence remains unknown. IDs include only strict validated operand IDs; backend session IDs, answers, prompts, errors/prose, filesystem paths, and secrets are excluded.
- A future schema change requires a new explicit version selector. Schema 2 does not alter text output or schema 1.
- Schema 2 `result` is a per-command safe projection of the command's actual return, never the raw v1 document or an internal object:
  - `send`/`up`/`relay`/`delegate task`: `{ status, address?, session?, cost_usd?, answer? }`. `answer` is the designated caller-facing reply — including a stored partial answer — and is public to the invoking caller. Backend session IDs, the prompt text, internal error prose, extra stdout, dialogs, and partial bookkeeping details are excluded.
  - `runs wait`/`runs result`: `{ status: "finished", exit?, answer? }` when the stored run document carries a usable answer (including a stored partial); the full schema-1 document is not re-emitted.
  - `session list`: `{ scope, sessions: [...] }` with per-row allowlist `agent, session, title, state, backend, calls, cost_usd, last_used, forked_from?, lock: {live, stale}`; `backend_opts` and lock process/run handles are excluded.
  - `specialist search`: `{ scope, status, selected: null, matches: [{ address, explanation: { role, competencies, boundaries } }] }`. Explanation carries only a role-match boolean and 1-based matching entry indexes; profile text and private fields are excluded.
  - `area handoff diagnose`: `{ scope, findings: [{ code, severity, sender?, recipient?, operation_id?, path?, detail }] }`. Codes are `owner_specialist_missing`, `handoff_copy_missing`, `handoff_incomplete` (with the status in `detail`), `source_hash_mismatch`, `competing_owners` (arrays of operation IDs and recipients), `private_state_absent` (`info`) and `unsafe_path` (`error`); everything else is `warn`. Only addresses, validated operation IDs, `.agents`-relative paths and stable generic one-liner details pass; topic, overview, boundaries, note contents and rejection reasons are never serialized. The machine outcome is `success` with `diagnostics_ok` (exit 0) or `diagnostics_findings_present` (exit 4, `work_started: false`, no backend phase); on findings the same allowlisted findings array is the projected result of the error envelope.
  - `profile export`: `{ source_format?, dry_run, nodes: [{ address, status }] }` — the absolute root and raw profiles are omitted. `profile restore`: `{ dry_run, nodes: [{ address, status }] }`. `status`: `{ address, state, busy }` — passport, raw dialog exchanges, and process/session identifiers are excluded. `tree`/`subtree`: node field allowlist only.
  - IDs use per-command operand indexes (verb-taking subcommands never read the verb as an address); `profile export|restore|configure`, `config get|set`, and `limits approve` carry no address ID; `runs *` carry `run_id` only when a validated id exists; `area handoff status` carries `operation_id` only when a valid UUID exists, and `area handoff diagnose` carries the scope address only when the operand passes the safe identity check. Addresses/sessions are echoed only when they pass the safe identity check (aligned with `assertValidAddress` semantics but non-throwing): uppercase, dots, and Unicode addresses are preserved, so projections never silently drop legitimate nodes; invalid values are omitted, never reflected.
  - A command whose safe result is not obtainable is a documented gap above, not a generic `success` with an empty result; `result` is omitted rather than fabricated.
- The e2e tests (`dev/test/e2e/interface/json-output.test.js` and `dev/test/e2e/cli-v2/sentinel-contract.test.js`) define the following scenarios; these have not been executed in this worktree (CI-only: no local tests, checks, or builds were run): backend-call outcomes (send success, backend failure, pre-work rejection, missing target, detached start reported as unknown with a validated run id), recovery (seeded finished run exit 0 and cancelled run exit 12 with `run_cancelled_cost_unknown`; run/cancel outcomes are seeded via fixture descriptors), cancellation already-finished branch (CLI exits 11, machine `exit_code: 11`, outcome `success`), pending area request (`delegate area` run by an agent caller, exit 5, `area_request_pending`; the result carries a validated `operation_id` when one exists), area refuse and approve decisions, `area handoff` prepare (exit 5, pending result with the validated `operation_id`) and `area handoff status` safe projection, session new/list/close, profile restore `--check` projection (`dry_run` plus per-node `address`/`status` only), and the knowledge-subtree projection (charter, notes, summaries, tasks, prompts, dialog are never serialized). NOT covered end to end and therefore not claimed: the full `area handoff` approval pipeline (prepare → birth → copy → task → receipt → owner map), a multi-step backend sequence whose later paid call starts without a terminal observer event while the command still returns normally, the cancel `lost` and `not_confirmed` branches, backend-malformed classification, still-running `runs wait` timeouts, and `relay`/`up` under schema 2 beyond family classification. The `cli-v2/sentinel-contract.test.js` scenarios: synchronous `send` returning a unique stub sentinel `answer` with the backend session secret and prompt text proven absent, a real detached `send --detach` followed by `runs wait`/`runs result` returning the stored answer (exit 0, `backend_completed_cost_known`), `session list` safe rows, `profile export` projection without the absolute root, `status` privacy, mixed-case/dotted tree addresses preserved in `tree`, and `profile export|configure` IDs never reflecting the verb operand.

## Contract

- `--json` is a bare switch and goes after the address: `tree <address> --json`. Written before the address (`tree --json root`) it is refused with exit 1, because the parser would take the address as the flag's value.
- With `--json`, stdout is exactly one JSON document (two-space indented, trailing newline). Nothing else is written to stdout.
- Every document has `"schema": 1`. Keys are snake_case and stable. Adding a key is not a schema change; removing or renaming one is.
- stderr is unchanged in both modes. Human warnings, footers and hints stay on stderr; the send-like `warnings` array repeats the stderr lines the command wrote, except the cost footer, which is in `cost_footer`.
- Exit codes are unchanged. A failure before any backend call (usage, refusal, not found) writes no document: stdout is empty and the human message is on stderr.
- Without `--json` every command prints what it printed before.
- Money fields: `cost_usd` is a number, or `null` when the figure is unknown. Unknown is never reported as `0`.

## tree

`tree [address] --json`:

```json
{
  "schema": 1,
  "root": null,
  "nodes": [
    {
      "address": "backend", "parent": null, "children": ["backend/db"],
      "role": "backend lead", "state": "active", "busy": false,
      "cost_usd": 0.25, "calls": 2, "unknown_cost_calls": 0,
      "orphan_unknown_cost_calls": 0, "failed_birth_calls": 0, "failed_birth_cost_usd": 0
    }
  ],
  "root_failed_births": { "calls": 0, "cost_usd": 0 },
  "root_unknown_orphans": 0,
  "journal_degraded": false
}
```

- `nodes` are in the order the text tree prints them. Build the structure from `parent` and `children`; `children` holds full addresses.
- `state` is `"retired"` when the passport says so, otherwise `"active"`.
- `busy` is true when the node has any lock or marker (the text form's `[busy: ...]` tail).
- `cost_usd`, `calls` and `unknown_cost_calls` are the figures the text line shows. `failed_birth_*` are the priced failed child births folded into `cost_usd`.
- `root_failed_births` and `root_unknown_orphans` are the root-level figures the text prints under the tree.
- `journal_degraded` is true when the cost journal was busy and the figures come from passport mirrors.
- An empty tree gives `"nodes": []`.

- `specialist search <area> --json` returns schema 1: `scope`, `status` (`no_match`, `one_match`, or `ambiguous`), `selected: null`, and deterministically address-sorted `matches`. Each match has `address` and `explanation` with a role boolean plus 1-based competency and boundary entry indexes; source strings are intentionally omitted. `--output-format json-v2` has the same result under its safe projection.

## subtree

`subtree [address] [--depth N] [--knowledge] [--lines N] --json`:

```json
{
  "schema": 1,
  "start": "backend",
  "depth_max": null,
  "knowledge": false,
  "lines": null,
  "journal_degraded": false,
  "nodes": [
    {
      "address": "backend/db", "parent": "backend", "children": [], "role": "db", "state": "active",
      "depth": 1, "busy": false, "busy_label": null, "sessions": 1, "last_used": "2026-12-09T10:00:00.000Z",
      "calls": 2, "cost_usd": 0.25, "unknown_cost_calls": 0, "open_briefs": 1, "pending_limit_requests": 0, "pending_area_requests": 0
    }
  ]
}
```

With `--knowledge`, `lines` is the charter cap and every node also has:

- `charter`: `{ "path", "total_lines", "shown_lines", "truncated", "lines": [...] }`, or `null` when the cell has no `charter.md`.
- `notes`: one `{ "path", "size", "summary" }` per regular file in `notes/`, by name. `summary` is the first heading, else the first sentence of the first text line; at most 120 characters.
- `open_tasks`: `{ "briefs": [...] }`, the open brief paths at the top of `tasks/` (closed briefs under `done/` are not listed).
- `prompts`: `{ "count": 7, "last": [...] }`, the prompt copies in the cell's `prompts/` folder and the last five, oldest first, as project-relative paths.

- `start` is the node the listing starts at: the address given, or the caller's own address for an agent. `null` means the whole tree (the owner, no address).
- `depth` is relative to `start`: 0 is `start` itself; for the whole tree, the top-level nodes are 0. `--depth N` keeps depths up to N.
- `nodes` are depth-first: a parent comes before its children, siblings by name. `children` holds full addresses, whatever the depth limit.
- An agent caller may ask only for itself and its descendants; anything else exits 1 with no document. An unknown address in scope exits 3.
- Paths (`charter.path`, `notes[].path`, `open_tasks.briefs`) are relative to the project root, with forward slashes.
- `busy_label` is the text form's busy tail without its leading space, or `null`.
- `journal_degraded` is true when the figures come from passport mirrors: the journal mutex was busy, or the journal still needs its one-time migration (the command does not write it).
- The command reads only. It does not drain the settlement outbox, so a stranded settlement shows up in `cost` and `tree` only after they run.

## status

`status <address> --json`:

```json
{
  "schema": 1,
  "address": "backend",
  "busy": false,
  "liveness": null,
  "passport": { "address": "backend", "role": "backend lead", "sessions": { "main": { "...": "..." } }, "ledger": { "...": "..." } },
  "exchanges": [ { "index": 3, "t": "2026-12-09 10:00:00", "from": "router", "to": "backend", "text": "..." } ]
}
```

- `passport` is the passport as stored (the same object the text form prints first). Its keys are the passport's own; `ledger`, `limits`, `pending_requests` and per-session figures are there.
- `liveness` is the text `liveness:` line without its prefix, or `null`.
- `exchanges` are the last 5 entries of `dialog.md` (see Exchange below).

## log

`log <address> [--n N] --json`:

```json
{ "schema": 1, "address": "backend", "exchanges": [ { "index": 0, "t": null, "from": null, "to": null, "text": "..." } ] }
```

`--n` has the text form's meaning: default 20, `0` means all.

### Exchange

One entry of `dialog.md`:

- `index`: position among all entries of the dialog, from 0.
- `t`, `from`, `to`: parsed from the entry's first header line. `to` is `null` for single-party entries (for example `system`). All three are `null` when the header does not parse.
- `text`: the entry verbatim, trimmed. It holds both the message and the reply.

## cost

`cost [address] --json`:

```json
{
  "schema": 1,
  "root": null,
  "nodes": [
    { "address": "backend", "cost_usd": 0.25, "calls": 2, "unknown_cost_calls": 0,
      "orphan_unknown_cost_calls": 0, "failed_birth_calls": 0, "failed_birth_cost_usd": 0 }
  ],
  "total": { "cost_usd": 0.25, "calls": 2 },
  "unknown_cost_calls": 0,
  "orphan_unknown_cost_calls": 0,
  "root_unknown_orphans": 0,
  "root_failed_births": { "calls": 0, "cost_usd": 0 },
  "journal_degraded": false
}
```

- `total` includes priced failed births and, for the unscoped form, root-level priced failed births.
- The text form's "this total is a floor" warning is true when any of `unknown_cost_calls`, `orphan_unknown_cost_calls` or `root_unknown_orphans` is above 0.
- `root_failed_births` is only filled by the unscoped form; a scoped `cost <address>` reports zeros.

## send, up, relay, delegate task

`send <address>`, `up <address>`, `relay <address> --to <name>` and `delegate task <address> --task <slug>` with `--json` and stdin as usual:

```json
{
  "schema": 1,
  "address": "backend/db",
  "session": "main",
  "answer": "stub resumed",
  "cost_usd": 0.01,
  "exit": 0,
  "asks": [ { "kind": "ASK_SIBLING", "name": "frontend", "question": "which API version?" } ],
  "partial": false,
  "warnings": [],
  "cost_footer": "[backend/db | session: s1 | cost: $0.0100 | total for this node: $0.0100]",
  "error": null
}
```

- `address` is the argument the command was run with: the target of `send`, the sender named in `up`, the relaying node of `relay`.
- `session` is the session name (default `main`). It is `null` for `up` on a root, which has no parent and makes no backend call.
- `answer` is the reply the text form prints on stdout. For a failed command it is the last call's reply when that call succeeded, else `null`. A root `up` has no backend call: `answer` is the message the user receives.
- `cost_usd` is the sum over the backend calls this command made (`0` when it made none). It is `null` when any of those calls reported no cost.
- `exit` is the exit code the command ends with: `0` on success, including partial results, otherwise the error's code.
- `asks` lists the `ASK(name)` and `ASK_SIBLING(name)` lines of `answer`. For `up` and `relay` a consulted `ASK_SIBLING` has already been acted on by the engine; the list shows what the final answer still asks.
- `partial` is true when a consult answer was produced and billed but could not be fed back. `exit` is `0` in that case and `answer` is the consulted peer's reply.
- `warnings` holds every other stderr line the command wrote, in order, without leading or trailing newlines.
- `cost_footer` is the cost line the text form prints on stderr (`[<address> | session: <id> | cost: $X | total for this node: $Y]`, without its leading newline), or `null`. It is information, not a warning, so it is not repeated in `warnings`. It is `null` for `up` and `relay`, which print no cost line, and whenever the command failed before printing it.
- `error` is `null` on success and the failure message otherwise. The same message is on stderr.
- `delegate task` adds two fields to the document, and no other command has them: `delegated_by` is the delegating node's address, or `"user"` for the owner; `chain` is the list of addresses from the delegator down to the addressee, both ends included (the nodes that carry the prompt copies). For `delegate task`, `address` is the addressee. Example: `"delegated_by": "root/child", "chain": ["root/child", "root/child/leaf"]`.

A failure gets a document only when at least one backend call was made (the call "got far enough" to have a result). Then `exit` is nonzero, `answer` and `cost_usd` describe what the calls produced, and stderr still carries the human text. Refusals before the first call (budget, busy session, unknown agent) print no document.

Why `cost_usd` can be `null` on a success: the backend did not report a price for that call. The total is then a floor and `cost unresolved` may list the entry. See [cost-and-limits.md](cost-and-limits.md).

### Detached calls: `send --detach`, `delegate task --detach`

With `--detach` the command starts the call in the background and returns at once:

```json
{ "schema": 1, "run_id": "41237-1765301234567", "address": "backend/db", "session": "main", "status": "started" }
```

`status` is always `"started"`. A refusal (unknown or busy target, budget, policy) is not a run: the command exits with the refusal's code and prints no document. Text form: `run <run-id> started on <address>`.

`runs wait <run-id> --json` and `runs result <run-id> --json` print, once the run has ended, the same document the foreground call would have printed (the `send, up, relay, delegate task` shape above, with the same `exit`). A run that failed before any backend call has no document: its error is on stderr and the exit code is the call's. While the run is still going, `runs wait` exits `10` with one line on stderr and no stdout. A lost run exits `4` with no document.

`runs cancel <run-id> --json` prints one document, also schema 1, with the fields `run_id`, `address`, `session`, `outcome`, `state`, `exit` and `cancel_requested` (`{by, at}`, or `null` when no request was recorded). `outcome` is `stopped` (exit 0), `not_confirmed` (exit 9, `state` `running`), `already_finished` (exit 11, `state` is the final state) or `lost` (exit 4). `exit` is the command's own exit code. A stopped run, read later by `runs wait --json` or `runs result --json`, prints its own document instead: `outcome` `cancelled`, `state` `failed`, `exit` 12, `cancel_requested` and `error`.

## area list

`area list [address] --json` lists pending area requests (`delegate area`). An agent gets its own requests and its direct children's; the owner gets all of them, or with an address that node's and its direct children's.

```json
{
  "schema": 1,
  "scope": "root/child",
  "requests": [
    { "address": "root/child/leaf", "requester": "root/child", "senior": "root", "role": "review the parser", "model": "sonnet", "effort": "medium", "source": null, "reason": "load", "time": "2026-12-09T18:00:00.000Z", "may_decide": false }
  ]
}
```

- `scope` is the address the view is for, or `null` for the owner's whole tree.
- `senior` is the requester's direct parent, or `"user"` for a top-level requester.
- `may_decide` is true when the caller may run `area approve` or `area refuse` on the request.
- `area approve|refuse` have no `--json` form: their outcome is the exit code, the text line and the journal record.

## delegate area --json

`delegate area <address> --role "..." --json` records a pending request (no backend call). On success the document has the same fields as `send, up, relay, delegate task`, with the request's values:

```json
{
  "schema": 1,
  "address": "root/child/leaf",
  "session": null,
  "answer": null,
  "cost_usd": 0,
  "exit": 5,
  "asks": [],
  "partial": false,
  "warnings": [],
  "cost_footer": null,
  "error": null,
  "delegated_by": "root/child",
  "chain": ["root/child", "root"],
  "pending_request": { "kind": "area", "address": "root/child/leaf", "role": "review the parser", "model": "sonnet", "effort": "medium", "source": null, "reason": "load", "time": "2026-12-09T18:00:00.000Z", "requester": "root/child" }
}
```

- `address` is the requested node, which does not exist yet. `exit` is `5`: pending, not failed; `error` is `null`.
- `delegated_by` is the requester (the caller). `chain` is the path the request message takes, from the requester to its senior, or `["root/child"]` for a top-level requester whose senior is the user.
- `pending_request` is the entry stored in the requester's passport.
- A refused request (not a direct child, a refusal `new` also gives, the owner calling it) prints no document; the exit code and stderr say why.

## area handoff diagnose

`area handoff diagnose [address] --json` reports read-only knowledge diagnostics over the accessible subtree (see `dev/docs/knowledge/area-handoff-diagnostics.md` for the semantics). It calls no model and mutates nothing.

```json
{
  "schema": 1,
  "scope": "root/child",
  "findings": [
    { "code": "handoff_incomplete", "severity": "warn", "sender": "root/child", "recipient": "root/child/leaf", "operation_id": "0f0e0d0c-0b0a-4009-8007-000102030405", "detail": "Handoff operation is not terminal (status: awaiting_receipt)." },
    { "code": "private_state_absent", "severity": "info", "sender": "root/child", "operation_id": "0f0e0d0c-0b0a-4009-8007-000102030406", "path": "root/child/notes/area-handoffs/0f0e0d0c-0b0a-4009-8007-000102030406.md", "detail": "No private handoff state is available for this operation (for example in a clean clone); absence of private state is not evidence of staleness." }
  ]
}
```

- `scope` is the address the diagnostics ran for, or `null` for the owner's whole tree.
- Findings carry only addresses, operation IDs, `.agents`-relative paths and generic detail text; topic, overview, boundaries, note contents and rejection reasons are excluded.
- Findings present exit `4` after the document; a clean run exits `0`.

## List commands

### events (json-v2 only)

`events [address] [--limit N] [--cursor C] --output-format json-v2` returns one page of the safe-event journal (see [events.md](events.md)):

```json
{ "schema": 2, "command": "events", "outcome": "success", "exit_code": 0, "work_started": false,
  "paid_stage": "not_started", "partial": false, "reason_code": "command_succeeded", "safe_next_action": "none",
  "ids": {},
  "result": {
    "scope": "backend/db", "count": 1, "has_more": false,
    "next_cursor": "eyJ2IjoxfQ.a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8",
    "events": [
      { "id": "evt-3-1f2e3d4c", "kind": "run_started", "t": "2026-12-16T10:00:00.000Z",
        "agent": "backend/db", "run": "1234-1765879200000", "call": "send", "status": "started" }
    ]
  },
  "coverage": { "family": "events" }
}
```

- Every row is re-projected through the journal's per-kind allowlist (bounded status/decision/outcome vocabularies, required address/result evidence, at most 7 fields); a row failing validation is dropped, never partially exposed. `ids` is `{}` (no address operand) or `{ "address": ... }` when one was given.
- `next_cursor` is always present: the opaque cursor string when the page returned rows, explicitly `null` at end-of-page or on an empty read; pass it back as `--cursor`. It is bound to tree, scope, query and a signed digest of the journal prefix through its offset. A malformed, forged, foreign-tree, scope-substituted, query-mismatched, unsupported-version, stale or prefix-changed cursor refuses with exit 2 and a diagnostic message; `events` never prompts, calls a backend, or wakes a node.

`locks list`, `contacts list`, `task list`, `session list`, `runs [address]` and `cost unresolved` print one document, like every other command. The rows sit under one plural key, and `scope` is the address the listing is for: the address given, the caller's own node for an agent without one, or `null` for the owner's whole tree. With no rows the key holds `[]`; stdout is never empty.

`locks list [address] --json`:

```json
{ "schema": 1, "scope": null, "locks": [
  { "agent": "root", "session": "main", "call": "send", "age_min": 3, "pid": null, "status": "live", "paths": null }
] }
```

- `agent` is `"(root)"` for a root-level mutex guard. `status` is the text form's word (`live`, `reclaimable`, `unknown`, `suspected-orphan`, `reclaim-guard-stranded`, `mutex-reclaim-guard-stranded`). `paths` is `null`, or for a git-suspected-orphan cell the list of its active marker paths.

`contacts list [address] --json`:

```json
{ "schema": 1, "scope": "root", "contacts": [ { "agent": "root", "alias": "peer", "peer": "root/peer" } ] }
```

`task list [address] --json`:

```json
{ "schema": 1, "scope": "root", "briefs": [ { "agent": "root", "brief": "review.md", "state": "open", "followups": 0 } ] }
```

- `state` is `"open"` (under `tasks/`) or `"done"` (under `tasks/done/`). `followups` counts the `## Follow-up N` rounds.

`session list [address] --json`:

```json
{ "schema": 1, "scope": "root", "sessions": [
  { "agent": "root", "session": "main", "title": "main", "state": "open", "backend": "claude", "calls": 2, "cost_usd": 0.25, "last_used": "2026-12-09T10:00:00.000Z", "lock": null }
] }
```

- `backend_opts` (an object) and `forked_from` (a session name) appear only when the session has them. `lock` is `null`, `{ "live": true, "call": "send" }`, or `{ "stale": true, "call": "send" }`.

`runs [address] --json`:

```json
{ "schema": 1, "scope": null, "runs": [
  { "run": "41237-1765301234567", "agent": "root", "started": "2026-12-09T10:00:00.000Z", "call": "send", "session": "main", "brief": null, "pid": 41237, "ended": "2026-12-09T10:00:04.000Z", "outcome": "ok", "cost_usd": 0.25 }
] }
```

- The rows are the run ledger's records, newest last, limited by `--n` (default 20, `0` = all). `ended`, `outcome`, `cost_usd` and `error` appear once the run has ended (`cost_usd` and `error` only when recorded). A run that never wrote its end record has `"outcome": "unknown"`. The outcomes are `ok`, `error`, `rejected`, `launch-failed`, `threw`, `cancelled` and `unknown`. A run stopped by `runs cancel` has `"outcome": "cancelled"`, `error` (the stop message), and no `cost_usd`: its cost is unknown until acknowledged. `orphan: true` marks an address with a ledger but no node (a failed birth).

`cost unresolved [address] --json`:

```json
{ "schema": 1, "scope": null, "entries": [
  { "id": "u-root", "address": "root", "parent": null, "call": "send", "count": 1, "settled": false, "pending": false, "unknown": true, "cost": 0, "ack": null, "est": 0.05, "session": "main", "t": "2026-12-09T10:00:00.000Z", "outcome": null }
] }
```

- Every entry has all these keys. `id` is the value `cost acknowledge <id>` takes. `session`, `t` and `outcome` are `null` when the record has none (for example an intent that never settled). `scope` is the address filter, `null` for the whole tree.

## Reading the output

- Take the outcome from `exit`, `partial` and `error`, not from `warnings` text. When stdout is empty, use the process exit code and read stderr.
- For `partial: true`, keep the answer; do not re-run the call to fetch it again. See [partial-results.md](partial-results.md).
