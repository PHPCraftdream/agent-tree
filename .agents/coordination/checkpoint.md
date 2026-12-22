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
    warning beside a next step older than project changes
    AGENTS.md leads new sessions to the memory
    all notes checked against the code
]
decisions: [
    files-are-the-memory
    format-7-rollback
    refusal-before-work
    control-by-epoch-and-token
    mcp-owner-is-explicit
]
verification: report.test.js passed locally with the new warning; the CI matrix runs in the pull request of task 116
next_step: Lead the next real task through the tree and note in its report where memory helped or misled
<!-- agent-tree-checkpoint:end -->
