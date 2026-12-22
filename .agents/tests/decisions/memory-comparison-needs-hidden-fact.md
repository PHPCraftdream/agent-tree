```ktav agent-tree-metadata
format: 1
id: doc-26904572-4641-4831-9bd0-788d05d7813a
key: memory-comparison-needs-hidden-fact
owner: owner
kind: decision
links: []
sources: [
    dev/docs/knowledge/session-loss-live-run.md
    dev/docs/knowledge/session-loss-live-results.md
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# A memory comparison needs a fact that only the notes hold

Decision: a run "with memory" against "without memory" counts only if the fact that decides the task is absent from the control copy (code, tests, docs, charter, Git history), the prompt hints at neither the answer nor the trap, and the result is checked mechanically.

Reason: in the first pilot two prompts contained the answer, the facts were also in the code and docs, and one run with memory never read it because of its permissions. Both copies gave the same results, which proved nothing.

Rejected: judging by how convincing the report sounds; counting a run that failed because of our own harness configuration as a result about memory.
