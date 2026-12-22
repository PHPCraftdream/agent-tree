---
name: agent
description: "Operate an existing persistent agent tree: inspect nodes, send work, relay messages, manage task briefs and sessions, compact or retire agents. Saving decisions, notes and checkpoints, closing or taking over work is agent-memory; creating a new node is agent-new."
---

# agent

Translate the request into one Node.js command below, run it in the terminal and
interpret its result. This skill is instructions, not a program.

## Engine and project

1. `ENGINE` is [`../agent-new/assets/agent-tree.js`](../agent-new/assets/agent-tree.js)
   relative to the directory of **this loaded `SKILL.md`**, as an absolute path. If it is
   missing, look in the nearest `.claude/skills/agent-new/assets/` of the project's
   ancestors, then in `~/.claude/skills/agent-new/assets/`. Do not mix versions. If the
   engine or an import is missing, report the exact path and stop.
2. `PROJECT` is the user's project as an absolute path. Pass `--cwd "<PROJECT>"` on every
   command. The tree is `PROJECT/.agents/`, wherever the skills are installed.
3. If the project's own rules name another engine copy, use that one.

`/agent <command> ...` means `node "<ENGINE>" <command> ... --cwd "<PROJECT>"`. Quote paths
and multiword arguments. Messages, briefs and reports go on **stdin**, never in arguments:
`send`, `up`, `relay`, `delegate task`, `task open`, `task done`. Close stdin afterwards.

## Everyday commands

| Command | Purpose / input |
| --- | --- |
| `tree [address] [--json]` | The tree: nodes, state, cost. |
| `status <address> [--json]` | One node: sessions and recent dialog. |
| `subtree [address] [--knowledge]` | Structure with charter heads, notes and open briefs. |
| `specialist search <area>` | Who is responsible for an area. Wakes nobody. |
| `task list [address]` | Open and closed briefs. |
| `task open <address> --slug <slug>` | Write a brief without waking the node. |
| `send <address> [--task <slug>] [--detach]` | **Paid.** Send a message or a new brief. |
| `send <address> --task-file <path>` | **Paid.** Send a brief that `task open` wrote; empty stdin. |
| `send <address> --task-resume <slug> --reason "..."` | **Paid.** Another round on an open brief. |
| `runs wait <run-id>` | Collect a detached call; exit 10 means still running. |
| `runs [address]` | Recorded calls and outcomes. |
| `cost [address]` | Recorded cost; an unknown cost is not zero. |
| `locks list` | Who is busy. |

Leading from Codex needs a sandbox setting: [integration.md](references/integration.md), 6.1.
All other commands and every flag: [commands.md](references/commands.md). Names are exact:
read it before using a command or flag that is not in the table above.
`<command> [subcommand] --help` prints the exact syntax and runs nothing.

## Rules

1. **Paid commands** wake a model: `send`, `up`, `relay`, `delegate task`, `area approve`,
   `session new`, `compact`, and `new` of [agent-new](../agent-new/SKILL.md). Run them only
   when the user's request covers them. Answer from the free commands when possible. Do not
   create nodes, raise limits or repeat a call to get around a refusal.
2. **Waiting.** Run a long call with the host's background option, not a shell `&`, and wait
   for its completion event instead of polling. Or use `--detach` and `runs wait`.
3. **Result.** Read stdout, stderr and the exit code. Exit 0 can still carry `PARTIAL` or
   warnings. Verify the work yourself before accepting it; an agent's claim is not proof.
4. **Uncertain outcome.** After a timeout, exit 4, 7 or 9, inspect `runs`, `status` and
   `locks list` first. Never repeat a call or release a lock blindly.
5. **Refusals.** Exit 1: read stderr and correct the cause. 2: limit or conflict. 3: no such
   node. 5: recorded, waiting for a decision. 6: retired or closed.
6. An agent reaches only its own branch of the tree, and some commands are the owner's alone.
   A refusal of this kind is a rule, not an error to work around.
7. Do not edit `.agents/_meta/`, passports or locks by hand.

## Read when needed

| Topic | File |
| --- | --- |
| Every command and flag | [commands.md](references/commands.md) |
| Who may run what | [access.md](references/access.md) |
| Briefs, delegation, commits of a task close | [tasks.md](references/tasks.md) |
| Waiting, detached calls, exit codes | [results-and-errors.md](references/results-and-errors.md) |
| Named sessions, compacting, fresh start from memory | [sessions-and-compact.md](references/sessions-and-compact.md) |
| Cost and limits | [cost-and-limits.md](references/cost-and-limits.md) |
| Stuck locks, handing work over | [recovery.md](references/recovery.md) |
| Partial consultations | [partial-results.md](references/partial-results.md) |
| Where prompts are stored | [prompt-journal.md](references/prompt-journal.md) |
| JSON documents, event journal | [json-output.md](references/json-output.md), [events.md](references/events.md) |
| The whole model, for integrators | [integration.md](references/integration.md) |

<!-- agent-tree:v1 -->
