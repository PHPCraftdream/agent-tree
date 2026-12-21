# Portable memory collection and snapshot sync (#82)

This page documents the safe collection and sync/rebuild layer for §6 of
[portable-memory.md](../design/portable-memory.md#p06), implemented in
[`collect.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js),
[`sync.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/sync.js)
and the [`index.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js)
facade. It feeds the pure core of [markdown-index.md](markdown-index.md) and
publishes through the store of
[markdown-snapshot-store.md](markdown-snapshot-store.md); regression tests live
in [`collect.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/collect.test.js)
and [`sync.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/sync.test.js).

## Scope

The layer safely collects portable Markdown documents from specialist areas the
caller names explicitly, then syncs or rebuilds the local derived-index
snapshot. It does NOT parse profiles and does NOT discover areas itself:
full allowed-area discovery plus the owner-only `index sync` / `index
rebuild` CLI live in [portable-memory-index.md](portable-memory-index.md).
There are two distinct contracts:

- `collectMarkdownDocuments` is a SELECTIVE read: it returns documents for the
  explicitly named areas only, never writes a snapshot and never claims
  completeness.
- `syncMarkdownMemory` / `rebuildMarkdownMemory` publish a COMPLETE,
  explicitly confirmed area list into the snapshot.

## Allowed layout

Inside each explicitly listed area cell `<agentsRoot>/<address>/` exactly this
is indexed, and nothing else:

- regular files `charter.md` and `checkpoint.md` at the cell root;
- regular `.md` files recursively under the real directories `notes/`,
  `decisions/` and `tasks/` (including `tasks/done/`); only names ending
  exactly in `.md` are documents, other regular files there are ignored.

`decisions/` is collected only when it is NOT another specialist cell: the
parent walk skips any directory carrying a `charter.md` cell marker (for
example a child agent legitimately named `decisions`, whose
`coord/decisions/charter.md` would otherwise be misread as a parent note).
Such a cell is indexed only when its address (`coord/decisions` or deeper,
e.g. `coord/decisions/team`) is explicitly listed in `areas`, and then with
the normal cell layout. Direct entries in `notes/` and `tasks/` are not cell-checked: engine
`CHILD_RESERVED_PATHS` reserves those names for children, so a `charter.md`
directly inside them is just a note file and is indexed (nested directories
below them still apply the ordinary charter cell-marker check during
recursion).

A directory anywhere in the decisions tree that carries a portable profile
marker (`node.json` or `agent.ktav`, case-insensitive) without `charter.md` is
ambiguous — it could be another specialist's cell missing its charter — and
is refused with `conflict` instead of being collected as the parent's ordinary
notes.

During the recursive walk, private/service entries — `_meta`, `prompts`,
`prompt-journal`, `.git`, `.gitignore`, `node.json`, `agent.ktav`,
`preamble.md` — are skipped silently (never probed, read or indexed, not an
error).

The document index path is `[pathPrefix, address, ...relativeSegments]`
joined with `/`. `pathPrefix` defaults to `.agents` and can be overridden via
`options.pathPrefix` (a portable relative POSIX path). Never indexed:
service and private data (`_meta`, `node.json`, `agent.ktav`, `preamble.md`), prompts
(`prompts/`, `prompt-journal/`), non-`.md` files, and any sibling/child cell
not explicitly listed in `areas`. Child cells are never walked implicitly.

Explicit addresses follow the engine's `CHILD_RESERVED_PATHS` plus `_meta`
for nested segments (case-insensitive), so legitimate child names such as
`coord/decisions`, `coord/checkpoints`, `coord/checkpoint.md` and
`coord/config.json` are accepted. First segments must not collide with the
engine root service names plus `.git` and `_meta`; `_meta` is rejected
anywhere.

## Fail-closed contract

`collectMarkdownDocuments(agentsRoot, areas, options)` validates everything up
front in pure code (root, options, `pathPrefix`, every address segment via the
shared `unsafeSegmentReason` plus the reserved-name rules, case-insensitive
duplicates) and only then walks the exact addresses. Ancestors are lstat'd in
order and their directory identities are re-verified (through the snapshot-fs
no-follow primitives) around every read; files are always read in full through
opened descriptors — size/mtime are never trusted — and contents must be valid
UTF-8. The result is a deterministic `{ path, content }` array sorted by path.
Any unsafe or incomplete ingredient aborts the whole scan BEFORE the result is
used or published, so previous snapshot records are never silently dropped.
Private and cell-marker skips are not errors; unreadable listing/lstat/read,
symlinks or special files at ordinary entries, and vanished listed entries or
directories still abort the entire scan.

Errors are `PortableMemoryError` instances with codes: `invalid_root`,
`invalid_scope`, `invalid_path`, `unsafe_path` (symlink or special file where a
real directory/file is required), `incomplete_scan` (missing area/ancestor,
vanished entry, unreadable listing), `invalid_content` (non-UTF-8 bytes), `conflict` (ambiguous profile markers at
one area or a decisions-tree profile without `charter.md`) and
`incomplete_scope` (sync/rebuild called without `options.completeAreas ===
true`). Store-side failures surface as the store's own `MarkdownSnapshotError`
codes (`stale_write`, `snapshot_locked`, `publication_failed`, `unsafe_path`,
...).

## Sync and rebuild

Both publishers first prepare the collection purely (validation errors
`invalid_root`/`invalid_scope`/`invalid_path` surface first), then require
`options.completeAreas === true` — otherwise `PortableMemoryError('incomplete_scope')`
is thrown before the snapshot is read or anything is touched. A confirmed
empty list (`areas: []`, `completeAreas: true`) is legitimate: it clears the
snapshot (deleting the last node) rather than being refused.

An optional `options.expectedRevision` lets the caller bind a revision read
earlier — for example BEFORE area discovery, as the `index` CLI does. It must
be `null` (missing snapshot) or a lowercase 64-hex sha256 string; anything
else throws `MarkdownSnapshotError('invalid_request')` before the snapshot is
read. The snapshot is then read and an unsafe stored snapshot path refused.
When `expectedRevision` was supplied and the current stored revision differs,
the call throws `MarkdownSnapshotError('stale_write')` before collection
begins. Publication CAS uses that bound revision (or, without the option, the
revision read before collection): when the caller binds the revision before
discovery, a concurrent writer that publishes between that discovery and this
call is refused `stale_write`, and a concurrent writer that publishes during
the scan makes publication fail with `stale_write` instead of overwriting
newer state with an older area list or older collected content. Collection
failures still abort before any publish.

`syncMarkdownMemory` diffs against the previous index (missing, corrupt or
incompatible snapshots use the empty index, yielding all additions without
blocking) and publishes with compare-and-swap over the revision bound earlier.
It returns `{ status, changes, revision, snapshotRevision,
previous: { status, reason } }`.

`rebuildMarkdownMemory` publishes a fresh `buildMarkdownIndex(documents)` with
CAS over the same earlier revision; it works after snapshot loss, corruption
or an incompatible store/index version, and over an existing ok snapshot. It
returns `{ status, revision, snapshotRevision, previous }`, never updates
`verified` and never writes the documents themselves.

## Integrator workflow (#64)

1. Bind the stored snapshot revision BEFORE discovering areas:
   `readMarkdownSnapshot(root).revision` (refuse `status === 'unsafe'`), then
   discover with `discoverAllowedAreas` — see
   [portable-memory-index.md](portable-memory-index.md) — and pass the
   complete confirmed address list with
   `{ completeAreas: true, expectedRevision }` to
   `syncMarkdownMemory`/`rebuildMarkdownMemory`. The `index sync|rebuild`
   command does exactly this binding. Use plain `collectMarkdownDocuments` for
   selective views (inspection, partial reads) — never for publication.
2. Catch `PortableMemoryError` and treat its `code` as the failure class.
3. On `stale_write`: retry from the start — re-prepare, bind the fresh
   snapshot revision before a new discovery/collection, collect, and publish
   with that revision. Never force.
4. Never publish over an unsafe snapshot path; surface it to the operator.

Tests run in CI only; no local commands were run for this change. CI gates:
`npm test`, `npm run test:coverage`, `npm run check:tests`,
`npm run check:embedded`, `npm run check:structure`, `npm run check:artifacts`.
