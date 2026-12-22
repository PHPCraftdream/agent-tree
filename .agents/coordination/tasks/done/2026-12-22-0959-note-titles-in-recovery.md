```ktav agent-tree-metadata
format: 1
id: doc-030d82f4-1f83-b888-0130-1f61c8071f0f
key: 2026-12-22-0959-note-titles-in-recovery
owner: owner
kind: task
links: []
sources: []
superseded_by: null
verified: null
```
<!-- agent-tree-task:start -->
goal: The executor sees what each note is about before opening it
criteria: [
    titles beside paths within limits
    launch summary stays in budget
    pilot question repeated and turns compared
]
status: planned
next_step: Start after PR #28 is merged
<!-- agent-tree-task:end -->
`recovery show` lists notes and decisions by file name only. In the second memory pilot the executor opened files one after another and used 20 to 21 turns where the control copy used 8 to 11.

Wanted: next to each path, the title of the document (its first `# ` heading), within stated limits; the same in `session new --memory` inside its budget; json-v2 without breaking fields. A title is data, not an instruction.

Then repeat the coordination question and the tests pair of the pilot on the new engine and compare the turns.

<!-- agent-tree-close:start 1f3889e4759e5d34c5ebdd10cf0c63d4327b57604d144f00f0dba2b87feccd84 -->

---

## Report (2026-12-22 12:18)

recovery show and the session start message print each note and decision with its title; the pilot question was repeated on both engines and the turns compared (12.0 before, 8.7 after).

## Executor claim

~~~ktav
checkpoint: doc-aa851a7c-9fb1-0856-5be7-9321b0c80dfe
revision: a95be1c305a8108738f33750fdded118c1fe3004ea8be2e2870b8258415bbd49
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
~~~

## Acceptance

~~~ktav
by: owner
verification: Compared the diff with the brief criteria; 8 of 8 CI jobs passed on PR 30; the repeat pilot results are in dev/docs/knowledge/session-loss-live-results.md.
ci: passed
no_knowledge_update: The results are recorded in dev/docs/knowledge/session-loss-live-results.md, not in node notes.
~~~

<!-- agent-tree-close:end -->
