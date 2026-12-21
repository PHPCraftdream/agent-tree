# Derived Markdown snapshot store (#78)

This page documents the per-tree local persisted store for the derived Markdown
index planned in §6 of [portable-memory.md](../design/portable-memory.md#p06)
(the historical plan in that section is in Russian; it is history, not the
contract). It is implemented in two files:

- Public API:
  [`skills/agent-new/assets/markdown/snapshot-store.js`](../../../skills/agent-new/assets/markdown/snapshot-store.js)
  — exports `MarkdownSnapshotError` (re-exported from `snapshot-fs.js`) plus
  the validation/read/publish API.
- Internal filesystem primitives:
  [`skills/agent-new/assets/markdown/snapshot-fs.js`](../../../skills/agent-new/assets/markdown/snapshot-fs.js)
  — no-follow descriptor reads, directory/temp identity tracking, private
  exclusive temp write and identity-checked cleanup.

It is an independent part of integration #64. The module builds on the pure
core documented in [markdown-index.md](markdown-index.md) and the document
contract in [markdown.md](markdown.md): it reuses `buildMarkdownIndex`,
`syncMarkdownIndex` and `MARKDOWN_INDEX_VERSION` from `derived-index.js`, the
shared `withMutexAt` lock primitive from
[`skills/agent-new/assets/lib/coordination/locks-core.js`](../../../skills/agent-new/assets/lib/coordination/locks-core.js),
and the shared `noFollowIdentityProven` identity decision helper from
[`skills/agent-new/assets/lib/events/capture.js`](../../../skills/agent-new/assets/lib/events/capture.js).
No identity, lock or core primitive is duplicated. Node builtins only; no new
dependencies. The source of truth remains the Markdown documents, never the
snapshot or index.

## Scope and boundaries

- NOT profile-tree traversal and NOT the CLI `index sync` / `index rebuild`
  commands; those are owned by #64.
- Read is lock-free and writes nothing: `readMarkdownSnapshot` never creates
  directories or takes a mutex.
- No document mutation or repair; a corrupt snapshot never blocks an explicit
  rebuild (the rebuild builds from documents, not from the snapshot).
- The snapshot lives at `<agentsRoot>/_meta/markdown-index.json`, so each
  checkout/worktree copy is independent; `_meta/` is already ignored by the
  repository's existing `.agents/_meta/` ignore rule. `agentsRoot` is the
  `.agents` root (the same value as `AGENTS_ROOT`).

## Exports and storage format

Constants: `MARKDOWN_SNAPSHOT_FORMAT` (`'agent-tree-markdown-index'`),
`MARKDOWN_SNAPSHOT_STORE_VERSION` (`1`), `MARKDOWN_SNAPSHOT_FILENAME`
(`'markdown-index.json'`), `MARKDOWN_SNAPSHOT_RELATIVE_PATH`
(`'_meta/markdown-index.json'`). Also exported:

- `MarkdownSnapshotError` — an `Error` with `code` and optional `cause`
  (re-export from `snapshot-fs.js`).
- `markdownSnapshotPath(agentsRoot)` — absolute snapshot path; throws
  `MarkdownSnapshotError('invalid_root')` for non-string, empty or NUL
  containing roots.
- `validateMarkdownSnapshot(snapshot)` — returns `null` or a problem string.
- `snapshotStoreDeps` — the shared mutable seam (the same object as
  `snapshotFsDeps` plus `withMutexAt`): `lstatSync`, `readFileSync`,
  `writeFileSync`, `renameSync`, `unlinkSync`, `mkdirSync`, `openSync`,
  `fstatSync`, `closeSync`, `identityProven` (the shared
  `noFollowIdentityProven`), `withMutexAt`. Every fs/identity call resolves
  through this object at call time, which is what the regression suite injects.

The stored file is one JSON envelope: exact keys `format`, `storeVersion`,
`indexVersion`, `revision`, `snapshot`; file bytes are compact
`JSON.stringify(envelope)` plus a trailing LF. `revision` is the lowercase
SHA-256 hex of `JSON.stringify(snapshot)` encoded UTF-8. `snapshot` is a full
derived-index v1 snapshot (see [markdown-index.md](markdown-index.md)).

### Metadata validation (shared §5 contract)

Metadata records (`status: 'metadata'`) are validated by delegating to the
shared §5 `validateMarkdownMetadata` from
[`skills/agent-new/assets/markdown/index.js`](../../../skills/agent-new/assets/markdown/index.js)
— not a partial custom copy. Invalid owner/`verified.by` addresses/labels,
key pattern, strict sources paths, self-referencing `superseded_by`,
`verified.at` (real calendar dates, including leap years), `verified.revision`
(`git-` plus 7–40 lowercase hex) and `verified.by`, `id`/`links` patterns all
follow [markdown.md](markdown.md) exactly. Structural checks stay in
`validateMarkdownSnapshot`: exact record keys, all-empty metadata fields for
`legacy`/`invalid` records, and the relation maps (`ids`/`owners`/`sources`/
`backlinks` — plain objects, pattern-valid keys, strictly ascending arrays of
known document paths), per-record map membership, per-source map membership,
and `findings` entries with exact shapes per code (`duplicate_id`,
`invalid_document`, `stale_link`, `ambiguous_link`, `stale_superseded_by`,
`ambiguous_superseded_by`) with membership and sorting checks. The snapshot
envelope and revision semantics are unchanged. Own keys named `__proto__` are
preserved (owner/source labels), not prototype pollution.

## Read contract: `readMarkdownSnapshot(agentsRoot)`

Files are NEVER read through the path with `readFileSync(path)`. The read
flow, implemented by `readRegularFileNoFollow` in `snapshot-fs.js`:

1. `lstat` checks: the agents root and `_meta` must be real directories (a
   symlink or other kind is `unsafe`), and the file must lstat as a regular
   file (a symlink or other kind is `unsafe`); absent path means `missing`.
2. The file is opened with `O_RDONLY | O_NOFOLLOW` where the platform offers
   `O_NOFOLLOW` (`'r'` otherwise); an `ELOOP` at open means the path became a
   symlink between lstat and open and is refused, never followed.
3. `fstat` on the opened fd must re-identify the earlier `lstat` via the
   shared `noFollowIdentityProven` BEFORE any bytes are read.
4. `verifyPath` rechecks the root and `_meta` directory identities.
5. The path is re-`lstat`'ed and must re-identify the opened fd with
   meaningful matching dev/ino (`identityProven(..., false)`, i.e. degenerate
   dev/ino is never accepted even on POSIX).
6. Only then is the fd read (`readFileSync(fd)` descriptor overload).

Returns `{ status, reason, revision, snapshot }`:

- `ok` — `reason: null`; `snapshot` is the decoded object; `revision` is the
  SHA-256 of the raw file bytes.
- `missing` — `reason: null`, `revision: null`, `snapshot: null`; returned
  when `agentsRoot`, `_meta`, or the snapshot file does not exist. No
  directory is created and no lock is taken.
- `unsafe` — `reason: 'unsafe_path'`, revision and snapshot `null`. Returned
  when the root or `_meta` is a symlink or not a directory, the file is a
  symlink or not regular, `fstat` shows a non-regular file, identity checks
  fail, the parent directories change, or the path is substituted before the
  bytes are read. Path inspection uses `lstat` only and never follows
  symlinks; the opened descriptor is identity-checked by `fstat` before bytes
  are read.
- `incompatible` — reasons `unsupported_store_version` or
  `unsupported_index_version`, detected before envelope shape checks;
  `revision` is the raw-bytes SHA-256.
- `corrupt` — reasons `unreadable`, `invalid_json`, `invalid_envelope`,
  `integrity_mismatch`, `invalid_snapshot`; `revision` is the raw-bytes
  SHA-256 whenever bytes were read. This raw revision is what lets an explicit
  rebuild CAS-replace a corrupt or incompatible regular file.

Honest boundary: on Windows (no `O_NOFOLLOW`) the lstat/open/fstat dev/ino
bracket is the boundary, and a degenerate dev/ino fails closed — the same
project convention as `events/capture.js`. These checks happen before bytes
are consumed, so there is no "post-read lstat race" mechanism; kernel-level or
external races cannot be fully eliminated.

Invalid `agentsRoot` (not a non-empty string, or contains NUL) throws
`MarkdownSnapshotError('invalid_root')`.

## Publish contract: `publishMarkdownSnapshot(agentsRoot, snapshot, options)`

`options` is `{ expectedRevision = null, documents }`. Validation happens
before any write, mkdir or lock (unchanged):

- `invalid_request` for a non-object `options`, a malformed `expectedRevision`
  (must be `null` or lowercase 64-hex), or a non-array `documents`.
- With `documents` passed, `snapshot` must canonically equal
  `buildMarkdownIndex(documents)` (compared as `JSON.stringify` strings) or
  `invalid_snapshot` is thrown; a core build failure keeps the core error as
  `cause`. Without `documents`, `validateMarkdownSnapshot` must return `null`
  or `invalid_snapshot` is thrown.

Then, under the shared mutex
`<agentsRoot>/_meta/locks/_markdown-index.mutex` via `withMutexAt`:

### Private exclusive temp write

`openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW (where available),
0o600)`; the exclusive open is the ownership boundary: either we created the
path (and only we know its identity) or the open fails and nothing was
created, so a foreign file is never clobbered. Bytes are written through the
fd (`writeFileSync(fd, bytes)` — never the path). A post-write `fstat` must
re-identify the opened file AND match the byte length. On any write/fstat
failure the fd is closed FIRST (Windows cannot unlink an open fd), then
`cleanupOwnedTemp` unlinks the temp ONLY when the current temp path still
proves the same identity (`identityProven(identity, current, false)`); if the
identity is unknown/non-file, the path was replaced by a foreign file, symlink
or directory, or the path is already deleted, cleanup skips — it never deletes
someone else's file. Probe/unlink errors are swallowed best-effort and never
mask the original failure.

### Identity and revision rechecks

- Root, `_meta` and `locks` directory `lstat` identities are captured from
  directory creation/verification (`ensurePublicationDirectory`; only `EEXIST`
  is tolerated) and rechecked before and after the temp write and before the
  rename via `assertSameDirectories` — which fails closed on a symlink,
  non-directory, dev/ino mismatch or degenerate identity.
- The initial target is inspected through the no-follow descriptor
  (`readRegularFileNoFollow`), yielding its raw-bytes revision and fd identity.
- After the temp is written, parent identities are rechecked and the target is
  re-inspected: a revision mismatch (the target was deleted, replaced with
  different content, or appeared over expected absence) throws `stale_write`;
  the same revision but a different file identity (another regular file was
  substituted) is `unsafe_path`; a symlink or non-directory parent or a
  non-regular target is `unsafe_path`.
- Immediately before `rename`, the temp path is re-verified via
  `assertTemporarySnapshot` (still a regular file, same identity, same size).

Honest boundary: Node has no atomic path compare-and-swap (no `renameat`-style
operation). These rechecks and the mutex narrow the window and serialize
cooperating store writers, but they cannot eliminate races with
non-cooperating external mutation; do not treat this as absolute protection.

### Statuses and results

- Optimistic CAS: the current raw-bytes revision (or `null` when absent) is
  compared with `expectedRevision`; a mismatch throws `stale_write` and the
  newer snapshot is untouched. An omitted `expectedRevision` means `null`,
  i.e. publish only over absence.
- `snapshot_locked` (mutex timeout, with the existing `MutexTimeoutError` as
  `cause`), `publication_failed` (fs failure, cause preserved),
  `invalid_root`.
- A foreign file or directory occupying `_meta`, `locks` or the snapshot path
  is refused as `unsafe_path` and never deleted.
- Replacing a corrupt or incompatible regular snapshot works explicitly when
  the caller passes the `revision` returned by `readMarkdownSnapshot` (the
  rebuild path). Unsafe path entries cannot be replaced and need manual
  handling.
- Missing parent directories (`agentsRoot` recursively, `_meta`, `locks`) are
  created; an existing `_meta` is tolerated via `EEXIST`.

Success returns `{ status: 'published', revision, snapshotRevision }` where
`revision` is the SHA-256 of the written file bytes and `snapshotRevision` is
the envelope revision (SHA-256 of `JSON.stringify(snapshot)`).

## Integrator workflow (for #64)

1. `const readResult = readMarkdownSnapshot(AGENTS_ROOT);`
2. Use `const previousIndex = readResult.status === 'ok' ? readResult.snapshot : null;`
   — `missing`, `corrupt` or `incompatible` does not block an explicit rebuild.
3. Collect the documents in #64, then compute
   `syncMarkdownIndex(previousIndex ?? buildMarkdownIndex([]), documents)` (or
   `buildMarkdownIndex(documents)` for a full rebuild).
4. `publishMarkdownSnapshot(AGENTS_ROOT, nextIndex, { expectedRevision: readResult.revision, documents });`
   — pass the read result's `revision` so stale writers are refused and a
   corrupt/incompatible/missing store is replaced.
5. On `stale_write`, re-read, re-sync and re-publish; do not force the write.
   Do not update `verified` here (that belongs to integrity/verification
   workflows, not to sync).
6. A failed publication plus a `sync` retry leaves documents untouched; only
   the snapshot file changes.

## Guarantees and limitations

- A failed publication never loses the previous good version; a corrupt or
  incompatible snapshot never blocks an explicit rebuild.
- Foreign data in `_meta` is never deleted; paths are per tree, so neighboring
  worktrees never mix state.
- Readers take no lock and see either the old or the new complete file, because
  publication uses `rename` over the target.
- No `fsync` — durability matches the existing atomic-write bar.
- The store never verifies that the stored snapshot still matches the current
  documents; that classification is `syncMarkdownIndex`'s job.
- No profile traversal, no CLI commands here. Locking plus the identity
  rechecks cover cooperating writers using this store; adversarial external
  races are narrowed, not eliminated (see the honest boundaries above).
- Windows, Ubuntu, Node 18.17+, Node builtins only.

## Tests and CI verification

The regression suite is split under
[`dev/test/unit/core/coordination/ktav/snapshot-store/`](../../test/unit/core/coordination/ktav/snapshot-store):

- [read.test.js](../../test/unit/core/coordination/ktav/snapshot-store/read.test.js)
  — descriptor-identity reads, `O_NOFOLLOW` flags, `ELOOP` at open, fstat
  identity, parent and path substitution, the corrupt/incompatible matrix,
  and no-write reads.
- [publish.test.js](../../test/unit/core/coordination/ktav/snapshot-store/publish.test.js)
  — publish validation, private temp flags and mode 0600, stale-write and
  rebuild, unsafe paths, recursive + `EEXIST` directory handling, mutex
  timeout.
- [atomic.test.js](../../test/unit/core/coordination/ktav/snapshot-store/atomic.test.js)
  — partial-write cleanup after fd close; a temp replaced or deleted is never
  unlinked; fstat failure/unknown identity skips cleanup; target deleted,
  different-bytes or same-bytes-new-identity during the temp write; target
  becomes a directory; `_meta` identity change.
- [validation.test.js](../../test/unit/core/coordination/ktav/snapshot-store/validation.test.js)
  — the full validation matrices, including §5 regressions (owner addresses,
  calendar dates, `git-` revisions, sources, self-supersede) and `__proto__`
  own keys.
- [fixtures.js](../../test/unit/core/coordination/ktav/snapshot-store/fixtures.js)
  — shared fixtures.

The split keeps every code file under 500 lines and directories within seven
entries: the `ktav` parent has six existing files plus the `snapshot-store`
folder (7 entries); the folder itself holds five code entries;
`skills/agent-new/assets/markdown` has six code files; `snapshot-store.js` is
332 lines, `snapshot-fs.js` is 237 lines, and each test file is under 500
lines. 100% line and function coverage of the two new module files is
required by the Node 22+ CI coverage thresholds. No local commands or tests
were run for #78; verification is CI-only on the protected matrix (`npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure`, `npm run check:artifacts`). See
[tests.md](tests.md) for the runner and gates. This page is not linked from
any existing doc or README (per #78 scope).
