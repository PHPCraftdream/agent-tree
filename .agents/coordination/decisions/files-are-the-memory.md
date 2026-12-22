```ktav agent-tree-metadata
format: 1
id: doc-977a844c-47f9-4cbe-b5c1-f54f89415af5
key: files-are-the-memory
owner: owner
kind: decision
links: []
sources: [
    dev/docs/design/portable-memory.md
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Files are the memory; the index is derived

Decision: meaning, decisions, tasks and checkpoints live in Markdown under `.agents/<area>/`; engine settings live in Ktav. The local index in `_meta` is a projection that can be deleted and rebuilt.

Reason: a lost session or another harness must be able to continue with ordinary file tools, without the engine and without the old conversation.

Rejected:
- a database as the source of truth: it hides knowledge from other harnesses and from Git review;
- replaying native harness history: it is private, tied to one harness and does not survive a change of harness;
- JSON for engine settings: no comments, and settings were mixed with live state. External contracts (`package.json`, MCP, JSON v2, JSONL journals) stay as they are.
