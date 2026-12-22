```ktav agent-tree-metadata
format: 1
id: doc-aa851a7c-9fb1-0856-5be7-9321b0c80dfe
key: checkpoint
owner: owner
kind: checkpoint
links: [
    doc-977a844c-47f9-4cbe-b5c1-f54f89415af5
    doc-c78bd24d-c2e2-4442-a894-7d17a52a34b7
]
sources: []
superseded_by: null
verified: null
```
<!-- agent-tree-checkpoint:start -->
goal: Memory in files that survives lost sessions and a change of harness
done: [
    plan portable-memory sections 1-15
    tree migrated to format 7
    live runs on Claude Code and Codex and OpenCode and Rush
]
decisions: [
    files-are-the-memory
    format-7-rollback
    refusal-before-work
    control-by-epoch-and-token
    mcp-owner-is-explicit
]
verification: integrity check: 57 documents and 0 errors after the migration; CI run 51017543301: 8 of 8 jobs passed
next_step: Show what each note is about in recovery show, then repeat the pilot question
<!-- agent-tree-checkpoint:end -->
