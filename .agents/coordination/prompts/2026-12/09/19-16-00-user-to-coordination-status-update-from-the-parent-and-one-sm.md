# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T19:16:00+01:00
- chain: coordination
- caller: owner

---

Status update from the parent, and one small task: bring your memory up to date. Edit only `charter.md` and `notes/` in your own cell.

Facts (verified by the parent): merged and promoted since your last update: #33 `delegate task` (89598a7) and #34 `delegate area` (d7ba8d1). The tree format is 4 now (3 to 4 stamp-only step, because pending area requests would be shown wrongly by an older engine); the live tree was migrated with `promote --apply --migrate`. Live checks on real claude passed for both: an agent delegated a task to its child (brief with provenance, records in both cells), was refused outside its subtree; an agent requested an area (exit 5), could not approve its own request, the owner approved and the node was born, `area_request` and `area_decision` records written. The reach table, owner-only list, read limits and `up`/`request-limit` on self are all in force. Your `.agents/` journal entries and notes should now say the same.

Do this: rewrite the stale parts of your charter (promises outward: `delegate task`, `delegate area`, `area list|approve|refuse`, the reach table, format 4; open items) and add short notes into `notes/`: the reach table with the rule behind each class (strict, self, self-or-descendant, owner-only), the area request protocol (who decides, exit codes, records), and the lessons of these two tasks (shared sandbox state across tests, frozen baseline needs every new command word, the format bump rule). Conclusions, not raw material. Do not touch any other file. Reply with one short paragraph naming the files you wrote.
