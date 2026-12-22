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
    live runs on four harnesses
    note titles and openable paths in recovery show
    help for every command
    area index kept current on task open and done
]
decisions: [
    files-are-the-memory
    format-7-rollback
    refusal-before-work
    control-by-epoch-and-token
    mcp-owner-is-explicit
]
verification: CI run 51044453180 on PR 30: 8 of 8 jobs passed
next_step: Show a telling line instead of a heading that repeats the file name (task 115)
<!-- agent-tree-checkpoint:end -->
