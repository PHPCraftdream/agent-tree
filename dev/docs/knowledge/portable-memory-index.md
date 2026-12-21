# Portable memory area discovery and index CLI (#85)

This page documents the §6 integration of
[portable-memory.md](../design/portable-memory.md#p06): the discovery of ALL
structurally allowed portable-memory area addresses under an agents root, and
the owner-only `index sync` / `index rebuild` CLI that publishes the derived
Markdown index over that complete list. It sits on top of the collection and
sync layer of [portable-memory-sync.md](portable-memory-sync.md); regression
tests live in
[`discover.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/discover.test.js),
[`command.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/command.test.js)
and [`index-cli.test.js`](../../test/e2e/cli-v2/index-cli.test.js).

## Modules

- [`discover.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/discover.js) —
  `discoverAllowedAreas(agentsRoot)`.
- [`command.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/command.js) —
  the `cmdIndex` CLI entry.
- [`index.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js) —
  public facade re-exporting collect/sync/discover/`cmdIndex`.
- [`collect.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js) —
  shared error, dependency seam, root/address validation (documented on
  [portable-memory-sync.md](portable-memory-sync.md)).
- [`sync.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/sync.js) —
  `syncMarkdownMemory` / `rebuildMarkdownMemory` publishers.
- [`index-projections.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/index-projections.js) —
  schema-2 result projection for the index commands, next to the shared
  [`result-projections.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js).
- [`caller.js`](../../../skills/agent-new/assets/lib/foundation/state/caller.js) and
  [`args.js`](../../../skills/agent-new/assets/lib/foundation/state/args.js) —
  the caller/owner gate (`ownerOnlyName`) and `COMMAND_FLAGS`.
- [`dispatch.js`](../../../skills/agent-new/assets/commands/dispatch.js) —
  dispatcher wiring (`case 'index': deps.cmdIndex(...)`).

## Discovery contract

`discoverAllowedAreas(agentsRoot)` returns a deterministic, code-unit-sorted
list of ALL structurally allowed area addresses under the root — the walk has
three modes:

- Root mode: the root's real directories are visited. Known private/service
  and tool directories — `_meta`, `.git`, `.claude` and the known transient
  tool directories `.rush`, `.crush`, `.codex`, `.gemini`, `.opencode`, `.dsh`
  (matched case-insensitively; the tool names are single-sourced from the Git
  bookkeeping `KNOWN_TRANSIENT_TOOL_DIRS` list) — are skipped before any
  lstat. Every other directory, including allowed dot names such as `.team`
  and a root `.gitignore` directory, is a root area walked in area mode.
- Area mode: the visited directory is itself an area. Its entries skip the
  cell's knowledge/service/private names `notes`, `tasks`, `prompts`,
  `prompt-journal`, `_meta`, `.git`, `.gitignore` (nested), `.claude` and the
  known tool directories BEFORE any lstat or read; allowed dot-named child
  directories such as `.team` are legitimate child cells. A `decisions` child
  directory is handed to decisions mode; every other remaining child directory
  is a structural child cell, recursed in area mode.
- Decisions mode: a directory carrying a `charter.md` marker is itself a cell
  (children then follow area-mode rules). Without the marker it contributes no
  area and its child directories stay knowledge directories, each recursed
  with its own full address, so nested cells such as `coord/decisions/team`
  are discovered only when their own `charter.md` exists. A directory in the
  decisions tree that carries a profile marker (`node.json`/`agent.ktav`)
  without `charter.md` is ambiguous — it could be another specialist's cell
  missing its charter — and is refused with `conflict` instead of being
  silently captured as the parent's ordinary knowledge notes.

Because non-skipped child directories are always walked, legacy cells without
`charter.md`/profile files are still discovered, and allowed root names like
`notes`, `tasks`, `prompts`, `.gitignore` and dot names like `.team` remain
valid root areas. Document contents are NOT validated here — the walk never
reads any file content;
[`collect.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js)
validates contents later during the actual sync/rebuild read and applies the
same decisions-tree profile-without-charter refusal.

Profiles: legacy `node.json` and Ktav `agent.ktav` are recognized by FILENAME
presence only (case-insensitive) — contents are never parsed, so a valid or
invalid profile text does not matter and a clean clone without `_meta`/
passports works. Any ambiguity refuses `conflict`: both profile kinds present
reports `Both node.json and agent.ktav exist at <address>; refusing to choose a
winner`; two or more case variants of ONE kind (`node.json`/`NODE.JSON`, or
spellings of `agent.ktav`) report multiple profile files for that kind and are
never described as two different formats. Three or more conflicting variants
are caught the same way, and a decisions-tree profile without `charter.md` is
refused as ambiguous.

Addresses are validated through the shared `validateAreaAddresses`
(reserved-segment and root-name rules) and case-insensitive duplicates throw
`invalid_scope`. Filesystem access goes through the snapshot-fs no-follow
primitives (`statEntry`, `requireDirectory`, `assertSameDirectories`) and
listings through `portableMemoryDeps.readdirSync` (the test seam):

- symlink or special entry: `PortableMemoryError('unsafe_path')`;
- entry vanished after listing, unreadable listing or lstat failure, or a
  missing agents root: `incomplete_scan`;
- invalid root: `invalid_root`.

There is no `_meta` or passport dependency, no file content read, no write,
and no model involvement anywhere in discovery.

## CLI contract

`index sync` / `index rebuild` is owner-only via the shared `ownerOnlyName`
(`caller.js`): an agent caller is refused with exit 1 by the dispatcher
BEFORE discovery runs, so an agent can never trigger a tree walk. The flag
table is `COMMAND_FLAGS.index = { sync: [], rebuild: [] }`; only the global
flags (`--cwd`, `--agents-root`, `--output-format json-v2`) are accepted, and
`--json` is NOT accepted for `index`.

`cmdIndex` validates exactly one operand `sync` or `rebuild`; anything else
emits the machine outcome `index_invalid_request` and dies with usage, exit 1.
It then binds the stored snapshot state BEFORE discovery: it reads the stored
snapshot classification/revision through `readMarkdownSnapshot`, refuses an
unsafe stored snapshot path (`unsafe_path`) immediately, records
`expectedRevision`, and only then calls `discoverAllowedAreas(root)`. The full
discovery list and the bound revision are passed to `syncMarkdownMemory` /
`rebuildMarkdownMemory` with `{ completeAreas: true, expectedRevision }`, so an
incomplete scope can never drop snapshot records, and a concurrent writer that
publishes a newly added area between discovery and publication is refused
`stale_write` instead of overwriting the newer snapshot with the stale area
list. Discovery/validation refusals never publish; snapshot-stage refusals
(for example `stale_write` or `snapshot_locked`) leave the stored snapshot
untouched — no refusal ever publishes.

### Text output

Exactly these lines: `Markdown index synced|rebuilt: published (N area(s),
M change(s))`, then `  previous: <status> (<reason>)` (reason only when
present), `  revision: <sha256>`, `  snapshot revision: <sha256>`, then one
prefixed line per change — `added|changed|deleted <path> (<id>)` (the optional id is the
current record id), `renamed <from> -> <to>
(content changed optional)`, `copied <from> -> <path>`. The previous id
appears only in the JSON projection. The output never
contains document or profile content, private paths, or absolute paths.

### Result and JSON v2 projection

The returned result is `{ action, status, areas, changes? (sync only),
revision, snapshot_revision, previous }`. Under `--output-format json-v2`,
[`index-projections.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/index-projections.js)
allowlists only the validated `action`/`status`, safe area addresses, the
allowlisted change rows (valid `doc-…` IDs and safe relative paths), sha256
revision strings, and the previous store's public `status`/`reason` —
everything else is dropped. `previous` is kept only when its status is valid
(reason otherwise null); rebuild omits `changes` entirely.

### Refusals

`PortableMemoryError` and `MarkdownSnapshotError` are mapped to a
`pre_call_refusal` machine outcome with `reason_code: index_<code>`,
`work_started: false`, `partial: false`, `paid_stage: not_started`, `ids: {}`;
exit code 7 for `snapshot_locked`, else 1. `safe_next_action` is
`retry_from_start` for `stale_write`/`snapshot_locked`,
`correct_request` for `incomplete_scope`/`invalid_root`/`invalid_scope`/
`invalid_path`/`invalid_request`, and `inspect_state_no_retry` otherwise;
the `EngineDie` message is `Index <action> refused (<code>): <message>`.
Unknown errors are rethrown unchanged, and no result is produced on a
refusal. Authority/usage refusals (owner gate, unknown flags) behave as the
existing dispatcher rules; under JSON v2 an owner refusal stays the generic
unknown outcome per the existing contract.

## Privacy and no-model

No backend call and no import-time model invocation exist on this path; the
isolated e2e test runs with an empty `PATH` to prove it. The snapshot path
`_meta/markdown-index.json` is ignored by Git and by discovery itself; the
snapshot stores metadata and hashes only, never document contents; documents
and `verified` are never edited. All of this is asserted by tests.

## Tests

Unit tests live under
[`index/discover.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/discover.test.js)
and [`index/command.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/command.test.js)
(100% line/function coverage of the new files; deterministic race regressions
cover both `index sync` and `index rebuild` when a competitor publishes a
newly added area after the revision is bound). End to end:
[`index-cli.test.js`](../../test/e2e/cli-v2/index-cli.test.js). All
verification was CI-only — no local commands were run for #85. Gates:
`npm test`, `npm run test:coverage`, `npm run check:tests`,
`npm run check:embedded`, `npm run check:structure`,
`npm run check:artifacts`. The structure gate keeps knowledge pages within
300 lines, code files within 500 lines, and directories within 7 code/folder
entries: the #85 unit tests sit in the `index/` subdirectory so the parent
test folder keeps its 7-entry budget after the impact/repair tests merge, and
the product `portable-memory/` directory has exactly 7 code files after that
merge (collect, discover, command, index, sync, impact, repair).
