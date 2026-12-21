# Knowledge impact: core, CLI and CI portable-documents check (#83, #89)

This page documents §10 of [portable-memory.md](../design/portable-memory.md#p10)
— mapping Git working-tree changes onto the derived Markdown index to report
affected documents, owners and unlinked paths. The #83 core
[`impact.js`](../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js)
is unchanged; the #89 integration adds the owner-only CLI, the JSON v2
projection and the GitHub CI portable-documents check. The integration lives in
the [`knowledge-impact`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact)
folder ([`service.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/service.js),
[`command.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/command.js),
[`projections.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/projections.js),
[`ci.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/ci.js),
[`index.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js)),
the check script [`dev/checks/portable-memory.js`](../../../dev/checks/portable-memory.js)
and the workflow [`ci.yml`](../../../.github/workflows/ci.yml). It builds on
#85 discovery and #82 collection (see
[portable-memory-index.md](portable-memory-index.md)) and the #87 integrity
layer (see [portable-memory-integrity.md](portable-memory-integrity.md)),
changing neither layer's behavior.

## Core contract (`impact.js`, #83, unchanged)

Public exports: `KNOWLEDGE_IMPACT_VERSION = 1`, `KnowledgeImpactError` (with a
stable `code` and optional `cause`), the call-time `knowledgeImpactDeps` seam
(`{ spawnSync }`), `readGitChanges`, `computeKnowledgeImpact` and
`readKnowledgeImpact`. The module is strictly read-only: no file or snapshot
writes, no mutation of inputs, no model, no network, and `verified` is copied
unchanged — a file change is never treated as a confirmation, and `index sync`
never refreshes the review mark either.

- Git is spawned without a shell using Buffer stdout, an allowlisted child
  environment (fixed `GIT_CONFIG_NOSYSTEM=1`, `GIT_OPTIONAL_LOCKS=0`,
  `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`; only POSIX
  `PATH/HOME/TMPDIR/TMP/TEMP` and Windows `PATHEXT/SystemRoot/WINDIR/ComSpec/
  USERPROFILE/HOMEDRIVE/HOMEPATH` are inherited; all inherited `GIT_*` and
  `XDG_CONFIG_HOME` are excluded).
- `readGitChanges` validates arguments first (`invalid_repository`,
  `invalid_base`), resolves the base to a commit OID
  (`rev-parse --verify --quiet --end-of-options <base>^{commit}`; anything
  else is `unknown_base`, never silently substituted), then diffs the resolved
  OID against the working tree (`--no-pager -c core.quotepath=false diff
  --name-status -z --find-renames --find-copies --no-ext-diff --no-textconv
  --no-color <oid> --`): staged plus unstaged tracked changes; untracked files
  are excluded. Output must be strictly valid UTF-8 and NUL-terminated
  (otherwise `invalid_git_output`); a spawn error or nonzero diff exit is
  `git_failed`; `computeKnowledgeImpact` validates the change records
  (`invalid_changes`).
- Mapping: a rename involves both endpoints (`from` and `path`), a copy only
  the destination `path`, deletions and additions are mapped normally. Result
  shape: `{ version, ok, findings, integrity, documents, owners, changes,
  unlinkedPaths }`. `findings` is the integrity findings array plus one
  `possibly_stale` warn per affected document; only severity `error` makes
  `ok` false. `unlinkedPaths` are changed paths cited by no document — distinct
  from owner gaps (`unknown_owner`) and missing sources (`missing_source`).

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

## Integration service (`service.js`)

`inspectKnowledgeImpact(agentsRoot, repoRoot, options)` with call-time
`knowledgeImpactServiceDeps` (`discoverAreas`, `collectDocuments`, `readImpact`,
`buildIndex`). Options: `{ base, owners?, sources? }`. All validation happens
BEFORE any dependency or filesystem work: non-object options refuse
`PortableMemoryError('invalid_options')`; a bad `repoRoot` refuses
`KnowledgeImpactError('invalid_repository')` and a bad `base` (empty, over 1024
characters, whitespace/control characters or a leading dash)
`KnowledgeImpactError('invalid_base')`. Known lists are normalized up front:
`null`/`undefined` mean facts unavailable, `[]` is authoritative empty, otherwise
a non-empty string array is deduplicated and sorted (anything else refuses
`invalid_options`).

The service then discovers all allowed areas (`discoverAllowedAreas`), collects
documents (`collectMarkdownDocuments` with the default `.agents` prefix), calls
`readKnowledgeImpact`, and builds the markdown index once to compute
`ownerlessAreas`: areas with no `status: 'metadata'` index record attributed by
the LONGEST `.agents/<area>/` path prefix. Legacy and invalid documents
contribute no owner, so their area can appear ownerless; `ownerlessAreas` is
informational only. The return is the core result spread plus `areas` and
`ownerlessAreas`. The service never reads or writes the snapshot, never edits
documents or `verified`, and uses no model.

## CLI command (`command.js`)

Owner-only via `ownerOnlyName` returning `knowledge impact`
([`caller.js`](../../../skills/agent-new/assets/lib/foundation/state/caller.js)):
an agent caller is refused exit 1 before any work; there is no separate reach
rule. Wiring: `COMMAND_FLAGS.knowledge = { impact: ['base', 'owners', 'sources'] }`
in [`args.js`](../../../skills/agent-new/assets/lib/foundation/state/args.js),
`case 'knowledge'` in
[`dispatch.js`](../../../skills/agent-new/assets/commands/dispatch.js), and
`SUBCOMMANDS.knowledge = { verbs: ['impact'], addressOperand: null }` in
[`json-v2.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/json-v2.js).
Default root is `AGENTS_ROOT`, `repoRoot` defaults to `projectDir`; operands
must be exactly `impact`.

Usage: `Usage: knowledge impact --base <ref> [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]`

- A missing, boolean or blank `--base` refuses `knowledge_invalid_request`
  with usage (exit 1). `--owners`/`--sources`: absent = facts unavailable,
  `""` = authoritative empty list, otherwise a comma-separated list; a boolean
  flag value refuses `invalid_request`.
- Domain errors (`PortableMemoryError`, `KnowledgeImpactError`) map to
  `knowledge_<code>` pre-call refusals (exit 1) — invalid_request/options/
  scope/root/path/incomplete_scope/invalid_base/invalid_repository/unknown_base
  report `safe_next_action: correct_request`, anything else
  `inspect_state_no_retry`; unknown error classes propagate. There is no
  `--json`.

Text output is exact:

```text
Knowledge impact: ok|findings (N area(s), C change(s), D affected document(s), E error(s), W warning(s))
  ownerless areas: <comma-list|none>
  unlinked paths: <comma-list|none>
  <kind> <from -> path|path>: documents=<comma-list|none> owners=<comma-list|none>
```

Renamed and copied changes print `from -> path`; all other kinds print
`path` only.

followed by one line per finding — `possibly_stale` prints
`code (severity): path=... owner=...`, integrity codes print exactly as the
integrity command formats them (`duplicate_id ... id=... paths=...`,
`path_case_conflict ... paths=...`, `invalid_document ... path=... reason=...`,
link codes `... path=... target=...`, `unknown_owner ... path=... owner=...`,
`missing_source ... path=... source=...`, bare `code (severity)` for
`index_mismatch`). Warnings only exit 0; any error finding prints the findings
then exits 1 with an empty message. Refusals print
`Knowledge impact refused (<code>): <message>` (usage for a malformed request)
after the pre-call refusal envelope.

## JSON v2 projection

Under `--output-format json-v2` the envelope command is `knowledge impact` with
`ids: {}`. The envelope outcome is `success`, with
`reason_code: knowledge_impact_ok` (exit 0, `safe_next_action: none`) or
`reason_code: knowledge_impact_findings_present` (exit 1,
`review_findings_no_automatic_fix`), always `work_started: false`,
`partial: false`, `paid_stage: 'not_started'`. Refusals are `pre_call_refusal`
with `knowledge_<code>`. The projected result allowlist is exactly:

```text
{ ok, findings, documents: [{ path, id, owner, kind, ambiguous, verified, matchedSources }],
  owners, changes: [{ kind, path, from, documents, owners }],
  unlinkedPaths, areas, ownerlessAreas }
```

Rows are re-validated by
[`projections.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/projections.js)
(finding codes, severities, `doc-…` UUID ids, safe relative paths, portable
owner labels, source paths, safe area addresses, `verified` shape): malformed
rows are dropped, missing/non-array lists project to `[]`, an invalid
`verified` normalizes to `null`. `integrity`, `version`, `base`, document
contents, prompts, profiles, private or absolute paths and every extra field
are dropped. Routing is wired in
[`result-projections.js`](../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js)
(both `projectResult` and `machineResult`), which stays exactly 500 lines.

## CI check

The [`ci.yml`](../../../.github/workflows/ci.yml) test job checks out with
`fetch-depth: 0` and gained a last step `Portable memory documents` with
`KNOWLEDGE_IMPACT_BASE: ${{ github.event.pull_request.base.sha || (github.event.before && github.event.before != '0000000000000000000000000000000000000000' && github.event.before) || github.sha }}`
(PR base, or a non-zero push `before` sha, or HEAD) running
`node dev/checks/portable-memory.js`. Existing permissions (`contents: read`),
triggers, matrix, timeout and all previous steps are unchanged; no secrets and
no new permissions. The script takes `--base <ref>` or `KNOWLEDGE_IMPACT_BASE`
and calls `runKnowledgeImpactCheck(process.cwd(), base)`.

[`ci.js`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/ci.js):
`hasAgentsTree` lstats `<project>/.agents` — only ENOENT means no installed
tree (`Portable memory check: no .agents tree; skipped`, exit 0); an existing
`.agents` (including a symlink or plain file) is checked fail-closed.
`runKnowledgeImpactCheck` calls `cmdKnowledge` with root `<project>/.agents`
and repoRoot the project; an `EngineDie` message is printed to stderr and its
exit code returned, a non-`EngineDie` error is rethrown.

In CI, clean clones have no `_meta` snapshot or passports: the impact path
never reads the snapshot, so a missing cache is not a document defect (no
`index_mismatch` is fabricated). Structural document errors block (exit 1);
`possibly_stale` / `missing_source` warnings warn only and still exit 0; a
missing or unresolvable base is an explicit failure, never a clean pass. The
check only reads (discovery, collection, read-only git) and never writes or
starts agents or models.

## Worked example (static, illustrative — not a recorded run)

Task #43 Git module. Suppose the memory tree has a metadata note at
`.agents/backend/notes/task-commit.md` (id
`doc-11111111-1111-4111-8111-111111111111`, key `task-commit-notes`, owner
`backend`, kind `note`, sources
`[skills/agent-new/assets/lib/foundation/git/task-commit.js]`, verified
`{ at: 2026-12-21, revision: git-fb66293, by: backend }`), and the working
tree modifies `skills/agent-new/assets/lib/foundation/git/task-commit.js` plus
an unlinked `skills/agent-new/assets/lib/foundation/git/other-helper.js`, with
two areas discovered (`backend`, and ownerless `backend/helper`). Text output:

```text
Knowledge impact: ok (2 area(s), 2 change(s), 1 affected document(s), 0 error(s), 1 warning(s))
  ownerless areas: backend/helper
  unlinked paths: skills/agent-new/assets/lib/foundation/git/other-helper.js
  modified skills/agent-new/assets/lib/foundation/git/other-helper.js: documents=none owners=none
  modified skills/agent-new/assets/lib/foundation/git/task-commit.js: documents=.agents/backend/notes/task-commit.md owners=backend
  possibly_stale (warn): path=.agents/backend/notes/task-commit.md owner=backend
```

Change lines are sorted by path, so `other-helper.js` precedes
`task-commit.js`. The compact JSON v2 envelope/result for the same state is
abridged — `coverage` is omitted here:

```json
{
  "command": "knowledge impact",
  "schema": 2,
  "outcome": "success",
  "exit_code": 0,
  "reason_code": "knowledge_impact_ok",
  "ids": {},
  "safe_next_action": "none",
  "work_started": false,
  "partial": false,
  "paid_stage": "not_started",
  "result": {
    "ok": true,
    "findings": [
      { "code": "possibly_stale", "severity": "warn",
        "path": ".agents/backend/notes/task-commit.md", "owner": "backend" }
    ],
    "documents": [
      { "path": ".agents/backend/notes/task-commit.md",
        "id": "doc-11111111-1111-4111-8111-111111111111", "owner": "backend",
        "kind": "note", "ambiguous": false,
        "verified": { "at": "2026-12-21", "revision": "git-fb66293", "by": "backend" },
        "matchedSources": ["skills/agent-new/assets/lib/foundation/git/task-commit.js"] }
    ],
    "owners": ["backend"],
    "changes": [
      { "kind": "modified", "path": "skills/agent-new/assets/lib/foundation/git/other-helper.js",
        "from": null, "documents": [], "owners": [] },
      { "kind": "modified", "path": "skills/agent-new/assets/lib/foundation/git/task-commit.js",
        "from": null, "documents": [".agents/backend/notes/task-commit.md"], "owners": ["backend"] }
    ],
    "unlinkedPaths": ["skills/agent-new/assets/lib/foundation/git/other-helper.js"],
    "areas": ["backend", "backend/helper"],
    "ownerlessAreas": ["backend/helper"]
  }
}
```

`verified` is copied unchanged — the modification does not refresh the review
mark. Renames and deletions are handled by the core (a rename involves both
endpoints so both sides link the citing documents; a deletion affects the
notes citing the removed source; a copy stales only the destination). Silence
is not confirmation: no output about an area or document is not proof of
knowledge freshness.

## Tests and CI verification

Existing core tests:
[impact.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/impact.test.js)
and
[impact-git.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/impact-git.test.js).
New #89 unit tests:
[service.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/knowledge/service.test.js),
[command.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/knowledge/command.test.js),
[projections.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/knowledge/projections.test.js)
and
[ci.test.js](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/knowledge/ci.test.js);
end to end
[impact-cli.test.js](../../test/e2e/cli-v2/impact-cli.test.js). Coverage spans
option/root/base validation, owner-only rights, exact text and JSON v2 privacy,
clean-clone safety (no writes, no snapshot read, no `verified` edits), warnings
vs blocking errors, renames and deletions, ownerless areas, the missing-tree
skip, missing/unknown base and a structural CI failure. The unit tests target
the 100% line/function coverage gate for the new files. Structure budget: the
`knowledge-impact/` folder holds 5 files, the knowledge unit tests live in
`portable-memory/index/knowledge/` (4 files; `index/` has 3 entries),
the e2e `cli-v2` directory stays within its 7-entry limit (6 entries),
[`dev/checks`](../../../dev/checks) holds 1 file (keeping `dev/` at 4
directories), and `result-projections.js` remains exactly 500 lines. CI gates:
`npm test`, `npm run test:coverage`, `npm run check:tests`,
`npm run check:embedded`, `npm run check:structure`, `npm run check:artifacts`.
#89 verification is CI-only and static-only: no local commands or tests were
run. See [tests.md](tests.md) for the gates.

## Limitations

- The CLI refuses a missing `.agents` root (`incomplete_scan`); the CI wrapper
  instead skips projects without an installed tree.
- No snapshot comparison or repair: `index_mismatch` is not checked here (use
  `integrity check`).
- Owner/source integrity checks run only when the known lists are supplied;
  CI passes none, so only structural and staleness findings appear there.
- `ownerlessAreas` is informational; `possibly_stale` is warning-only.
- The git diff covers tracked working-tree changes from the resolved base;
  untracked files are excluded.
- No model or agents are involved at any layer.
