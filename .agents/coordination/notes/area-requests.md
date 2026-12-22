```ktav agent-tree-metadata
format: 1
id: doc-53975ebc-064e-410d-8997-7d9034326f8f
key: area-requests
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/lifecycle/area/request.js
    skills/agent-new/assets/lib/lifecycle/area/decide.js
    skills/agent-new/assets/lib/lifecycle/area/list.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Area requests: protocol

An agent asks for a NEW node directly below itself. The node is created only after a senior decides. No waiting: the request exits 5, a later command decides, and the requester learns the outcome afterwards (charter decision 20).

## Request (`delegate area`, agent caller only)

- Form: `delegate area <address> --role "<responsibility>" [--model <name>] [--effort <level>] [--from <source-address>] [--backend <name>] [--backend-opt key=value ...] [--reason "..."] [--json]`. The backend defaults to that of the requester's `main` session. With `--handoff` it is a transfer of notes with its own operation id: see `area handoff`.
- `<address>` must be a direct child of the caller.
- Preflight is the same as `new` (shared `preflightBirth`): address validity, duplicate, retired parent, `depth_max` of the new node, `fanout_max` of the caller, backend/model/effort options. A request that would fail is refused with the exit code and message `new` would give; nothing is recorded.
- `--from` is limited to the requester's own subtree.
- On success: a pending entry (`kind: "area"`) in the requester's passport `pending_requests`; a prompt-journal record `kind: area_request` from the requester to its senior; a line naming who decides and the exact approve/refuse commands; exit 5.
- The owner calling `delegate area` is refused with a pointer to `new`.

## Who decides

- Owner: always.
- Agent: only as the requester's direct parent (its senior). Never its own request.
- Request from a root node (top-level): owner only.

## Listing (`area list [address] [--json]`)

- Agent: its own requests and those of its direct children.
- Owner: all, or those of the given address and its direct children.

## Approve (`area approve <new-address> [--model] [--effort] [--backend] [--backend-opt]`)

- Re-checks every limit at approval time (limits may have changed).
- Births the node through `birthNode` as the requester's child, with the birth message and cost accounting of `new`, under the usual budget admission.
- Removes the pending request; journals `area_decision` with outcome `approved` and the cost; prints the same result lines as `new`.
- Birth failure: the request stays pending; the error is reported as `new` would report it.
- Target cell busy (session lock): exit 7, never a wait. The decider's own session lock is never touched.

## Refuse (`area refuse <new-address> --reason "..."`)

- Removes the pending request; journals `area_decision` with outcome `refused` and the reason; creates nothing; exit 0.

## Records and exit codes

- Records: `area_request` (requester's cell), `area_decision` (decider to requester; both cells on the chain when the prompt journal is on).
- Exit codes: 0 success; 5 pending; 7 busy lock; 1 refusals (scope, owner-only, decider not allowed); other validity errors as `new`.
- Requester's outcome: its own prompt copies and `subtree` (the node exists when approved). No automatic wake.

## Format

- Pending entries with `kind: "area"` bump the tree to format 4: an older engine would show them as limit requests (charter decision 13). The backend fields on an entry came with format 5.

## Verification

- Unit tests (request checks, recording, who decides, approve re-checks, birth failure keeps request, refuse record, listing rules, `depth_max` boundary, root requester) and e2e tests in `dev/test/e2e/lifecycle/`.
- Live on real claude (parent, 2026-12-09): request exit 5; the requester could not approve its own request; owner approval created the node; `area_request` and `area_decision` written.

## Open

- `area approve|refuse` have no `--json`. Whether the senior needs it is unknown.
