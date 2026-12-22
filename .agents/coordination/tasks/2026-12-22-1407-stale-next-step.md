# Say when a checkpoint's next step may already be done

Observed 2026-12-22: the checkpoints of all three areas named a next step that had been finished and
merged since. `recovery show` prints "N commit(s) since" only far below, in the Git block, and counts
the engine's own memory commits too.

Goal: next to `next step`, show how many commits changed files outside the agents tree since the
checkpoint was committed, and tell the reader to compare before following it.

Acceptance:
1. Commits that touch only the agents tree are not counted.
2. No line when nothing changed or Git cannot tell.
3. The same line reaches the `session new --memory` message.
4. json-v2 and MCP are unchanged.
