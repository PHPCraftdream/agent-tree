# Portable memory integrity check, doctor and confirmed repair CLI (#87)

This page documents the §7 CLI integration of
[portable-memory.md](../design/portable-memory.md#p07): the owner-only
`integrity check` / `integrity repair` and `doctor` commands over the
pure core of [markdown-integrity.md](markdown-integrity.md) (#80) and the
repair layer of [markdown-repair.md](markdown-repair.md) (#84). It sits on
top of the collection/discovery layer of
[portable-memory-sync.md](portable-memory-sync.md) and the index CLI of
[portable-memory-index.md](portable-memory-index.md). Unit tests live in
[`command.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/integrity/command.test.js),
[`service.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/integrity/service.test.js),
[`projections.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/integrity/projections.test.js)
and
[`fixtures.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/integrity/fixtures.js);
end to end in
[`integrity-cli.test.js`](../../test/e2e/cli-v2/integrity-cli.test.js).
The installer's separate `subagent-tree doctor` is NOT changed by #87.

## Modules

- [`service.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/service.js) —
  integration core: `checkPortableMemoryIntegrity`,
  `summarizePortableMemoryDoctor`, `previewPortableMemoryRepair`,
  `applyPortableMemoryRepair`, and the `portableIntegrityDeps` seam — every
  external dependency (`checkMarkdownIntegrity`, `readMarkdownSnapshot`,
  `discoverAllowedAreas`, `collectMarkdownDocuments`,
  `prepareMarkdownCollection`, `previewMarkdownRepair`,
  `applyMarkdownRepair`) resolves through the seam AT CALL TIME so tests
  inject deterministic failures.
- [`projections.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/projections.js) —
  `projectIntegrityResult(kind, result)`: pure, import-free allowlist
  projections for check/doctor/repair-preview/repair-apply.
- [`command.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/command.js) —
  `cmdIntegrity` / `cmdDoctor`: text output, machine-outcome observation,
  refusal mapping. No model or backend call is ever made here.
- [`index.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/index.js) —
  public facade re-exporting service, projections and commands.
- [`args.js`](../../../skills/agent-new/assets/lib/foundation/state/args.js) —
  `COMMAND_FLAGS.integrity = { check: ['owners','sources'],
  repair: ['confirm','owners','sources'] }` and `COMMAND_FLAGS.doctor =
  ['owners','sources']` (global flags `--cwd/--agents-root/--output-format`
  always allowed; `--json` is NOT accepted).
- [`caller.js`](../../../skills/agent-new/assets/lib/foundation/state/caller.js) —
  `ownerOnlyName` returns `integrity` / `doctor`, so an agent caller is
  refused exit 1 by the dispatcher before any work.
- [`dispatch.js`](../../../skills/agent-new/assets/commands/dispatch.js) —
  `case 'integrity': deps.cmdIntegrity({ parsedArgs })` and
  `case 'doctor': deps.cmdDoctor({ parsedArgs })`.
- [`json-v2.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/json-v2.js) —
  `SUBCOMMANDS.integrity = { verbs: ['check','repair'], addressOperand: null }`
  (doctor is standalone).
- [`result-projections.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js) —
  folds both the command return and the stored machine outcome through
  `projectIntegrityResult`. This file is exactly at the 500-line limit, which
  is WHY the integrity projections live in the new
  `portable-memory-integrity/` folder instead: `portable-memory/` and
  `backend-call/` are both at the 7-entry directory limit, so no new file
  could be added there.

## Read-only guarantees

`integrity check`, `doctor` and `integrity repair` (preview) create no
directory, no lock and no snapshot and write nothing. `check` re-reads the
full bytes of every discovered document — size/mtime are never trusted
(a same-size, same-mtime content edit is detected and reported
`index_mismatch`).

A clean clone without `_meta` or passports works: discovery skips private
dirs (see [portable-memory-index.md](portable-memory-index.md)), profile
ambiguity refusals are inherited from the collector, and a missing snapshot
is treated as empty. Missing vs empty root are distinct: a missing agents
root refuses `incomplete_scan`, while an existing empty root legitimately
reports 0 areas / 0 documents. With a MISSING snapshot that empty root
reports `ok: false` with `index_mismatch` (the snapshot is treated as
empty); once the empty snapshot is published, the same root reports
`ok: true`.

Known-facts semantics (`--owners` / `--sources`, comma-separated):

- flag omitted or null — facts unavailable; the corresponding owner/source
  checks are skipped entirely;
- `[]` (CLI `--owners ""` / `--sources ""`) — authoritative empty list;
  every declared owner/source found in documents is reported;
- non-empty list — filter/check against it.

Invalid options (non-string/empty entries in the known-facts arrays) throw
`invalid_options` BEFORE discovery; invalid scope/root/path surface the
collector errors the same way. A boolean flag value (`--owners` with no
value) is refused `integrity_invalid_request` / `doctor_invalid_request`
with usage.

A stored snapshot with status `missing`, `corrupt` or `incompatible` is
treated as an EMPTY snapshot, so the pure core reports `index_mismatch`
instead of guessing. A stored snapshot at an unsafe path refuses
`unsafe_path` immediately, preserving foreign data.

## Integrity findings

All findings come from the pure core; severities as shipped:

| Code | Severity | Shape |
| --- | --- | --- |
| `duplicate_id` | error | `{ id, paths }` (paths > 1) |
| `path_case_conflict` | error | `{ paths }` (paths > 1) |
| `invalid_document` | error | `{ path, reason }` (`invalid_metadata` / `unterminated_metadata`) |
| `stale_link` | error | `{ path, target }` |
| `ambiguous_link` | error | `{ path, target }` |
| `stale_superseded_by` | error | `{ path, target }` |
| `ambiguous_superseded_by` | error | `{ path, target }` |
| `unknown_owner` | error | `{ path, owner }` |
| `missing_source` | **warn** | `{ path, source }` |
| `index_mismatch` | error | `{}` |

`missing_source` is warn-only: a tree with only warnings still reports
`ok: true` (exit 0). Any error finding makes `ok` false (exit 1).

## Repair safety

Preview and apply bind the stored snapshot revision (`bindRevision`)
BEFORE area discovery, re-check it after discovery
(`assertRevisionUnchanged`) and — for preview — again after the preview
itself returns. A concurrent publication at any of those points, including
during discovery, refuses `stale_write` and writes nothing.

Apply validates the plan id (`invalid_plan` for anything but 64-character
lowercase hex) BEFORE any filesystem access; the repair layer refuses a
stale plan (`stale_plan`) without writing. Only the derived snapshot is
rewritten, through the repair/snapshot-store CAS — author documents and
`verified` never change. Unresolved structural findings are never reported
repaired; ambiguous IDs are never merged; an unchanged apply writes nothing
(`status: 'unchanged'`).

The plan id binds the normalized scope/root/known-facts/base/target/action
of the preview, so `--owners`/`--sources` must be passed consistently
between preview and apply or the plan is stale.

## CLI text contract

`cmdIntegrity` (from `command.js`):

- `integrity check`:
  `Integrity check: ok|findings (N area(s), M document(s), E error(s), W warning(s))`,
  then `  snapshot: <status>[ (<reason>)]`, then one `  <finding>` line per finding.
- `integrity repair` (preview):
  `Integrity repair plan: repair|none (plan <plan-id>)`,
  `  snapshot: <status>[ (<reason>)]`, `  changes: N`,
  `  findings: E error(s), W warning(s)`, then one line per change and per finding.
- `integrity repair --confirm <plan-id>`:
  `Integrity repair: repaired|unchanged (N change(s), E error(s), W warning(s))`,
  `  revision: <sha256>`, `  snapshot revision: <sha256>`,
  then one line per finding.
- `doctor`:
  `Portable memory doctor: ok|issues (N area(s), M document(s))`,
  `  snapshot: <status>[ (<reason>)]`, `  errors: N`, `  warnings: W`,
  `  repair: needed|none`.

Finding formatting (`formatFinding`): `code (severity): path=<path>
target=<target>` for link codes, `... owner=<owner>` for `unknown_owner`,
`... source=<source>` for `missing_source`, `... reason=<reason>` for
`invalid_document`, `... id=<id> paths=<p1,p2>` for `duplicate_id`,
`... paths=<p1,p2>` for `path_case_conflict`, bare `code (severity)` for
`index_mismatch`. Change formatting (`formatChange`):
`added|deleted|changed <path>[ (<id>)]`, `renamed <from> -> <to>[ (content changed)]`,
`copied <from> -> <path>`.

Example session:

```text
$ integrity check
Integrity check: findings (2 area(s), 3 document(s), 1 error(s), 0 warning(s))
  snapshot: ok
  index_mismatch (error)
```

```text
$ integrity repair
Integrity repair plan: repair (plan 9f2c...c4)
  snapshot: missing
  changes: 2
  findings: 0 error(s), 0 warning(s)
  added notes/a.md (doc-0aa80b1e-....)
  added tasks/open.md (doc-3698d3f7-....)
```

Exit codes and refusals: check/doctor exit 0 when ok (warnings only), 1
when any error finding — findings are printed on stdout first, then the
process dies with an empty message and exit 1 (stderr stays empty). Repair
success exits 0. Domain refusals (`PortableMemoryError` /
`MarkdownSnapshotError`) die exit 1, except `snapshot_locked` exit 7, with
stderr `Integrity <action> refused (<code>): <message>` /
`Doctor refused (<code>): <message>`; every refusal first emits a
machine-outcome envelope. Usage strings:
`Usage: integrity check|repair [--confirm <plan-id>] [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]`
and
`Usage: doctor [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]`.
`--confirm` on `check` and any non-exact operand set refuse
`integrity_invalid_request` / `doctor_invalid_request` with usage.

## JSON v2 contract

Under `--output-format json-v2` the machine outcome is `success` with:

- `integrity check`: `reason_code: integrity_ok` (exit 0, `safe_next_action:
  none`) or `integrity_findings_present` (exit 1, `safe_next_action:
  review_findings_no_automatic_fix`); always `work_started: false`,
  `partial: false`, `paid_stage: not_started`, `ids: {}`.
- `doctor`: `doctor_ok` / `doctor_findings_present`, same fixed fields.
- `integrity repair` preview and apply return normally
  (`reason_code: command_succeeded`); the envelope carries the projected
  result.

Refusals are `pre_call_refusal` with `reason_code: integrity_<code>` /
`doctor_<code>`, `work_started: false`, `partial: false`,
`paid_stage: not_started`, `ids: {}`; `safe_next_action` is `correct_request`
for request/scope/root/path/options/plan errors (`invalid_request`,
`incomplete_scope`, `invalid_root`, `invalid_scope`, `invalid_path`,
`invalid_options`, `invalid_plan`), `retry_from_start` for `stale_write` / `stale_plan` /
`snapshot_locked`, else `inspect_state_no_retry`.

Projected result shapes (`projectIntegrityResult`; only validated fields
pass, malformed rows are dropped, arrays default to `[]`):

- check: `{ ok, snapshot?: { status, reason }, area_count?, document_count?,
  error_count?, warning_count?, findings: [...] }`
- doctor: `{ ok, status?: "ok"|"issues", snapshot?, counts?,
  repair_needed?: boolean }`
- repair preview: `{ action: "preview", status: "repair"|"none",
  plan_id?: <64-hex>, snapshot?, changes: [...], findings: [...] }`
- repair apply: `{ action: "apply", status: "repaired"|"unchanged",
  revision?, snapshot_revision?, changes: [...], findings: [...] }`

Findings/changes rows validate codes, severities, `doc-…` UUID ids, safe
relative paths, portable owner labels and source paths; a row that fails
validation is dropped, never echoed. Privacy: no document bodies, prompts,
profiles, private paths or absolute paths ever appear, and there are no
extra fields beyond the allowlist. No `--json` schema-1 exists for these
commands.

## Rights

`integrity` and `doctor` are owner-only via `ownerOnlyName` — an agent is
refused exit 1 before any work (asserted in unit and e2e tests). The
`--agents-root` flag is the test-only tree override. `--owners` and
`--sources` follow the absent-vs-empty semantics above.

## Tests

Unit tests cover service (clean clone, missing-vs-empty root, same-size/
same-mtime edit, defect matrix, known-facts absent vs empty, unsafe
snapshot path, doctor variants, preview writes nothing, apply convergence,
stale plan, malformed plan id, races during discovery/after preview,
secret/absolute-path leak checks), projections (allowlists, malformed-row
drops, machine-result folding) and command (exact text lines, envelopes,
refusal mapping, dispatch routing, agent refusal, owner gate).

End to end, [`integrity-cli.test.js`](../../test/e2e/cli-v2/integrity-cli.test.js)
runs real processes with an EMPTY `PATH` directory — proof no model or
backend can be reached — over hand-written cells without passports: full
check/preview/apply cycles, defect matrix, flags missing vs empty, unsafe
stored path and symlink refusals, stale plan, privacy assertions and agent
refusal. The unit tests require 100% line/function coverage of the new
files. Structure budget: the new production directory has 4 files;
`portable-memory/` and `backend-call/` stay unchanged at 7 entries;
`result-projections.js` sits at exactly 500 lines; the snapshot-store test
directory keeps 7 entries with the new `integrity/` subfolder.

## Verification

Static reading plus CI only — no tests or checks were run locally for #87.
CI gates: `npm test`, `npm run test:coverage`, `npm run check:tests`,
`npm run check:embedded`, `npm run check:structure`, `npm run check:artifacts`.
