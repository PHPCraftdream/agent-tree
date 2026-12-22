---
name: agent-new
description: "Create a persistent agent-tree node, optionally starting from another node's charter. Runs the bundled Node.js engine and creates the node's main session, which is a paid model call. Use agent for existing nodes and agent-memory for notes, decisions and tasks."
---

# agent-new

Creates one persistent node by running the bundled engine. Loading this skill creates nothing.

## Engine and project

1. `ENGINE` is [`assets/agent-tree.js`](assets/agent-tree.js) relative to the directory of
   **this loaded `SKILL.md`**, as an absolute path. The whole `assets/` directory is needed. If
   a file is missing, report its exact path and stop.
2. `PROJECT` is the user's project as an absolute path. Pass `--cwd "<PROJECT>"` on every
   command. The tree is `PROJECT/.agents/`; an address such as `backend/db` names a node in
   it, not a project folder.
3. Node.js is needed, and the CLI of the chosen backend in PATH: `claude` (default), `rush`
   or `codex`.

## Create the node

1. **It costs money.** An explicit request to create a node is the permission. Do not create
   extra nodes, raise budgets or fan out on your own.
2. Look first: `node "<ENGINE>" tree --cwd "<PROJECT>"`. The parent must exist and be active.
   If the node exists, use [agent](../agent/SKILL.md). If an earlier birth ended uncertainly,
   check `runs` and `locks list` before trying again.
3. Run the birth with the host's background option, not a shell `&`, and wait for it to end:

   ```sh
   node "<ENGINE>" new backend/db --role "owns schema and migrations" --cwd "<PROJECT>"
   ```

   Give `--role` a short, concrete responsibility. `new` reads no task from stdin.
4. Read stdout, stderr and the exit code, then check with
   `node "<ENGINE>" status <address> --cwd "<PROJECT>"`. Report the address, session, model,
   cost and every warning. A missing cost is not zero.
5. Send the first task only if the user asked for it. It is another paid call, with the brief
   on stdin: `node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"`.

| Option | Meaning |
| --- | --- |
| `--role "..."` | Responsibility of the node. |
| `--from <address>` | Start from that node's `charter.md`. Its conversation is not copied. |
| `--model <name>`, `--effort <level>` | Defaults: `claude-haiku-4-5`, `low`. |
| `--backend <name>` | `claude`, `rush` or `codex`; fixed per session. The last two need their own `--model`. |
| `--backend-opt key=value` | For example `timeout=90m`. `policy-unenforced=ack` accepts rules that the backend cannot enforce; only the owner decides that. |
| `--budget N`, `--depth-max N`, `--fanout-max N` | Limits; without them the parent's apply. |
| `--policy key=value` | Override a tree rule for this node. Owner only. |

An agent of the tree cannot run `new`: it asks with `delegate area`, and its senior decides.

## If it fails

- Exit 1: wrong or taken name, missing parent, bad option. Correct that cause; do not pick
  another identity silently.
- Exit 2: a limit. Do not raise it without permission. Exit 6: the parent is retired. Exit 7:
  busy or uncertain; read `locks list`, never bypass a lock.
- Exit 4 or an interruption can follow real paid work. Inspect `runs <address>`,
  `cost unresolved` and `locks list` before any retry. A node that is not visible is no proof
  that nothing was billed.

More: [birth details](references/birth-details.md) (reserved names, restored trees, settings,
commits of a cell), [integration guide](../agent/references/integration.md),
[backend contract](assets/backends/README.md).

<!-- agent-tree:v1 -->
