# Task #39: handoff-to-clone integrator

`dev/test/e2e/portability/area-handoff-clone.test.js` is the externally controlled, real-entrypoint regression for the #39 workflow. It creates a temp fixture, spawns the shipped `agent-tree.js`, and uses isolated deterministic fake backends A and B. The test is auto-discovered; no workflow edits are required.

## Scenario and evidence

A real senior and parent are created. The parent receives an initial problem prompt; fake A responds by invoking the real `delegate area --handoff` CLI with `AGENT_TREE_CALLER=root/lead` and first-task stdin. The nested CLI must return the expected pending exit, leave the specialist unborn, and record the request. The test proves the private first-task canary is actually present in the sender's local `_meta/.../prompt-journal` before verifying it is absent from Git index/history.

The tree owner `root` performs the real approval. During first-task delivery fake A invokes the recipient's real acceptance command before returning successful task completion; it checks selected-only bytes and that no owner map exists before or during the unresolved task. The owner map appears after successful return. A completed approval retry adds no fake backend action. The senior then uses the allowed owner relay invocation to ask the specialist; A reads the selected handoff copy to answer.

The test exports portable node profiles through `profile export --apply`, commits fixture cell files to a real local repository with isolated Git configuration, checks index/history, and makes a genuine local clone. It verifies the cloned owner map/link and selected bytes, then confirms original bytes and removes only the source project tree before restore or B calls. The clone therefore cannot access original `_meta`, session state, or the A call log. Real profile restore/configure and `session new ... main --memory` run on both restored parent and specialist. Each initial B memory launch has a null resume ID and returns its own node-specific B session ID. The clone map is reparsed after source deletion to discover the specialist. A valid parent relay asks a question without embedding the answer; fake B follows the cloned map to read the selected note, answers from its bytes, and the parent's follow-up continues on its own fresh B identity. B's call log is separate from A's.

Git env is minimized and isolated (including system/global config disablement and command-scoped identity/signing); Windows retains only executable/platform variables required to run Git. The copied `claude.js` is replaced with a fail-closed no-network backend. Fake A/B implement the registry contract; only restrictive keys appear in `policyEnforced`, while advisory `initiative` stays in `policyKeys`. Restored finite budget caps are safe for deterministic zero-cost backends.

Private `_meta/area-handoffs` phase/receipt state and child passport operation markers are not asserted portable. Ordinary selected-copy, owner-map, and exported node-profile files are the portable records exercised. Exported portable profiles may be `node.json` (legacy trees) or `agent.ktav` (format-7 Ktav trees); readers accept both kinds and refuse when both exist for one address.

## Reproduction and CI-only verification (not run)

Focused command, documented but not run for this task: `node --test dev/test/e2e/portability/area-handoff-clone.test.js` from repository root. Prerequisites: supported Node.js (18.17 or newer) and Git on PATH; all repositories are temporary and local.

Protected CI verification remains Ubuntu and Windows × Node 18.17/20/22/24: `npm run test:coverage`, `npm run check:tests`, `npm run check:embedded`, `npm run check:structure`, and `npm run check:artifacts`. No local test/check/build/compile/lint or project/backend/model execution was performed.
