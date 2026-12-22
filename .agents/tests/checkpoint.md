```ktav agent-tree-metadata
format: 1
id: doc-da5ba291-ecfc-8088-abe0-6faabe901e85
key: checkpoint
owner: owner
kind: checkpoint
links: [
    doc-26904572-4641-4831-9bd0-788d05d7813a
]
sources: []
superseded_by: null
verified: null
```
<!-- agent-tree-checkpoint:start -->
goal: CI proves every change on Node 18.17-24 on Ubuntu and Windows
done: [
    coverage gate at 100 percent
    one job first and then seven
    second memory pilot and its repeat recorded
    live runs on four harnesses recorded
    all notes checked against the code
    parity check of CLI and MCP no longer fails on a minute boundary
]
decisions: [
    ci-first-job-then-matrix
    memory-comparison-needs-hidden-fact
]
verification: operations.test.js 6 of 6 locally, the new case failed before the fix; the matrix of PR 32 failed once on this flake (run 51079160076)
next_step: No open work: start from a new brief; judge the use of memory on real tasks and not on more artificial runs
<!-- agent-tree-checkpoint:end -->
