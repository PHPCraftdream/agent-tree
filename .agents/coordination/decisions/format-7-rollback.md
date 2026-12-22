```ktav agent-tree-metadata
format: 1
id: doc-0244779c-dcd3-4a5b-9db2-8287867e52f5
key: format-7-rollback
owner: owner
kind: decision
links: []
sources: [
    skills/agent-new/assets/lib/views/cold/migrate.js
    skills/agent-new/assets/settings/migrate.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Undoing the move to format 7 is restoring a copy

Decision: before migrating a tree from format 5 to 7, take a verified full copy of `.agents` with `_meta`. Undo by restoring that copy together with the engine revision of that time.

Reason: `migrate --rollback` returns at most to format 6, and the engine used before understands only format 5. The restore was tried on a clone and matched exactly.

Rejected: relying on `migrate --rollback` alone; copying `_meta` with `cp -r` on Windows (it stopped with "Access is denied" and left a partial copy; `tar` plus a checksum comparison works).
