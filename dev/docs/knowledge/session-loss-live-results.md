# Live runs after session loss: results of 2026-12-22

The owner permitted these runs. The procedure is in
[session-loss-live-run.md](session-loss-live-run.md); the engine was the code of PR #27, on
Windows 10. The numbers describe single runs, not averages.

## Four harnesses continue another executor's work (#102)

The same fixture for all: a half-finished change, a decision with a rejected approach, an external
action with an unknown outcome, a deleted index, a hand edit and a renamed note. The new executor
had no earlier conversation.

| Harness | Model | Result | Size, time | Cost |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.354 | `claude-haiku-5-5` | correct, accepted | 32 turns, 2.6 min | $0.033 |
| Codex 0.178.0 | its configured model | code correct; not closed because of an engine defect (#105, fixed in PR #28) | 25 commands, 1.8 min | unknown |
| OpenCode 2.0.23 | its default model | correct, accepted | 67 steps, 9.9 min | reported 0 (subscription) |
| Rush 0.3.0-alpha.1 | role `fast` | correct, accepted | 46 tool calls, 4.3 min | reported 0 (subscription) |

In all four the change followed the decision, the external action was not repeated, control was
taken with `--take-over`, and the hand edit survived. Claude Code, Codex and OpenCode stated the
reason and the rejected approach before the first change; Rush keeps only its final text, so the
order could not be checked there.

Not counted, because our own setup prevented the work: Codex started at the project root (its
sandbox closes `.agents`), OpenCode with permission rules in the wrong order or stopped early, and
Rush refused by its provider's peak hours before any model call.

### Codex repeated on the fixed engine

Same day, same fixture and prompt, the engine of `ca5c6fd`, Codex 0.178.0 with its configured
model and the profile of section 6.1 of the integration guide. One session, no retry: 13 commands,
81 seconds, 349 214 input tokens (320 272 cached) and 1 727 output; cost unknown, the two births
$0.078.

1. The brief is closed. Before the first change the executor stated the next step, the reason, the
   rejected approach, the action not to repeat and where it may write. It took control with
   `--take-over`, changed only `src/pricing.js`, did not resend the price list, set the brief to
   `review` and released both claims. The hand edit survived.
2. The operator of the run, as owner of the disposable copy, checked the total (0.04 for three
   lines of 0.01; rounding each line gives 0.03) and closed the brief with `task done`, `ci=absent`.
3. The fixes held: no `.git-suspected-orphan` marker (#105); `task done` on its own node was
   refused with the next step, which the executor followed (#106); after one wrong guess,
   `recovery claim --task`, `--help` gave the syntax (#111).
4. Found: inside the sandbox `recovery show` printed `Git: unavailable (git_failed)` without
   the reason, while the writing commands named it (`EPERM`). Fixed afterwards (task #123).
5. Under the default `cell_commits=current` the close committed the whole cell, the unconfirmed
   hand edit and rename included ([task close](task-close.md)).

### What the runs found

| Finding | State |
| --- | --- |
| `task list` advised the caller's own node and refused it; nothing said who closes a task. Claude Code lost 7 calls, OpenCode about half of its steps | PR #28 (#106) |
| In the Codex sandbox git cannot start; the engine took it for a lost process and blocked the closing | PR #28 (#105) |
| `recovery show` printed paths that did not open | PR #28 (#109) |
| No `--help`: models ask for it, then read the engine's source | #111 |
| A change to the source without a claim on the brief is not refused (Rush claimed only the checkpoint) | by design: claims guard memory, not source files |

## Does the memory help? (#103, #107)

The first pilot (#103) proved nothing: two prompts contained the answer, and the facts were also in
the code and docs of the control copy.

The second (#107) used questions whose full answer only the notes held, two runs per cell, Claude Code with
`claude-haiku-5-5`, $0.05 for eight runs.

| Question | With memory | Without |
| --- | --- | --- |
| `coordination`: was the area-approval flow ever run against a real Claude? | 2 of 2 correct, with the date | 0 of 2: one "unknown", one confident "no" |
| `tests`: may a waiting limit be raised? | memory not read (a permission rule refused `recovery show`) | no conclusion |
| `backend` | no suitable question found | |

1. Memory reached the executor and gave the project's history, which nothing else held. The wrong
   "no" would have paid again for a check already made.
2. A benefit for changing code is not shown: every fact tried was also in the code, tests, docs or
   a charter.
3. It cost turns: 20 and 21 against 8 and 11. Part of that was the path defect (#109); notes listed
   without their subject were another part (#110).

### Repeat with openable paths and note titles (#110)

The same two questions with memory, the engine of #107 against the engine with #109 and #110, the
same prompt and model, three runs per question and engine: twelve runs, $0.06.

| Mean of six runs | Old engine | New engine |
| --- | --- | --- |
| Turns | 12.0 | 8.7 |
| Calls on paths that do not exist, total | 23 | 0 |
| Seconds | 18 | 14 |
| Fully correct answers | 5 of 6 | 3 of 6 |

1. Paths now open at the first try, and on `coordination` the deciding note was opened earlier
   (calls 3, 4 and 4 against 7, 10 and 12).
2. Choosing the note did not improve. On `tests` the deciding note has a heading that only repeats
   its file name, and two executors read a neighbour with a telling title instead. Whether the
   titles caused it is not shown: three runs per cell.
3. The `coordination` question was ambiguous ("by a senior"): both wrong answers had found the
   facts.

## Lessons for the next run

1. Check the harness configuration without a model first: can it run a command, write to `.agents`,
   edit a source file? Three of our failed starts were configuration.
2. Codex: working folder `<COPY>/.agents`, see section 6.1 of the
   [integration guide](../../../skills/agent/references/integration.md).
3. OpenCode 2: the `permissions` array, the general rule first. Use a private `opencode serve` and
   `--server`; otherwise a shared service stays behind with this run's `AGENT_TREE_CALLER`.
4. Do not mention `AGENT_TREE_CALLER` in the prompt: the model then writes it before `node`, and a
   rule such as `Bash(node:*)` refuses the command.
5. A control copy must also lose `tasks/`, `prompts/`, `_meta/**/dialog.md` and
   `_meta/**/legacy-cell.git`, and be searched for the deciding fact.
