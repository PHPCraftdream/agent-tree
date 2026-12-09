# Prompt journal

Conclusions from the code (`lib/work/prompts/`, wake hooks in `lib/lifecycle/wake/`, `dispatch.js`).

## Layout

- Path: `.agents/<address>/prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md`.
- Local time for folders and names. The header carries the ISO time with its UTC offset.
- `from` and `to`: `/` written as `.`; the owner is `user`.
- Slug: the first eight words of the text, lowercase ASCII, dashes, at most 40 characters. If the message is a task brief, the slug is the brief's slug. Text with no ASCII letters gives `prompt`.
- Same-second collisions in one cell get `-2`, `-3`, ... before `.md`. A file is never overwritten.
- Example: `.agents/tests/prompts/2026-12/09/17-50-26-user-to-tests-live-check-for-task-40-reply-with-the.md`.

## Chain per message kind

The chain is the tree path from the sender (`origin`) to the recipient, both ends included (`treePath` in `chain.js`). The owner counts as outside the tree.

- `send` from the owner to `a/b`: `[a, a/b]`.
- `send` from an agent `x` to `y`: the path through their common ancestor.
- `up` from child to parent: `[child, parent]`.
- `relay` parent to child or contact: the path between them.
- ASK_SIBLING routed by `up`: `[child, parent, sibling]`. The chain starts at the child that sent `up`, not at the parent that asked.
- `ask` (ASK(parent)/ASK(child)): not produced. Those lines are stderr hints only.

Every node on the chain gets the same content in its own `prompts/`.

## When and how it is written

- Written in `wake()` after the call is admitted and before the backend runs. A failed or killed call still leaves its record. A call refused at admission leaves none.
- Each copy is placed under that cell's `_cell.mutex`: a temp file in the day folder, then a rename.
- A copy that cannot be made (for example `prompts` is a file) is a stderr warning. The message is still delivered. The copies that did get written are rewritten, only the ones this call created, to add a `copies not written:` line to their header.
- Answers are not journaled: the follow-up that carries an answer back passes no descriptor.
- `slugText` carries the original message for `up`, `relay` and ASK_SIBLING. The routing envelope `[from: … -> to: …]` is in the file's body only, never in its name.

## The off switch and the public warning

- `config set --prompt-journal on|off` (owner only). Default `on`. The value sits in `_meta/config.json`, merged over `CONFIG_DEFAULTS`.
- `off` writes nothing; existing copies stay.
- Prompts are tracked by the project repository and are public if that repository is. The agent skill (`skills/agent/SKILL.md`) and the knowledge page both say so; the owner decides.

## Format

No bump. A new `prompts/` folder appears only with a copy, and the config key has a default. Older engines write no copies and ignore the key.

## Readers

- `listPromptFiles(address)` lists a cell's copies oldest first. It is used by `subtree --knowledge` only. A missing, non-directory or unreadable folder counts as empty (`readFolder`, `collectPromptFiles`).
- No reading command exists; the knowledge digest is the only read path for now.

## Open points

- Copies in the non-target cells are committed only by those cells' next commit.
- Names encode `/` as `.`; whether a segment may contain `.` is not verified.
- Slugs drop non-ASCII letters; Russian text becomes `prompt`.
