# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T22:17:38+01:00
- chain: coordination
- task slug: cleanup-coordination
- brief file: tasks/2026-12-09-2117-cleanup-coordination.md
- caller: owner

---

Task #53 (coordination part): remove three inconsistencies between engine versions.

Your git worktree: `worktrees/cleanup-coordination` on branch `bugfix/cleanup-coordination` (path relative to the project root; from your cell it is `../../worktrees/cleanup-coordination`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push. You may run YOUR OWN changed test files one at a time under `capc 10 node --test <file>` and the three checks `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded` (never the whole suite, never `npm test`). Time box: finish within this call.

1. The cost footer line `[<node> | session: <id> | cost: $X | total for this node: $Y]` appears inside the `warnings` array of `send`, `up`, `relay` and `delegate task` `--json` documents. It is information, not a warning. Add a separate field `cost_footer` (string or null) to those documents, remove the footer from `warnings`, keep every other warning there, update `skills/agent/references/json-output.md`, the tests, and the CHANGELOG (Changed: a visible change of the JSON documents; the schema number stays 1 because a field is added and a misplaced item is moved, say so). The human text output stays exactly as it is.
2. The comment in `lib/coordination/locks-core/process.js` around lines 232 to 238 says a stranded `.reclaim` guard is cleaned only by hand, while `stealStaleGuard` (about line 353) recovers it automatically when the owner is dead. Read both and make the comment say what the code does, including the case where a manual clean is still needed (a live owner, or a corrupt guard).
3. The hint printed by `delegate area` and by the area request text says `approve with "node agent-tree.js area approve ..."`; the real invocation depends on where the engine lives. Make the hint use the engine's actual entry path in the same way other hints and the agent environment do (look at how `request-limit` and the prompt paragraph name the engine, and at `AGENT_TREE_ENGINE`), or the plain command `area approve <address>` without a made-up program name if no good source exists; keep one rule for all hints you touch.

Same change, no leftovers: tests, docs (`skills/agent/SKILL.md` if it quotes the hint, the knowledge page `dev/docs/knowledge/coordination.md` within 300 lines), the changelog. Keep every file within the structure gate.

Report back on task #53 (coordination): the files you changed, each item, the runs you made and anything unverified.

---
(Durable copy of this brief: tasks/2026-12-09-2117-cleanup-coordination.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
