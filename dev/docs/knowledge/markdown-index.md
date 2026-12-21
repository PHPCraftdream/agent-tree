# Derived Markdown index core (#77)

This page documents the pure derived-index core for §6 of
[portable-memory.md](../design/portable-memory.md#p06), implemented in
[`skills/agent-new/assets/markdown/derived-index.js`](../../../skills/agent-new/assets/markdown/derived-index.js).
It consumes the Markdown document contract in [markdown.md](markdown.md) through
`parseMarkdownDocument` from
[`skills/agent-new/assets/markdown/index.js`](../../../skills/agent-new/assets/markdown/index.js)
and does not change that module's API or field schemas (including #76's strict
`sources` schema). The local snapshot store, CLI commands,
profile-tree traversal, locking and atomic switching belong to integration #64
and are not part of this file.

## Exports and purity

`derived-index.js` exports `MARKDOWN_INDEX_VERSION` (`1`), `MarkdownIndexError`,
`buildMarkdownIndex(documents)` and `syncMarkdownIndex(previousIndex, documents)`.
It is a pure in-memory layer: no filesystem access, no tree traversal, no clock,
no randomness, no document mutation, no network and no new dependencies. It uses
only `node:crypto` for SHA-256 and the existing Markdown parser.

`documents` is an array of `{ path, content }` entries. `path` must be a portable
repository-relative POSIX path: non-empty, forward-slash separated, Unicode
letters and internal spaces are allowed (for example `notes/Моя заметка.md`), and
the same #76 metadata contract accepts Unicode owner labels such as
`координация`. Safe restrictions still refuse absolute paths, backslashes,
colons/drive prefixes, leading/trailing slashes, empty or `.`/`..` segments,
segments ending in `.` or space, control characters, encoded home paths,
reserved Windows device segments and duplicates. `content` must be a string.
The `sources` metadata field keeps its unchanged #76 strict ASCII portable path
schema, so a source containing Unicode or a space is still refused by the
metadata parser. The caller supplies only relative paths and contents; the core
never walks a profile tree.

`buildMarkdownIndex(documents)` returns a complete snapshot. The canonical empty
snapshot is `buildMarkdownIndex([])`. `syncMarkdownIndex(previousIndex, documents)`
returns `{ index, changes }` where `index` is byte-for-byte equivalent in
canonical JSON to `buildMarkdownIndex(documents)` for the same documents, and
`changes` describes how the current documents differ from `previousIndex`. The
previous snapshot is used only for change classification; it never leaves stale
records in `index`. `syncMarkdownIndex` is a full rebuild plus diff, not an
incremental parser or parse cache: it normalizes and parses every supplied
document, rebuilds the complete snapshot, and only then compares current records
with `previousIndex` to classify `changes`. The previous snapshot neither speeds
up parsing nor supplies records to `index`.

## Snapshot shape

```text
{
  version: 1,
  documents: [ record, ... ],        // sorted by path
  ids: { [stableId]: [path, ...] },  // metadata documents only; sorted
  owners: { [owner]: [path, ...] },  // metadata documents only; sorted
  sources: { [sourcePath]: [path, ...] }, // metadata documents; sorted
  backlinks: { [targetId]: [sourcePath, ...] }, // resolved unique targets; sorted
  findings: [ finding, ... ],        // deterministic order
}
```

Every document record has the same fields:

- `path`, `status` (`metadata`, `legacy` or `invalid`), `ambiguous`, `id`, `key`,
  `owner`, `kind`, `links`, `sources`, `superseded_by`, `verified`, `contentHash`.
- `contentHash` is the lowercase SHA-256 hex digest of the UTF-8 content.
- `status: metadata` copies `id`, `key`, `owner`, `kind`, `links`, `sources`,
  `superseded_by` and `verified` from the parsed block. `links` and `sources`
  keep their declared order; relations in `ids`, `owners`, `sources` and
  `backlinks` are sorted sets.
- `status: legacy` is a document without an exact `agent-tree-metadata` block.
  It has `id: null`, all metadata fields `null`/empty and is never assigned an ID
  or a verification mark as a side effect. `status: invalid` is a document whose
  metadata block failed parsing; the record has the same empty fields and an
  `invalid_document` finding with the parser error code as `reason`.
- `ambiguous: true` marks metadata documents whose stable `id` is declared by
  more than one path. Both records stay separate with their own fields and
  `contentHash`; they are never merged and `ids[id]` lists every path.
- `owners` maps each declared owner to all metadata document paths; `sources`
  maps each repository-relative source path to all document paths that cite it.
  Duplicate declarations in one document are deduplicated in these maps.
- `backlinks` maps a target stable ID to every source document path that links to
  it only when the target ID resolves to exactly one document. Links to a
  missing or ambiguous target are findings, not backlinks. `superseded_by` is
  checked for stale/ambiguous targets but does not populate `backlinks`.
- Relation maps (`ids`, `owners`, `sources`, `backlinks`) are plain objects
  populated with own enumerable data properties, so valid keys such as
  `__proto__` (for example a source path or owner label) serialize as own
  properties and survive JSON restoration without mutating the object prototype.

All arrays and object keys are sorted with code-unit comparison; records carry no
timestamps or random values, so repeated builds and reordered inputs produce
identical snapshots and identical `JSON.stringify` output.

## Findings

`findings` is sorted by `(code, path, target, id)` and uses these shapes:

- `{ code: 'duplicate_id', id, paths }` — the same stable ID is declared by
  multiple paths (`paths` sorted).
- `{ code: 'invalid_document', path, reason }` — the metadata parser refused the
  document (`invalid_metadata` or `unterminated_metadata`).
- `{ code: 'stale_link', path, target }` — a `links` entry has no current target.
- `{ code: 'ambiguous_link', path, target }` — a `links` entry targets an ID
  declared by multiple documents.
- `{ code: 'stale_superseded_by', path, target }` and
  `{ code: 'ambiguous_superseded_by', path, target }` — the same checks for
  `superseded_by`.

A stale link is cleared as soon as the target document returns; deleting the
source removes its findings. Invalid documents remain in the index as
`status: invalid` so one manually broken file does not prevent the rest of the
snapshot from being built; integrity checks can report the finding.

## Sync and change classification

`syncMarkdownIndex` always rebuilds the complete snapshot from all supplied
documents (re-parsing every one) and computes the difference against
`previousIndex`; it does not perform incremental parsing, partial updates or
cached-parse acceleration.

`syncMarkdownIndex(previousIndex, documents)` validates that the previous
snapshot has `version: 1` and a `documents` array whose records carry unique
portable relative paths, `contentHash` values matching 64 lowercase SHA-256 hex
digits, and nullable stable `id` values matching the `doc-<uuid>` pattern;
otherwise it throws `invalid_index`. Absolute or `..` paths, malformed IDs and
malformed hashes from a corrupted store are refused before any diff is produced,
so such values never appear in `from`, `path` or other change fields. Hash
values are format-checked, not recomputed, because previous contents are not
supplied. Other derived maps are not trusted or read for the diff, and the
returned `index` is rebuilt from current documents.

`changes` is sorted by `(path or renamed.to, kind, id)` and uses:

- `{ kind: 'added', path, id }` — a path absent before.
- `{ kind: 'changed', path, id, previousId }` — the same path has a different
  content hash; `previousId` records an ID edited in place.
- `{ kind: 'deleted', path, id }` — a path no longer present.
- `{ kind: 'renamed', from, to, id, contentChanged }` — a stable ID moved from a
  unique previous path that disappeared to a unique current path, optionally
  with edited content.
- `{ kind: 'copied', from, path, id }` — a new path reuses the stable ID of a
  unique previous path that still exists with the same ID.

Classification never guesses through ambiguity: if the old or new ID maps to
multiple paths, or an old path still exists with a different ID, the paths are
reported as `added`/`deleted` instead of `renamed`/`copied`. Legacy documents have
no stable ID, so moving a legacy path reports `deleted` plus `added`; after an
explicit metadata assignment, the same path reports `changed`. A second copy of
a document produces a `copied` change plus `duplicate_id` and `ambiguous_link`
findings as applicable. An unchanged repeat sync returns `changes: []`.

## Verification and scope limits

Sync never writes documents and never updates, invents or clears `verified`: a
changed document keeps the verification object exactly as declared in its
metadata, and legacy/invalid records keep `verified: null`. Only an explicit
service-field edit or integrity workflow outside this core can record a new
substantive verification. Source-file existence is not checked because the core
receives document contents only, not the referenced files.

Out of scope, owned by integration #64: CLI `index sync`/`index rebuild`, local
snapshot storage and atomic switching, locking and concurrent stale-write
protection, repository/profile-tree traversal, source file hashing, integrity
repair and navigation index generation. `previousIndex` may be the stored
`index` of the previous sync; concurrent swapping is the integrator's
responsibility.

## Errors

`MarkdownIndexError` carries `code` and a readable message:

- `invalid_documents` — `documents` is not an array, an entry is not an object,
  or `content` is not a string.
- `invalid_path` — path is not a string or violates the portable relative path
  rules above (Unicode letters and internal spaces are allowed; unsafe forms are
  refused).
- `duplicate_path` — the same document path appears twice in input.
- `invalid_index` — the previous snapshot shape or one of its document records
  (path, nullable stable ID or SHA-256 hash format) is not compatible with
  version 1.

## Tests and CI verification

The regression suite is
[markdown-index.test.js](../../test/unit/core/coordination/ktav/markdown-index.test.js).
It covers canonical build output and input-order determinism, Unicode and spaced
document paths with Cyrillic owners while #76 `sources` stays strict, `__proto__`
owner/source keys surviving JSON serialization and restoration, meta/legacy/
invalid records, owners/sources/backlinks, duplicate IDs and ambiguous
references, stale links appearing and clearing, manual body/metadata/ID edits
without confirming verification, renames with and without content edits, copies
and ambiguous movement, legacy path changes and explicit ID assignment, invalid
metadata recovery, sync/rebuild equality after drops, and input/index refusals
including corrupted previous paths, IDs and hashes.

The module must keep 100% line and function coverage under `npm run test:coverage`
(Node 22+ thresholds in `dev/scripts/tests.js`). Structure limits are respected:
new JavaScript files stay under 500 lines and directories stay within seven code
entries (`npm run check:structure`). Per #77, no local commands were run for this
change; verification is CI-only on the protected matrix, which runs `npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure` and `npm run check:artifacts`. See
[tests.md](tests.md) for the test runner and coverage gates.
