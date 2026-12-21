# Markdown document contract

This page defines the Markdown document contract from §5 of
[portable-memory.md](../design/portable-memory.md), implemented by
[`skills/agent-new/assets/markdown/`](../../../skills/agent-new/assets/markdown/index.js).

## One bounded metadata block

A contract document starts, after an optional UTF-8 BOM, with exactly one fenced
code block whose info string is `ktav agent-tree-metadata`. The marker
`agent-tree-metadata` reserves this opening line for service metadata. An
ordinary `ktav` code example, a settings snippet, or any other first line is not
metadata: the file stays a legacy document and its bytes are body.

```ktav agent-tree-metadata
format: 1
id: doc-11111111-1111-4111-8111-111111111111
key: portable-memory
owner: coordination/worker
kind: decision
links: [doc-22222222-2222-4222-8222-222222222222]
sources: [dev/docs/design/portable-memory.md]
superseded_by: null
verified: {
    at: 2026-12-21
    revision: git-fb66293
    by: coordination/worker
}
```

- The opening fence line is ```` ```ktav ```` followed by whitespace and the
  exact token `agent-tree-metadata`, plus optional trailing spaces or tabs.
  The closing line is a fence of three backticks plus optional spaces or tabs.
- The block content is parsed by the shared Ktav layer in strict mode
  ([ktav.md](ktav.md)); this contract does not add another parser.
- Only an exact metadata opening line starts metadata parsing. A document whose
  first line is an ordinary Ktav example or settings block is legacy: fences and
  headings later in the body, including a `ktav` fence, are body bytes and are
  never interpreted as metadata.
- The block is an ordinary fenced code block for Markdown readers; parser rules
  use the byte boundaries above and do not depend on renderer output.

## Fields

All fields are required; unknown fields are refused. `MARKDOWN_METADATA_SCHEMA`
is the single schema in `metadata.js`.

| Field | Type | Meaning |
| --- | --- | --- |
| `format` | integer `1` | Contract version. Only `1` is accepted; future versions are refused until an upgrade step exists. |
| `id` | `doc-<uuid>` | Stable identity, stored in the document, independent of file name and path. |
| `key` | lowercase slug | Human logical key, distinct from `id`: it is not an identity and not derived from a path. |
| `owner` | portable address or label | Owning node address or label: slash-separated nested address segments are supported; Unicode is allowed. Rejects whitespace and control characters, machine paths, drive-letter paths and UNC paths, path punctuation (backslash, colon, quotes, angle brackets, pipe, braces/brackets, parentheses, tilde, comma), leading/trailing/double slashes, `.`, `..`, segments ending in `.`, reserved Windows device names and `_meta`. |
| `kind` | enum | One of `charter`, `note`, `decision`, `task`, `checkpoint`. |
| `links` | array of stable IDs | Up to 64 document IDs this document links to. |
| `sources` | array of relative POSIX paths | Up to 64 repository-relative source paths (for example `skills/...`); no absolute paths, drive paths, home paths, spaces or `.`/`..` segments. |
| `superseded_by` | stable ID or `null` | The replacing document, if this one is superseded; it must not point to this document itself. |
| `verified` | object or `null` | Last substantive verification: `at` (a real calendar date `YYYY-MM-DD`, including leap-year rules), `revision` (`git-<7-40 lowercase hex>`), `by` (same portable address-or-label rule as `owner`). `null` means not yet verified. File changes, index sync and formatting do not update this field; only an explicit service-field edit records a new substantive check. |

## Stable ID and legacy documents

- `id` is assigned explicitly and never changes on rename, move, body edit or
  service-field update. `updateMarkdownMetadata` refuses an `id` key with
  `immutable_id`.
- `parseMarkdownDocument(source)` is read-only. For a document without an exact
  `agent-tree-metadata` block it returns `{ legacy: true, metadata: null, body:
  source, id: null }`; it never writes or assigns an ID as a side effect. This
  includes old notes whose first line is an ordinary Ktav example or settings
  block.
- `assignMarkdownId(source, fields, options)` is the separate checked operation
  for legacy documents. It generates `doc-<crypto.randomUUID()>` unless
  `options.id` supplies a valid stable ID, defaults `links`/`sources` to empty
  arrays and `superseded_by`/`verified` to `null`, and puts the metadata block
  before the original body bytes. If a metadata block already exists it refuses
  with `already_has_metadata`.
- `updateMarkdownMetadata` on a legacy document refuses with `legacy_document`.

## Editing service fields and preserving bytes

- `serializeMetadataBlock(metadata, { eol })` validates metadata and renders one
  metadata block with LF (default) or CRLF.
- `createMarkdownDocument(metadata, body, { eol })` renders a block followed by
  the body byte-for-byte; without `eol` it chooses CRLF when the body contains a
  CRLF line ending and LF otherwise.
- `updateMarkdownMetadata(source, updates)` validates the existing block, then
  applies each top-level field update through the existing Ktav point-edit layer
  (`setKtavValue`). It replaces only the bytes inside the metadata fence: BOM,
  fence lines, line endings, comments outside changed values, and the whole body
  stay byte-for-byte unchanged. A no-op update returns the original string.
- Unicode body text and safe metadata addresses/labels are preserved; CRLF and
  LF are both accepted, and the existing line ending is preserved on edits.
- If the Ktav layer cannot splice safely (for example replacing a compound whose
  interior holds a comment), the update refuses with `unsafe_metadata_edit` and
  the source stays unchanged. Schema or semantic failures refuse with
  `invalid_metadata` and also leave the source unchanged. Only edits to `id` are
  refused as `immutable_id`.

## Portable memory versus local details

The block is portable project memory. It has no fields for raw requests or
prompts, session identifiers, secrets, machine paths or local checkout paths;
unknown fields are refused by the Ktav schema, and the module rejects Windows
drive paths, user-home paths, UNC paths and encoded home paths in metadata
values. Local runtime details stay in ignored service data and are not copied
into the block by default. This layer never copies prompt journals or local
files. The body is author-owned prose; keeping local details out of a published
body remains the author's and publication step's responsibility.

## Compatibility and errors

- A metadata opening line that has no closing fence refuses with
  `unterminated_metadata`. An exact metadata block with invalid Ktav, wrong
  types or ranges, unknown fields, bad semantic values or an unsupported
  `format` refuses with `invalid_metadata`; it never falls back to legacy and
  never changes the source.
- `MarkdownDocumentError` carries `code`, optional `cause` and a readable
  message. Stable codes: `unterminated_metadata`, `invalid_metadata`,
  `legacy_document`, `immutable_id`, `already_has_metadata`,
  `unsafe_metadata_edit`, `invalid_eol`. Non-string source/body/update arguments
  throw `TypeError`.
- An ordinary `ktav` fence in the first line (for example a settings example)
  does not have the `agent-tree-metadata` token, so it remains legacy and can
  later receive an ID through `assignMarkdownId` without changing its body.
- Headings and fenced blocks in body examples, including another `ktav` block or
  a `#` heading inside code, do not affect metadata detection.
- Old documents without a metadata block remain readable under the legacy
  result shape above.

## Module API

| Export | Purpose |
| --- | --- |
| `parseMarkdownDocument(source)` | Read metadata and body; never assigns or changes anything. |
| `serializeMetadataBlock(metadata, options)` | Validate and render one bounded Ktav block. |
| `createMarkdownDocument(metadata, body, options)` | Render a new document with the body unchanged. |
| `updateMarkdownMetadata(source, updates)` | Edit service fields in place, preserving body bytes. |
| `assignMarkdownId(source, fields, options)` | Explicitly add metadata and a stable ID to a legacy document. |
| `validateMarkdownMetadata(metadata)` | Validate one metadata object and return it. |
| `MarkdownDocumentError`, `MARKDOWN_FORMAT`, `MARKDOWN_KINDS`, `MARKDOWN_METADATA_SCHEMA`, `DOCUMENT_ID_PATTERN` | Error type, constants, schema and ID pattern. |

## Published examples

Each document kind has a complete example file:

- [charter example](../examples/markdown/charter.md) — `charter` (`charter.md` contract).
- [note example](../examples/markdown/note.md) — `note` (working note, with an embedded code example).
- [decision example](../examples/markdown/decision.md) — `decision` (recorded decision with sources).
- [task example](../examples/markdown/task.md) — `task` (portable task brief).
- [checkpoint example](../examples/markdown/checkpoint.md) — `checkpoint` (recoverable checkpoint).

## Scope

This contract covers the text layer only: parsing, serialization, service-field
edits and explicit ID assignment. A local index, integrity repair, CLI writes
and transport are separate plan features (§6–§10) and are not part of this
module. The regression tests for this contract are
[markdown-document.test.js](../../test/unit/core/coordination/ktav/markdown-document.test.js),
[markdown-validation.test.js](../../test/unit/core/coordination/ktav/markdown-validation.test.js)
and [markdown-examples.test.js](../../test/unit/core/coordination/ktav/markdown-examples.test.js).
