```ktav agent-tree-metadata
format: 1
id: doc-27c5d072-c7e3-4146-bab5-6bbbba26db94
key: list-json-shapes
owner: owner
kind: note
links: []
sources: [skills/agent-new/assets/lib/views/display/locks.js, dev/scripts/promote.js]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# List commands: --json shapes (task #60)

- Six commands print one schema-1 document: `locks list`, `contacts list`, `task list`, `session list`, `runs [address]`, `cost unresolved`. Rows sit under one plural key: `locks`, `contacts`, `briefs`, `sessions`, `runs`, `entries`.
- `scope` = the address the listing is for; agent without an address gets its own node; `null` = whole tree.
- Decided: `paths` always present (null when absent); `age_min` replaces `ageMin`.
- Decided: an agent's `locks list` (no address) no longer shows root-level mutex guards (`(root)` rows); the owner's view is unchanged.
- `promote.js` (`readLocks`) accepts both forms: the bare array of an older stable engine and the `locks` array of a schema-1 document. It does not read `cost unresolved`.
- Open: misplaced `--json <value>` on these six still lists everything (exit codes kept); the convention elsewhere refuses it with exit 1.
