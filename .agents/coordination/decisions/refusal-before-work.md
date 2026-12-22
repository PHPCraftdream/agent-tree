```ktav agent-tree-metadata
format: 1
id: doc-3dbdeadb-1df1-42a6-b613-a6a049ea83ad
key: refusal-before-work
owner: owner
kind: decision
links: []
sources: [
    skills/agent-new/assets/lib/foundation/state/errors.js
    skills/agent-new/assets/lib/foundation/backend-call/json-v2.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# "Nothing was started" is said only where it is proven

Decision: a refusal is marked as made before any work (`pre_call_refusal`, `work_started: false`) only at a point where no write or model call can have happened. Everything else stays `unknown`.

Reason: the reader uses this mark to repeat a command safely. A wrong mark can repeat a paid call or an external action.

Rejected: deriving the mark from the exit code or the message text; marking a whole command as safe because most of its refusals are early.

Open: several refusals that do happen early are still `unknown` (tree format, usage errors of `send` and `delegate task`, `session close`, an unknown run id).
