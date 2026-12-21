# Knowledge impact core (#83)

This page documents the standalone readonly knowledge-impact core for §10 of
[portable-memory.md](../design/portable-memory.md#p10) — mapping Git working-tree
changes onto the derived Markdown index to report affected documents, owners and
unlinked paths — implemented in
[`skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js).
It is built on the existing derived-index core
[`buildMarkdownIndex`](../../../skills/agent-new/assets/markdown/derived-index.js)
documented in [markdown-index.md](markdown-index.md) and the existing integrity
layer `checkMarkdownIntegrity`
[`skills/agent-new/assets/markdown/integrity.js`](../../../skills/agent-new/assets/markdown/integrity.js)
documented in [markdown-integrity.md](markdown-integrity.md), and it changes
neither module's API, schemas nor behaviors.

Integration #68 owns the CLI/command wiring and the profile/area discovery; the
#83 change is exactly this one module plus tests plus this page, and nothing
outside the module changed.

## Read-only scope and guarantees

The core never writes files or snapshots, never mutates the input documents,
the built index, the change records or the options, never updates `verified`
(a file change is never treated as a confirmation — matching §10's "index sync
does not refresh the review mark"), and uses no models, no network and no
clock. Git is invoked read-only (Buffer stdout, allowlisted child environment,
never mutating the host env) and only after argument validation.

- Unlinked changed paths are not errors: they are reported separately in
  `unlinkedPaths` and are distinct from owner gaps (`unknown_owner`) and from
  unknown sources (`missing_source`).
- Warnings — including `possibly_stale` and the integrity warning
  `missing_source` — never make `ok` false; only structural integrity errors
  (severity `error`) do.
- Ambiguous or duplicate IDs remain separate affected documents per path and
  surface through the unchanged integrity `duplicate_id` finding, which is an
  error and fails `ok`.
- Legacy and invalid documents have no declared sources at all, so they are
  only surfaced through integrity findings, never as affected documents.

## Public exports

```text
KNOWLEDGE_IMPACT_VERSION = 1
class KnowledgeImpactError extends Error   // (code, message, cause?)
knowledgeImpactDeps = { spawnSync }        // mutable test seam, read at call time
readGitChanges(repoRoot, base) -> [{ kind, path, from }]
computeKnowledgeImpact(documents, changes, options = {}) -> impact result
readKnowledgeImpact(repoRoot, base, documents, options = {}) -> impact result
```

- `KnowledgeImpactError` carries `name: 'KnowledgeImpactError'`, a stable
  `code` and an optional `cause` (set only when a cause is provided).
- `knowledgeImpactDeps.spawnSync` is always read at call time, never the
  import binding, so tests can inject a fake and restore it in `finally`.
- `readGitChanges` validates arguments, resolves the base to an OID, diffs the
  resolved OID against the working tree, parses `--name-status -z` output and
  returns records sorted by `(path, kind, from)`.
- `readKnowledgeImpact` composes the two: it calls `readGitChanges` and feeds
  the records straight into `computeKnowledgeImpact`, with no extra writes and
  no extra Git invocations beyond those two calls.

## Input contracts

### documents

`documents` is the existing derived-index input: an array of
`{ path, content }` records. It is passed unchanged to `buildMarkdownIndex`;
all core validation and `MarkdownIndexError` codes
(`invalid_documents`, `invalid_path`, `duplicate_path`) propagate unchanged
and are not reimplemented. Integrity options are forwarded unchanged to
`checkMarkdownIntegrity` (`owners`, `sources`, `snapshot`); a non-object
`options` there still throws `MarkdownIntegrityError('invalid_options')` as
before.

### changes

Each change record is normalized to `{ kind, path, from }`:

- `kind` must be one of `added|modified|deleted|renamed|copied`; anything else
  throws `KnowledgeImpactError('invalid_changes')`.
- `path` must be a non-empty string without NUL. `from` must be `null` (or
  `undefined`, normalized to `null`) except for `renamed` and `copied`, where
  it must be a non-empty string without NUL and different from `path`.
- Records need not be sorted, and identical `(path, kind, from)` records are
  deduplicated (the input may repeat them); the normalized order is
  deterministic, sorted by `(path, kind, from)`.
- Unusual Git names — spaces, quotes, Cyrillic, newlines, leading dashes and
  even the prototype key `__proto__` — are accepted as-is; only NUL is
  rejected. Malformed input (non-array, non-object entries, wrong kinds,
  missing/NUL paths, bad `from` pairing) throws `invalid_changes` with the
  offending position in the message.
- Because metadata `sources` stays a strict portable ASCII schema, non-standard
  paths simply remain unlinked rather than triggering errors.

## Result shape

`computeKnowledgeImpact` and `readKnowledgeImpact` return a fixed-shape object:

```text
{ version, ok, findings, integrity, documents, owners, changes, unlinkedPaths }
```

- `version` is `KNOWLEDGE_IMPACT_VERSION` (currently `1`).
- `ok` is `true` if and only if no finding has severity `error`.
- `findings` is the unchanged integrity findings array plus one
  `{ code: 'possibly_stale', severity: 'warn', path, owner }` per affected
  document, all sorted deterministically.
- `integrity` is the unchanged `checkMarkdownIntegrity(documents, options)`
  result.
- `documents` lists affected metadata documents, sorted by path, one entry per
  metadata document path, each `{ path, id, owner, kind, ambiguous, verified,
  matchedSources }` with `verified` copied unchanged (an object, never
  rewritten). `matchedSources` is the sorted list of cited sources hit by a
  change.
- `owners` is the sorted unique owners of the affected documents only.
- `changes` maps each normalized change to `{ kind, path, from, documents,
  owners }`, sorted `(path, kind, from)`. Involved paths are matched against
  metadata `sources`: a rename involves both `from` and `path` (so `from` and
  `path` link the same change to the citing documents), while a copy involves
  only the destination `path` — the copy source must not stale a citing
  document and must not enter `unlinkedPaths` through the copy alone; a
  separate `modified` or other change on the source does affect it.
- `unlinkedPaths` is the sorted unique set of involved paths cited by no
  metadata document. They are never treated as errors and never flow into
  `owners`. Owner lookup for multi-source documents uses the built path map
  over the rebuilt index records.

Link matching uses an own-key check against the rebuilt index's `sources`, so
a prototype-named path cannot inherit a link from `Object.prototype`.

## Git adapter contract

`readGitChanges(repoRoot, base)` validates untrusted arguments before any
spawn: `repoRoot` must be a non-empty string without control characters
(otherwise `invalid_repository`); `base` must be a non-empty string of at most
1024 characters without whitespace, control characters or a leading dash
(otherwise `invalid_base`).

Git is always spawned without a shell as `spawnSync('git', argv, { encoding:
'buffer', ... })` with `windowsHide: true`, `maxBuffer: 16 MiB` and an
allowlisted child environment — the host `process.env` is never spread. Fixed
values are `GIT_CONFIG_NOSYSTEM=1`, `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`,
`GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`. Only allowlisted host variables are
inherited, matched case-insensitively on Windows with canonical casing in the
child: POSIX `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`; on Windows additionally
`PATHEXT`, `SystemRoot`, `WINDIR`, `ComSpec`, `USERPROFILE`, `HOMEDRIVE` and
`HOMEPATH`. All inherited `GIT_*` variables and `XDG_CONFIG_HOME` are excluded,
so hostile `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`,
`GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
`GIT_CONFIG_COUNT/KEY/VALUE`, `GIT_CONFIG_GLOBAL` and friends cannot redirect
or alter the read-only diff. A successful read makes exactly two invocations (an unresolved base stops
after one):

1. Base resolution: `rev-parse --verify --quiet --end-of-options <base>^{commit}`.
   The Buffer stdout is accepted only when it is strictly valid UTF-8 that
   trims to a 40- or 64-character lowercase hex OID; failure, nonzero status
   or a malformed value throws `unknown_base` — the reader never falls back to
   HEAD or to an empty result.
2. Diff: `--no-pager -c core.quotepath=false diff --name-status -z
   --find-renames --find-copies --no-ext-diff --no-textconv --no-color <oid> --`
   using the resolved OID, not the raw `base`. This compares the base commit to
   the current working tree: staged plus unstaged tracked changes; untracked
   files are excluded.

The diff stdout must be a Buffer; an empty Buffer means no changes. Any
non-empty output must end with a NUL byte — truncated output is rejected with
`invalid_git_output`, never partially parsed. Tokens are split on zero bytes
and each token must be strictly valid UTF-8: invalid UTF-8 or a lone NUL byte
throws `invalid_git_output`; names are never silently replacement-coalesced,
while valid unusual names (spaces, quotes, newlines, Cyrillic, leading dashes)
are preserved. Statuses map `A/M/D/T/R/C` to
`added/modified/deleted/renamed/copied` with `T` (type change) reported as
`modified`; rename/copy records must carry a numeric score and two distinct
non-empty path tokens. Unknown statuses (`U`, `X`, `B`), unexpected or
malformed scores, missing or empty paths, and identical `from`/`path` tokens
throw `invalid_git_output`. A spawn error or nonzero diff exit throws
`git_failed` (with `cause` for spawn errors).

## Errors

| Code | Source | Meaning |
| --- | --- | --- |
| `invalid_repository` | argument validation | `repoRoot` not a non-empty control-character-free string |
| `invalid_base` | argument validation | `base` empty, over 1024 chars, whitespace/control chars, or leading dash |
| `unknown_base` | base resolution | `base` did not resolve to a commit OID; never silently substituted |
| `git_failed` | spawn | spawn error of `git rev-parse` or `git diff` (with `cause`), or nonzero `git diff` exit (nonzero `rev-parse` is `unknown_base`) |
| `invalid_git_output` | parser | malformed/truncated `--name-status -z` output (non-NUL-terminated, invalid UTF-8 or lone NUL, unknown status, bad score, missing paths) |
| `invalid_changes` | normalization | malformed change records (non-array, wrong kind, NUL path, bad `from`) |

Existing `MarkdownIndexError` codes from the derived-index core and
`MarkdownIntegrityError('invalid_options')` from the integrity layer propagate
unchanged.

## Integrator contract (for #68)

The integrator, not this module:

- Collects `documents` elsewhere (for example from the #82 collector) and
  passes the explicitly confirmed scope; the module never reads Markdown files,
  snapshots, profiles or areas itself.
- Supplies known owners, known sources and a snapshot to the integrity options
  as available; omitting them disables the corresponding integrity checks
  rather than producing findings.
- Calls `readKnowledgeImpact(repoRoot, base, documents, options)` — or
  `readGitChanges` followed by `computeKnowledgeImpact` — and owns all
  presentation, text resolution and formatting.
- Treats `ok: false` (a structural integrity error) or a thrown refusal
  (including `unknown_base`, which must surface as an explicit failure, never
  as a clean pass) as blocking in CI/CLI; reports warnings without failing.
- Never treats unlinked paths as ownerless modules, never writes the index,
  documents or `verified`, and never launches agents from this scan.

## Worked example (static, illustrative)

Suppose `readKnowledgeImpact(repoRoot, 'main', documents)` includes a real
`agent-tree-metadata` Ktav document at path
`.agents/coordinator/notes/task-commit.md` (illustrative; every field below is
required by the existing contract in [markdown.md](markdown.md)):

````markdown
```ktav agent-tree-metadata
format: 1
id: doc-11111111-1111-4111-8111-111111111111
key: task-commit-notes
owner: backend
kind: note
links: []
sources: [skills/agent-new/assets/lib/foundation/git/task-commit.js]
superseded_by: null
verified: {
    at: 2026-12-21
    revision: git-fb66293
    by: coordination
}
```

# Task commit notes

Commit rules for the Git foundation module.
````

Suppose `readKnowledgeImpact(repoRoot, 'main', documents)` sees the diff
records (illustrative):

```text
modified  skills/agent-new/assets/lib/foundation/git/task-commit.js
modified  skills/agent-new/assets/lib/foundation/git/other-helper.js
```

The illustrative result fields (still a static example, not a live run):

- `documents` contains one entry: `{ path:
  '.agents/coordinator/notes/task-commit.md',
  id: 'doc-11111111-1111-4111-8111-111111111111', owner: 'backend',
  kind: 'note', ambiguous: false,
  verified: { at: '2026-12-21', revision: 'git-fb66293',
  by: 'coordination' }, matchedSources:
  ['skills/agent-new/assets/lib/foundation/git/task-commit.js'] }`.
- `owners` is `['backend']` — exactly the affected document's owner.
- `changes` contains the `task-commit.js` modification with
  `documents: ['.agents/coordinator/notes/task-commit.md']` and
  `owners: ['backend']`, and the
  `other-helper.js` modification with `documents: []` and `owners: []`.
- `unlinkedPaths` is
  `['skills/agent-new/assets/lib/foundation/git/other-helper.js']` — an
  uncited path, reported separately, not an owner gap and not an error.
- `findings` contains one `{ code: 'possibly_stale', severity: 'warn',
  path: '.agents/coordinator/notes/task-commit.md', owner: 'backend' }`; with
  no integrity findings, `ok` stays `true` and CI treats this as a warning.
- `verified` is copied unchanged: the file change does not refresh the
  review mark.

## Tests and CI verification

The regression suite is split into
[impact.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/impact.test.js)
— pure compute-contract tests for `computeKnowledgeImpact`: exact deterministic
result shape, mapping across mixed change kinds, rename-both and
copy-destination-only regressions, unlinked paths never becoming owners,
ambiguous duplicate IDs failing through
integrity, options and integrity propagation, prototype-name (`__proto__`)
safety, unusual Git names, empty baselines, read-only behavior against input
JSON snapshots and the full `invalid_changes` validation matrix — and
[impact-git.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/impact-git.test.js)
— Git adapter tests for `readGitChanges` and `readKnowledgeImpact` using a
fake injected through `knowledgeImpactDeps.spawnSync`: exact argv order, the
resolved-OID diff, mixed-status parsing, Buffer/NUL-termination and
invalid-UTF-8 regressions, hostile-environment isolation, argument refusals,
`unknown_base` handling, malformed output and the read-only invocation
contract; it also includes a real Git end-to-end test on a throwaway temporary
fixture directory in GitHub CI that never touches the working repository.
No test result is claimed here; this #83 change is
static-only authoring and no local commands or tests were run.

Structurally, the new code is one file under 500 lines and the test directory
stays within the seven code/folder entries limit; the 100% line and function
coverage gate remains in force. CI on the parent repository runs `npm test`,
`npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`,
`npm run check:structure` and `npm run check:artifacts`. No CLI, workflow,
profile-discovery or real `.agents`/settings changes are part of #83. See
[tests.md](tests.md) for the test runner and coverage gates.

## Limitations

- The module does not discover areas or profiles and does not read Markdown
  files or snapshots itself; the integrator supplies `documents`.
- It compares the resolved base commit to the current working tree — staged
  and unstaged tracked changes only — and ignores untracked files; it performs
  no Git history walking beyond the supplied base.
- Metadata `sources` keeps its strict portable ASCII schema, so unusual paths
  cannot be linked and only appear as unlinked paths. Copies affect only the
  destination path; the copy source never becomes stale or unlinked through
  the copy itself.
- The child Git environment is allowlisted and excludes inherited `GIT_*` and
  `XDG_CONFIG_HOME` variables; diff output is accepted only when strictly
  valid UTF-8 and NUL-terminated. Outside those boundaries, optional
  configuration or operating-system races are not claimed to be eliminated by
  this module.
- Integrity warnings remain warnings regardless of who supplied the known
  sets; the module adds no severity escalation of its own beyond the always-
  warning `possibly_stale`.
