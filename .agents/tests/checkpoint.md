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
    second memory pilot
    live runs on four harnesses recorded
]
decisions: [
    ci-first-job-then-matrix
    memory-comparison-needs-hidden-fact
]
verification: CI run 51017543301: 8 of 8 jobs passed
next_step: Repeat the pilot pair for tests with a prompt that does not mention AGENT_TREE_CALLER
<!-- agent-tree-checkpoint:end -->
