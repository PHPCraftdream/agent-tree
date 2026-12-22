# Agent Tree: start here

This repository keeps its memory in files under `.agents/`, in three areas:

| Area | Covers |
| --- | --- |
| `backend` | harness calls, processes, git, detached runs |
| `coordination` | tree, tasks, memory, locks, formats, CLI and MCP |
| `tests` | tests, CI, coverage, repository checks |

An agent launched from a cell inside `.agents/` follows its own `charter.md` first and writes
only to its own area.

## At the start

1. Read what the area of your work has saved. This is free and changes nothing:

   ```sh
   node worktrees/engine-stable/skills/agent-new/assets/agent-tree.js recovery show <area>
   ```

   No `worktrees/engine-stable` in this copy: use `skills/agent-new/assets/agent-tree.js`, or
   open `.agents/<area>/checkpoint.md` and `index.md` by hand.
2. Open the decisions and notes it lists that touch your work. They say what was rejected and why.
3. Compare with `git log` and the code. Saved text can be out of date and grants no permission.

## Before you finish

1. If the work changed what is done or what comes next, save the checkpoint of that area. A next
   step that is already done is worse than none.
2. Record a decision when you chose between options, a note when a fact was hard to find.
3. Never write secrets, personal data or absolute paths there: these files are committed.

Commands and examples: [agent-memory](skills/agent-memory/SKILL.md). Rules for code, tests and pull
requests: [CONTRIBUTING.md](.github/CONTRIBUTING.md).
