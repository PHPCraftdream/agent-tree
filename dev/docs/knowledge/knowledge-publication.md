# Knowledge publication service (#90)

This page documents the shared physical publication service for §8 of
[portable-memory.md](../design/portable-memory.md#p08): saving and linking knowledge, archiving and decision records, persisted to disk inside the agents root, with navigation index refresh, derived-snapshot sync and git publication per area.
It is the physical counterpart of the pure planners of [knowledge-write.md](knowledge-write.md). The CLI that drives it — `knowledge save|link|archive` and `decision record` (#91) — is documented in [knowledge-write-cli.md](knowledge-write-cli.md); MCP tools over that CLI are in [mcp.md](mcp.md). Regression tests live in `dev/test/unit/core/process/knowledge-publication/` (see Tests and CI verification).
The #90 change is exactly the service (three new files: `service.js`, `publication.js`, `git.js` under [`skills/agent-new/assets/lib/coordination/meta/knowledge-write/`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write)), its tests and this page.

## Scope and boundaries

- The pure planners `write.js` and `navigation.js` are used unchanged; no
  CLI, dispatcher, workflow, impact or §6–7 code is touched, no real
  trees (except the CI-only `git-real` suite). No model, network or clock
  call: results are functions of filesystem state plus the request.
- Collection goes through the existing portable-memory discovery of ALL
  discovered allowed areas (private/service paths skipped, see
  [portable-memory-index.md](portable-memory-index.md)); documents are
  never collected from the navigation `index.md` at the area root.
  `options` accepts only `{ pathPrefix }` (default `.agents` via
  `prepareMarkdownCollection`); unknown keys or a non-object are
  `invalid_options`.

## Modules and exports

- [`service.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js) —
  `KNOWLEDGE_PUBLICATION_VERSION = 1`, `KnowledgePublicationError`
  (re-export), the `knowledgePublicationDeps` seam (every planner,
  collector, snapshot, git and filesystem dependency resolves through it
  at call time), and the four entry points:
  `publishKnowledgeSave(agentsRoot, context, request, options = {})`,
  `publishKnowledgeLink(...)`, `publishKnowledgeArchive(...)`,
  `publishDecisionRecord(...)`.
- [`publication.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js) —
  physical file primitives: `KnowledgePublicationError(code, message,
  cause)`, `hashText`, `requireRoot`, `readTextFile(root, segments, what)`
  (returns `null` when absent, else `{ content, hash }`),
  `ensureSafeDirectories(root, segments, what)` (stepwise create/validate,
  no recursive mkdir), and `publishTextFile(root, segments, content,
  { expectedRevision, createParent, what })` (returns
  `{ action, contentHash }`).
- [`git.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/git.js) —
  `publishGitChanges(agentsRoot, area, pathPrefix, operation, id,
  documentPath, entries, message)` with `documentPath` the operation's
  target document repo path and entries `{ path, contentHash }`, plus the
  `knowledgeGitDeps` seam (`repositoryDeps`, `cellCommitsMode`,
  `taskCommitGuards`, `commitSnapshot` (`commitTaskSnapshot`),
  `boundAgentsRoot` (`AGENTS_ROOT`), `samePath`, `readTextFile`,
  `publishTextFile`, `ensureSafeDirectories`); no direct `git add` /
  `commit --only`, and git.js takes no lock itself — its caller does.

## Trusted context and authority

`context = { owner, agent? }` is trusted host-provided — future CLI/MCP callers must derive it from the authenticated caller, never from the request, document body or environment payload. Keys are exact; unknown keys are `invalid_context`.
`owner` is validated through the shared markdown metadata schema (`validateMarkdownMetadata`), else `invalid_context`; `agent` (optional specialist area address) is validated via `validateAreaAddresses`, and a specialist owner must equal its own area address, else `invalid_context`.
The tree owner (`agent` null/omitted) may act on any discovered area but must name `request.area` explicitly; a specialist defaults `request.area` to `agent` and giving a different area is `forbidden`. The owner is bound to `request.area` before any planning or write.

**Authority is decided by the REAL discovered area of every target path** (the longest matching discovered area), before planning and before any write — for save, link, archive and decision alike, and including ID-resolved documents; `metadata.owner` is never trusted for scope.
Nested areas are separate areas: a path under a nested area `a/b` (under `a`), or under a child cell named `decisions`, belongs to the nested area and is refused `forbidden` even when `metadata.owner` names the caller's area — for both the specialist and the tree owner.

## Request keys (exact per operation; no `path`, no `owner`)

| Operation | Allowed keys |
| --- | --- |
| `save` | `id`, `expectedRevision`, `key`, `kind`, `body`, `links`, `sources`, `superseded_by`, `verified`, `area?` |
| `link` | `source`, `target`, `expectedRevision`, `area?` |
| `archive` | `id`, `superseded_by`, `expectedRevision`, `area?` |
| `decision` | `id`, `key`, `body`, `links`, `sources`, `superseded_by`, `verified`, `area?` |

Unknown keys — including `path` or `owner` — are `invalid_request`. The author is always `context.owner` and destination paths are derived, never taken from input: create paths are `<pathPrefix>/<area>/charter.md`, `checkpoint.md`, `notes/<key>.md`, `decisions/<key>.md` or `tasks/<key>.md` by kind (`invalid_request` for other kinds or missing key); a decision is always `decisions/<key>.md`.
Updates, links and archives resolve the existing path by unique stable ID and refuse a document whose real discovered area differs from the authorized `request.area` (`forbidden`), regardless of `metadata.owner`; a link target may live in another area (read-only lookup).
Unsupported kinds and a missing/empty `key` where the destination filename needs one are `invalid_request`; other metadata errors propagate from the planner.

## Filesystem safety (publication.js)

- Reads and writes go through the snapshot-fs no-follow descriptor
  primitives: ancestor `lstat` and identity rechecks via
  `assertSameDirectories`, `O_NOFOLLOW` where offered, UTF-8 validation
  on reads (`invalid_content`), safe segment checks (`invalid_path` for
  empty, `.`, `..`, `/`, `\` or NUL segments); symlinks, non-regular
  files and directory targets are refused `unsafe_path`.
- `ensureSafeDirectories(root, segments, what)` creates/validates each
  private directory stepwise (`_meta` first, then `_meta/locks`, …) —
  one `mkdir` per segment, no recursive mkdir — refusing a symlink or
  non-directory step `unsafe_path`. `service.js` calls it after
  `requireRoot` and BEFORE `withMutexAt`, so an unsafe `_meta` or
  `_meta/locks` refuses before any mutex or lock write happens.
- Publication writes a private exclusive temp (0600, `O_EXCL`), rechecks
  parent identity and target revision after the temp write, then
  publishes: create (`expectedRevision === null`) hard-links the temp
  onto the destination (`linkSync`, atomic exclusive create) and removes
  only its own temp — an `EEXIST` race becomes `stale_write` and the
  foreign file is preserved (create cannot overwrite); update renames
  the temp (`renameSync`) after revision rechecks. On failure only the
  writer's own temp is cleaned up (`cleanupOwnedTemp`); no temp leaks,
  no foreign file is deleted; no directory is created outside an
  existing area except the immediate kind directory (`notes/` etc.) on
  create (`createParent`).

## Planning and composition

1. Read the stored snapshot; unsafe → `unsafe_path` before any write.
2. Discover all allowed areas; requested area must be discovered
   (`area_not_found`), then collect documents over the complete list.
3. Read the navigation index `<pathPrefix>/<area>/index.md` (absent is
   fine) and layer it into the planning documents; plan the document
   change with the matching `write.js` planner (including legacy
   adoption through the save planner), asserting every target path to
   belong to the authorized area by real discovery first (`assertAreaPath`
   over the longest matching discovered area).
4. Recompute the navigation plan from the post-document documents scoped
   to the owning area — the longest discovered area owns a path, so
   nested child-cell documents are excluded from the parent's navigation
   — via `navigation.js`.
5. Authors' bytes, BOM, CRLF and comments are preserved; stable IDs are
   immutable; verification semantics are inherited from `write.js` (no
   model, no implicit verification).

## Result shape

```text
{ version, operation, status: 'published'|'unchanged'|'partial', partial, area, id,
  document:   { path, action: 'create'|'update'|'none', changed, published, revision },
  navigation: { path, action, changed, published, revision, error: null|{code,message} },
  index:      { status: 'synced'|'unchanged'|'failed', revision, snapshotRevision, changes, error },
  git:        { policy, status, reason, committed } }
```

`document.revision` is the new content hash (or the current hash when
nothing changed); `index` is skipped when the stored `ok` snapshot
canonically equals the target (`unchanged`). Git statuses are
`not_needed`/`skipped`/`deferred`/`committed`/`conflict`/`failed`.
`partial` is true when navigation failed, index sync failed, or git ended
`failed`/`conflict` — or git ended `committed` with a non-null warning
reason (e.g. pending not cleared). `published` is true when document or
navigation published, index synced, OR git committed (so a git-only
retry becomes `published`, not `unchanged`). Stage errors are sanitized
by `stageFailure`: the code must match `^[a-z0-9_]{1,64}$` (else
`publication_failed`) and the message comes from a fixed safe map
(`stale_write`, `conflict`, `unsafe_path`, `invalid_content`,
`invalid_request`, `forbidden`, `publication_failed`,
`publication_locked`, unknown safe code → 'publication stage failed') —
never external `error.message` or absolute paths. A document write
failure (before any document is published) throws; no document bodies
and no absolute root paths appear in the result.

## Idempotency and concurrency

- Retrying the same request converges: desired-state check before the
  revision check; snapshot stage skipped when the stored snapshot
  already equals the target; navigation is recomputed on every call, and
  a retry after a partial navigation or index failure completes the
  missing navigation and index-sync stages and re-syncs a stale or
  missing derived snapshot (via `syncMarkdownMemory` over the complete
  discovered area list with the CAS `expectedRevision` bound before any
  writes). A git-only failure, conflict or guard keeps the durable
  pending intent under `_meta/knowledge-publication-pending.json`;
  retrying the unchanged request resumes it through the real git module
  and commits the already-published files while the disk bytes still
  match the recorded hashes — repairing a git-only failure (it becomes
  `published`). Pending state is private under ignored `_meta`, never
  tracked and never trusted: its paths are re-validated against the
  operation's allowed document paths on every use, so a planted or stale
  entry is refused before any commit (see Git policy); a committed
  result whose pending clear failed leaves a committed-with-warning
  residual. Cooperating writers are serialized by the mutex
  `<root>/_meta/locks/_knowledge-publication.mutex` via `withMutexAt`,
  created only after `ensureSafeDirectories` validated the lock
  directories; `MutexTimeoutError` becomes `publication_locked`.
- Non-cooperating writer races are narrowed by the CAS rechecks, not
  eliminated: create publishes via atomic exclusive hard link and can
  never overwrite; update still uses temp+rename, so a non-cooperating
  substitution in the narrow recheck-to-rename window is narrowed but
  not eliminated (same honest boundary as the snapshot store).

## Git policy (git.js)

`publishGitChanges(agentsRoot, area, pathPrefix, operation, id,
documentPath, entries, message)` publishes only the exact area-relative
paths this operation wrote, as entries `{ path, contentHash }`.
`documentPath` is the operation's target document repo path and must be
an area file path (`<pathPrefix>/<area>/…`, longer than the prefix, no
`_meta` segment) or it throws `forbidden`; allowed paths are exactly
`{documentPath, <pathPrefix>/<area>/index.md}` — an input entry outside
that set is `forbidden` ('git publication path is outside the operation
document paths'). Flow: (1) validate `documentPath`/entries; (2) refuse
`failed` when `agentsRoot` is not the bound project tree (`samePath`
against `boundAgentsRoot`); (3) read/validate the private pending state
`_meta/knowledge-publication-pending.json`: unreadable/malformed state,
or a planted/stale pending entry for `(area, operation, id)` with any
file path outside the allowed set (another note in the area, a nested
foreign `a/sub/…` path, or a private `_meta` file) is refused `failed`
with reason 'pending publication state is invalid' BEFORE any commit,
even when the recorded hash matches a real file on disk — local pending
state is never trusted; (4) merge input with the pending entry; empty
merged set → `not_needed`; policy `off` → `skipped`; `task` →
`deferred`; (5) for policy `current`, the critical section — pending
intent write → on-disk SHA-256 verification via no-follow `readTextFile`
(missing/changed → `conflict`, pending retained) → `taskCommitGuards`
(skip with a generic reason, never a raw guard message) → per path
`git check-ignore -q -- <cellPath>` (never `-z` with positional paths;
ignored → `skipped`) → per path
`git diff --cached --quiet -- :(literal)<cellPath>` (foreign staged
changes on our paths → `conflict`) → `commitTaskSnapshot` (root-tree
rebuild, CAS update-ref, prepared-index install; foreign staged entries
preserved, no index write before publication, no private `_meta` paths
committed) → pending clear — is serialized inside
`repositoryDeps.withGitMutex`, the same `_meta/locks/_git.mutex` lock
used by task-commit callers of `commitTaskSnapshot` (git.js does not
take the lock itself, its caller does); mutex failure → `failed` with
reason 'git publication could not be serialized'; `off`, `task`,
`not_needed`, the root-binding refusal and invalid-pending results
return before the mutex. The merged file list is re-normalized so each
file carries its real cell-relative path (`cellPath`); check-ignore,
the staged diff and `commitTaskSnapshot` receive cell paths, while
`committed` reports repo paths. Outcomes map to
`committed`/`conflict`/`failed` with ONLY safe fixed reason strings —
never external reasons, stderr or paths; `committed` clears pending
(failure to clear still returns `committed` with a warning reason);
`failed`/`conflict`/`skipped` keep pending. Retrying with `entries: []`
resumes the pending intent only while the disk bytes still match the
recorded hashes — a prior failure or conflict is never masked, and
foreign or substituted work is never committed; git command failures
surface as git status `failed` (result `partial`), never thrown
crashes.

## Errors

| Code | Meaning |
| --- | --- |
| `invalid_options` | options not an object or contains unknown keys |
| `invalid_context` | bad context shape/owner/agent or specialist/area mismatch |
| `invalid_request` | unknown request key, bad `area`/`kind`/`key`, bad content or revision in `publishTextFile` |
| `forbidden` | specialist outside its own area, a target path whose real discovered area differs from the authorized area, or a git publication path outside the specialist area or the operation document paths |
| `area_not_found` / `invalid_path` / `invalid_content` | area not discovered / bad path segments / file not valid UTF-8 |
| `unsafe_path` | symlink/non-regular/dir target, changed identity, unsafe stored snapshot or unsafe private directory step |
| `stale_write` | CAS mismatch, or a create race where the target appeared (`EEXIST`) |
| `publication_locked` | publication mutex timed out |
| `publication_failed` | other filesystem/publication failure (cause preserved) |
| `invalid_root` | agents root missing or not a real directory |

Planner errors propagate unchanged (`KnowledgeWriteError`,
`MarkdownDocumentError`, `MarkdownIndexError`, collector's
`PortableMemoryError`); stage errors in partial results become sanitized
`{code, message}` pairs (see Result shape).

## Tests and CI verification

Seven test files live under `dev/test/unit/core/process/knowledge-publication/`:
`fixtures.js`, `publication.test.js`, `git.test.js`, `git-real.test.js`,
`service.test.js`, `service-recovery.test.js`, `service-review.test.js`.
The mocked suites use temp roots, injected seams and a fake git runner —
never a real repository, git binary or model. `git-real.test.js` runs
real Git against a temporary project and is CI-only (skipped when git is
unavailable), covering foreign staged preservation, no private `_meta`
commit, staged conflict plus pending retry, and root binding refusal. It
is autonomous for commit identity in CI: the child process environment
carries GIT_AUTHOR_NAME/EMAIL and GIT_COMMITTER_NAME/EMAIL,
GIT_CONFIG_NOSYSTEM=1 and HOME set to the temp project; owner/global git
config is never read as a dependency or modified. Suites require 100%
line/function coverage of the new files (Node 22+ gate); files respect
the 500-line and 7-entry structure limits. Authoring was static-only: no
local commands or tests were run; verification is CI-only via `npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure` and `npm run check:artifacts`.

## Limitations

- The service has no MCP code of its own ([mcp.md](mcp.md)); no routing, workflow, impact or
  §6–7 changes. The CLI wrapper (`knowledge save|link|archive`,
  `decision record`, #91) is documented in
  [knowledge-write-cli.md](knowledge-write-cli.md). Cross-area link target lookup reads all discovered
  areas, but only the authorized area is ever written. Archive is
  metadata only — no disk move; update paths stay fixed (no
  move/rename).
- Non-cooperating writer races are narrowed, not eliminated: create
  cannot overwrite (atomic exclusive hard link), but an update's
  recheck-to-rename window remains; there is no `fsync`. Git publication
  covers only paths written in the current invocation, merged with the
  durable pending intent under `_meta/knowledge-publication-pending.json`
  (private, ignored, never tracked, never trusted); a `committed` result
  whose pending clear failed leaves a committed-with-warning residual;
  publication is refused when the given `agentsRoot` is not the bound
  project tree; pending resumption re-validates pending paths against
  the operation's allowed document paths and verifies disk bytes against
  recorded hashes, and if pending state cannot be read or updated,
  publication fails rather than committing unverified content.
- Stage errors in results carry only sanitized fixed messages; raw
  external error text and absolute paths never leave the service. No
  model, network or clock beyond filesystem revision/content; the
  navigation `index.md` at the area root is not collected into the
  derived snapshot (collector's allowed layout).
