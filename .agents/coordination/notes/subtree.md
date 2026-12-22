```ktav agent-tree-metadata
format: 1
id: doc-2e7a053a-d638-42a4-804b-bd510c69e5cf
key: subtree
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/views/subtree/command.js
    skills/agent-new/assets/lib/views/subtree/scope.js
    skills/agent-new/assets/lib/views/subtree/knowledge.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# The subtree view

Conclusions from the code (`lib/views/subtree/`: `command.js`, `scope.js`, `nodes.js`, `knowledge.js`, `render.js`).

## Command

`subtree [address] [--depth N] [--knowledge] [--lines N] [--json]`.

- No address: an agent caller gets its own subtree; the owner gets the whole tree (`start: null`).
- `--depth N`: depth 0 is the start node (for the whole tree, the top-level nodes). Default: all.
- `--lines N` caps the charter head (default 40). `0` shows none but still reports the line count.
- A bare switch (`--knowledge`, `--json`) typed before the address is refused with exit 1; the parser would take the address as its value.

## Scope rule

- `resolveSubtreeStart(requested, caller)` in `scope.js`.
- The address is validated first (exit 1), then scope, then existence.
- An agent may ask for `x/y` and `x/y/...` only. The check is a segment-boundary prefix test: `inSubtree("x/y", "x/yz")` is false.
- An out-of-scope address gets exit 1 before any disk read, so an agent cannot tell whether the address exists.
- An in-scope unknown address gets exit 3.
- The owner may ask for any address.

## Read-only readers

- The node's status comes from the passport and the journal, read the way `tree` reads them. The lock listing is `lockEntriesReadOnly` (no legacy `lock.json` deletion) through `busyLabel(address, entries)`.
- The journal is read by `journalEntriesReadOnly()`, which never runs migration or append. When the journal is not certified (no complete migration marker), it returns null and the view shows passport-mirror figures with `journal_degraded: true`.
- The settlement outbox is not drained. Stranded settlements appear only after a `tree` or `cost` run.
- `readMeta` is pure; a damaged passport still dies with its own message (exit 1), as `tree` does.

## Knowledge (`--knowledge`)

Per node: charter head (path, total lines, shown lines, truncated, lines), notes digest (file, size, first heading or first sentence; 120 characters at most), open brief paths under `tasks/` (not `done/`), and prompts (`count`, `last` five as project-relative paths). Every path is relative to the project root with forward slashes. A missing file or folder is absent, never an error.

## Output

- Text: one indented status line per node, then the digest lines under it.
- JSON: `{schema: 1, start, depth_max, knowledge, lines, journal_degraded, nodes[]}`. Node fields are in `skills/agent/references/json-output.md`.
