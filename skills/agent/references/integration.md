# Agent tree: integration guide

For harness authors (who write a backend) and tree operators (who run `.agents/` in a project). It describes the engine at tree format 7. Command names, flags, exit codes and file paths are taken from `skills/agent-new/assets/commands/dispatch.js`, `COMMAND_FLAGS` in `skills/agent-new/assets/lib/foundation/state/args.js`, and the modules those call. `--json` shapes are in [json-output.md](json-output.md) and are not repeated here.

The command set also includes `specialist search <area>`: it is a cold read, scoped to the caller's subtree, and returns only addresses and match explanations. Profile claims are not authority.

Evidence labels used below: **live** (observed in this repository on the stated version), **test** (only in fake or stub tests), **documentation** (help text or docs, not observed), **unknown**.

## 1. The model

- **Node.** An address (`backend/db`), a role and a charter. A node's parent is its address without the last segment. A root has no parent; its `up` goes to the user.
- **Cell.** `.agents/<address>/` holds the node's memory: `charter.md`, `notes/`, `tasks/` (briefs; closed ones in `tasks/done/`), `prompts/` (legacy or explicitly tracked journal copies), `.gitignore`, `node.json` or `agent.ktav` (portable identity, role, active/retired state, and bounded competencies/boundaries; format-7 Ktav trees write `agent.ktav`, legacy trees keep `node.json`; both files for one address refuse; schema-1 nodes remain readable), and optionally `preamble.md` (with `.git/` for legacy nested repositories). The portable profile excludes address/parent (derived from its path), passports, permissions, secrets, backend settings, budgets, session identifiers and absolute paths.
- **Sessions.** A node has named sessions; the default is `main`. Each session has one backend and its backend options, fixed when the session is created. A session id returned by the backend is stored verbatim in the passport.
- `profile export --agents-root <absolute-tree>` inventories passports from source formats 5 or 6 legacy config and from format-7 Ktav trees, and defaults to dry-run; it creates only minimal portable profiles — `agent.ktav` on a format-7 Ktav tree, legacy `node.json` on format-5/6 trees — when both `--apply` and exact `--confirm-root <absolute-tree>` are supplied (updates preserve the existing file kind). Export never calls a model and excludes private `_meta` journal data. Unknown schema, conflicts and links fail closed. Passports without a known role and lifecycle state are reported for owner-supplied confirmation and are not synthesized.
- `profile restore --check` reads schema-1/2 node profiles and accepts legacy local format 6 and format-7 Ktav trees; on an empty local state it bootstraps format 7 (`config.ktav`, private `_meta/local.ktav`, fence) create-only and never overwrites existing settings files. Restore preserves ID, role, lifecycle state, competencies and boundaries in local passports; legacy schema-1 entries receive empty responsibility lists. Export preserves identity and fields, including retired state. Retirement changes only portable state and retains IDs and responsibilities. Per-address local settings (model, effort, limits, policy, local activation, session backends, restored flags) live in the address's section of private `_meta/local.ktav`, written by `profile configure` and overlaid onto the passport view by readers, which fail closed on a passport/section disagreement. The owner explicitly updates the bounded fields with `profile update <address> --competencies "...; ..." --boundaries "...; ..."`; it does not duplicate notes and refuses retired nodes. Profiles are untrusted claims, not authority.
- **Responsibility fields.** Each list has at most 7 plain-text entries, each at most 500 UTF-8 bytes. Search reports matching 1-based entry positions only, never the text.
- **Service data.** `.agents/_meta/` holds `cost-journal.jsonl` (one tree-wide journal), `runs/` (descriptors of detached calls), `locks/` (tree mutexes such as `_config.mutex`), per node `<address>/passport.json`, `<address>/dialog.md`, `<address>/runs.jsonl` and `<address>/locks/<session>.json`, per-node private state, and current private journal copies at `.agents/_meta/<address>/prompt-journal/`. On a format-7 tree settings are split: tracked portable `.agents/config.ktav`, private ignored `.agents/_meta/local.ktav` (tree policy, prompt retention, local overrides, and per-address sections with model, effort, limits, policy, local activation, restored flags and session backends), and `.agents/_meta/config.json` carrying ONLY the tracked format fence `{"format_version": 7}` (a legacy tree's `_meta/config.json` still carries the whole config). The settings migration record and snapshot live privately under `_meta/settings-migration/`. The engine-managed block in the project's `.gitignore` uses `.agents/_meta/*` plus `!.agents/_meta/config.json` for format 7 (legacy `.agents/_meta/`), and the engine writes it at a birth or a format migration. Charter, notes, tasks, `config.ktav` and explicitly tracked prompts are committed; other service data and `local.ktav` stay local.
- **Addresses.** `/`-separated segments. Read/path address helpers refuse empty, `.`, `..`, backslash and platform-invalid segments; `_meta` and `parent` are reserved, as are built-in JavaScript property names. Root metadata names colliding with direct `_meta` files are refused; `_prompt-journal` is not reserved and remains a valid root address. A first segment may not be exactly `config.json`, `config.ktav`, `local.ktav`, `cost-journal.jsonl`, `root_orphan_ledger.json` or `preamble.md`. Those exact-match rules keep pre-existing POSIX case-sensitive root cells (for example `CONFIG.JSON`, `_META`, `.GIT`) and legacy collided nodes readable. New-node admission is stricter: service names are case-folded, root `.git` is refused, and non-root segments colliding with parent cell paths — `charter.md`, `notes`, `tasks`, `prompts`, `prompt-journal` (the private prompt-journal metadata namespace), `preamble.md`, `node.json`, `agent.ktav`, `.git`, `.gitignore` — are refused, including ancestors. Comparison is case-insensitive after Unicode NFC normalization and Windows-style trailing dot/space stripping. `migrate --check` reports existing root-name, service-path and child-path collisions read-only. Source: `lib/foundation/state/paths.js`.
- **Tree format.** On a format-7 tree, an integer `format_version` in tracked `config.ktav`, matching the fence in `_meta/config.json`; on a legacy tree, in `_meta/config.json` (a missing field means 0). The engine's format is 7 (`ENGINE_FORMAT_VERSION`, `lib/coordination/format.js`). See section 7.3.

## 2. The CLI contract

Call form:

```sh
node "<ENGINE>" <command> [<subcommand>] [<address>] [flags] --cwd "<PROJECT>"
```

- `<ENGINE>` is `skills/agent-new/assets/agent-tree.js`, or the same file in an installed copy. The whole `assets/` folder must travel with it: `commands/`, `lib/`, `backends/` and the adjacent `package.json` (`"type": "module"`).
- `--cwd` selects the project; the tree is `<PROJECT>/.agents/`. Pass it on every call. `--agents-root` is a test override, not a normal flag.
- Message bodies go on **stdin**, never in argv: `send`, `up`, `relay`, `delegate task`, `task open` (brief body), `task done` (report). `send --task-file` dispatches an existing brief and needs empty stdin, closed at once.
- Flags are `--name value` pairs; a bare `--flag` reads as `true`. Repeatable: `--backend-opt key=value`, `--policy key=value`, `--task-var key=value`, `--track <cell-relative-file>[@<sha256>]` (task open, `cell_commits=task` only), `--confirm <cell-relative-file>@<sha256>` (task done, `cell_commits=task` only, OWNER-ONLY — an agent caller is refused with exit 1 before anything runs), `--knowledge <doc-id>@<sha256>` (task done). `task done` also requires `--checkpoint <sha256>`, `--verification <text>`, `--ci <passed|failed|absent>` and either `--knowledge` or `--no-knowledge <reason>`. An unknown flag is refused with exit 1 before anything runs.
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

`index sync|rebuild` (owner-only, no `--json`) binds the stored snapshot revision first (refusing an unsafe stored path before discovery), discovers the complete list of structurally allowed memory areas — allowed dot names such as `.team`/`root/.team` included, known private/service/tool directories skipped before probes, multiple/case-variant profiles and decisions-tree profiles without `charter.md` refused — and passes it to the snapshot sync/rebuild layer with `completeAreas: true` and the bound `expectedRevision`, so records can never be silently dropped by an incomplete scope and a concurrent publisher is refused `stale_write` instead of being overwritten. Discovery/validation refusals never publish; an unsafe or incomplete path refuses the whole command. Text output names the status, area and change counts plus allowlisted change rows; `--output-format json-v2` projects only safe area addresses, validated change rows and sha256 revisions. Refusal machine outcomes are `pre_call_refusal` with `reason_code: index_<code>` (exit 7 for `snapshot_locked`, else 1; `safe_next_action` `retry_from_start` for `stale_write`/`snapshot_locked`, `correct_request` for request/scope/root/path errors, else `inspect_state_no_retry`). It makes no model call and never edits documents or `verified`.

`integrity check|repair` and `doctor` (#87) are owner-only and model-free.
`integrity check` is read-only and re-reads the FULL bytes of every discovered
document (never size/mtime), independently checking them against the stored
snapshot; `doctor` is a read-only summary (distinct from the installer's
`subagent-tree doctor`). `--owners`/`--sources` are comma-separated: absent =
facts unavailable (checks skipped), empty string = authoritative empty list
(every declared fact is reported), non-empty = filter; they must be
consistent between repair preview and apply. `integrity repair` previews
without writing and applies only with `--confirm <plan-id>`; the plan id is
validated before filesystem access, a stale plan refuses `stale_plan`
without writing, and the snapshot revision is bound before discovery and
re-checked after discovery and after preview (`stale_write` on a concurrent
publish, including during discovery) — only the derived snapshot is
rewritten, never author documents or `verified`. Clean clones without
`_meta`/passports work; a missing root refuses `incomplete_scan` vs a
legitimate empty root; a non-ok stored snapshot counts as empty
(`index_mismatch`) and an unsafe stored path refuses `unsafe_path`. Findings
print on stdout, then errors exit 1 (warnings-only stays 0); domain refusals
die exit 1 except `snapshot_locked` exit 7 with `Integrity <action> refused
(<code>): <message>` / `Doctor refused (<code>): <message>`. No model call,
no `--json`; `--output-format json-v2` returns safe projections with
`integrity_ok`/`integrity_findings_present` and
`doctor_ok`/`doctor_findings_present` machine outcomes and
`integrity_<code>`/`doctor_<code>` pre-call refusals.

`knowledge impact --base <ref>` (#89) is owner-only and model-free, and
read-only like the commands above. It reuses `discoverAllowedAreas`,
`collectMarkdownDocuments` and the #83 core `readKnowledgeImpact`: it maps
tracked working-tree changes since `<ref>` to citing notes/owners (a rename
involves both endpoints, a copy only the destination, deletions are mapped)
and lists ownerless areas (longest `.agents/<area>/` metadata attribution,
informational) and unlinked changed paths. Structural document errors exit 1
(blocking); `possibly_stale`/`missing_source` are warnings, exit 0; a missing
or unresolved base refuses explicitly, never a clean pass. It never touches
the snapshot, documents or `verified`, starts no agents, and a clean clone
without `_meta`/passports works. `--owners`/`--sources` are comma-separated
(absent = facts unavailable, `""` = authoritative empty list). Under
`--output-format json-v2` the projection is a safe schema-2 allowlist with
outcome `success` with reason codes `knowledge_impact_ok` / `knowledge_impact_findings_present`
and `knowledge_<code>` pre-call refusals, always with `ids: {}`. GitHub CI
runs it through `dev/checks/portable-memory.js`: projects without an installed
`.agents` tree are skipped, structural errors block, staleness warns, and a
missing base fails explicitly. See
[knowledge-impact.md](../../../dev/docs/knowledge/knowledge-impact.md).

`knowledge save|link|archive` and `decision record` (#91) drive the unchanged
#90 knowledge publication service. The CLI layer only parses flags, reads
stdin and reports outcomes; planning, filesystem publication, locking and git
stay in the service (full contract:
[knowledge-write-cli.md](../../../dev/docs/knowledge/knowledge-write-cli.md)).
Flags are exactly those in `COMMAND_FLAGS` (`knowledge.save|link|archive`,
`decision.record`) plus the global `--cwd`, `--agents-root`,
`--output-format json-v2`; there is no `--json` schema 1 and no
`--path`/`--owner`/`--body` flag — destination paths are derived and the author
is the trusted context owner. `save` and `decision record` take the markdown
body on raw UTF-8 stdin without trimming: non-empty stdin becomes
`request.body`, empty stdin omits it (a metadata-only save update preserves
the author body; a create or decision without a body is refused by the
planner/service; a body cannot be deleted to empty through this CLI), and
`link`/`archive` never read stdin. `--links`/`--sources` are comma-separated
(`""` = explicit empty list) or a JSON array of strings; `--expected-revision`
`'null'` maps to null (any other present string, including `""`, passes
through for planner validation; absent omits it); `--superseded-by`
`''`/`'null'` maps to null and is required (present) for `archive`;
`--verified` is a JSON object or null. Unknown or extra parsed flags are
refused; parsed owner/path keys are never copied into the request. Text
output is `Knowledge <op>: <status> (area=<area>, id=<id>)` (or
`Decision record: <status> ...`) plus the document/navigation/index/git
stages — no bodies, no absolute roots. Exit 0 for `published`/`unchanged`;
exit 1 for a `partial` result (the document may exist; stdout explains,
stderr is empty) and for refusals except `publication_locked` (exit 7), whose
stderr is `Knowledge <op> refused (<code>): <message>` / `Decision record
refused (<code>): <message>`. Machine outcomes: reason codes
`knowledge_<save|link|archive>_<status>` and `decision_record_<status>`,
refusals `knowledge_<code>` / `decision_<code>` with `outcome:
pre_call_refusal`; always `work_started: false`, `paid_stage: not_started`,
`ids: {}`; `stale_write`/`revision_conflict`/`publication_locked` map to
`retry_from_start`, request/context/scope/path/metadata/planner request
errors to `correct_request`, otherwise `inspect_state_no_retry`; partial uses
`review_partial_result_no_automatic_retry`, success `none`. Only
`KnowledgePublicationError`, `KnowledgeWriteError`, `MarkdownDocumentError`,
`MarkdownIndexError` and `PortableMemoryError` map to refusals; anything else
propagates unchanged. The json-v2 result projection is the pure allowlist of
[json-output.md](json-output.md#version-selection-and-boundaries).

Ownership and authority for these commands (`knowledge save|link|archive`,
`knowledge move` and `decision record` — none owner-only) are enforced inside
the knowledge
module, not by the shared reach gate. Dispatch resolves the caller once
(`AGENT_TREE_CALLER` naming an existing passport, else a working directory
inside an existing cell, else the tree owner) and the shared handler
`handleKnowledgeWrite(operation, agentsRoot, caller, request, options)`
derives context only from `caller.agent`: the tree owner becomes
`{ owner: 'owner' }`, a specialist `{ owner: agent, agent }`. `caller.owner`
and `request.owner`/`request.path` are never used. The service re-validates
the context, binds the author to `context.owner`, requires the tree owner to
name `--area`, defaults a specialist's area to its own address and refuses a
different area (`forbidden`), and validates every target path against its
real discovered area (nested areas are separate) before any write.
`metadata.owner` never grants scope. The optional MCP server (`mcp`) runs these
same commands, with the caller resolved from the server process; owner rights
need `mcp --owner` (see `dev/docs/knowledge/mcp.md`).

`knowledge move preview|apply|resume|rollback` (#92) moves ONE note document
between areas under the same trusted context and module-enforced authority:
the tree owner must name `--area`, a specialist defaults to its own area (and
may write only that area, so a move between areas is the owner's), and the
destination plus every incoming-link document area are checked per real
discovered area before any write. `preview` is read-only (no lock, no `_meta` writes) and returns a plan
id (sha256 over the plan inputs); `apply` requires the current `--plan` id,
refuses a stale plan or an unfinished operation, and runs under the shared §8
publication mutex `_meta/locks/_knowledge-publication.mutex` (the same lock as
`knowledge save|link|archive` and `decision record`). State lives in the
private `_meta/knowledge-moves/<operation-id>/` plan record and append-only
journal; `resume --operation <uuid>` reconciles the journal against disk and
continues remaining steps; `rollback --operation <uuid>` reverses an
UNCOMPLETED operation only (a completed move refuses `completed_refused`, and
any git-committed area refuses `git_committed`). Relative body links and both
navigation indexes are recomputed; the git stage follows `cell_commits`
(`off`/`task`/`current`) and never touches §8 pending state. Flags are exactly
`area, id, to, plan, operation` plus the globals; no `--json` schema 1.
Text headers are `Knowledge move preview: …`, `Knowledge move: …`,
`Knowledge move resume: …`, `Knowledge move rollback: …`. Exit 0 for
`ready`/`unchanged`/`published`/`rolled_back`; a `blocked` preview, a `partial`
result and refusals exit 1 (`publication_locked` exit 7) with reason codes
`knowledge_move_preview_blocked`, `knowledge_move_<action>_partial` and
`knowledge_move_<code>`; the json-v2 result projection is the
`projectKnowledgeMoveResult` allowlist in
[json-output.md](json-output.md#version-selection-and-boundaries). Full
contract: [knowledge-move.md](../../../dev/docs/knowledge/knowledge-move.md).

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

`new`; `config set`; `limits approve`; `migrate` (not `migrate --check`); `index sync`; `index rebuild`; `integrity check`; `integrity repair`; `doctor`; `knowledge impact`; `locks release`; `locks clear-git-orphan`; `cost acknowledge`; `contacts add`; `contacts remove`; any command with `--policy`.

`area approve` is the one agent path that creates a node. It goes through the internal birth path, with the senior's checks, not through `new`.

### 3.4 Reach for an agent

Reach is checked in the dispatcher (`reachOf` and `refuseOutOfReach` in `caller.js`) before the node is read. The owner is never restricted.

| Reach rule | Commands |
| --- | --- |
| Strict descendant only; never its own node | `send`, `relay` (the asked node, and a `--to` contact), `retire`, `delegate task`, `delegate area` (the new node must be a direct child), `area approve`, `area refuse` (also: the caller must be the requester's direct parent), `task open`, `task done`, `task resolve` |
| Own node or a descendant | `session new`, `session close`, `session list` (address required), `task list` (address required), `compact` |
| Own node only | `up`, `request-limit`, `area list` (no address: its own view) |
| Read: own node or descendant, refused with "is outside your subtree"; no address = own subtree | `tree`, `subtree` (start defaults to the caller), `status`, `log`, `runs`, `cost`, `cost unresolved`, `locks list`, `contacts list`, `specialist search` |
| The run's starter, or an agent above a strict descendant the run ran on | `runs wait`, `runs result` |
| Not confined | `config get`, `migrate --check` |

`task open`, `task done` and `task resolve` on its own node stay refused: the owner or the parent checks the work and closes the brief. The executor saves a checkpoint and reports the closing data to them.

Guard rail, not a sandbox. An agent with a shell can edit files anywhere. It can also clear `AGENT_TREE_CALLER` or run the engine from outside its cell, and then the engine sees the owner. The Claude adapter's Bash denies (`node agent-tree.js`, `git push`) are text matches on the command line.

## 4. Delegation, areas and the prompt journal

### 4.1 Briefs and delegation

- `send <address> --task <slug>` writes `tasks/<date>-<time>-<slug>.md` and dispatches it. `task open <address> --slug <slug> [--track <file>[@<sha256>]]...` writes it without a backend call (`--track` is repeatable and binds files for the task-mode close commit; the optional `@<64-hex sha256>` pins the exact baseline — required for a file that already has uncommitted changes at open). `send --task-file <name>` dispatches a prepared brief. `send --task-resume <name> --reason "..."` appends a round to an open brief.
- `task done <address> <name> [--confirm <file>@<sha256>]...` closes a brief with a report on stdin and moves it to `tasks/done/` (`--confirm` is repeatable, OWNER-ONLY — an agent caller is refused with exit 1 before any write; an agent closes plain and every changed tracked file is then reported unconfirmed — and it confirms the exact final bytes of tracked files for the task-mode close commit, §7.2). The report is committed with the cell — whole-cell under `cell_commits=current`, task-scoped under `task` (§7.2).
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

- New trees default to `config.prompt_retention: local`. Raw prompt copies, including area messages and routed prompts, are stored below `.agents/_meta/<address>/prompt-journal/...`; the private `_meta` ignore (legacy `_meta/`; format 7 `_meta/*` except the fence) keeps both contents and text-derived file names out of ordinary Git add/commit operations. This leaves node passports intact, including for root addresses `prompts` and `_prompt-journal`.
- **Format gate.** Format 6 adopts prompt-retention semantics; this history stays. On the current format 7, a legacy-layout tree or a tree with nodes below format 7 requires migration before `config set` — run `migrate --check`, then `migrate` after active locks clear; an empty tree (no legacy config and no nodes) may configure settings, bootstrapping format 7, and its first successful birth then finds the tree already stamped. On format-7 trees private settings live in `_meta/local.ktav`; reads never rewrite legacy config — it is mapped in memory, and an explicit `config set` after migration persists the normalized setting.

- `config set --prompt-retention off` writes no new journal copies. `local` retains them privately. `tracked` is an explicit owner choice that stores copies at `.agents/<address>/prompts/...` and can publish raw text and revealing names in normal cell commits. Existing cell-local files and history are never moved or rewritten by a mode change.
- `--prompt-journal on|off` is a compatibility alias, with a warning: `on` means `local`, never `tracked`; `off` means `off`. Legacy config `prompt_journal: on` maps in memory on config reads to `prompt_retention: local`; `off` maps to `off`. Reads never rewrite the config. On a legacy-layout tree or a tree with nodes below format 7, all `config set` changes are refused until `migrate --check` and `migrate` complete, preventing legacy config from being normalized into a shape an older engine would misread. Migration requires active locks to clear first. After migration, an explicit `config set` persists the normalized setting. A warning notes old tracked prompt copies may already exist in Git; the format migration changes only the settings layers, leaving prompt files, other config settings, and Git history untouched. Unknown legacy values fail closed. No migration deletes or rewrites prompt files or Git history.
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
| Evidence | **test**; the commit `a2c6666` lists real-CLI checks by its implementing agent (not re-run here); model actually used is **unknown** | **live** (rush 0.3.0-alpha.1, Windows, 2026-12-09) | **live** for resume and fork on codex-cli 0.163.0 in an earlier round; sandbox containment and env pass-through **unknown** (shell and file calls did not complete on Windows). Codex as the harness: 6.1 |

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

### 6.1 Codex as the harness

This is Codex leading the tree from its own shell, not the `codex` backend. Observed with
codex-cli 0.178.0 on Windows, `sandbox = "unelevated"` (live run and model-free `codex sandbox`
probes). Linux, macOS and the `elevated` mode are not verified.

1. The sandbox keeps `.git`, `.agents`, `.codex` and `.aws` inside the working folder read-only.
   With the project as working folder, engine writes are refused ("writing in `.agents/...` is
   denied"), and a profile rule `".agents" = "write"` does not help on Windows.
2. What works: the working folder is `<PROJECT>/.agents`, with a separate right for the sources.

   ```sh
   codex exec -C "<PROJECT>/.agents" -c 'permissions.agenttree={extends=":workspace",filesystem={"<PROJECT>/src"="write"}}' -c 'default_permissions="agenttree"'
   ```

   The `--sandbox` flag and `sandbox_mode` override the profile: set neither.
3. Inside this sandbox Node cannot start any child process. The engine therefore makes no commit
   ("git was not run"): checkpoints, claims, task updates and closes are saved, and the owner
   commits them. Commands that wake a backend cannot run there.

## 7. Operating the tree

### 7.1 Budgets and limits

- Limits: `depth_max` and `fanout_max` are always enforced. `budget_usd` is off by default.
- Tree defaults (owner): `config set --depth-max N --fanout-max N --budget N|off`. A node can carry its own at birth: `new --depth-max`, `--fanout-max`, `--budget`.
- An agent records a change with `request-limit <address> --field <field> --value <v> --reason "..."` (exit 5). The owner applies it with `limits approve <address> --field <field> --value <v>`. Fields: `depth_max`, `fanout_max`, `budget_usd`.
- A budgeted call reserves its estimate in the cost journal first. An unknown-cost call inside a capped scope refuses further calls in that scope until it is resolved.
- `cost [address]`, `cost unresolved [address]`. The owner resolves unknowns with `cost acknowledge <journal-id> --cost N` (evidence of the amount) or `--unknown-accepted`. Never invent a price. Totals with unknown cost are a floor.

### 7.2 Cell commits and the shared git

- In default `current` mode EVERY turn commits: the wake post-call and failed-turn salvage commits go through `turnCommitCell` → `commitCell` (whole-cell, on the checked-out branch), as do birth and `task done`. In `task` mode these are replaced by task-scoped commits at close; in `off` the engine never commits. The scope in `current` is the whole cell folder; in `task` mode, `task done` commits the closed task's own paths plus its bound files — see the scoping bullet below. The engine never creates a repository, never writes the owner's git config and never force-adds.
- `config set --cell-commits current|task|off` (owner; default `current`). `off` makes the engine commit nothing. `task` keeps memory saves on disk but defers most commits to task closure (below); an unknown or unreadable value counts as `off`.
- In `task` mode the automatic per-turn cell commits (the wake post-call commit and the failed-turn salvage commit) are skipped with a one-time stderr note. The commit of a task's meaningful changes happens at `task done`, scoped by pathspec to the task's own two paths (its pre-move `tasks/<name>` brief — included only if it exists in the worktree or index, and only when the index holds no staged version of it — and its post-move `tasks/done/<name>` record) plus its tracked files, so it cannot capture other open tasks' briefs, untracked owner edits (`notes/`, `charter.md`), child cell folders, engine service data (`_meta`, gitignored) or the private prompt journal. A brief path with staged content (`git diff --cached --quiet` exit 1) is excluded as ambiguous — "the index holds staged changes for this brief — committing would discard them" — so the owner's staged version wins and is never overwritten; a staged done-record means the report is NOT published. A DELETION entry is published ONLY for the proven moved brief — exactly the closed task's pre-move `tasks/<name>`, still tracked in the index, with its `tasks/done/<name>` record in the same spec (proving the move); ONLY an ENOENT from the pre-move brief's lstat proves absence — any other fs error (EPERM, …), any non-regular file, and any other absent path refuses with "could not read the confirmed bytes for <path> (<why>)" and is never turned into a deletion. Parallel tasks are unaffected: closing one task commits only its own paths. The close prepares a private index and installs it under Git’s index lock after publication. The confirmed final bytes of every spec path are read into memory first (their hashes re-verified against the `--confirm` values — a mismatch REFUSES with "the confirmed content changed — refusing to publish unconfirmed bytes (<path>)" and records NO pending, since a retry would publish the newer bytes; the data stays with the user — close again with a fresh `--confirm`), hashed into blobs with `git hash-object -w --stdin --path <cell-relative-path>` (git's cwd IS the cell: a repo-root-relative value would double the path) — bytes as git would store them: `--path` applies .gitattributes/core.autocrlf as if the content lived at that repo path (CRLF content commits normalized; bytes travel base64 through the supervisor config, with large blobs on a unique outside-the-repo temp file), merged LEVEL BY LEVEL into the ROOT tree with `git ls-tree -z --full-tree`/`git mktree -z` (--full-tree lifts the cwd-prefix limit, so the root README and sibling cells survive; entry paths converted once to repo-root-relative paths; every foreign entry at each descended level — other files, sibling cells, nested cells, gitlinks, symlinks — is carried verbatim, so a close never loses or displaces foreign content even for nested cells or linked worktrees; empty levels are pruned, never the root; a tree name that is not valid UTF-8 REFUSES the publication rather than corrupt it), committed with `git commit-tree -p HEAD` (the runner pins `-c user.*` the same way as `git commit`; commit-tree runs no hooks and never signs), and PUBLISHED through the exclusive-ownership sequence (task-pending.js `commitTaskSnapshot`, PHASE 1 prepare + PHASE 2 publish/install; task-tree.js `buildTaskSnapshot` is PHASE 0 — odb-only object writes, nothing index- or HEAD-related yet). PHASE 1 PREPARES the full new index OUTSIDE the real index as ONE CONSISTENT SNAPSHOT: a missing real index refuses ("the repository has no index to prepare — the first commit belongs to the owner"); the CURRENT index BYTES are copied FIRST to a private `<gitDir>/agent-tree-prepared-index-<pid>-<n>` (unique pid+counter; a foreign lock is NEVER deleted — busy is detected only by the exclusive create in PHASE 2), and the capture is derived FROM THOSE EXACT BYTES with `git ls-files -s --full-name -z -- ':/'` under `GIT_INDEX_FILE` (git reads the copy; the whole index is listed regardless of the cell cwd; `-z` answers RAW NUL-separated names, so Cyrillic and other non-ASCII paths can never be mis-parsed by C quoting), so a foreign `git add` completing mid-prepare can never make the capture clean while the bytes are stale; one `git update-index --add --cacheinfo <mode>,<published-blob>,<root-relative-path>` per published path (removals with `--force-remove <cell-relative-path>`) runs against the COPY ONLY under `GIT_INDEX_FILE` — never against the real index, and never with the busy-retry (a failure there is a preparation failure, not a busy signal); the copy is verified against that capture EXACTLY except the task's paths; a staged conflict is refused BEFORE any publication (the captured (mode, blob) must equal the HEAD entry the snapshot replaces — a differing blob or MODE (chmod), or a HEAD path STAGED FOR DELETION: "the index holds a staged change for <path> that is not part of this commit — resolve or commit it first", refused, no pending); a STALE base (the real index bytes changed during preparation) discards the copy and retries once, then refuses ("the index changed while the update was being prepared — refusing to publish an update based on a stale index"). PHASE 2 takes EXCLUSIVE ownership by writing the PREPARED bytes (read back from our copy — never the original base) to the standard `<gitDir>/index.lock` with an exclusive 'wx' create (NO existsSync pre-check anywhere): EEXIST — a TEMPORARILY busy index — is PENDING ("the index is locked by another git process — the publication was not attempted and the intent stays recorded; the next close retries it"), never a refusal, and the foreign lock is never deleted. Under that lock the real index bytes are re-checked against the base copy bytes (the index cannot change while the lock is held, so the conflict conclusions stand), the close publishes with ONE atomic compare-and-swap `git update-ref HEAD <commit> <born-head-sha>` — an owner commit landing inside the window makes git refuse: a DETERMINED failure, so the close records a pending and the retry re-merges against the NEW head — and INSTALLS the prepared index with the standard atomic rename(index.lock, index). A DETERMINED update-ref failure is NON-publication: OUR lock and the prepared copy are removed, the real index stays byte-identical, the pending intent carries the update-ref reason, and a retry redoes the whole pipeline. An UNCONFIRMED kill AT update-ref is an UNDETERMINED outcome — the ref may or may not have moved — so NO pending retry is recorded (the intent is removed) and the kill is reported loudly ("the update-ref kill was UNCONFIRMED — the publication outcome is unknown"); only a determined git refusal/error routes to the pending path. A rename failure is PUBLISHED-BUT-UNALIGNED and DISTINGUISHABLE: the outcome stays `committed` with the `unaligned` field and the stderr line "the commit is published; the prepared index could not be installed — the stale index.lock remains; clear it and run: git update-index --add --cacheinfo <mode>,<blob>,<path> …" (per-path manual commands) — the commit is NEVER retried; tasks.js reports "index not aligned for: <list>". A crash between our lock write and the rename leaves OUR index.lock: the standard stale-lock residual the owner clears. Foreign staged entries are preserved BY CONSTRUCTION (the prepared copy is the captured index plus only the task's paths); drift after the close shows as a genuine unstaged change. The empty gate is READ-ONLY and runs BEFORE anything: `git diff --quiet HEAD -- <paths>` (exit 1 = changes) plus `git ls-files --others --exclude-standard -- <paths>` (untracked additions the commit will include); an unborn HEAD is NOT gated here — it falls through to the publisher's clean refusal. A diff/ls-files error fails closed ("git could not compare against HEAD (diff exited N)") and, being infrastructure, records the pending intent. Owner-edited note/charter files enter the close commit only when explicitly bound at open (`task open --track <path>[@<sha256>]`, repeatable, ONLY under `cell_commits=task`), changed since open, and unambiguous. The `--track` limits: at most 8 files per task; each path cell-relative, forward-slashed, safe segments, at most 200 characters; not starting with `tasks/` or `_meta/`; not inside a child cell; must exist as a regular non-symlink file. A file with uncommitted changes at open (`git status --porcelain --untracked-files=all`; untracked counts) is refused in the plain form — the engine cannot attribute pre-existing changes to the task — unless the owner pins the exact baseline with `@<64-hex sha256>`; a pin that does not match the current content refuses; a matching pin binds with `pinned: true` (pinning a clean file is allowed). Binding records the file's sha256 AT OPEN. A tracked file is committed only when its sha256 changed since open AND attribution is unambiguous AND the close CONFIRMS its exact final bytes: `task done` accepts repeatable `--confirm <cell-relative-path>@<64-hex-sha256>` (OWNER-ONLY: an agent caller is refused with exit 1 before the tracking pre-check, the mutex and any write — agents close plain and never confirm bytes; task mode only — `--confirm applies only under cell_commits=task` before any write; a path no open binding of the cell tracks dies `--confirm "<p>" refused: no open task of this cell tracks "<p>"` before the brief move; the same path twice with the same hash dedupes, with different hashes dies). The open-time hash proves only the BASELINE — a manual owner edit after a clean-at-open bind is NOT committed without the confirm; when the confirm is absent the refusal names the exact flag to pass (`pass --confirm <path>@<current sha256> to commit it`), when it does not match the current content the refusal says so (naming the actual hash), and a DELETION is never confirmable by hash (`deleted files cannot be confirmed with --confirm — commit the deletion by hand`). Unconfirmed files are NEVER committed: they are listed on stderr ("unconfirmed, left for the owner: <path> (<reason>)" and "unconfirmed by the close, kept uncommitted (commit by hand or re-bind in a new task): …") and their bindings are retained flagged `contested: true, unconfirmed: true` — never stale-pruned, but NOT blocking another task's close (only a genuinely co-tracked ambiguous binding does). A closed brief cannot be re-closed, so the owner commits by hand or re-binds the file in a new task. A bound file that is NOT committed is dropped with a stderr diagnostic when it is unpublished (absent from worktree and index, or hidden by `.gitignore`), ambiguous (another open task of the cell tracks the same path — including a CONTESTED entry an earlier refused close retained; the index holds changes for the file that are not proven to belong to this task, staged==worktree included; content could not be hashed at close; the path was replaced by a symlink/non-regular file), or unchanged since open ("bound but unchanged"). When a close is refused on a bound path, that entry is written BACK into the store flagged `contested: true` (outcome field `contested`; stderr: "contested, kept uncommitted (close another task or commit by hand): …"); contested entries are never stale-pruned, so closing BOTH overlapping tasks refuses BOTH and the shared file stays uncommitted until the owner commits by hand or edits the store. Files not bound to the task are listed ("uncommitted, not bound to this task", capped list) and NEVER auto-committed — the engine never takes unbound work, never loses work. `task open` in task mode commits NOTHING (a stderr note explains that the commit lands at task done), and birth makes no commit either (gitignores are still ensured): a cell born under task mode first enters history at its first task close. A close-commit that fails or is skipped at the git level is recorded as a pending intent {message, spec, versions} in `_meta/<addr>/pending-task-commits.json` BEFORE the git attempt and removed on committed/empty; the next close of that cell retries it with the same message ONLY while every spec path is byte-identical to the version the intent recorded ({path: sha256|null} at intent time) and the index has not changed for it — any drift, a vanished or now-non-regular path, or a staged change drops the WHOLE entry as expired with a diagnostic: a retry never publishes new bytes under an old message; malformed, dead, legacy (no versions map) or expired (3 attempts) entries are dropped with a diagnostic. The pending intent covers git-level failures/skips detected during the commit attempt: an unconfirmed-kill error before the pending intent is written is not auto-retried; after the intent the entry is retried once the orphan flag is cleared (any other error before the intent write is also not auto-retried — the owner's manual git commit is the boundary there, and the stderr line promises a retry only when an intent was actually recorded). Boundary: a crash between the brief move and the commit leaves the close uncommitted with NO pending entry — the owner's manual git commit is the recovery. Pathspecs use git literal magic, so metacharacters in file names are safe.
- In `task` mode other whole-cell commits that go through `commitCell` (session new, retire, area handoff and handoff owner-map retries — session close/compact import it but never call it) are deferred with a one-time note. Their data is on disk; the documented boundary is the owner's explicit manual `git commit`: non-task changes such as notes or charter edits stay uncommitted until the owner commits them.
- A failed close-commit is loud and non-fatal: the engine reports it, the files stay uncommitted on disk, nothing is lost, and the owner can commit manually.
- A commit is skipped with a stderr line when: there is no project repository, or git finds another repository from the cell; a merge, rebase, cherry-pick or revert is in progress; cell paths are unmerged or gitlinks; a `.gitignore` hides cell files (reported once). An `index.lock` held by the owner's git is retried, then the commit is skipped (current mode; under `cell_commits=task` a foreign `index.lock` makes the close TEMPORARILY BUSY — the publisher's exclusive create refuses with EEXIST and the intent is recorded as a PENDING retry for the next close; see the publisher bullet above).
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
| 7 | Ktav settings layout: tracked portable `config.ktav` starts with `format_version` only; legacy fields stay private in ignored `_meta/local.ktav` (which also holds per-address sections for profile local settings) unless owner explicitly selects them with `migrate --portable`; portable profiles use tracked `agent.ktav`; tracked `_meta/config.json` is reduced to the format fence `{"format_version": 7}` only. Private snapshot/record/local files are checked untracked+ignored before any writes (the project `.gitignore` is refreshed to `.agents/_meta/*` plus `!.agents/_meta/config.json`, so `git add -A` cannot publish them); the migration record and original-byte snapshot live privately under `_meta/settings-migration/`. Effective settings equality is verified before switching; rollback uses an explicit resumable `rolling_back` phase and restores the private original with permissions 0600; Git checks fail closed on unexpected status 128 and detect parent repositories. A legacy engine refuses the fence-only `_meta/config.json`, and a newer format is refused by this engine. |

- `migrate --check` (read-only): prints the tree and engine formats and reports pre-existing root-name, service-path and child-name collisions (including nested paths and nodes below a legacy collided ancestor) without renaming, moving or changing anything. It also validates the settings move read-only: an unsupported legacy field, a mixed legacy/Ktav layout, or an interrupted in-progress settings migration record is refused (the pending record reports `migration needed: an interrupted settings migration record is still in progress; run "migrate"`). It also reports a pending profile migration (legacy `node.json` profiles and passport local settings to move) read-only. It exits 1 with `migration needed` when a migration is due, or with `child-name collision(s) found` / `path-name collision(s) found` when a collision exists, and prints `up to date` when none is. An optional owner-chosen `--portable <field,field>` list is validated the same way, previewing publication of only those legacy fields.
- `migrate` (owner): runs under `_meta/locks/_config.mutex`, applies each step in order, each one idempotent. The format 6→7 step keeps ALL legacy settings private by default — tracked portable `config.ktav` starts with `format_version` only, legacy fields stay in private ignored `_meta/local.ktav`, and `_meta/config.json` becomes a fence-only tracked file — unless the owner explicitly passes `--portable <field,field>`, which publishes only the chosen legacy fields to `config.ktav`. It verifies the migrated effective settings equal the legacy settings before switching, keeps the original legacy bytes as an ignored snapshot under `_meta/settings-migration/`, writes the fence last, finishes an interrupted in-progress record on the next run, and checks private snapshot/record/local paths untracked+ignored under the target Ktav rules before writing: the project `.gitignore` is first refreshed to the private-path rules while the legacy fence stays ignored, and the `!.agents/_meta/config.json` exception is added only after the fence is switched; each write (config/local/fence) is hash-verified after the write before continuing. It refuses with exit 7 while any node lock is live or a git orphan marker exists; a no-op when the tree is current. After the tree reaches format 7 the same run also migrates profiles: legacy `node.json` becomes `agent.ktav` (schema version preserved, round-trip validated) and moved passport local settings become `_meta/local.ktav` address sections, with private `original-profiles.json`/`profiles-record.json` under `_meta/settings-migration/`; the profile stage is resumable (`in_progress`) and hash-verified.
- `migrate --rollback` (owner): profile migration is rolled back first — an explicit resumable `rolling_back` phase verifies the files still match the planned post-migration state and refuses over newer changes (record untouched), then restores the exact original `node.json`/passport/`local.ktav` bytes with permissions 0644/0600/0600 (or removes created files) — after which the settings rollback proceeds if its record exists. The rollback records an explicit resumable `rolling_back` phase before deleting/restoring anything, so a crash is retried idempotently by running rollback again, and forward `migrate` refuses while a rollback is unfinished. It restores the exact original legacy `_meta/config.json` bytes when the snapshot and current files still match their recorded hashes and writes that restored private original with permissions 0600; it is idempotent (`settings rollback is already complete`) and refuses with exit 7 while any node lock is live. Git privacy preconditions (untracked `config.ktav`/fence, ignored fence when an original was present) apply on both switched and pre-switch branches; the checks fail closed — unexpected status such as 128 is never treated as untracked/ignored, and a parent repository is detected. A failed restore-bytes check leaves the record in `rolling_back` for retry.
- A tree newer than the engine is refused by every command (exit 1). An older tree gets one warning on stderr. On an older tree that has nodes, the commands that wake a node are refused with exit 1: `new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new` and `area approve`. Settings reads and writes refuse symlinked or non-regular settings leaves (`_meta/config.json`, `_meta/local.ktav`, `config.ktav`), unknown fields, fence mismatches, `local.ktav` without `config.ktav`, and formats newer than the engine; `config set` splices Ktav sources comment-preservingly and validates before writing, and `move preview` stops (exit 1) on a corrupt or fence-mismatched settings tree and reports a symlinked/non-regular settings leaf as an `unsafe_path` blocker naming its relative path.
- The first successful birth into an empty tree bootstraps the format-7 Ktav layout before its birth commit (so the commit's `.gitignore` update already keeps the fence committable) and stamps the engine's format; a birth into a tree with nodes never stamps.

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

**Going back after a migration.** An older engine refuses a newer tree, and `migrate --rollback` returns settings and profiles only one step, so it does not make a tree readable for every older engine. Before `--apply --migrate`, with no call running, copy the whole `.agents/_meta` (it is not in Git). To go back: `promote -- --rollback --apply` refuses while the tree is newer, so first restore that copy and the committed `.agents` files, then roll the engine back.

## 8. Developing this project with its own tree

These are the working rules that have held in this repository. The engine enforces only the reach and commit rules; the rest is practice.

1. One git worktree and one branch per task, under `worktrees/<name>`. Branch names start with `feature/`, `bugfix/` or `dev/`.
2. A written brief per task, in the node's `tasks/` folder (`task open` or `send --task`). It names the worktree, the branch, the deliverables and what is out of scope.
3. A node writes only in its own worktree, and does not commit or push. The parent reviews the work.
4. The parent runs the suite serially under a CPU cap, for example `capc 10 npm run test:serial`; parallel process tests miss their deadlines on a capped machine. Quick gates are `npm run check:structure` and `npm run check:artifacts`.
5. The parent merges the branch, promotes the engine (section 7.5) when the engine changed, and closes the brief with `task done <address> <brief>`, a report on stdin and the acceptance flags (`--checkpoint`, `--verification`, `--ci`, `--knowledge` or `--no-knowledge`). An agent cannot close its own brief.
6. The parent then sends the node a status note, so its charter stays true to what the layer now promises.
