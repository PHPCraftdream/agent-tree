# Machine-readable output (`--json` and `--output-format json-v2`)

When this applies: a harness or an agent reads engine results as data instead of parsing the human text.

## Version selection and boundaries

- `--json` remains the legacy schema 1 contract below; its shapes, refusal behavior, stderr, and exit codes are unchanged.
- `--help` (or `help`) with `--output-format json-v2` writes one schema-2 document: `command` is the described command (`help` for the list), `result` is `{ help: <text> }`, `outcome: success`, `reason_code: help_shown`, `ids: {}`. An unknown command is `pre_call_refusal` / `unknown_command`, exit 1. Nothing else runs.
- `--output-format json-v2` explicitly selects an additive generic schema 2 outcome envelope; it is not combined with `--json`. Normal return reports command success; backend failure and partial outcomes use explicit observer events. Errors before a backend invocation are `pre_call_refusal` only when the refusal is proven: by an explicit admission-refusal or backend-rejection event with event ordering showing no earlier response/work (this does not assert that local writes did not occur), by a command's own typed refusal, or by a raise site that precedes every write and backend call (see the next item). Other `EngineDie` errors without a backend phase are `unknown` with `inspect_state_no_retry`. Cancellation, run recovery, and pending area requests can emit explicit machine outcome evidence; missing evidence remains unknown and never implies `not_started` for a potentially detached paid run. Stderr is suppressed and exactly one JSON document is written on stdout.
- On `EngineDie`, absence of backend-start/response events alone does not prove refusal or absence of local writes. An `admission_refusal` before any backend start, or a `backend_refused` event after a start with no earlier response, is explicit refusal evidence; if a response was already observed, a later refusal is `failure_after_work`. Started-only calls and errors with no explicit refusal evidence remain unknown unless completed response/failure evidence establishes failure-after-work. Unknown outcomes use `inspect_state_no_retry`. Any backend start without a subsequent terminal event forces `unknown` / `inspect_state_no_retry`, even when an earlier step of the same command reported success; prior success never masks a later unresolved stage. The envelope-level machine outcome is a fixed field allowlist (`outcome`, `reason_code`, `exit_code`, `work_started`, `partial`, `paid_stage`, `ids`, `safe_next_action`); extra observer detail reaches callers only through the per-command result projection, and `exit_code` always equals the observed CLI process exit (including the exit-12 cancelled run and the exit-11 already-finished cancel paths).
- Refusals proven by their raise site (nothing was written, no model was called) are `pre_call_refusal` with `work_started: false`, `partial: false` and `safe_next_action: correct_request` unless said otherwise. The mark comes from the place of the refusal, never from its message, and any backend event overrides it. Exit codes and text-mode messages are those of the CLI. `reason_code`:
  - `unknown_flag`, `unknown_subcommand`, `unknown_command`: the command line itself.
  - `invalid_caller`: `AGENT_TREE_CALLER` names no existing node.
  - `owner_only`: an agent asked for an owner-only command (`move preview|apply|rollback` included).
  - `outside_reach`: a node or run the calling agent may not act on (the dispatcher reach rule, `subtree`, `relay` to a contact, `runs wait|result|cancel`, `area approve|refuse`, `delegate area`, `area handoff diagnose`, `area return preview|request`). `address_required`: an agent left out the address a command needs.
  - `task done`, besides the acceptance codes below: `task_done_invalid_request` (operands or `--confirm` form), `task_done_agent_not_found` (exit 3), `task_done_task_not_found` and `task_done_brief_ambiguous` (exit 2), `task_done_already_closed` and `task_done_brief_conflict` (exit 2, `inspect_state_no_retry`), `task_done_confirm_forbidden`, `task_done_confirm_mode`, `task_done_confirm_untracked`, `task_done_mutex_busy` (exit 7, `retry_from_start`).
  - `paid_stage` of a refused `runs *` or `delegate area` stays `unknown`: it says nothing about the run.
  - Refusals not marked this way, and any failure after a write may have started (for example `task done` whose commit cannot take the git mutex after the brief moved), keep `command_failure_outcome_unknown` with `work_started: null`.
- `work_started` is true only when an observed backend response/failure establishes work, false for an explicitly evidenced refusal (including a backend throw rejection after `backend_started`), and null otherwise; a start without response is unknown. `paid_stage: not_started` means the observer saw no backend invocation begin or an explicit `backend_refused` proves the attempted invocation was rejected before work; `backend_started_outcome_unknown` means an invocation began without a response or explicit rejection; lifecycle outcome events lacking backend-cost evidence use `unknown`. Backend completion states report whether its cost was known. This says nothing about whether local filesystem writes occurred.
- `coverage` reports family command gaps (`command_gaps`), an aggregate `lifecycle_gap_commands`, and family status. Backend-call commands have `command_gaps: []` and `backend_phase_only`; `subtree --knowledge` is classified in the broad `knowledge_handoff` family (other `subtree` invocations are `general`). The `creation` family covers `new` and `delegate area`; `area approve`, `area refuse`, `area handoff`, and `area return` always report the `area_decisions` family. Requested creation, area decision, knowledge handoff, and session lifecycle detail remains `not_instrumented`; cancellation and recovery report `selected_outcomes` only, not full lifecycle coverage. Missing evidence remains unknown. IDs include only strict validated operand IDs; backend session IDs, answers, prompts, errors/prose, filesystem paths, and secrets are excluded.
- A future schema change requires a new explicit version selector. Schema 2 does not alter text output or schema 1.
- Schema 2 `result` is a per-command safe projection of the command's actual return, never the raw v1 document or an internal object:
  - `send`/`up`/`relay`/`delegate task`: `{ status, address?, session?, cost_usd?, answer? }`. `answer` is the designated caller-facing reply — including a stored partial answer — and is public to the invoking caller. Backend session IDs, the prompt text, internal error prose, extra stdout, dialogs, and partial bookkeeping details are excluded.
  - `runs wait`/`runs result`: `{ status: "finished", exit?, answer? }` when the stored run document carries a usable answer (including a stored partial); the full schema-1 document is not re-emitted.
  - `session list`: `{ scope, sessions: [...] }` with per-row allowlist `agent, session, title, state, backend, calls, cost_usd, last_used, forked_from?, lock: {live, stale}`; `backend_opts` and lock process/run handles are excluded.
  - `specialist search`: `{ scope, status, selected: null, matches: [{ address, explanation: { role, competencies, boundaries } }] }`. Explanation carries only a role-match boolean and 1-based matching entry indexes; profile text and private fields are excluded.
  - `area handoff diagnose`: `{ scope, findings: [{ code, severity, sender?, recipient?, operation_id?, path?, detail }] }`. Codes are `owner_specialist_missing`, `handoff_copy_missing`, `handoff_incomplete` (with the status in `detail`), `source_hash_mismatch`, `competing_owners` (arrays of operation IDs and recipients), `private_state_absent` (`info`) and `unsafe_path` (`error`); everything else is `warn`. Since #47 the same pass also verifies portable area-return owner maps: findings may carry `specialist?`/`parent?` (safe addresses) and the additional codes `return_incomplete`, `return_map_missing`, `return_notes_missing` (all `warn`) alongside the existing ones. A valid area-return map suppresses `owner_specialist_missing` for the proven returned parent/specialist pair. Only addresses, validated operation IDs, `.agents`-relative paths and stable generic one-liner details pass; topic, overview, boundaries, note contents and rejection reasons are never serialized. The machine outcome is `success` with `diagnostics_ok` (exit 0) or `diagnostics_findings_present` (exit 4, `work_started: false`, no backend phase); on findings the same allowlisted findings array is the projected result of the error envelope.
  - `move preview`: `{ scope, src, target?, moves: [{ id, old, new }], findings: [{ code, severity, address?, sender?, recipient?, ref?, direction?, parent?, run_id?, operation_id?, call?, session?, backend?, count?, path?, detail }] }`. `id` in a moves row is the node's portable UUID (UUID-shaped or the row is dropped); fields appear only when they pass the safe identity checks (safe addresses, `direction` `incoming|outgoing`, lock `call` names, validated UUID run/operation IDs, safe session names, any safe-name backend, positive integer `count`, and `.agents`-relative `path`/`detail` without drive literals, `..`, or values above 300 characters). Note/charter content never passes. The machine outcome is `success` with `move_preview_ok` (exit 0) or `move_preview_blockers_present` (exit 4, `work_started: false`, no backend phase; `safe_next_action: resolve_blockers_no_automatic_move`); on blockers the projected error-envelope result keeps `{ scope, src, target?, moves?, findings }` — the scope (the validated src address, as on the success path), the moves map and rollback plan are not lost.
  - `move apply`: `{ src, target?, move_run_id, moved }` on success; `move rollback`: `{ src, move_run_id, reversed }`. Only safe addresses, the validated run UUID and the move / reversed-step counts pass — plan internals, journal lines and raw paths never do. The machine outcome is `success` with `move_apply_ok` / `move_apply_resumed_ok` / `move_apply_rolled_back` (exit 0, `work_started: true`, `partial: false`, `paid_stage: not_started`, `safe_next_action: none`, ids `{ address, move_run_id, moved|reversed }`). Pre-write refusals exit 4 with `work_started: false`, `paid_stage: not_started`: `move_apply_blockers_present` (`safe_next_action: resolve_blockers_no_automatic_move`; the projected error-envelope result keeps `{ src, target?, moves?, findings }` — the same per-finding allowlist as `move preview`), `move_apply_locked`, `move_apply_interrupted`, `move_apply_conflict` (its pre-write variants: plan/run mismatch, invalid or corrupted plan/journal, a pre-write dual-hierarchy identity failure with the problem as `detail` and no identity journal line, a rename destination collision, a rollback blocked by active state, or a cross snapshot holding BOTH old and new link values), `move_apply_already_done`, `move_apply_already_resolved`, `move_rollback_no_run`, `move_rollback_completed_refused`, `move_rollback_already_done` (`safe_next_action: inspect_state_no_retry`; since the #46 rework every refusal outcome carries the observation the caller already saw, and the projected result carries `{ src, move_run_id?, target?, moves?, findings }` through the same allowlists — `move_apply_already_resolved` included). Mid-run conflicts are `move_apply_conflict` with `work_started: true`, `partial: true` (a foreign substitution or owned cross-field drift, a refused journal append with detail `journal append refused (<category>)`, or an `EUNSAFE` escaping a phase outside a step with detail `unsafe write target: <path>`). A mutation step failing mid-run is `move_apply_step_failed`, exit 4, `work_started: true`, `partial: true` (a write-proof `EUNSAFE` inside a step journals `failed` category `unsafe_path`; a mid-run `identity` re-proof failure journals category `identity_mismatch`). Usage/ambiguity refusals exit 1. Under `--json` every refusal is ONE schema-1 document `{ schema: 1, scope, src?, refusal, target?, moves?, findings }` from the single emitter `emitOutcome`; in text mode it prints one `Refused: … Next: …` line. Apply also closes each moved OPEN session terminally (`state_reason: 'moved to <new>'`, history intact — resume/send/fork refuse by construction; a no-op closes nothing; rollback reopens exactly those closed) and removes the moved leaf's short name from the OLD parent's `children[]` (rollback re-inserts it).
  - `area return` (#47): preview result `{ scope, specialist?, parent, notes: [{ path, action?, destination?, sha256? }], findings: [{ code, severity, address?, sender?, recipient?, ref?, specialist?, parent?, operation_id?, run_id?, session?, call?, count?, note?, path?, detail? }] }` — note paths are safe relative `.agents`-relative paths, a planned `destination` of null is preserved as null, and note content is only ever a sha256 digest. State results (`request`/`status`/`accept`/`reject`/`resume`/`rollback`) are `{ operation_id, status?, progress?, specialist?, parent?, notes?, created?, applied?, reversed?, findings? }` with only validated addresses and UUID operation IDs passing; a pending request may carry `findings` (the same allowlisted finding rows) when the specialist's own live session lock, open briefs or detached runs were surfaced as visible non-blocking findings. Machine outcomes: `success` with `area_return_preview_ok` (exit 0) / `area_return_preview_blockers_present` (exit 4, `work_started: false`, `safe_next_action: resolve_blockers_no_automatic_return`), `area_return_requested` (exit 5 pending, `work_started: false`, `safe_next_action: wait_for_parent_decision_no_retry`, possibly with `findings` for the requester's own work), `area_return_status`, `area_return_status_ok`, `area_return_complete`, `area_return_rejected`, `area_return_resumed`, `area_return_rolled_back`. Exit-4 refusals: `area_return_request_blockers_present`, `area_return_blockers_present` (`resolve_blockers_no_automatic_return`), `area_return_conflict`, `area_return_operation_conflict`, `area_return_decision_conflict`, `area_return_unknown_operation`, `area_return_not_accepted`, `area_return_already_resolved`, `area_return_completed_refused`, `area_return_locked` (`inspect_state_no_retry`: the global return mutex refuses with `work_started: false`; a cell/commit-mutex timeout during apply/rollback reports `work_started`/`partial` true when this invocation already wrote durable work). `area_return_conflict` also covers a specialist write/commit failure (finding `specialist_missing`, the observed stage in `detail`) and a refused parent commit (finding `operation_conflict`); `area_return_blockers_present` with `active_lock` covers busy cell state and lock-layer refusals — every post-work refusal keeps `work_started`/`partial` true. `area_return_operation_conflict` covers both a different plan under a used ID and a second unfinished operation for the same specialist (its `operation_conflict` finding names the running operation). `ids` carries only the validated address and/or `operation_id`; plan sha256s, manifest internals, journal lines and raw private paths never pass — note paths are safe relative and ARE allowed in the projected notes/findings.
  - `profile export`: `{ source_format?, dry_run, nodes: [{ address, status }] }` — the absolute root and raw profiles are omitted. `profile restore`: `{ dry_run, nodes: [{ address, status }] }`. `status`: `{ address, state, busy }` — passport, raw dialog exchanges, and process/session identifiers are excluded. `tree`/`subtree`: node field allowlist only.
  - `index sync` / `index rebuild` (#85): `{ action, status: "published", areas: [<safe addresses>], changes?: [<change rows>], revision, snapshot_revision, previous?: { status, reason } }` (rebuild omits `changes`; `previous` is kept only when its status is valid and its reason is null or a safe token). Only the validated `action`/`status`, safe area addresses, allowlisted change rows (valid `doc-…` IDs and safe relative paths), 64-hex sha256 revision strings and the previous store's public `status`/`reason` pass; everything else is dropped. The stored snapshot revision is bound before discovery; a newer concurrent publication is refused `index_stale_write` and never overwritten. Refusals are `pre_call_refusal` with `reason_code: index_<code>` (`index_invalid_request`, `index_conflict`, `index_unsafe_path`,
`index_incomplete_scan`, `index_stale_write`, `index_snapshot_locked`), exit 7 for `snapshot_locked` else 1, and `safe_next_action` `retry_from_start` (stale/locked), `correct_request` (request/scope/root/path), else `inspect_state_no_retry`; a refused invocation never fabricates a result. Document/profile content, private paths and absolute paths never enter the envelope.
  - `integrity check` / `integrity repair` / `doctor` (#87): check projects `{ ok, snapshot?: { status, reason }, area_count?, document_count?, error_count?, warning_count?, findings: [...] }`; doctor projects `{ ok, status?: "ok"|"issues", snapshot?, counts?, repair_needed?: boolean }`; repair preview projects `{ action: "preview", status: "repair"|"none", plan_id?: <64-hex>, snapshot?, changes: [...], findings: [...] }` and apply `{ action: "apply", status: "repaired"|"unchanged", revision?, snapshot_revision?, changes: [...], findings: [...] }`. Only validated fields pass (finding codes/severities, valid `doc-…` IDs, safe relative paths, portable owner labels, source paths, 64-hex revisions); malformed rows are dropped and arrays default to `[]`. Machine outcomes are `success` with `integrity_ok` / `integrity_findings_present` (exit 0/1, `safe_next_action` `none` / `review_findings_no_automatic_fix`) and `doctor_ok` / `doctor_findings_present`, always `work_started: false`, `partial: false`, `paid_stage: not_started`, `ids: {}`; repair preview/apply return normally (`command_succeeded`). Refusals are `pre_call_refusal` with `reason_code: integrity_<code>` / `doctor_<code>`, exit 7 for `snapshot_locked` else 1, and `safe_next_action` `correct_request` (request/scope/root/path/options/plan errors), `retry_from_start` (`stale_write`/`stale_plan`/`snapshot_locked`), else `inspect_state_no_retry`. No document bodies, prompts, profiles, private or absolute paths ever appear; there is no `--json` schema-1 for these commands.
  - `knowledge move` (#92): projects `{ version: 1, operation: 'move', action: preview|apply|resume|rollback, status, partial, operationId, planId, id, from: { area, path }, to: { area, path }, changes: [{ path, action, role, revision }], findings: [{ code, severity, detail, path?, area?, operation? }], index, git, error }` (`index` `{ status, revision, snapshotRevision, error }`, `git` `{ policy, status, reason, committed }`; both null on preview). Only the validated version/operation/action/status/partial flag, UUID operation id and 64-hex plan id, `doc-…` id, safe area addresses and relative paths, allowlisted change/finding rows, index statuses and git policy/status/reason/committed paths pass; invalid revisions normalize to `null`, committed paths are filtered to safe relative paths, and a malformed required part yields no `result` at all (omitted, never half-projected). The envelope outcome is `success` with reason `knowledge_move_preview_ready`/`knowledge_move_preview_unchanged`/`knowledge_move_preview_blocked` (preview: exit 0, except a blocked preview exits 1 with `safe_next_action: resolve_blockers_no_automatic_move`) and `knowledge_move_<action>_<status>` for apply/resume/rollback (`published`/`unchanged`/`rolled_back` exit 0, `partial` exit 1 with outcome `partial` and `review_partial_result_no_automatic_retry`), always `work_started: false`, `paid_stage: not_started`, `ids: {}`. Refusals are `pre_call_refusal` with `reason_code: knowledge_move_<code>` (exit 1, exit 7 for `publication_locked`; `retry_from_start` for `stale_plan`/`stale_write`/`revision_conflict`/`publication_locked`, `correct_request` for request/target/area/metadata errors, `resolve_blockers_no_automatic_move` for `blockers_present`, else `inspect_state_no_retry`). There is no `--json` schema-1.
  - `knowledge impact` (#89): projects `{ ok, findings: [...], documents: [{ path, id, owner, kind, ambiguous, verified, matchedSources }], owners, changes: [{ kind, path, from, documents, owners }], unlinkedPaths, areas, ownerlessAreas }`. Only valid finding codes/severities, safe relative paths and area addresses, `doc-…` UUID ids, portable owner labels, source paths and `verified` fields pass; malformed rows are dropped, arrays default to `[]`, and an invalid `verified` normalizes to `null`. `integrity`, `version`, `base`, document contents, prompts, profiles, private and absolute paths, and every extra field are dropped. The envelope command is `knowledge impact` with `ids: {}`; the envelope outcome is `success` with `reason_code: knowledge_impact_ok` (exit 0, `safe_next_action: none`) or `reason_code: knowledge_impact_findings_present` (exit 1, `review_findings_no_automatic_fix`), always `work_started: false`, `partial: false`, `paid_stage: not_started`. Refusals are `pre_call_refusal` with `reason_code: knowledge_<code>` (exit 1; `safe_next_action: correct_request` for request/options/scope/root/path/base/repository/unknown-base errors, else `inspect_state_no_retry`). There is no `--json` schema-1; warnings never fail the command.
  - `knowledge save|link|archive` and `decision record` (#91): projects `{ version: 1, operation, status, partial, area, id, document: { path, action, changed, published, revision }, navigation: { ..., error }, index: { status, revision, snapshotRevision, changes, error }, git: { policy, status, reason, committed } }`. Only the validated version/operation/status/partial flag, safe area address and `doc-…` UUID id, safe relative paths, 64-hex sha256 revisions (invalid ones normalize to `null`), safe error code/message pairs, allowlisted index change rows and git policy/status/reason/committed paths pass; document bodies, private/absolute paths and every extra field are dropped. An invalid stage or a malformed result yields no `result` at all (omitted, never half-projected). The envelope outcome is `success` with `reason_code: knowledge_<save|link|archive>_<status>` / `decision_record_<status>` (exit 0, `safe_next_action: none`) or `partial` with the same reason-code family (exit 1, `safe_next_action: review_partial_result_no_automatic_retry`), always `work_started: false`, `paid_stage: not_started`, `ids: {}`. Refusals are `pre_call_refusal` with `reason_code: knowledge_<code>` / `decision_<code>` (exit 1, exit 7 for `publication_locked`; `safe_next_action: retry_from_start` for `stale_write`/`revision_conflict`/`publication_locked`, `correct_request` for request/context/scope/path/metadata/planner request errors, else `inspect_state_no_retry`). There is no `--json` schema-1.
  - `task done` (#70): `{ operation: "task done", brief, resumed, ci: "passed"|"absent", verified_by_ci, checkpoint?, knowledge_updates?, commit?, navigation? }`, where `commit` is `committed|empty|skipped|failed` under `cell_commits=task`, else `current` or `off`. The report, verification text, reasons and checkpoint content never pass. Acceptance refusals are `pre_call_refusal` with `reason_code: task_done_<code>` (`report_required`, `invalid_request`, `ci_failed`, `checkpoint_missing`, `checkpoint_stale`, `knowledge_unknown`, `knowledge_stale`, or a document error code), exit 1, `safe_next_action: correct_request`.
  - IDs use per-command operand indexes (verb-taking subcommands never read the verb as an address); `profile export|restore|configure`, `config get|set`, and `limits approve` carry no address ID; `runs *` carry `run_id` only when a validated id exists; `area handoff status` carries `operation_id` only when a valid UUID exists, and `area handoff diagnose` carries the scope address only when the operand passes the safe identity check. Addresses/sessions are echoed only when they pass the safe identity check (aligned with `assertValidAddress` semantics but non-throwing): uppercase, dots, and Unicode addresses are preserved, so projections never silently drop legitimate nodes; invalid values are omitted, never reflected.
  - A command whose safe result is not obtainable is a documented gap above, not a generic `success` with an empty result; `result` is omitted rather than fabricated.
- The e2e tests (`dev/test/e2e/interface/json-output.test.js` and `dev/test/e2e/cli-v2/sentinel-contract.test.js`) define the following scenarios; these have not been executed in this worktree (CI-only: no local tests, checks, or builds were run): backend-call outcomes (send success, backend failure, pre-work rejection, missing target, detached start reported as unknown with a validated run id), recovery (seeded finished run exit 0 and cancelled run exit 12 with `run_cancelled_cost_unknown`; run/cancel outcomes are seeded via fixture descriptors), cancellation already-finished branch (CLI exits 11, machine `exit_code: 11`, outcome `success`), pending area request (`delegate area` run by an agent caller, exit 5, `area_request_pending`; the result carries a validated `operation_id` when one exists), area refuse and approve decisions, `area handoff` prepare (exit 5, pending result with the validated `operation_id`) and `area handoff status` safe projection, session new/list/close, profile restore `--check` projection (`dry_run` plus per-node `address`/`status` only), and the knowledge-subtree projection (charter, notes, summaries, tasks, prompts, dialog are never serialized). NOT covered end to end and therefore not claimed: the full `area handoff` approval pipeline (prepare → birth → copy → task → receipt → owner map), a multi-step backend sequence whose later paid call starts without a terminal observer event while the command still returns normally, the cancel `lost` and `not_confirmed` branches, backend-malformed classification, still-running `runs wait` timeouts, and `relay`/`up` under schema 2 beyond family classification. Since #47 the e2e suite also covers the `area return` coverage-family classification (`command_gaps` lists it); the `area return` json-v2 result projections live in the shared projection layer (`lib/foundation/backend-call/result-projections.js`) and the CLI json-v2 path is exercised through unit dispatcher tests only — no local commands were run (CI-only). The `cli-v2/sentinel-contract.test.js` scenarios: synchronous `send` returning a unique stub sentinel `answer` with the backend session secret and prompt text proven absent, a real detached `send --detach` followed by `runs wait`/`runs result` returning the stored answer (exit 0, `backend_completed_cost_known`), `session list` safe rows, `profile export` projection without the absolute root, `status` privacy, mixed-case/dotted tree addresses preserved in `tree`, and `profile export|configure` IDs never reflecting the verb operand.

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

## move preview

`move preview <src-address> [new-parent-address] --json` is a read-only preview of moving a subtree under a new parent. The operand is the NEW PARENT, not a new name: `move preview a/b c` moves `a/b` to `c/b`; with no new parent the source itself becomes a root (keeping its leaf name). It calls no model and mutates nothing; applying the move is `move apply` (and `move rollback` reverses an uncompleted apply run) — see the [move apply / rollback](#move-apply--rollback) section below (see also `dev/docs/knowledge/move-apply.md`). The command is owner-only: an agent caller is refused with exit 1 before anything is read.

```json
{
  "schema": 1,
  "scope": "root/child/leaf",
  "src": "root/child/leaf",
  "target": "root/other",
  "moves": [
    { "id": "0f0a6b1e-1111-4222-8333-444455556666", "old": "root/child/leaf", "new": "root/other/leaf" },
    { "id": "77aa88bb-1111-4222-8333-444455556666", "old": "root/child/leaf/sub", "new": "root/other/leaf/sub" }
  ],
  "findings": [
    { "code": "cwd_bound_session", "severity": "warn", "address": "root/child/leaf", "session": "main", "backend": "claude", "detail": "Native backend resume after the move is unsafe: the backend session is bound to the cwd encoded at its start (the old path). Recover only from the cell memory (charter.md, notes, tasks) at the new location; never pass a resume path." },
    { "code": "rollback_plan", "severity": "info", "detail": "The move is applied by `move apply` and reversed, while UNCOMPLETED, by `move rollback` (both #46); this moves map (stable UUID: old -> new) is their plan, with no guarantees while any open operation above remains unresolved." }
  ]
}
```

- `scope` is `src` (the command is owner-only).
- `moves` keeps each node's stable ID — the REAL portable UUID read from the cell's `node.json`, or the passport's `node_id`/`id` (which must itself pass the strict portable UUID pattern; a non-UUID passport id beside a valid node.json id is an explicit `node_id_conflict`), never an address and never invented — plus the old and new addresses built by re-stitching the prefix. A node with no usable UUID produces a `node_identity_missing` blocker and a row without `id`. It is data for the apply step (`move apply`, #46), not a performed change.
- `target` is `null` when no new parent was given. A no-op move (same parent, or a root already at the root) reports no `address_collision` and no limit finding. `depth_limit_exceeded` resolves the pin chain exactly like birth (the limit is taken from the PARENT — a node's own pin governs only its descendants): the chain starts at `parent(move.old)` and walks up to `src`, pins INSIDE the moved subtree travel with it (their scope is re-stitched like the addresses), a pin AT a node keeps applying to its descendants in the new place, and `src` itself (or a descendant with no pin on its parent chain) falls to the new parent's real chain (a root move falls straight to the config default), counted as `segCount(new) - segCount(scope)`. Every passport on every limit chain (pin chain and future `resolveLimit` chain) is read through the SAFE reader (lstat of the `_meta` ancestor chain and of the `passport.json` leaf at EVERY step): an unsafe/unreadable chain passport is an `unsafe_path` blocker and that limit check is skipped — never downgraded to "no limit". `child_limit_exceeded` (birth's own fanout count + `resolveLimit` at the target, both through the safe readers: every child entry, `passport.json` and `.reserving` marker under `_meta/<target>` is lstat'ed first, and `_meta/config.json`, `_meta/local.ktav` and `config.ktav` are lstat'ed before `readConfig` touches the settings layer) is checked ONLY when a target exists — a root move is never stricter than birth; an unsafe count path blocks (never collapses to "0 children").
- Finding codes: `error` (blockers, exit 4) `source_missing`, `target_missing`, `target_inside_subtree`, `address_collision`, `child_limit_exceeded`, `depth_limit_exceeded`, `node_identity_missing`, `node_id_conflict`, `unsafe_path`, `open_handoff_operation`, `active_run`, `active_lock` (blocks on the active/suspect status set of `locks-display/core.js` — live, unknown, suspected-orphan and the git-suspected-orphan marker; stale residue does not block), `pending_request`; `warn` `external_parent_ref`, `external_child_ref`, `contact_ref`, `cwd_bound_session` (closed/retired sessions are `info` mentions only). Link format is birth's real format: `parent` is a FULL address, `children[]` holds SHORT names expanded as `<passport address>/<name>` — an outside passport can only reach the moved subtree through the direct parent's `children[]`, and a moved passport listing a name that is not an inventory node is a stale `children[]` entry (`external_child_ref`). `info` `completed_handoff_link` (a terminal handoff operation touching the subtree — reported even in a clean clone), `handoff_map_link` (a portable owner map under `notes/area-handoffs/*.md`, marker `<!-- area-handoff:<id>:<plan_sha256> -->`, whose `agent:` link or `.handoff` copy link touches the subtree — plus every portable copy directory `<moved-cell>/notes/.handoff/<id>/` on its own, even when no map referencing it survives in the clone (its finding names the cell and operation and says honestly that no map reference survives — no null address); a copy link whose marker id does not match the copy directory's UUID is not evidence — reported independently of the private manifests) and `rollback_plan` (ALWAYS present, even when an early unsafe-path refusal stops the scan). `unsafe_path` is deduplicated per `.agents`-relative path: the first finding for a path is kept, later hits merge any fields the first lacked (address/sender/recipient/ref/run_id/...) into it and append each DISTINCT cause to the finding's `causes` array (`detail` stays the first observed cause), so different causes for one path are never lost and identical repeats collapse to one finding.
- Findings carry only addresses, validated run/operation IDs, session names/backends and bounded `.agents`-relative paths and detail text.
- Blockers exit `4` after the document; a preview without blockers exits `0`. The json-v2 blocker projection carries the same fields as the success result — `scope` (the validated src address), `src`, `target?`, `moves?`, `findings` — plus the always-present `rollback_plan` finding.

## move apply / rollback

`move apply <src-address> [new-parent-address] [--json]` (and `move apply --resume <src-address> [new-parent-address] [--json]`) applies the plan a `move preview` computed; `move rollback <src-address> [--json]` reverses the completed steps of an UNCOMPLETED apply run (move rollback ships with #46 — a COMPLETED move is never rolled back here; the standalone AREA rollback feature is #47). Both are owner-only: an agent caller is refused with exit 1 before anything is read, and both DO change the tree. They call no model. `--resume` is a verb-scoped flag of `move apply` ONLY (COMMAND_FLAGS.move = `{ preview: ['json'], apply: ['json', 'resume'], rollback: ['json'] }`); the dispatcher refuses it on `move preview`/`move rollback` as an unknown flag. The rework geometry: a directory rename moves the whole subtree, so apply performs EXACTLY TWO renames — the source row's cell directory and its `_meta` passport directory — and every descendant moves with the root; the per-row work is re-stitch only (each moved passport's `address`, `parent` and in-subtree `contacts[].address` fields; the target parent's `children[]` gains the source's SHORT leaf name, and the OLD parent's stale short-name entry is REMOVED (the `old_parent_children` step — rollback re-inserts exactly it); every OPEN session entry of each actually-moved row is marked terminally closed (`state: 'closed'`, `moved_from_state: 'open'`, `state_reason: 'moved to <new>'` — history intact; native resume/send/fork then refuse, and `session new --memory` still works from the cell memory; a no-op move closes nothing; rollback reopens exactly the closed-by-move sessions); outside passports are re-stitched as journalled `cross_parent`/`cross_child`/`cross_contact` steps with `cross_before` snapshots). Each attempt records `_meta/moves/<move-run-id>/plan.json` (written once before the first mutation, with per-row `was: { address, parent, contacts, sessions }` snapshots plus the source row's `old_parent`/`old_parent_children_removed`; every per-row identity proof runs BEFORE the run directory or plan.json exists — a failed proof leaves NO `_meta/moves` entry at all; a pre-write identity mismatch refuses `move_apply_conflict` with `work_started: false`, `partial: false`, `detail` = the problem and zero writes, while the defensive per-row `assertIdentity` re-proof journals an `identity` `failed` line and refuses partial; rename steps follow the directional `renameClaim` truth table — NO journal row is neutral, the verified ACTUAL fs geometry wins; rollback writes each restored passport at its ACTUAL located address `locationOf(metaAt(row.old), metaAt(row.new))`, not a fixed `row.new`) and an append-only `journal.jsonl` (one JSON line per step event: `intent` before each mutation, `done` after, `failed` with an error category (`unsafe_path`, `identity_mismatch`, `missing_source`, `destination_exists`, `io_error`) on failure; forward steps `begin`, `move_cell` + `move_meta`, per-row `restitch`, per-session `session_invalidate`, `old_parent_children`, `cross_parent`/`cross_child`/`cross_contact`, `evidence_note`, a final `complete`; `rollback_cross`, `rollback_restitch` (reverse plan order, reopening this run's closed sessions), `rollback_old_parent_children`, `rollback_move_meta` + `rollback_move_cell`, and `rolled_back` mark a finished rollback).

```json
{
  "schema": 1,
  "scope": "root/child/leaf",
  "src": "root/child/leaf",
  "target": "root/other",
  "move_run_id": "0f0a6b1e-1111-4222-8333-444455556666",
  "moved": 2,
  "findings": []
}
```

`move rollback --json` returns `{ "schema": 1, "scope", "src", "move_run_id", "reversed" }` (`reversed` is the count of reversed steps) — EXACTLY one document on stdout, no trailing console line.

- Under `--json`, EVERY refusal (apply and rollback) is emitted by the single emitter `emitOutcome` as EXACTLY ONE schema-1 document `{ "schema": 1, "scope", "src?", "refusal", "target?", "moves?", "findings?" }` — `refusal` is the reason code; there is no second document. In TEXT mode the same emitter prints one refusal line — `Refused: <reason> (top error findings) — work_started: <bool>. Next: <safe_next_action>.` — and under `--output-format json-v2` the dispatcher suppresses console output, so stdout stays one complete schema-2 document.

- Freshness: apply re-runs the ENTIRE preview scan in-process as a cheap pre-mutex diagnostics pass, and AGAIN inside the move mutex as the authoritative verification (fresh scan, plan match and run-conflict re-check on freshly re-listed runs — any drift refuses before the first rename); on a fresh apply any error-severity finding refuses with exit 4 `move_apply_blockers_present`, `work_started: false` — nothing was moved. On `move apply --resume` the scan runs first for blocker detection, but mid-flight findings covered by the STRICT rename-artifact allowlist (`reconcilableWith`) are reconciled instead of refusing: ONLY `source_missing` / `node_identity_missing` / `node_id_conflict` / `address_collision`, ONLY at an address of this run's plan (an old or a new row address), and ONLY when the filesystem PROVES this run's own landed root rename (the old root cell gone, the new root cell present — one landed root rename is the whole subtree's proof). NEVER forgivable, at old or new addresses: `unsafe_path`, `active_run`, `active_lock`, `open_handoff_operation`, `pending_request`, `child_limit_exceeded`, `depth_limit_exceeded`, `target_inside_subtree`, `target_missing`; a finding anywhere else, or when the proof fails, still refuses.
- Exit `0` (`outcome: success`, `work_started: true`, `partial: false`, `paid_stage: not_started`, `safe_next_action: none`): `move_apply_ok` / `move_apply_resumed_ok` with ids `{ address, move_run_id, moved }`; `move_apply_rolled_back` with ids `{ address, move_run_id, reversed }`.
- Refusals before any mutation exit `4` with `work_started: false`, `paid_stage: not_started`, `safe_next_action: inspect_state_no_retry` (blockers: `resolve_blockers_no_automatic_move`): `move_apply_blockers_present` (any error finding), `move_apply_locked` (the move mutex `_meta/locks/_move.mutex` held by another apply/rollback and will not clear), `move_apply_interrupted` (a FRESH apply finding an unfinished run whose plan matches this verification — resume with `move apply --resume`; `--resume` never refuses its own matching unfinished run), `move_apply_conflict` (an unfinished run whose plan does NOT match, an existing rename destination, a run whose plan no longer matches on resume, a forward `--resume` over a BEGUN rollback — detail `a rollback is in progress on this run`, zero writes; a fresh apply over an unfinished matching run refuses `move_apply_interrupted` once the fresh scan has no blockers (a blocker refuses first), an AMBIGUOUS runs state — a corrupt/invalid/absent plan.json or a link entry in `_meta/moves` makes the run list unusable and refuses, never a silent skip — a dual-hierarchy identity failure (`verifyRowIdentity`: a missing, disagreeing or substituted portable UUID at a row's ACTUAL cell/`_meta` locations, geometry-vs-journal drift, or an incomplete `was` snapshot; refused BEFORE the first rename, `work_started: false`, zero writes and no identity journal line — the defensive per-row `assertIdentity` re-proof is the one that journals `identity` `failed` and refuses partial), or a rollback cross snapshot holding BOTH the old and the new link value, refused before that snapshot is mutated), `move_apply_already_done` (a matching COMPLETE run), `move_apply_already_resolved` (a `--resume` of a run already resolved by rollback — its `rolled_back` step exists; a fresh apply treats a rolled-back run as finished history and starts a new run), `move_rollback_no_run`, `move_rollback_completed_refused`, `move_rollback_already_done`. Usage/ambiguity refusals exit `1` (including several run journals naming one src — each run id is named in the refusal).
- Mid-run conflicts (including an owned cross-field drift after work, a refused journal append with detail `journal append refused (<category>)`, or an `EUNSAFE` escaping outside a step with detail `unsafe write target: <path>`) are `move_apply_conflict`, exit `4`, `work_started: true`, `partial: true`, with the observation in `extra`. A mutation step failing mid-run is `move_apply_step_failed`, exit `4`, `work_started: true`, `partial: true` (`safe_next_action: inspect_state_no_retry`) — the journal names exactly how far the run got (a write-proof `EUNSAFE` inside a step journals category `unsafe_path`; a mid-run `identity` re-proof journals category `identity_mismatch`), so `move apply --resume` or `move rollback` can take over.
- The schema-2 result projection passes only safe addresses, the validated run UUID and the `moved`/`reversed` counts on success — never plan internals, journal lines or raw paths. Since the #46 rework, EVERY exit-4 refusal's projected error-envelope result carries `{ src, move_run_id?, target?, moves?, findings }` through the same per-finding allowlists as `move preview` (which includes `external_contact_ref` for an outside contact pointing into the moved subtree) — nothing the caller already saw is dropped (`move_apply_already_resolved` included); the observation rides in the machine outcome's `extra`. The `moves` map in every refusal document and projection is the PUBLIC projection (`publicMoves`): only the `id`/`old`/`new` rows survive — the plan-private `was` snapshots, `old_parent*`, `cross_before` and `target_children_before` fields never reach any emitted document in either format. Session invalidation is not a separate reason code: it rides inside a successful apply (`move_apply_ok`/`move_apply_resumed_ok`), its effect being observable only through the passport session entries and the journal's `session_invalidate` steps.

## area return

Unlike `area handoff` (where only `diagnose` accepts it), `--json` is accepted for EVERY `area return` action (schema 1).

`area return preview ... --json` returns:

```json
{ "schema": 1, "scope": "root/child/leaf", "specialist": "root/child/leaf", "parent": "root/child",
  "notes": [ { "path": "design.md", "destination": "design.md", "action": "copy", "sha256": "..." } ],
  "findings": [] }
```

Exit `0` without blockers; with error-severity findings it exits `4` and writes the SAME document (blockers included in `findings`). Note `path`/`destination` values are safe relative paths; `sha256` is a digest, never content.

`area return request|status|accept|reject|resume|rollback <operation-id> --json` returns:

```json
{ "schema": 1, "operation_id": "...", "status": "awaiting_approval", "progress": { "copy_intent": false },
  "specialist": "root/child/leaf", "parent": "root/child", "notes": [ { "path": "design.md", "destination": "design.md" } ],
  "created": true }
```

`applied` appears on accept/resume results and `reversed` on rollback; a pending request may carry `findings` (visible own-work findings that keep blocking accept/resume); `status` is `"absent"` (with an empty `progress`) when `status` names an unknown operation. A pending request exits `5` AND still writes its document. Typed refusals exit `4` with `{ "schema": 1, "scope": <address|null>, "refusal": <reason_code>, "findings": [...], "operation_id"? }` — a preview-with-blockers refusal keeps the full preview document instead of the refusal shape. Authorization and usage errors exit `1` with NO document. In text mode a refusal prints exactly one line: `Refused: <reason_code> (<code...>) — work_started: <bool>. Next: <action>.` A pending request's text output additionally prints `Findings (block accept/resume until cleared):` with one line per finding when such findings exist.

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
