```ktav agent-tree-metadata
format: 1
id: doc-02b8f44e-bdf0-4425-b541-22c09ce6943b
key: prompt-journal
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/work/prompts/record.js
    skills/agent-new/assets/lib/work/prompts/layout.js
    skills/agent-new/assets/lib/work/prompts/chain.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Prompt journal: private copies by default

Conclusions from the code (`lib/work/prompts/`, wake hooks in `lib/lifecycle/wake/`, `dispatch.js`).

## Layout

- Path by default (`local`): `.agents/_meta/<address>/prompt-journal/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md`, ignored by Git. In `tracked` mode, and for copies made before format 6: `.agents/<address>/prompts/…`.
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

Every node on the chain gets the same content in its own journal folder.

## When and how it is written

- Written in `wake()` after the call is admitted and before the backend runs. A failed or killed call still leaves its record. A call refused at admission leaves none.
- Each copy is placed under that cell's `_cell.mutex`: a temp file in the day folder, then a rename.
- A copy that cannot be made (for example `prompts` is a file) is a stderr warning. The message is still delivered. The copies that did get written are rewritten, only the ones this call created, to add a `copies not written:` line to their header.
- Answers are not journaled: the follow-up that carries an answer back passes no descriptor.
- `slugText` carries the original message for `up`, `relay` and ASK_SIBLING. The routing envelope `[from: … -> to: …]` is in the file's body only, never in its name.

## Retention and the public warning

- `config set --prompt-retention local|off|tracked` (owner only). Default `local`. The value sits in the private `_meta/local.ktav`. The old `--prompt-journal on|off` still works with a warning; `on` means `local`, never `tracked`.
- `off` writes nothing; existing copies stay.
- Only `tracked` puts raw prompts into Git, where they are as public as the repository. Task briefs and reports in `tasks/` are tracked in every mode. See `skills/agent/references/prompt-journal.md`.

## Format

The journal itself needed no bump. Format 6 did: an older engine ignores `prompt_retention` and would go on writing tracked copies, so it must refuse the tree.

## Readers

- `listPromptFiles(address)` lists a cell's tracked and private copies together, oldest first. It is used by `subtree --knowledge` only. A missing, non-directory or unreadable folder counts as empty (`readFolder`, `collectPromptFiles`).
- No reading command exists; the knowledge digest is the only read path for now.

## Open points

- In `tracked` mode, copies in the non-target cells are committed only by those cells' next commit.
- Names encode `/` as `.`; whether a segment may contain `.` is not verified.
- Slugs drop non-ASCII letters; Russian text becomes `prompt`.
