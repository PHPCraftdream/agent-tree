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
    Codex sandbox handled (PR #28)
]
decisions: [
    codex-works-inside-agents
]
verification: CI run 51013730428 on main: 8 of 8 jobs passed
next_step: After PR #28 is merged, promote the engine and repeat the Codex run on the promoted copy
<!-- agent-tree-checkpoint:end -->
