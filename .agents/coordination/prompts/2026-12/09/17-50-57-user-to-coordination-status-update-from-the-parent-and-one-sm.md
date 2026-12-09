# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T17:50:57+01:00
- chain: coordination
- caller: owner

---

Status update from the parent, and one small task: bring your memory up to date. Edit only `charter.md` and `notes/` in your own cell.

Facts (verified by the parent):
1. Merged and promoted since your last memory update: #32 `subtree` (ace3383) and #40 the prompt journal (217cb05). The tree format is 3 (shared git; your format notes need the 2 to 3 step: nested cell repositories moved to `_meta/<address>/legacy-cell.git`, owned by the backend node). Briefs you finished are closed with `task done` (they live in `tasks/done/`; the artifact check treats everything under a cell's `tasks/` as briefs).
2. Live checks passed: `subtree` as owner and as an agent (scope refusal, exit 1), and a `send` that wrote its record `.agents/tests/prompts/2026-12/09/17-50-26-user-to-tests-live-check-for-task-40-reply-with-the.md`.
3. Defects found by tests during these tasks, worth a note each: the up/relay slug came from the routing envelope instead of the original text; a reader of a cell folder must never crash on a damaged cell (ENOTDIR); on Windows a test that splits paths needs `/[\/]/`; a read-only view must use the read-only lock and journal readers.
4. Next for you: #53 will bring small clean-ups, and the delegation work (#33 `delegate task`, #34 `delegate area`) will touch your area (chain, prompts, caller scope).

Do this: rewrite the stale parts of your charter (promises outward now include `subtree` and the prompt journal; open items) and add short notes into `notes/`: how the prompt journal works (layout, chain per message kind, the off switch, the public-repository warning), how `subtree` is built (the scope rule, the read-only readers), and the lessons listed above. Conclusions, not raw material. Do not touch any other file. Reply with one short paragraph naming the files you wrote.
