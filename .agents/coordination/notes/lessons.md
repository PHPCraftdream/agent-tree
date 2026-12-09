# Lessons from #32 and #40

Each entry: what went wrong, what it taught, where the fix is.

1. **Slug from the routing envelope.** `up` and `relay` built their prompt text as `[from: … -> to: …]` plus the message, and the file slug was taken from that text. The name then described the routing, not the message. Lesson: a derived name must come from the content the author wrote. Fix: `slugText` in the prompt descriptor (`commands.js`, `record.js`).
2. **A reader crashed on a damaged cell.** A file named `prompts` where a folder belongs made `readdirSync` throw `ENOTDIR` inside `subtree --knowledge`. Lesson: every reader of a cell folder treats a missing, non-directory or unreadable folder as empty. Writers do not: a write into that cell stays a warning. Fix: `readFolder` and `collectPromptFiles` in `layout.js`, with unit tests for each case.
3. **Windows paths in tests.** Splitting a path on `/` fails on Windows, where `join` produces `\`. Lesson: split with `/[\\/]/` in tests, and compare with `/` after normalising, as the reader test does.
4. **A read-only view used the mutating readers.** The first draft of `subtree` used the lock listing that deletes legacy files and the journal read that may migrate. Lesson: a view that must not write uses only the read-only variants: `lockEntriesReadOnly` and `journalEntriesReadOnly`.
5. **Tests that stop at the first failing assertion hide the next one.** The relay name bug was masked by the `up` one. Lesson: when one scenario fails, check the same bug in its neighbours before fixing only the reported line.
6. **Delegation will touch the same code.** #33 and #34 change who may send to whom and which chain a prompt takes. Re-read `treePath`, the `prompt` descriptors in `wake/commands.js` and `dispatch.js`, and the scope rule in `subtree` before changing any of them.
