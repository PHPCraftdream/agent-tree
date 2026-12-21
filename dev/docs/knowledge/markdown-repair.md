# Derived Markdown index repair (#84)

This page documents the previewed, fail-closed repair layer for §7 of
[portable-memory.md](../design/portable-memory.md#p07), implemented in the new
[`repair.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/repair.js)
module. It is an independent part of the #64/#65 work and builds on the
already accepted [Markdown integrity checks](markdown-integrity.md) (#80),
the [Markdown snapshot store](markdown-snapshot-store.md) (#78), the
[derived index core](markdown-index.md) and the
[portable memory collection/sync layer](portable-memory-sync.md) (#82). It
does not change any of those modules and does not add profile discovery, a
CLI, `index sync`/`index rebuild` commands or `doctor` (owned by #65). The #87 CLI/doctor integration of this repair layer
(owner-only `integrity repair` preview/confirm) is documented in
[portable-memory-integrity.md](portable-memory-integrity.md).

## Scope and boundaries

- Only the derived snapshot at `<agentsRoot>/_meta/markdown-index.json` is
  ever rewritten, through the snapshot store's mutex and compare-and-swap
  publication. Author documents are read through the fail-closed collector
  and are never modified; document contents are never returned.
- The caller supplies the explicitly confirmed complete area list
  (`options.completeAreas === true`) plus optional known facts
  (`options.owners`, `options.sources`) and `options.pathPrefix`. There is no
  implicit discovery of profiles, areas, owners or sources.
- A preview writes nothing at all (no directory, lock or snapshot file). A
  repair publishes only a derived snapshot that matches the current collected
  documents; structural document defects are never auto-fixed and ambiguous
  IDs are never merged or otherwise resolved.
- Results and errors expose relative document paths, stable IDs, owner/source
  labels, finding codes and revisions only. They never include document
  bodies, private/service data (`_meta`, prompts, `node.json`), or absolute
  paths; the plan ID commits to the resolved root only through a digest.
- The neighboring `impact.js` (#83) and profile work (#81) are not imported,
  called or changed. Positive/negative review is unaffected by this module.
- Unsafe or incomplete traversal (missing area, vanished entry, symlink,
  special file, non-UTF-8 document) and an unsafe stored snapshot path abort
  before any publication. A corrupt, incompatible or mismatched snapshot is
  replaced only with CAS over the revision bound before collection.

## Integrator contract

Import directly from the new module (the existing `index.js` facade is left
unchanged):

```js
import {
  previewMarkdownRepair,
  applyMarkdownRepair,
} from './portable-memory/repair.js';
```

### `previewMarkdownRepair(agentsRoot, areas, options = {})`

Read-only. Validates root, options, prefix, areas and known facts with no
filesystem access, reads the current snapshot classification, collects the
documents, rebuilds the target index and runs the integrity checks.

Returns:

```text
{
  planId:   <64 lowercase hex>,
  status:   'repair' | 'none',
  snapshot: { status, reason },   // missing | ok | corrupt | incompatible
  changes:  [...],                // derived-index diff entries (relative paths/ids only)
  findings: [...],                // unresolved integrity findings (see below)
}
```

- `status: 'repair'` when the stored snapshot is `missing`, `corrupt`,
  `incompatible`, or `ok` but does not match the rebuilt index for the
  collected documents (including an index-only mismatch where document
  content is unchanged). `status: 'none'` when the stored snapshot already
  matches. A stored snapshot path classified as `unsafe` is refused with
  `unsafe_path` instead of being classified.
- `changes` are the derived-index change entries (`added`, `changed`,
  `renamed`, `copied`, `deleted`) with relative paths and IDs only; they
  never contain content. `changes` may be empty for an index-only mismatch.
- `findings` are the remaining integrity findings after the derived-index
  defect is accounted for: `index_mismatch` is excluded because repairing the
  derived snapshot is exactly what fixes it. Every other finding reported by
  `checkMarkdownIntegrity` — `duplicate_id`, `stale_link`,
  `ambiguous_link`, `stale_superseded_by`, `ambiguous_superseded_by`,
  `invalid_document`, `path_case_conflict`, `unknown_owner` (error) and
  `missing_source` (warn) — remains unresolved and is returned unchanged.
  A `repaired` or `unchanged` status never claims those are fixed.
- `planId` is the SHA-256 of a canonical payload binding: plan version;
  digest of the resolved agents root; the canonical scope (`pathPrefix` and
  sorted `areas`); normalized known facts (sorted unique `owners`/`sources`,
  with absent `null` distinct from authoritative `[]`); the base snapshot
  `{ status, reason, revision }`; the target snapshot revision; and the
  planned action (`publish` or `none`). Reordering or duplicating `areas`,
  `owners` or `sources` yields the same effective inputs and the same ID; any
  real change of scope, known facts, root, snapshot state or document set
  yields a different ID.

### `applyMarkdownRepair(agentsRoot, planId, areas, options = {})`

Recomputes the preview for the supplied inputs and applies only when the
recomputed `planId` equals the confirmed `planId`.

Returns:

```text
{
  status:           'repaired' | 'unchanged',
  revision:         <64 lowercase hex raw file bytes revision>,
  snapshotRevision: <64 lowercase hex canonical snapshot revision>,
  changes:          [...],        // applied derived-index changes, [] when unchanged
  findings:         [...],        // same unresolved findings as preview
}
```

- A malformed `planId` (not 64 lowercase hex characters) is refused with
  `invalid_plan` before any filesystem access.
- Any difference in scope (`areas`, `pathPrefix`), known facts
  (`owners`, `sources`), resolved root, document composition/contents or the
  base snapshot status/revision changes the recomputed ID and is refused as
  `stale_plan` without writing.
- `status: 'unchanged'` performs no write and returns the current revisions
  and `changes: []`; repeating it is safe. `status: 'repaired'` publishes the
  rebuilt target index with `expectedRevision` set to the base snapshot
  revision bound before collection and with the collected documents for
  store validation, so a concurrent newer snapshot fails with the store's
  `stale_write` and is never overwritten. Repeating a completed repair plan
  is `stale_plan` (the snapshot revision and plan ID changed), also without
  writing.
- `findings` are always the unresolved structural/warning findings, never
  reported as repaired.

### Options and error codes

- `options` must be a plain object when supplied. `options.completeAreas ===
  true` is required or `PortableMemoryError('incomplete_scope')` is thrown
  before reading or writing anything.
- `options.pathPrefix` defaults to `.agents` and must be a portable relative
  POSIX path.
- `options.owners` and `options.sources` are optional arrays of non-empty
  strings. `undefined`/`null` mean facts unavailable (that check is skipped);
  `[]` is authoritative and reports every declared owner/source. Other values
  throw `PortableMemoryError('invalid_options')` before filesystem access.
- Inherited collection/validation codes: `invalid_root`, `invalid_scope`,
  `invalid_path`, `incomplete_scan`, `unsafe_path`, `invalid_content`.
- Repair codes: `incomplete_scope`, `invalid_options`, `invalid_plan`,
  `stale_plan`.
- Snapshot store codes propagate unchanged: `stale_write`, `snapshot_locked`,
  `publication_failed`, `unsafe_path`. An unsafe stored snapshot path
  (directory/symlink/non-regular file at the snapshot path) is refused and
  any foreign occupant is preserved.

## Guarantees and limitations

- Author documents are never written; repeated repair and no-change applies
  are safe and write-free. Only derived snapshot data changes, atomically via
  the store's temp-file rename.
- Ambiguous or duplicate IDs stay ambiguous in the repaired snapshot and are
  reported in `findings`; structural errors remain for author action.
- Honest boundary: the mutex and CAS serialize cooperating store writers and
  refuse stale revisions, but as with the existing sync layer, non-cooperating
  mutation of documents during the collection window is narrowed rather than
  eliminated. There is no `fsync`. Unsafe stored snapshot paths require manual
  handling.

## Tests and CI verification

Regression tests live under
[`dev/test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/preview.test.js):
[`preview.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/preview.test.js)
covers read-only previews, missing/stale/corrupt/incompatible/index-mismatch
classification, unresolved findings, input validation, unsafe snapshot
refusal, plan-ID binding and privacy;
[`apply.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/apply.test.js)
covers confirmed publication without touching documents, explicit repairs,
unresolved findings with preserved ambiguous IDs, malformed/stale/changed
inputs, CAS refusal of a concurrent newer snapshot, unsafe traversal/snapshot
refusal, write-free repeats and privacy; shared helpers live in
[`fixtures.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/repair/fixtures.js).

Structure budget: `repair.js` is 161 lines; test files are 86, 249 and 307
lines; the production `portable-memory` directory has 4 code files, the
`portable-memory` test directory has 4 entries and the new `repair` test
directory has 3 code files, all within the 500-line and 7-entry limits.
`repair.js` must keep 100% line and function coverage under
`npm run test:coverage`. This change is static-only authoring: no local
commands or Node runs were executed by the implementing workers; CI checks
are run by the parent through `npm test`, `npm run test:coverage`,
`npm run check:tests`, `npm run check:embedded`, `npm run check:structure`
and `npm run check:artifacts`.
