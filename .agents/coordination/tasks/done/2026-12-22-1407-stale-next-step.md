# Say when a checkpoint's next step may already be done

Observed 2026-12-22: the checkpoints of all three areas named a next step that had been finished and
merged since. `recovery show` prints "N commit(s) since" only far below, in the Git block, and counts
the engine's own memory commits too.

Goal: next to `next step`, show how many commits changed files outside the agents tree since the
checkpoint was committed, and tell the reader to compare before following it.

Acceptance:
1. Commits that touch only the agents tree are not counted.
2. No line when nothing changed or Git cannot tell.
3. The same line reaches the `session new --memory` message.
4. json-v2 and MCP are unchanged.

<!-- agent-tree-close:start fd0144d827595d80ac6dad5541f54efeedf8c166d099d3deba5b8daeac25487e -->

---

## Report (2026-12-22 14:13)

`recovery show` and the memory launch message now print, under `next step`, how many later commits
changed project files, with the range to compare. Commits that touch only the agents tree are not
counted; nothing is printed for zero, an uncommitted checkpoint, no next step or no Git.

Where memory helped or misled in this task:
1. Misled: all three checkpoints were out of date. Two named finished steps. For `backend` half was
   done, and only the old conversation showed that the live Codex run had not been repeated.
2. Misled: 4 of 13 documents with metadata and 11 of 12 notes without it held outdated or unclear statements.
   The prompt journal note said that prompts go to Git by default, which stopped with format 6.
3. Helped: the notes named the modules and rules to check, so checking them took little searching.

CI had not run when this was closed.

## Executor claim

~~~ktav
checkpoint: doc-aa851a7c-9fb1-0856-5be7-9321b0c80dfe
revision: c0fb7bfca2fefa87976370c24ff1c85056d73c45bed7c491a7214c2a240382d8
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
~~~

## Acceptance

~~~ktav
by: owner
verification: report.test.js: 8 of 8 passed; recovery show on the real tree printed the line for all stale areas; structure and artifact checks passed
ci: absent
no_knowledge_update: the behavior is described in recovery.md and the command reference, no note holds it
~~~

<!-- agent-tree-close:end -->
