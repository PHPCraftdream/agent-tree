```ktav agent-tree-metadata
format: 1
id: doc-80d3b530-f648-95e6-6190-13b90d4fd654
key: checkpoint
owner: owner
kind: checkpoint
links: [
    doc-3e4f7f24-41f7-4d9f-8758-5e9ff781e6b3
]
sources: []
superseded_by: null
verified: null
```
<!-- agent-tree-checkpoint:start -->
goal: Engine core works the same under every harness
done: [
    coverage gate at 100 percent
    shared git
    detached runs and cancel
    Codex sandbox fix merged and promoted
    all notes checked against the code
    repeated live Codex run reached a closed brief
    recovery show names why git was not checked (task 123)
]
decisions: [
    codex-works-inside-agents
]
verification: report.test.js 8 of 8 and sandbox.test.js 4 of 4 locally; the CI matrix runs in the pull request of task 123
next_step: Clean the charter: tasks 45, 55 and 63 are listed as open on branches that no longer exist
<!-- agent-tree-checkpoint:end -->
