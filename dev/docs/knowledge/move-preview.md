# Move preview (`move preview`)

`move preview <src-address> [new-parent-address] [--json | --output-format json-v2]` is a
read-only preview of moving a subtree under a new parent. `target` is the NEW PARENT, not a
new name: `move preview a/b c` moves `a/b` to `c/b` and `a/b/kid` to `c/b/kid`; with no
target the source itself becomes a root (`b`, `b/kid`). Like `area handoff diagnose`
(#44) it is an observation pass: it never creates, renames or deletes anything — no file,
lock, `.mutex` or passport write — and reports findings only. Applying the move exists as #46 (`lib/views/cold/move-apply.js`,
`move apply` / `move apply --resume` / `move rollback` — see move-apply.md); the rollback
as a standalone feature (#47) remains future — a completed move is never rolled back by
#46. There is no model call, no daemon, no wake, and it
never follows a symbolic link (a symlink/junction in any ancestor of a read is an
`unsafe_path` error, not a traversal — every ancestor between `.agents` and the leaf is
lstat'ed first, and the tree root chain is proven safe before anything else is read). An
unexpected filesystem failure never reports partial evidence: it stops the command with a
generic refusal naming at most the `.agents`-relative path. Findings carry only addresses,
operation IDs, run IDs, session names/backends, portable UUID identities and
`.agents`-relative paths; charter/notes content, brief text and dialog are never read or
output.

## Contract

- OWNER-ONLY: an agent caller (identified by `AGENT_TREE_CALLER` or its working directory —
  `foundation/state/caller.js` resolveCaller) is refused with exit 1 BEFORE any tree read;
  `reachOf` deliberately does not classify `move preview` as a node read. Only the owner
  (no caller agent) may run it.
- Usage refusals: no operand, more than two operands, or a non-safe address → exit 1. The
  usage line always states that the operand is the new parent and the command never changes
  anything.
- Read failure discipline mirrors diagnose: an unreadable passport, subtree, cell directory,
  run directory or handoff service directory stops the run rather than reporting partial
  evidence.
- No-op moves are not defects: moving under the current parent (`target` already is the
  source's parent) or a root already at the root produces the report with NO
  `address_collision` and NO child-limit finding — collision and limit checks are skipped
  entirely when the computed new root equals the source address.

## Moves semantics

The inventory is a lstat-only walk of `_meta/<src>` (`walkMetaSafe` in
`move-preview-scan.js`): junction/symlink entries inside the subtree are reported as
`unsafe_path` and never descended into or read, so walkMeta's silent skipping of links can
never shrink the inventory. Each row is
`{ id, old, new }` where `id` is the node's REAL portable UUID — read from the cell's
`node.json` or `agent.ktav` (via `PROFILE_ID_PATTERN`; a format-7 tree's tracked `agent.ktav` and the legacy `node.json` are both readable, and having both for one address is a `node_id_conflict`), falling back to the passport's `node_id`/`id` — the
passport fallback must itself pass `PROFILE_ID_PATTERN`; it is never an address and never
invented. The new address is built by re-stitching the prefix:
the source itself maps to `newRoot = target ?? nameOf(src)` (a root move keeps the leaf
name), every descendant `src/rest` maps to `<newRoot>/rest`. Rows in inventory order; the
array is data for #46, not a performed change. Identity problems are findings:
`node_identity_missing` (no usable UUID from either source, an unreadable node.json, or a
passport id outside the UUID pattern with no valid node.json id) and `node_id_conflict`
(passport vs portable profile (`node.json` or `agent.ktav`) disagree, a non-UUID passport id beside a VALID profile id, or two
nodes share one UUID). A row with
no UUID keeps `{ old, new }` without `id` (the projection drops it).

## Findings

Each finding is `{ code, severity, address?|sender?|recipient?|ref?|direction?|run_id?|
operation_id?|call?|session?|backend?|count?|path?, detail, causes? }`, sorted by a fixed code order
then address/path. `error` = a blocker (#46 would refuse; exit 4), `warn` = rewrite
carefully, `info` = observation only. Every finding names the address or operation it
concerns where one applies; a text line prints the code, severity and the applicable
identifiers in the fixed order `address`, `sender`, `recipient`, `operation_id`, `ref`, `path`, `run_id`
(e.g. ``external_parent_ref (warn) [address=a/x ref=b/c]: ...``).

Link format is the REAL birth/handoff format (`birth/impl.js`, `area/handoff.js`): a
passport's `parent` is a FULL address, and `children[]` holds SHORT names that expand as
`<passport address>/<name>`. Consequences the scan encodes: an outside passport can only
reach a moved node through `children[]` when the expansion IS a moved node (its direct
parent's list naming the moved leaf), and a moved passport's `children[]` entries always
expand inside the subtree — an expansion that is not an inventory node is a stale entry.

| Code | Severity | Meaning |
| --- | --- | --- |
| `source_missing` | error | The source address has no passport; the subtree to move is unknown. |
| `target_missing` | error | The new parent address has no passport. |
| `target_inside_subtree` | error | The new parent is the source itself or inside its subtree (a cycle). |
| `address_collision` | error | A passport (`_meta/<addr>`) OR a cell (`<addr>`) already exists at a computed target address. Both hierarchies are checked for every new address. |
| `child_limit_exceeded` | error | The new parent already holds enough children that adding `src` exceeds its resolved `fanout_max` (birth's own count and `resolveLimit`, BOTH through the safe readers: `safeCountLiveOrReservedChildren` lstats `_meta/<target>`, every child entry, each `passport.json` and each `.reserving` marker before any read, and calls birth's own `reservationLooksLive` only on a proven plain marker; `safeResolveLimit` proves every passport on the chain). An unsafe count path or chain is an `unsafe_path` blocker and the check is skipped — the count is never taken as "0 children", an unsafe limit never read as "no limit". Checked ONLY when a target exists — birth checks fanout only under a parent, so a root move is never stricter. Skipped for a no-op, and whenever the config itself could not be read safely. |
| `depth_limit_exceeded` | error | A new address would exceed the pinned `depth_max`, resolved from the FUTURE address with PIN GLUING resolved EXACTLY like birth (preflight.js takes the limit from the PARENT): a node's own pin governs only its DESCENDANTS — it never allows the node itself to be deeper. The pin chain for a moved node starts at its PARENT (`parent(move.old)`) and walks up to and including `src`; a pin found there travels with the subtree and its scope is re-stitched like every address (`src`-pin → `newRoot`, `src/rest`-pin → `newRoot/rest`); a pin AT a node keeps applying to its descendants in the new place. For `src` itself the chain starts outside the subtree, so only the FUTURE chain applies — `resolveLimit(target, ...)` over the new parent's real passport and external ancestors (a root move has no future ancestors: config default only); the same future chain applies to a descendant whose parent chain carries no pin (the subtree part is pinless by the failed walk). Every passport on every chain (pin chain and future chain) is read through the SAFE reader (`safePassport`: lstat of the `_meta` ancestor chain AND of the `passport.json` leaf at EVERY step; the future chain runs `safeResolveLimit`) — an unsafe or existing-but-unreadable chain passport is an `unsafe_path` blocker and that move's depth check is skipped, never downgraded to "no pin" or "no limit". Counted as `segCount(new) - segCount(scope)`. |
| `node_identity_missing` | error | A moved node has no usable portable UUID (neither source carries one, or the profile file — `node.json` or `agent.ktav` — is unreadable/invalid); the move row has no stable ID. |
| `node_id_conflict` | error | Passport `node_id` and the profile `id` disagree (profile may be `node.json` or `agent.ktav`; both present is itself a conflict), or two moved nodes share one UUID. |
| `unsafe_path` | error | A symlink/junction or wrong-type entry in any ancestor of a read (both hierarchies — every cell path is lstat'ed BEFORE `node.json` is touched, and every `passport.json` LEAF is lstat'ed before `readMeta` reads it, so a symlinked passport is never read through), so a symlinked passport is never read through), `_meta` or the settings leaves `_meta/config.json`, `_meta/local.ktav` and `config.ktav` (each lstat'ed BEFORE `readConfig` touches the settings layer — a symlinked/non-regular leaf is a blocker naming that `.agents`-relative path and the config-dependent limit checks are skipped; ALL settings absent is the valid no-config path with readConfig's defaults; a corrupt or fence-mismatched settings tree stops the preview with exit 1 instead of falling back to defaults), a passport anywhere on a limit chain (pin chain or future `resolveLimit` chain — `safePassport`/`safeResolveLimit` prove ancestors and leaf at every step; the check is skipped, never read as "no limit"), a child entry, `passport.json` or `.reserving` marker under `_meta/<target>` (the fanout count is not taken — never collapsed to "0 children"), on a computed target path (a proven-unsafe target chain skips that move's collision probe entirely), the `_meta/<addr>/locks` chain AND every `*.json`/`*.reclaim`/`*.orphan-suspected` file inside it (lstat'ed before `lockEntriesReadOnly` runs — an unsafe chain or file skips the lock scan for that node), the `_meta/runs/` directory and every run descriptor (lstat'ed before `readRunDescriptor`), a link entry found INSIDE the moved subtree by the lstat-only sweeps (`walkMetaSafe`, `scanCellLinks`), private handoff state that is unsafe/unreadable/changed while read, an owner-map/handoff-copy path or file that is unsafe or an existing-but-unreadable file. A present-but-unreadable passport (or one that parses to a non-object) blocks the same way; raw fs errors never escape a read. Deduplicated: the same offending `.agents`-relative path is reported as ONE finding even when several passes hit it — the first finding for the path is kept, later hits merge any fields the first lacked (address/sender/recipient/ref/run_id/...) into it and append each DISTINCT cause to the finding's `causes` array (`detail` stays the first observed cause; identical repeats collapse), so different causes for one path are never lost. Absence (a clean clone with no private manifests, no maps, no copy directories) is NEVER a finding. Names the offending `.agents`-relative ancestor; nothing below it is read or traversed, and when a moved node's cell path is unsafe its identity is not read and no `id` is emitted for it. |
| `open_handoff_operation` | error | A private handoff manifest with a non-terminal computed status involves the moved subtree (`status` in `detail`; sender/recipient named). A clean clone with no manifests reports nothing here. |
| `completed_handoff_link` | info | A TERMINAL (complete/rejected) handoff operation links the moved subtree — reported even in a clean clone, with `sender`, `recipient`, `operation_id` and `direction` (`outgoing` when the sender is in the subtree, otherwise `incoming`). Informational: #46 must re-stitch the recorded addresses. |
| `handoff_map_link` | info | A portable owner map under `<node>/notes/area-handoffs/*.md` (marker `<!-- area-handoff:<id>:<plan_sha256> -->`, one `Specialist: [...](...)` link — diagnose.js semantics) touches the moved subtree: maps of moved nodes are `outgoing`, outside maps whose link points into the subtree are `incoming`. The link is `agent:<address>` (`ref` = the address) or a relative copy link into `<recipient>/notes/.handoff/<id>/` (`ref` = the recipient; the copy is affected evidence, said in `detail`); a copy-shaped link whose marker id does NOT match the copy directory's UUID is not a published map shape — not evidence, no finding. Additionally, every portable copy directory `<moved-cell>/notes/.handoff/<id>/` is reported on its own (address + operation_id, suppressed when a map finding already covers the same id for that cell) even when NO map referencing it survives in the clone (that row carries address + operation_id only — the detail says honestly that no owner-map reference survives; no null address or ref is emitted). Reported independently of the private manifests — these maps and copies survive a clean clone; absence of maps (or of manifests) is not a finding. Read lstat-only: never through a symlink; a real unsafe path or an existing-but-unreadable map is `unsafe_path`. |
| `active_run` | error | A detached run descriptor (`_meta/runs/`) on a moved node is `running` or `lost`. |
| `active_lock` | error | A lock row on a moved node whose status is in the ACTIVE/SUSPECT set of `locks-display/core.js`: `live`, `unknown` (liveness undeterminable), `suspected-orphan` (session) and `git-suspected-orphan` (the cell marker — it carries `stale: true` but means an unconfirmed git process may still be mutating the cell). Stale residue (`reclaimable` locks, stranded reclaim guards) does not block. Read via the read-only `lockEntriesReadOnly` — no legacy `lock.json` is ever unlinked. |
| `pending_request` | error | A moved passport carries pending requests (`count`); settle them first. |
| `external_parent_ref` | warn | A parent link crosses the subtree boundary in either direction: an outside passport naming a moved node as parent, or a moved node (including the source itself) naming a parent outside. `address` = the passport, `ref` = the moved/outside node. |
| `external_child_ref` | warn | A `children[]` link crossing the boundary IN, in TWO flavors: a nonstandard FULL-address row naming a moved old address is a REWRITE obligation (`move apply` rewrites it, `cross_child`); the OLD PARENT's SHORT-name row (`ref` = its expansion `<old parent>/<moved leaf>`) is a REMOVAL obligation — apply removes exactly that stale entry (`old_parent_children`), rollback re-inserts it. A moved passport listing a short name whose expansion is NOT an inventory node is a stale `children[]` entry — also `external_child_ref`, out-only (`ref` = the expanded address); there are no external outgoing child links in the real format. |
| `external_contact_ref` | warn | A passport OUTSIDE the moved subtree holds a `contacts[].address` pointing INTO it (`address` = the outside passport, `ref` = the moved address). Incoming contacts are as mandatory as the outgoing ones: `move apply` re-stitches them (`cross_contact`), backed by the plan's `cross_before[].contacts` snapshot. |
| `contact_ref` | warn | A moved passport's `contacts[].address` points outside the moved subtree. |
| `cwd_bound_session` | warn/info | A moved passport has a session entry. Open sessions without a lock are `warn` (resume unsafe, see below); CLOSED/RETIRED sessions are `info` — mention only, nothing to resume. |
| `rollback_plan` | info | ALWAYS present — pushed before any scan step, so it survives even the early unsafe-path refusal of an operand. The move is applied by `move apply` and reversed, while UNCOMPLETED, by `move rollback` (both #46); this moves map (stable UUID: `old -> new`) is their plan, with no guarantees while any open operation above remains unresolved. |

## Cwd-bound sessions

Sessions are NOT all treated as resumable. A session with an active (not-stale) lock is
reported as `active_lock` (blocker) instead. An open session without a lock stays a
`cwd_bound_session` warning: native backend resume after the move is unsafe because the
backend session is bound to the cwd encoded at its start — the OLD path. The fixed note says
to recover only from the cell memory (charter.md, notes, tasks) at the new location and
never pass a resume path; each finding names the address it concerns. Closed/retired
sessions are info mentions only. No session ids or private paths are output.

## Output

Text: the moves map (`Moves (stable UUID: old -> new)`, one line
`<uuid>: <old> -> <new>`, `(no stable ID)` when a row has none) and the `Rollback plan`
section print ALWAYS — never hidden by an empty findings list. Then, when present: `Identity`
(`node_identity_missing`, `node_id_conflict`), `Dependencies and links`
(`external_parent_ref`, `external_child_ref`, `external_contact_ref`, `contact_ref`, `completed_handoff_link`,
`handoff_map_link`),
`Active calls and open operations` (`active_run`, `active_lock`, `open_handoff_operation`,
`pending_request`), `Sessions` (each line with its severity and detail), `Blockers`, then
the summary `move preview: N move(s), M finding(s): code=count, ...` and, when no blockers,
`Preview complete, K warning(s). The move has NOT been applied.`

Schema 1 (`--json`): `{ "schema": 1, "scope", "src", "target", "moves": [{ id, old, new }],
"findings": [...] }` — `scope` is `src` (the command is owner-only); `target` is `null` when
no new parent was given; `id` is the portable UUID.

Schema 2 (`--output-format json-v2`): the result projection (`projectMoveFinding` in
`result-projections.js`) re-applies a per-finding allowlist: known codes only, severities
`info|warn|error`, safe addresses (`address`, `sender`, `recipient`, `ref`, `parent`),
`direction` (`incoming`/`outgoing`), lock `call` names, validated UUID run/operation IDs,
safe session names, safe-name backends, positive `count`, and `.agents`-relative `path`
and `detail` strings (no drive literals, no `..`, ≤ 300 characters). Moves rows pass only
with a UUID-shaped `id` and safe `old`/`new` addresses. The machine outcome is `success`
with `move_preview_ok` (exit 0) or `move_preview_blockers_present` with exit 4 when blockers
exist (`work_started: false` — no backend was ever called; `safe_next_action`: `none` or
`resolve_blockers_no_automatic_move`). On blockers the error envelope's projected result is
`{ scope?, src, target?, moves?, findings }` — the scope (the validated src address, as on the success path), the target, the UUID-keyed moves map and the
rollback_plan finding are preserved, not lost — and `rollback_plan` is in the findings even
when the scan stopped at the first unsafe operand path.

## Rights and scoping

- Owner-only: an agent is refused before ANY tree read (exit 1).
- Handoff manifests whose sender AND recipient are outside the moved subtree are skipped
  before any phase marker is read; a manifest failing to read is an explicit `unsafe_path`,
  never silent absence.
- No writes anywhere: the lock scan uses `lockEntriesReadOnly`, and no function that could
  create a `.mutex`, journal or lock is called.

## Verification

Static-contract only; no command or test was run for this change. CI verification remains
the protected matrix (`npm run test:coverage`, `check:tests`, `check:embedded`,
`check:structure`, `check:artifacts`). The module lives in `lib/views/cold/move-preview.js`
with its read-only helpers in `lib/views/cold/move-preview-scan.js`, is registered in
`commands/dispatch.js` (verb-scoped `COMMAND_FLAGS.move = { preview: ['json'], apply: ['json', 'resume'], rollback: ['json'] }`), the schema-2 `SUBCOMMANDS.move`
table (`verbs: ['preview', 'apply', 'rollback']`, address operand 1) and is owner-only (the gate is inside
`cmdMovePreview`; `reachOf` returns null for `move`).
