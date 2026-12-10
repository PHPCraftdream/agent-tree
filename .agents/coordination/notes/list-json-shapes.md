# List commands: --json shapes (task #60)

- Six commands print one schema-1 document: `locks list`, `contacts list`, `task list`, `session list`, `runs [address]`, `cost unresolved`. Rows sit under one plural key: `locks`, `contacts`, `briefs`, `sessions`, `runs`, `entries`.
- `scope` = the address the listing is for; agent without an address gets its own node; `null` = whole tree.
- Decided: `paths` always present (null when absent); `age_min` replaces `ageMin`.
- Decided: an agent's `locks list` (no address) no longer shows root-level mutex guards (`(root)` rows); the owner's view is unchanged.
- Open: `promote.js` still reads a bare array; it must read `locks` (parent's step). `cost unresolved` is not read by promote.js.
- Open: misplaced `--json <value>` on these six still lists everything (exit codes kept); the convention elsewhere refuses it with exit 1.
