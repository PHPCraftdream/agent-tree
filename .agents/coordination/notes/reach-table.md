# Agent node reach: table and rule per class

Enforced by `reachOf` and `refuseOutOfReach` in `lib/foundation/state/caller.js`, checked in the dispatcher before the node is read. Refusal: exit 1. The owner is never restricted. This is a guard rail, not a sandbox (charter decision 16).

## Classes

1. **Strict descendants only**: `send`, `relay`, `delegate task`, `delegate area` (direct child only), `area approve|refuse`, `task open|done|resolve`, `retire`.
   Rule: each command acts on another node below the caller (a message, a brief, a request decision, a retirement). A node cannot act on itself through these. Consequences: no self-send; no decision on its own area request; `task done` on its own brief is refused because the owner or the parent closes it.
2. **Own node or descendant**: `session new|close|list`, `task list`, `compact`.
   Rule: manage the sessions and context of its own node and the nodes below it.
3. **Own node only**: `up`, `request-limit`, `area list` (no address = its own view).
   Rule: the agent speaks for itself. `up` and `request-limit` go from its own position to its senior. Without an address, `area list` shows its own requests and its direct children's.
4. **Reads, subtree refusal message**: `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`, `contacts list`. Without an address the list-style reads cover the agent's own subtree.
   Rule: reads answer only for the agent's subtree.
5. **Scoped read**: `subtree [address]` (exit 1 outside the subtree).
   Rule: the check is a segment-boundary prefix run before existence, so an out-of-scope address does not reveal whether it exists (decision 15).
6. **Owner-only** (agent refused, exit 1): `new`, `config set`, `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, `contacts add|remove`, any `--policy`.
   Rule: these change the tree's shape, its configuration or budget, forced lock state, or orphan outcomes. The owner decides them.
   Exception: `area approve` lets an agent create a node, through the internal birth path, not the `new` guard (decision 18). `new` stays owner-only for agents.
7. **Not confined**: `config get`, `migrate --check`.

## Verification

- In-process rules test and spawned CLI test: `dev/test/e2e/lifecycle/` (area rules) and the reach-table unit test in `dev/test/unit/entry/`.
- Live on real claude (parent, 2026-12-09): delegation to a child allowed; delegation outside the subtree refused; owner-only list, read limits and `up`/`request-limit` on self all in force.
- Not verified: reach for commands and nodes beyond those cases.
