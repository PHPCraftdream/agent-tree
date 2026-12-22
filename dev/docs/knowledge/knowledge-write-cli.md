# Knowledge write CLI (#91)

This page documents the CLI layer that turns `knowledge save`, `knowledge link`,
`knowledge archive` and `decision record` into calls of the unchanged #90
publication service described in [knowledge-publication.md](knowledge-publication.md).
The pure planners are [knowledge-write.md](knowledge-write.md); the owner-only
read-only `knowledge impact` command is [knowledge-impact.md](knowledge-impact.md)
and is untouched here. The CLI module lives in
[`skills/agent-new/assets/lib/coordination/meta/knowledge-command/`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command)
(`command.js`, `handlers.js`, `projections.js`, `index.js`) and is re-exported
through the knowledge-write facade `index.js`; dispatch wires `knowledge <verb>`
(not `impact`) and `decision record` in
`skills/agent-new/assets/commands/dispatch.js`. The #90 service, planners,
navigation and git modules are not modified by #91.

## Scope and boundaries

- The CLI layer only parses flags, reads stdin, builds a structured request and
  reports outcomes. All planning, filesystem work, locking and git publication
  stay in the #90 service; no planner or service behavior changes.
- `knowledge impact` remains owner-only and unchanged.
- No `--path`, `--owner`, `--body`, `--json`, or arbitrary destination path or
  author is accepted: destination paths are derived from area/kind/key and the
  author is always the trusted context owner.

## Commands and flags (exact)

Flags are validated against `COMMAND_FLAGS` / `GLOBAL_FLAGS` in
`skills/agent-new/assets/lib/foundation/state/args.js`; unknown or extra parsed
flags are refused by the dispatcher before anything runs.

| Command | Flags |
| --- | --- |
| `knowledge save` | optional `--area`, required `--id`; optional `--key`, `--kind`, `--expected-revision`, `--links`, `--sources`, `--superseded-by`, `--verified` |
| `knowledge link` | optional `--area`, required `--source`, `--target`; optional `--expected-revision` |
| `knowledge archive` | optional `--area`, required `--id`, required `--superseded-by`; optional `--expected-revision` |
| `decision record` | optional `--area`, required `--id`, required `--key`; optional `--links`, `--sources`, `--superseded-by`, `--verified` |

Global flags: `--cwd <project>` (normal project selection), `--agents-root`
(testing override), `--output-format json-v2` (schema-2 envelope). There is no
`--json` schema 1 for these commands.

## Markdown body on stdin

- `knowledge save` and `decision record` read raw UTF-8 stdin **without
  trimming** (`readKnowledgeStdin`, `readFileSync(0, 'utf8')`). A non-empty
  stdin becomes `request.body` byte-for-byte; an empty stdin omits the body.
- An omitted body on a save update is metadata-only and preserves the author
  body (and, per the planner, verification when sources do not change); a
  create or decision record without a body is refused by the planner/service
  (`invalid_request`).
- A save update **cannot delete a body through this CLI**: empty stdin omits
  the body instead of sending `body: ''`. This is a deliberate limitation —
  body deletion stays reachable only through hosts that call the handler with
  an explicit empty body.
- `knowledge link` and `knowledge archive` never read stdin.

## Structured fields

- `--links` / `--sources` are comma-separated strings; `""` is the explicit
  empty list; a value starting with `[` is parsed as a JSON array of strings
  (anything else inside `[...]` or a non-array is `invalid_request`).
- `--expected-revision`: the literal `'null'` maps to null (create /
  no-known-version); any other present string — including `""` — is passed
  through unchanged for planner validation; an absent flag omits the key.
- `--superseded-by`: `''` or `'null'` maps to null; archive requires the flag
  to be present (its value is validated by the planner); for `archive` a
  null/empty value is passed through and refused by the planner
  (`invalid_request`), since archive requires a replacement doc-id — clearing
  `superseded_by` is only reachable through a `knowledge save` update with
  `--superseded-by null`; save/decision may omit it.
- `--verified` takes a JSON object or null (`''`/`'null'` mean null; anything
  not an object or null is `invalid_request`).
- Parsed `owner`/`path` keys are never copied into the request; unknown or
  extra parsed flags are refused (`invalid_request`).

## Trusted context and ownership

Dispatch resolves the caller once (`resolveCaller`): `AGENT_TREE_CALLER` naming
an existing passport, else a working directory inside an existing cell, else
the tree owner. The dispatcher passes that caller to
`handleKnowledgeWrite(operation, agentsRoot, caller, request, options)` in
`handlers.js` — also reached by the [MCP server](mcp.md), which runs this command
in process. The handler derives context **only from `caller.agent`**:

- tree owner (`agent` null) → `{ owner: 'owner' }`;
- specialist → `{ owner: agent, agent }`.

`caller.owner` and `request.owner`/`request.path` are never used. The unchanged
#90 service re-validates the context, binds the author to `context.owner`, and
enforces area authority exactly as documented in
[knowledge-publication.md](knowledge-publication.md):

- the tree owner must name `--area` explicitly;
- a specialist defaults the area to its own address and giving a different
  area is refused `forbidden`;
- every target path is validated against its real discovered area (nested
  areas are separate) before any write; `metadata.owner` never grants scope.

So specialists may write knowledge in their own area without any shared reach
gate — authority is enforced inside the knowledge module, not by the dispatcher.

## Planning, publication and revisions

Unchanged #90 behavior (see the service page for details): stable IDs and
desired-state no-op before revision checks; `expectedRevision` CAS with
`revision_conflict` / `stale_write`; link/archive require the current content
hash when changing content; identical create/decision retries are exact no-ops
(no duplicate); markdown bodies, BOM, CRLF and comments are preserved; the
navigation `index.md` and the derived snapshot are refreshed; the git policy
(`cell_commits` `off`/`task`/`current`) is respected — `off` skips, `task`
defers, `current` publishes the exact operation paths. No model or backend
call anywhere.

## Outcomes and exit codes

- Success: result status `published` or `unchanged`, exit 0.
- Partial: `partial: true` and status `partial` (for example a navigation,
  index or git-stage failure after the document was published), exit 1. The
  document may already exist; stdout explains what happened, stderr is empty.
  Machine outcome `partial` with safe next action
  `review_partial_result_no_automatic_retry`.
- Refusals exit 1, except `publication_locked` which exits 7. stderr is
  `Knowledge <op> refused (<code>): <message>` or
  `Decision record refused (<code>): <message>` (usage text for malformed
  operands).
- Text output: header `Knowledge <op>: <status> (area=<area>, id=<id>)` (or
  `Decision record: <status> ...`) followed by the document, navigation, index
  and git stages. No bodies and no absolute root paths are printed.

Machine outcomes (see [json-output.md](../../../skills/agent/references/json-output.md)):

- success/partial: reason codes `knowledge_<save|link|archive>_<status>` and
  `decision_record_<status>`; always `work_started: false`,
  `paid_stage: not_started`, `ids: {}`; success safe next action `none`.
- refusals: `outcome: pre_call_refusal`, reason codes `knowledge_<code>` /
  `decision_<code>`; `stale_write`, `revision_conflict` and
  `publication_locked` map to `retry_from_start`, request/context/scope/path/
  metadata/planner request errors map to `correct_request`, everything else to
  `inspect_state_no_retry`.
- Only the domain errors `KnowledgePublicationError`, `KnowledgeWriteError`,
  `MarkdownDocumentError`, `MarkdownIndexError` and `PortableMemoryError` are
  mapped to refusals; anything else propagates unchanged.

## JSON v2 projection

`--output-format json-v2` envelopes the command. The result projection
(`projections.js`, pure allowlist) is:

```text
{ version: 1, operation, status, partial, area, id,
  document:   { path, action, changed, published, revision },
  navigation: { path, action, changed, published, revision, error },
  index:      { status, revision, snapshotRevision, changes, error },
  git:        { policy, status, reason, committed } }
```

It validates the version, operation, status, partial flag, safe area address
and doc ID; safe relative paths; 64-hex revisions (invalid ones collapse to
null); safe error code/message pairs; index change rows; git policy, status,
reason and committed paths. An invalid stage or a malformed result yields no
result at all (undefined), never a half projection. No bodies, no private or
absolute paths and no extra fields are copied.

## Tests and CI verification

Regression tests live in
`dev/test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/knowledge/`
(`write-handlers.test.js`, `write-command.test.js`, `write-projections.test.js`)
and `dev/test/e2e/cli-v2/knowledge-write-cli.test.js`. This change is
static-only authoring: no local commands, tests, builds or linters were run,
and no result is claimed from them. Verification is CI-only via `npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure` and `npm run check:artifacts`, with the 100%
line/function coverage gate for the new files (no coverage-ignore comments),
the 500-lines-per-JS-file limit and the 7-entries-per-directory limit.

## Limitations

- Empty stdin cannot delete an author body through this CLI (see above).
- #91 added the CLI only; MCP tools over it are described in [mcp.md](mcp.md) (#96).
- Link and archive never take stdin, so they cannot rewrite bodies by design.
- Specialists cannot act on another area, and the tree owner must always name
  the area explicitly.
