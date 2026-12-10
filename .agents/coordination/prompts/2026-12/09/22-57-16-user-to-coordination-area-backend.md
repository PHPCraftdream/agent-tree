# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T22:57:16+01:00
- chain: coordination
- task slug: area-backend
- brief file: tasks/2026-12-09-2157-area-backend.md
- caller: owner

---

Task #56 (coordination): `delegate area` and `area approve` can choose the backend, and every hint that names the engine uses one rule.

Your git worktree: `worktrees/area-backend` on branch `feature/area-backend` (path relative to the project root; from your cell it is `../../worktrees/area-backend`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push. You may run YOUR OWN changed test files one at a time under `capc 10 node --test <file>` and `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded` (never the whole suite, never `npm test`). Time box: finish within this call (your call timeout is 60 minutes).

Findings from your own guide (section 4.2 and your bug list); you decided to report, now fix:
1. `area approve` always births a `claude` node with no backend options (`lib/lifecycle/area/decide.js`). A request cannot name a backend, so the children of a rush or codex parent come out as claude. Fix: `delegate area` and `area approve` accept `--backend <name>` and repeatable `--backend-opt key=value`, validated exactly as `new` validates them (the backend module's own option validation, the model rule of rush/codex, `policyKeys`/`policyEnforced` admission). Default when none is given: the backend and backend options of the REQUESTER's `main` session, with one exception: the acknowledgement `policy-unenforced=ack` is never inherited; it can be given only by the owner, at `area approve` (an agent decider may not pass it, refuse with a clear message that names the keys), because accepting an unenforced restriction is the owner's decision. The request stores the backend and options that were asked for; a request that cannot pass admission for its backend is refused at request time, with nothing recorded, as other impossible requests are. `approve` re-checks everything at approval time and may override `--backend`/`--backend-opt`. The journal records `area_request` and `area_decision` carry the backend. `area list` and `--json` show it. Do the validation through the same function `new` uses; do not copy its code. `birth/impl.js` is at 452 lines of 500: put anything shared in a new module.
2. Hints that name how to run the engine still print `node agent-tree.js ...` in `lib/lifecycle/wake/runs-wait.js` (`lostMessage`, the still-running and not-finished messages), `lib/lifecycle/wake/detach.js` (about line 92), `commands/dispatch.js` (`dispatchAskReplies`) and `lib/lifecycle/birth/preflight.js`. Introduce ONE helper that builds an engine hint (the form `node "$AGENT_TREE_ENGINE" <args> --cwd "$AGENT_TREE_PROJECT"` that the area hints already use when the caller is an agent, and a plain command form without a made-up program name for the owner, decided by the caller function) and use it in every place, including the area hints you wrote earlier. Tests for the helper and for one hint of each family.
3. `skills/agent-new/SKILL.md` says "agent send --task", which is not a command (the slash form is `/agent send ...`, the CLI is `send ...`): correct the wording.
4. After the code change, update section 4.2 of `skills/agent/references/integration.md` (the paragraph "An approved node always uses the `claude` backend ...") and the command table rows in `skills/agent/SKILL.md`; `COMMAND_FLAGS`, the dispatcher message and the frozen baseline entry file must stay in sync (the artifact check compares them).

Same change, no leftovers: tests (backend choice default and override, the ack rule for an agent decider and the owner, refusal at request time, hints), docs, knowledge page `dev/docs/knowledge/coordination.md` (300-line limit; shorten elsewhere), a `dev/docs/CHANGELOG.md` line. Keep every file within the structure gate. Does the on-disk format change? The passport request entry gains backend fields; decide and justify: an older engine ignoring extra fields in an area request is acceptable only if it already refuses format 4 trees that carry area requests (it does, since format 4 is refused by older engines); say whether a bump is needed.

Report back on task #56: the files you changed, the backend rule, the hint rule, your format decision, the runs you made and anything unverified.

---
(Durable copy of this brief: tasks/2026-12-09-2157-area-backend.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
