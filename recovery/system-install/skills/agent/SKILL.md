---
name: agent
description: "Work with persistent sub-agents already created by /agent-new: send messages, check status/cost/tree, compact a bloated one, retire one, adjust session-wide limits, or relay a limit-increase request to the user. Use for anything after birth — creating a new agent is /agent-new, not this."
---

# agent

The frequent, cheap half of the persistent-agent-tree system. Reading state is free; waking an agent is a billed call — the order below spends only when unavoidable.

## Usage

```
/agent send backend/db            # message from stdin/argument to an existing agent
/agent send backend/db --task <slug>   # same, plus keep the brief as tasks/<date>-<time>-<slug>.md in that agent's own cell
/agent send backend/db --task-resume <slug> [--reason <text>]   # another round on an OPEN brief: appends to that same file, no new one
/agent task open backend/db --slug <slug> [--task-var k=v ...]  # write the brief, print its path, make NO call (body from stdin)
/agent send backend/db --task-file <name-or-path>               # dispatch a brief `task open` already wrote (nothing on stdin)
/agent task resolve backend/db <slug>  # print the one open brief a slug refers to — 0 tokens
/agent task list [address] [--json]    # open + closed briefs, with follow-up counts — 0 tokens
/agent task done backend/db <slug>     # closing half: move that brief to tasks/done/ and append the report (stdin)
/agent runs [address] [--n N] [--json] # last N backend calls, newest last (--n 0 = all): ok / error / UNKNOWN — 0 tokens
/agent up backend/db/migrations   # relay a message from a node to its parent (or the user, if root)
/agent relay <address> --to <child|contact>  # ask one of <address>'s own children or contacts via the engine (question from stdin)
/agent contacts add <address> --name <alias> --peer <peer>   # router-only: give an agent a named peer (directional; peer must exist)
/agent contacts remove <address> --name <alias>              # router-only: remove a peer
/agent contacts list [address] [--json]                      # one agent's or everyone's contacts — 0 tokens
/agent tree [address]             # ASCII tree, cost/call count per node — 0 tokens
/agent status <address>           # full passport + tail of its dialog.md — 0 tokens
/agent log <address> [--n N]      # last N exchanges (--n 0 = all) — 0 tokens
/agent cost [address]             # spend by node and subtree total — 0 tokens
/agent config get                 # session-wide default limits + hand_worker — 0 tokens
/agent config set --depth-max N --fanout-max N --budget N|off --hand-worker <alias>   # budget is off by default
/agent compact <address> [--backend-opt k=v]   # rebirth: agent condenses itself into charter.md, fresh session; --backend-opt takes effect only if the rebirth succeeds
/agent retire <address>           # mark unwakeable; memory and logs stay readable
/agent session new <address> <name> [--from <existing-session>] [--title "..."] [--backend <name>] [--backend-opt k=v]   # create a NAMED session — send/up/relay/compact refuse a name that doesn't exist, exit 3, nothing billed
/agent session list [address] [--json]   # every session per agent: state, backend, calls, cost, last used — 0 tokens
/agent session close <address> <name>    # mark one session unwakeable; history stays readable in log/status
```

## Behavior

1. **Locate the engine script** as `/agent-new` does (global, then local install path). Missing → say so and point to `/agent-new`; don't recreate it.

2. **Answer cold first.** Everything marked 0 tokens above only reads disk. Fall through to a billed `send`/`up` only when a cold read genuinely can't answer.

3. **Never block the conversation on a wake.** `send`, `up`, `compact` and birth calls run seconds to many minutes. Launch with `run_in_background: true` (never a trailing `&`), keep working, collect with `BashOutput` when something depends on it — but do wait for the real result before presenting an answer. The backend timeout is a hard kill: the engine salvages what was written (a `[TURN FAILED]` entry plus a partial commit), nothing unfinished survives. The default ceiling is 20 minutes; raise it per session at creation with `--backend-opt timeout=90m` when the work genuinely needs it. Splitting long work into several `send` rounds is still the better bet — a higher ceiling only means a runaway call burns longer before being killed.

4. **`send` vs `up`.** `send <address>` talks to that node. `up <address>` carries its message to the parent, wrapping the envelope; if the parent answers `ASK_SIBLING(name): question`, the tool wakes that one sibling, feeds the answer back and returns the parent's final reply — the only auto-resolving marker, one hop, `up` only. If the named sibling doesn't exist, the parent's full reply is still printed (a stderr note explains) rather than dropped. Under `send`, a reply may carry `ASK(<name>): <question>` naming a child, a contact alias, or `parent`; the engine only prints the suggested `relay`/`up` command and exits 0 — you decide. `relay --to` resolves children first, then contacts (a name matching both is refused until renamed). Nodes have Bash in their own cell, but invoking the engine and `git push` are denied to them: every engine command is router-issued.

5. **A real brief is a file — `send --task <slug>`.** A one-line question can live in the wire; a brief (scope, constraints, acceptance criteria, what not to touch) is a document, and a document that exists only in a conversation dies with it. `--task` writes the text to `tasks/<YYYY-MM-DD>-<HHMM>-<slug>.md` **in that agent's own cell** before sending and appends a pointer; the agent gets the full text now and can reread it later, since its cwd *is* the cell. Time is in the name because one slug is legitimately dispatched twice a day. Use it for anything you'd hate to reconstruct; skip it for one-liners that would bury the real briefs. `tasks/` is written *for* the agent and read-only from its side; `charter.md`/`notes/` are what it writes.

   **Standing rules go in a preamble.** `.agents/<address>/preamble.md` (or `_meta/preamble.md` tree-wide, per-cell wins) is appended to every NEW brief — file and message — and skipped on follow-ups, which already carry it. Wording is yours; the agent reads it, never writes it.

   Such rules are rarely constant — "stay in your own scope" says nothing without naming the scope and who else is running. A preamble may hold `{{placeholders}}` filled by repeatable `--task-var key=value`: `--task-var worktree=.worktrees/auth --task-var siblings="- db (scope: internal/db)"`. Both mismatches refuse before anything is written or sent: a placeholder with no value, and — worth the strictness — a value with no placeholder, i.e. a typo that would ship a brief silently missing a rule you believed you attached. `--task-var` is refused on `--task-resume`/`--task-file`, where the preamble is already rendered.

   **Two-phase dispatch: `task open`, then `send --task-file`.** `send --task` fuses writing and sending — right for a one-shot, wrong when preparing the brief is work of its own (a working copy, those variables) or when you want to read the rendered result first. `task open <address> --slug <s>` writes and commits the brief, prints `tasks/<name>`, makes **zero** calls; `send <address> --task-file <that path>` dispatches it later with nothing on stdin — the brief is the message. Reach for this rather than letting a wrapper script write brief files of its own.

   **Later rounds go in the same file — `send --task-resume <slug>`**, which appends a dated `## Follow-up N` section (annotate why with `--reason "<text>"`) and sends as usual. A fresh `--task` instead scatters one task's story across files nobody will correlate; `--task` refuses outright when an open brief matches that slug and names the resume command. The same preflight covers a retired or missing agent and a busy or closed session — refusal lands before any brief file is written, so a refused dispatch leaves no phantom open brief. `task list` shows what's open, closed, and how many rounds each took.

6. **A brief isn't finished until closed — `task done <address> <slug>`, report on stdin.** Moves it to `tasks/done/`, appends the report, commits: open `tasks/` is the worklist, `tasks/done/` the archive of what was asked *and* what came of it. Report in two parts — what the agent claimed, and what your own verification found (plus the merge sha). The agent can't write the second: it doesn't know the outcome of a check made after its turn. An empty report, an ambiguous slug, or a name already in `tasks/done/` all abort rather than guess — closing the wrong brief corrupts the record silently.

7. **Attribution is not optional.** Name the node that answered; never paraphrase a sub-agent as your own conclusion. Mention `up`/`ASK_SIBLING` hops briefly.

8. **Limit increases are escalated, never decided by you.** A limit refusal names the command: `request-limit <address> --field F --value V --reason "..."`. Run it — it only records the ask (exit 5). Relay it up the chain to the root, whose "parent" is the user, and ask them in the chat. Only after an explicit yes run `limits approve <address> --field F --value V`, never on your own judgment.

9. **`compact` when the hint appears, not before.** The tool prints "consider compact" once `cache_read_input_tokens` crosses its threshold. Speculative compacting costs two calls; ignoring it makes every wake pay for the bloat. Compacting keeps what the agent wrote into `charter.md` — anything it only said is gone, as expected. It's also the one place a session's `--backend-opt` can change: `compact <address> [--session <name>] --backend-opt key=value` validates the new options up front (before either call is billed) and applies them to the reborn instance only after the rebirth succeeds — a failed rebirth leaves the old options in place. There's no bare "edit a live session" command; a different timeout means compacting into one, not mutating one mid-flight.

10. **"Did that dispatch finish?" is `runs`.** Each call writes a start and an end line, and rows are ordered oldest to newest across the whole tree. `ok`, `error`, `rejected` (the backend refused the call before it ran — nothing billed), and `UNKNOWN — no terminal record` (the wrapper died before writing an end line). `UNKNOWN` is *not* failure — the agent may have finished and committed; check the cell's git log and `log <address>` before re-dispatching, or you'll redo finished work. Don't substitute a background job's exit status: it describes the wrapper, and a call killed at the ceiling looks identical to one that never launched. A row marked `(no node)` is a birth that failed before its passport existed — the call was billed, the agent never came into being, and `tree` will never show that address.

11. **`retire` is one-way in practice.** Confirm with the user before retiring anything with open work.

## Important

- Creating a *new* agent is always `/agent-new` — never guess an address into existence.
- Don't read `_meta/` or `passport.json` directly; `status`/`tree`/`cost`/`runs` expose what you need, and what they don't show is deliberate.
- An agent is confined by a **directory boundary**, not per-file rules: its cwd is the cell, so `charter.md`/`notes/` are reachable and `dialog.md`/`passport.json` (under `_meta/`) are denied to the `Read`/`Glob`/`Grep` tools it's granted. That denial is NOT a hard guarantee against a shell: the `claude` backend also grants Bash, and Bash is not confined to cwd — `cat ../../_meta/<address>/passport.json` is not stopped by anything but the system-prompt policy telling it not to. Treat a new backend as weaker until measured against `assets/backends/README.md`'s checklist — its `permissionModel` is a self-report, not a certification.
- Backgrounding (step 3) is a router habit, not enforced. Running one synchronously just costs you the wait.
- A failed turn is recorded, not erased: a `[TURN FAILED: ...]` entry plus a `partial: failed turn` commit. Its cost isn't booked (no response to price), so `cost` under-counts afterwards.
- `tree`/`status` annotate in-flight calls (`[busy: send, started 3m ago]`, `[stale lock: ... safe to ignore]`) — nothing to clean up by hand. A stale lock is live state, overwritten by the next call on that session name; the durable record is the `UNKNOWN` row in `runs`.
- Before writing a wrapper script, check what exists: `task open` (prepare without sending), `--task-var` (per-dispatch rules), `runs` (did it finish), `task list` (what was asked), `task resolve` (which file a slug means), `log` (exact text). Project-specific setup — working copies, ports, stack conventions — belongs in your script; briefs, naming and bookkeeping belong to the engine. Two writers of `tasks/` split one task's history across two conventions.
- A cell is a git repository, and the engine commits it with `git add -A` after every turn. Run artifacts belong in the cell rather than in a disposable working copy — but whatever you put there lands in its history permanently, so add transient files (logs, receipts, tool databases) to `.agents/<address>/.gitignore`. The engine seeds that file with known coding-CLI runtime directories; anything your own tooling writes is yours to add.
- A session must exist before you can `send` to it by name. `send`/`up`/`relay`/`compact --session <name>` refuse one that doesn't — **exit 8**, distinct from exit 3 ("agent" itself not found), nothing billed either way — the engine never auto-creates a session on first use. `session new` is the only way, and it is NOT idempotent: it refuses to recreate an existing name, because session identities are permanent (even closed ones keep their name and history). A script that dispatches to a name it isn't sure exists yet should check `session list --json` first, then `session new` only on a miss — or catch exit 8 specifically and create on that, without a speculative cold read first.
- Backends are per-session: `--backend <name>` on `/agent-new` and `session new` (default `claude`, the only one shipped), plus repeatable `--backend-opt key=value` — validated at creation, so a typo'd key is refused before anything is billed. `claude` takes one option, `timeout` (`90m`, `45s`, `2h`; a bare number means minutes). Both are fixed at that one creation call and cannot be changed on an existing session afterward — a session that needs a different backend or a different timeout needs a new name, not an update. Adding a backend is dropping `<name>.js` into `assets/backends/` per its README — the engine discovers the file, so the addition survives skill updates (the engine and `claude.js` are overwritten on reinstall; an unmanaged file isn't). A module that fails to load or exports no `call()` is reported only when requested.
- Unknown `--flags` are refused, not silently ignored — a typo can't quietly drop its effect (`--rolle` reads as "no role given", a bare `--depth-max` as `--depth-max 1`). Pass `--json` only where it exists: `session list`, `contacts list`, `task list`, `runs`.

<!-- cah-agent-tree:v1 -->
