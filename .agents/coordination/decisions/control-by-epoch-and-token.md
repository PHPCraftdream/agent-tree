```ktav agent-tree-metadata
format: 1
id: doc-613615d0-4831-4ef5-84e1-916aec3e2e01
key: control-by-epoch-and-token
owner: owner
kind: decision
links: []
sources: [
    skills/agent-new/assets/lib/work/tasks/recovery/claim.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Control moves by epoch and one-time token

Decision: control over a task or an area checkpoint is a claim with a growing epoch and a token shown once; only its hash is stored. A held claim moves with `--take-over <epoch>` after the new leader has checked that the former one stopped.

Reason: the end of a harness process does not prove that its workers stopped. After a takeover the former leader can no longer confirm anything.

Rejected: expiry by age or by process id (a live long run would lose control); storing the token in a document (it is committed).
