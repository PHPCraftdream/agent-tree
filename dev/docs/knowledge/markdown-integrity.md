# Markdown integrity checks (#80)

This page documents the pure integrity-check layer for §7 of
[portable-memory.md](../design/portable-memory.md#p07), implemented in
[`skills/agent-new/assets/markdown/integrity.js`](../../../skills/agent-new/assets/markdown/integrity.js).
It is the independent pure part of the #65 integration: it is built on the
accepted #77 derived-index core
[`skills/agent-new/assets/markdown/derived-index.js`](../../../skills/agent-new/assets/markdown/derived-index.js)
and the #76 Markdown contract in [markdown.md](markdown.md) and
[markdown-index.md](markdown-index.md), without changing either module's API,
schemas or behaviors.

## Scope exclusions

Out of scope and owned by integration #65: filesystem I/O, disk or profile-tree
traversal, symlink or `lstat` checks, repair or plan generation, CLI commands,
local snapshot storage (the #78 store) and settings (the #75 module). The layer
receives document paths and contents in memory only. No document content is read
or returned beyond the supplied content already hashed by the core, and no
document content ever appears in findings or error messages.

The #87 CLI/doctor integration of this layer (owner-only `integrity check`
and `doctor`) is documented in
[portable-memory-integrity.md](portable-memory-integrity.md).

## API contract

```text
checkMarkdownIntegrity(documents, options = {}) -> { ok, findings }
```

- `documents` is passed unchanged to `buildMarkdownIndex` from the #77 core;
  core validation and `MarkdownIndexError` codes (`invalid_documents`,
  `invalid_path`, `duplicate_path`) propagate unchanged and are not
  reimplemented.
- `options` defaults to `{}`; `null` is treated as `{}`. A non-null value that
  is not a plain object (or is an array) throws
  `MarkdownIntegrityError('invalid_options', 'options must be an object')`.
- `options.owners` and `options.sources` are optional arrays of non-empty
  strings; otherwise `invalid_options` with a message naming the option.
  `undefined` or `null` mean "facts unavailable": the corresponding check is
  skipped, because absence of information is not an error. Any supplied array —
  including the empty array `[]` — is the caller's complete, authoritative known
  set. Deleting the last known owner or source (setting `[]`) must therefore
  expose `unknown_owner`/`missing_source` findings rather than silently
  suppressing them.
- `options.snapshot` is an optional raw snapshot in the derived-index shape.
  `undefined` or `null` disables comparison; any supplied non-null value is
  compared and never trusted.
- `ok` is `true` if and only if no finding has severity `'error'`; warnings do
  not make the result fail.

## Findings

| Code | Severity | Shape | Producer |
| --- | --- | --- | --- |
| `duplicate_id`, `invalid_document`, `stale_link`, `ambiguous_link`, `stale_superseded_by`, `ambiguous_superseded_by` | `error` | core shapes plus `severity` | copied unchanged from the rebuilt core findings (spread copy preserves core fields such as `reason`) |
| `path_case_conflict` | `error` | `{ code, severity, paths }` | rebuilt document paths (all statuses) that collide after locale-independent lowercasing; `paths` sorted |
| `unknown_owner` | `error` | `{ code, severity, path, owner }` | metadata record whose owner is outside the supplied known owners; an empty known owners array reports every metadata owner |
| `missing_source` | `warn` | `{ code, severity, path, source }` | unique declared source outside the supplied known sources; an empty known sources array reports every declared source |
| `index_mismatch` | `error` | `{ code, severity }` | supplied snapshot does not match the rebuilt snapshot |

Core findings are structural errors of the document set itself.
`unknown_owner` and `index_mismatch` are also structural errors.
`missing_source` is a possible-staleness warning about a cited source that the
caller's known set does not contain; a warning-only result still returns
`ok: true`. Legacy and invalid records never receive owner or source findings.
Duplicate source values within one document are deduplicated before the check.
`findings` is sorted deterministically by code, path, target, id, owner, source,
reason and joined `paths` for grouped findings.

## Determinism and purity

The layer performs no I/O, uses no clock, no randomness and no network, and
imports only `node:util` and the derived-index core. Inputs are never mutated.
Repeated calls, reordered input documents and reordered known owner or source
lists produce identical `JSON.stringify` output. The rebuilt snapshot is
computed once per call and is the sole source of findings; the supplied
snapshot never contributes findings.

## Snapshot comparison contract

- The snapshot must be a non-array object; anything else is `index_mismatch`.
- Only contract fields are projected: `version`, `documents`, `ids`, `owners`,
  `sources`, `backlinks`, `findings` at the top level and `path`, `status`,
  `ambiguous`, `id`, `key`, `owner`, `kind`, `links`, `sources`,
  `superseded_by`, `verified`, `contentHash` per record. Unrecognized extra
  fields — including integration size/mtime/mtimeMs hints — are ignored.
- Snapshot document records are normalized by sorting the projected records by
  their string path, so harmless record order differences do not trigger a
  mismatch. Non-object or array records are retained as-is; a record with a
  non-string path keeps that projected path value and sorts under an empty
  path, so it mismatches.
- Each projected field is compared semantically with `isDeepStrictEqual` against
  the rebuilt snapshot, so changed relation maps, record metadata, hashes,
  findings or version are mismatches.
- The rebuilt snapshot uses current document bytes, so changed content is
  detected through `contentHash` even when the snapshot and the current inputs
  carry identical explicit size/mtime hints and identical byte lengths. Size
  and mtime are never proof of freshness.
- A snapshot that carries its own fabricated findings never contributes them:
  the snapshot contributes exactly one `index_mismatch` finding and no
  snapshot-derived findings; findings derived from the rebuilt documents
  remain in the result.

## Tests and CI verification

The regression suite is
[integrity.test.js](../../test/unit/core/process/markdown/integrity.test.js).
It covers, among other cases, the one-owner/one-source-to-zero transition where
setting `owners: []` or `sources: []` reports every metadata owner or declared
source instead of silencing the check, and a real
`JSON.parse(JSON.stringify(snapshot))` round trip whose records carry non-null
`verified` objects.
The tests live in the new `dev/test/unit/core/process/markdown/` area because
`dev/test`, `dev/test/unit`, `dev/test/unit/core` and the occupied
`dev/test/unit/core/coordination/ktav` directory are at their structure entry
limits or intentionally avoided; the new area is placed under the free
core/process slot.

This change is static-only authoring: no local commands were run for #80.
Verification is CI-only on the protected matrix, which runs `npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure` and `npm run check:artifacts`. The module must keep
100% line and function coverage under `npm run test:coverage` and respect the
structure limits (`npm run check:structure`). See [tests.md](tests.md) for the
test runner and coverage gates.
