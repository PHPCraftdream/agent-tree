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
]
decisions: [
    codex-works-inside-agents
]
verification: Codex fix: checked in the real Codex sandbox without a model call; CI run 51062317573 on main: 8 of 8 jobs passed
next_step: Repeat the live Codex run on the promoted engine up to a closed task (paid: ask the owner first)
<!-- agent-tree-checkpoint:end -->
