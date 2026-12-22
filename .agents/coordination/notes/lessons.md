```ktav agent-tree-metadata
format: 1
id: doc-b3f5f6d2-f800-4cc3-9490-e78a395124ca
key: lessons
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/work/prompts/layout.js
    dev/test/unit/entry/baseline-entry.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Lessons: names, damaged cells, read-only views, format bumps

Each entry: what went wrong, what it taught, where the fix is.

1. **Slug from the routing envelope.** `up` and `relay` built their prompt text as `[from: … -> to: …]` plus the message, and the file slug was taken from that text. The name then described the routing, not the message. Lesson: a derived name must come from the content the author wrote. Fix: `slugText` in the prompt descriptor (`commands.js`, `record.js`).
2. **A reader crashed on a damaged cell.** A file named `prompts` where a folder belongs made `readdirSync` throw `ENOTDIR` inside `subtree --knowledge`. Lesson: every reader of a cell folder treats a missing, non-directory or unreadable folder as empty. Writers do not: a write into that cell stays a warning. Fix: `readFolder` and `collectPromptFiles` in `layout.js`, with unit tests for each case.
3. **Windows paths in tests.** Splitting a path on `/` fails on Windows, where `join` produces `\`. Lesson: split with `/[\\/]/` in tests, and compare with `/` after normalising, as the reader test does.
4. **A read-only view used the mutating readers.** The first draft of `subtree` used the lock listing that deletes legacy files and the journal read that may migrate. Lesson: a view that must not write uses only the read-only variants: `lockEntriesReadOnly` and `journalEntriesReadOnly`.
5. **Tests that stop at the first failing assertion hide the next one.** The relay name bug was masked by the `up` one. Lesson: when one scenario fails, check the same bug in its neighbours before fixing only the reported line.
6. **Delegation will touch the same code.** #33 and #34 change who may send to whom and which chain a prompt takes. Re-read `treePath`, the `prompt` descriptors in `wake/commands.js` and `dispatch.js`, and the scope rule in `subtree` before changing any of them.
7. **Shared sandbox state across tests.** In `e2e/lifecycle/area-rules.test.js` the "owner sees all" assertion expected an exact list; an earlier test in the same file had left request `rq/n` in the shared sandbox, so the list had one extra entry. Lesson: an assertion about "all" either owns a fresh sandbox or is scoped to the test's own addresses; run a suspect test alone with `--test-name-pattern` to confirm it does not depend on order. Fix: test-owned addresses in that test.
8. **A frozen baseline needs every new command word.** Adding `delegate` and `area` changes the dispatcher's unknown-command message. The frozen parity baseline (`dev/test/unit/entry/baseline-entry.js`) mirrors that message, and `COMMAND_FLAGS` lists the words; the artifact check compares them. Lesson: a new command word is added to the dispatcher, `COMMAND_FLAGS` and the baseline in one change, as an explicit edit, never by loosening the comparison. Where: charter decision 10.
9. **Format bump rule.** An area request writes `kind: "area"` into a passport; an older engine would show it as a limit request, so the tree had to bump (format 4, stamp-only step). The prompt journal writes files an older engine ignores, so it did not bump. Lesson: bump when an older engine would misread data already on disk; a stamp-only step is enough when nothing is rewritten; steps stay contiguous and match `ENGINE_FORMAT_VERSION` (`npm run check:artifacts`); tests derive "newer" from the constant. Where: charter decision 13.
