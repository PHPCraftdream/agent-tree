# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T19:56:25+01:00
- chain: backend
- caller: owner

---

Status update from the parent, and one small task: bring your memory up to date. Edit only `charter.md` and `notes/` in your own cell.

Facts (verified by the parent): merged and promoted since your last update: #39 `--detach`, `runs wait`, `runs result` (084571f); before it #34 `delegate area` raised the tree format to 4 (coordination node), #33 `delegate task` and the reach table (coordination node). Live check of #39 on real claude passed as owner (run id returned at once, `runs wait` returned the answer with exit 0, `runs result --json` the document; no run-detached processes left after the serial suite). `runs cancel` is task #54, deferred. Worth a note each: why the child reserves the budget (the intent token belongs to the process that wrote it), why the internal switch is guarded by an environment marker and not by the caller, why `runs` stays a flat list, the exit codes 3, 4, 7, 10, and the cleanup rules for process tests that spawn detached children.

Do this: rewrite the stale parts of your charter (promises outward: `--detach`, `runs wait|result`, exit 10, descriptors under `_meta/runs/`; format 4; open items: `runs cancel`) and add short notes into `notes/`: the detached-run protocol (states, who writes what, the lost rule), and the test lessons. Conclusions, not raw material. Do not touch any other file. Reply with one short paragraph naming the files you wrote.
