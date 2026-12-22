```ktav agent-tree-metadata
format: 1
id: doc-53046531-549b-41da-bf8a-c82b48117487
key: ci-first-job-then-matrix
owner: owner
kind: decision
links: []
sources: [
    .github/workflows/ci.yml
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# CI runs one job first, then the other seven

Decision: Ubuntu / Node 24 with the coverage gate runs first; the other seven jobs start after it passes. Watch the run (`gh run watch <id> -i 300 --exit-status`), not the pull request checks.

Reason: the runner queue is shared by all repositories of the account. Most failures show in the first job, so the rest no longer waste the queue.

Rejected: starting all eight at once; `gh pr checks --watch`, which can end after the first green job because the others do not exist yet.
