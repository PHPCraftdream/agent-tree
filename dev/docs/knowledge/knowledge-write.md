# Knowledge write planning core (#86)

This page documents the pure knowledge-write planning core for §8 of
[portable-memory.md](../design/portable-memory.md#p08), implemented in
[`skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js)
with the re-export facade
[`index.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/index.js).
It builds only on the accepted contracts in [markdown.md](markdown.md) and
[markdown-index.md](markdown-index.md) and does not change either module's API.
It is the independent in-memory planning part of the knowledge-write feature;
wiring the plans into commands, snapshot storage and atomic switching belongs to
integration #66. The regression tests live in
`dev/test/unit/core/coordination/ktav/snapshot-store/knowledge-write/`
([fixtures.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/fixtures.js),
[save.test.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/save.test.js),
[save-errors.test.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/save-errors.test.js),
[link.test.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/link.test.js),
[archive.test.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/archive.test.js),
[decision.test.js](../../test/unit/core/coordination/ktav/snapshot-store/knowledge-write/decision.test.js)).
The #86 change is exactly the module,
the tests and this page.

## Scope and purity

The module is a pure in-memory planner: no filesystem I/O, no clock, no
randomness, no network, no model calls, no document mutation. It receives
current document contents and returns the exact next contents; the caller
applies them. Out of scope and owned elsewhere:

- Physical writes, atomic switching and locking — the integrator (#66);
  disk relocation of archived documents belongs to #9 and other work.
- CLI wiring (#85), profile/area discovery and path resolution/substitution.
- Permissions and authorization — permission checks belong to the caller.
- The navigation `index.md` and stored derived-index updates — the caller runs
  index sync/rebuild separately.
- Archive planning is only a metadata change on the source (`superseded_by`).
  It emits no move, rename, deletion or destination path.

## Trusted context and caller inputs

- `context = { owner }` is trusted caller context: `owner` must satisfy the
  existing portable metadata schema (`validateMarkdownMetadata`), otherwise
  `invalid_context`. It is not derived from any document.
- `documents` is the accepted derived-index input — an array of
  `{ path, content }` records — passed unchanged to `buildMarkdownIndex`.
- `request` is a plain object whose keys are checked against the exact allowed
  set for the operation; unknown keys are refused with `invalid_request`. An
  `owner` (or any other authority) supplied inside a request is therefore not
  an allowed key and cannot be injected.
- An author `body` must not start with an `agent-tree-metadata` block —
  including a malformed one — otherwise `metadata_in_body`. Document text never
  grants authority, ownership, path or verification.
- Defaults apply only to absent keys. Explicit `links: null` and `sources: null`
  are not replaced by the default `[]`; they are passed into the existing schema
  and refused with `MarkdownDocumentError` `invalid_metadata` — on create,
  legacy assignment, update and decision record alike.
- Existing documents keep their declared owner. New documents (save create,
  legacy assignment, decision record) take `owner` from `context.owner`.
- Permission checks belong to the caller; the planner never decides rights.

## Exports and result shape

```text
KNOWLEDGE_WRITE_PLAN_VERSION = 1
class KnowledgeWriteError extends Error   // (code, message, cause?)
planKnowledgeSave(documents, context, request)
planKnowledgeLink(documents, context, request)
planKnowledgeArchive(documents, context, request)
planDecisionRecord(documents, context, request)
```

Every planner returns `{ version, operation, changed, changes }` where
`operation` is `save|link|archive|decision`. Each change is
`{ path, action: 'create'|'update', id, content, expectedRevision,
contentHash }`. In a change, `expectedRevision` is the current content hash of
the document being updated (lowercase SHA-256 hex, copied from the derived
index) or `null` for a create; `contentHash` is the SHA-256 of the new content.
A no-op plan is `{ version, operation, changed: false, changes: [] }`.

## Operations

### save

`{ id, path?, expectedRevision?, key?, kind?, body?, links?, sources?,
superseded_by?, verified? }`.

- `id` is a stable explicit ID. Update resolves by unique ID; an optional
  `path` must equal the existing path — moving is refused with `path_conflict`.
- Only the service fields that actually differ are edited through
  `updateMarkdownMetadata`, preserving body, BOM, comments and line endings.
- An optional `body` replaces the author body byte-for-byte, keeping the
  metadata prefix intact. If the prefix ends with a closing fence without a
  final newline, the planner inserts the document EOL (`\r\n` for a CRLF
  document, otherwise `\n`) before the new body so the fence does not glue to
  the body; EOL, BOM and comments are preserved. Deleting the body
  (`body: ''`) yields a valid metadata-only document.
- Desired-state check comes first: if nothing would change, the result is an
  idempotent no-op even with a stale `expectedRevision`. Otherwise
  `expectedRevision` must equal the current content hash
  (`revision_conflict`).
- A new document requires a free path, `expectedRevision: null`, a valid body
  and key/kind; the metadata block is built via `createMarkdownDocument` with
  `owner` from `context.owner`.
- A legacy document at the target path is explicitly assigned the supplied
  stable ID through `assignMarkdownId` — only when `expectedRevision` matches
  the legacy content hash; the body is preserved when `body` is omitted. With a
  supplied `body`, the actual body is taken from the `assignMarkdownId` result
  through the accepted parser, so a BOM stays at the file start and replacing
  the body does not cut the closing fence; the next content round-trips through
  `parseMarkdownDocument`.
  A path occupied by a non-legacy document conflicts (`path_conflict`).

### link

`{ source, target, expectedRevision? }`; both are stable IDs resolving to unique
metadata documents. Missing IDs give `target_not_found`; a duplicate ID gives
`ambiguous_target`; `source === target` gives `self_link`. The target ID is
appended to the source `links` preserving order; if already present the result
is a no-op. Only the source document is updated; body, other fields and
`verified` are preserved. The 64-link schema limit is enforced by the existing
markdown contract, not re-implemented here.

### archive

`{ id, superseded_by, expectedRevision? }`; sets the source `superseded_by` to a
unique replacement ID. Missing or ambiguous source/replacement IDs are refused.
Self-reference is refused by the existing metadata validation
(`MarkdownDocumentError` `invalid_metadata`). If `superseded_by` already equals
the replacement the result is a no-op; changing an existing different value is
allowed with the correct revision. Before changing the value, the
`superseded_by` chain starting at the replacement is checked for cycles: a new
cycle (for example A→B→A, or a longer C→A→B→C) or an already reachable existing
cycle is refused with `KnowledgeWriteError` `supersession_cycle`. The
idempotent repeat with the same replacement returns a no-op before that check.
Body and `verified` are preserved. The plan performs no disk move.

### decision record

Create-only `{ id, path, key, body, links?, sources?, superseded_by?,
verified? }` with fixed `kind: 'decision'` and `owner` from context; explicit
stable ID and path. A retry with identical path and produced content is an
exact no-op (no duplicate); any divergence — different content or another
path — is `already_exists`, never an overwrite. A path occupied by another
document is `path_conflict`.

## Stability, conflicts and ambiguity

Stable IDs never change; update operations resolve by ID and refuse multiple
paths declaring the same ID with `ambiguous_target`; duplicate IDs are never
merged. Idempotency is deliberate: the desired-state comparison runs before the
revision check, so a repeated request whose outcome already holds is a no-op
even with a stale `expectedRevision`, and create/decision retries reuse the
same ID. Revision protection otherwise requires the caller's `expectedRevision`
to match the current content hash of the document being changed; an omitted or
`null` `expectedRevision` means no known current content version, so any
content-changing update/link/archive fails `revision_conflict`, while creates
require it to be `null` or omitted. This keeps the caller aware of intervening
writes before applying.

Verification follows the markdown contract: `verified` is written only when
explicitly supplied in the structured fields; new documents get
`verified: null` when omitted (currency unknown); service-only edits (link,
archive, metadata-only save) preserve existing verification; changing the
`sources` list or replacing the author body without explicit `verified` resets
previously non-null verification to `null` — the `sources` list is part of the
verification basis; an unchanged `sources` list (and other service fields
without a sources/body change) preserves it; explicit `verified: null` clears
it. Index sync does not confirm anything and neither does this planner.

## Errors

`KnowledgeWriteError` carries `name`, a stable `code`, a readable message and
`cause` where wrapping occurs:

| Code | Meaning |
| --- | --- |
| `invalid_context` | context is not a plain object or `owner` fails the metadata schema |
| `invalid_request` | request is not a plain object, has an unknown key, a bad ID, bad `expectedRevision`, missing `path`/`body`, or a non-string body |
| `metadata_in_body` | author body starts with an `agent-tree-metadata` block (valid, malformed or unterminated) |
| `target_not_found` | a referenced document ID does not exist in the current documents |
| `ambiguous_target` | a referenced ID is declared by multiple paths |
| `path_conflict` | occupied path, attempted move, or occupied decision path |
| `revision_conflict` | `expectedRevision` does not match the current content hash (or is non-null on create) |
| `self_link` | link source equals target |
| `supersession_cycle` | archive would create or reach a supersession cycle through `superseded_by` |
| `already_exists` | decision ID exists with different content or at another path |

Existing error codes propagate unchanged and are not re-wrapped into new
codes: `MarkdownIndexError` (`invalid_documents`, `invalid_path`,
`duplicate_path`) from the input documents and request path validation, and
`MarkdownDocumentError` (`invalid_metadata`, `unsafe_metadata_edit`,
`immutable_id`, `legacy_document`, `already_has_metadata`, and others) from the
existing Markdown/Ktav validation. `cause` is preserved where wrapping occurs.

## Integrator contract (#66)

1. Resolve the trusted context and destination path outside the planner; the
   planner does no path substitution.
2. Pass the current `documents` array and plan the operation.
3. Apply only the returned changes, using `expectedRevision` as the write
   precondition (or an exclusive create when it is `null`), and re-check after
   applying.
4. Retries call the planner again and expect either a no-op or a conflict code;
   they never re-apply a stale plan.
5. Update the stored derived index via the existing sync/rebuild separately.
6. Never take authority from document body or metadata text; callers own
   permission checks and path-substitution defense.

Illustrative save plan result shape (static example, not a run):

```text
{
  version: 1,
  operation: 'save',
  changed: true,
  changes: [{
    path: 'notes/example.md',
    action: 'update',
    id: 'doc-11111111-1111-4111-8111-111111111111',
    content: '...full next document text...',
    expectedRevision: '<current 64-hex content hash>',
    contentHash: '<sha-256 of the new content>',
  }],
}
```

## Tests and CI verification

The tests in
`dev/test/unit/core/coordination/ktav/snapshot-store/knowledge-write/`
assert: exact plan shapes and change keys for save/link/archive/decision;
byte-preserving body and metadata edits (BOM, comments, CRLF, Unicode, headings
inside code fences); explicit legacy ID assignment with body preservation and
optional body replacement; idempotent retries for updates, links, archives and
decision creates; revision conflicts on wrong, stale or missing
`expectedRevision`; duplicate and ambiguous IDs; occupied-path and move
conflicts; metadata-in-body refusal; schema and limit enforcement (including
the 64-link limit and metadata validation failures); unknown verification
without confirmation; verification reset on body replacement and preservation
with explicit `verified`; verification reset when `sources` changes and
preservation when it does not; legacy BOM handling with and without body
replacement; a closing fence without a final LF (LF, and CRLF with BOM and a
comment); body deletion to a metadata-only document; explicit `links: null` /
`sources: null` refused on create, legacy assignment, update and decision;
two-step, long and reachable supersession cycles refused with an allowed
acyclic chain; invalid context, unknown request keys and invalid
documents.

This #86 change is static-only authoring: no local commands, tests, builds or
linters were run. Verification is CI-only on the protected matrix via `npm
test`, `npm run test:coverage`, `npm run check:tests`, `npm run
check:embedded`, `npm run check:structure` and `npm run check:artifacts`. The
100% line and function coverage gate (Node 22+) and the structure limits —
500 lines per JavaScript file, at most seven code-and-folder entries per
directory — remain in force. No workflow, profile discovery, CLI (#85), repair
(#84), real `.agents` or settings changes.

## Limitations

- No physical write, no stored-index update, no CLI, no permissions, no path
  resolution or substitution — all belong to the caller and #66.
- Body-level `links`/`sources` arrays are schema-validated, but existence and
  ambiguity findings remain derived-index responsibilities.
- Archive does not move files; disk relocation is other work (#9).
- Legacy documents can only be converted through explicit save ID assignment
  with a matching `expectedRevision`.
- Concurrent non-cooperating writers are outside this pure layer; detecting
  their writes is the caller's precondition/CAS responsibility.
- No models, no network, no clock: results are deterministic functions of the
  inputs.
