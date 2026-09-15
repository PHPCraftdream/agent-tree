---
name: agent-new
description: "Create a new persistent sub-agent — or fork one from an existing agent's memory — as a node in this project's .agents tree (a sibling of .claude/): a cache-cheap session (native --resume, not replayed history) with its own contract, write-scoped memory, and cost/depth/fanout limits. Use when a task needs a dedicated, long-lived specialist that should keep working across many separate invocations, not a one-off subagent call. Pairs with /agent for everything after birth."
---

# agent-new

Birth is the rare, deliberate half of the persistent-agent-tree system. Everything after it — messages, status, compacting, retiring — is `/agent`.

## Usage

```
/agent-new backend/db --role "owns schema, migrations, queries" [--model M] [--effort E]
/agent-new backend/db --role "..." --from backend            # fork: inherits backend's charter.md as starting context
/agent-new backend/db --role "..." --depth-max 3 --fanout-max 4 --budget 2.50
```

## Behavior

1. **Locate the engine script**, shipped with this skill: `~/.claude/skills/agent-new/assets/agent-tree.js` (global), else `<nearest .claude/ ancestor of cwd>/skills/agent-new/assets/agent-tree.js` (local). Reuse that path all session; `/agent` uses the same one. If neither exists, say so and stop — the `cah` install is broken, not something to work around.

2. **Decide the address — the one decision that can't be undone cheaply.** It's a path in the tree (`parent/child/grandchild`) and on disk. Whose child is this? If it doesn't obviously belong under an existing node, the layer boundary is wrong — settle the tree shape first. The parent must already exist.

3. **Write the contract, not a label.** `--role` says what this layer promises *outward*, in one sentence a parent or sibling could rely on without reading the implementation. The engine writes a starter `charter.md`; the agent fills it in.

   The cell has three agent-facing places: `charter.md` and `notes/` are the agent's own memory, written *by* it; `tasks/` holds dated briefs written *for* it (`send --task`, or `task open` + `send --task-file`, closed with `task done` — see `/agent`), read-only from its side, with closed ones and their reports under `tasks/done/`. All three exist from birth; an empty `tasks/` is normal. Optional and hand-created: `preamble.md` in the cell (or `_meta/preamble.md` tree-wide) holds standing dispatch rules mixed into every new brief, with `{{placeholders}}` filled per dispatch from `--task-var`.

4. **Choose origin: fresh or fork.**
   - Fresh (default): clean slate.
   - `--from <existing-address>`: a fresh session whose first message carries the source's *current* charter.md — its distilled decisions, not its conversation history. Use it when the new node is an independent identity starting from an existing one's memory; any address can be the source. For live continuity under the *same* identity, use `session new <address> <name> --from <existing-session>`, which forks inside the cell via real session resume.

5. **Model and effort — default by depth, override with a reason.** Root/near-root nodes (coordination, judgment) take a stronger model; deep, well-scoped nodes take cheap/low. `--model`/`--effort` override the built-in `claude-haiku-4-5`/`low`; don't reach for a stronger model "just in case" — every wake pays for its own history on top of the base cost. The coding CLI behind the session is fixed here too: `--backend <name>` (default `claude`), configured by repeatable `--backend-opt key=value` — validated at this point, so a typo'd key is refused before the birth call is billed. `claude` takes `timeout` (e.g. `--backend-opt timeout=90m`, default 20 minutes): a hard kill for every call this session ever makes, so raise it only when the work genuinely needs it. Adding a backend is dropping `<name>.js` into `assets/backends/` — the engine discovers it, so nothing installer-managed is edited and the addition survives skill updates. Contract and checklist: `assets/backends/README.md`.

6. **Limits — override only when the session default doesn't fit this branch.** `--depth-max`, `--fanout-max`, `--budget` pin an override at *this* node; unset fields track the session-wide default (`config get`) live, so an override also shields this subtree from later changes to it — don't set one out of habit. **`--budget` is off by default**: `--budget N` caps this branch, `--budget off` clears an inherited cap. `contacts` isn't a birth flag — peer lists are router-managed afterwards via `contacts add/remove`.

7. **Confirm with the user before creating.** A new persistent agent accrues cost on its own from here on — same standard as any sub-agent: only on request or explicit agreement in this turn.

8. **Run it, report the birth.** `node <engine-script> new <address> --role "..." [flags] --cwd <project-root>` — `.agents/` lands beside that project's `.claude/`; omit `--cwd` for the current directory. (`--agents-root` only redirects the tree for sandboxed testing.) Report address, model/effort, and whether it was a fork. On non-zero exit read the message: depth/fanout/budget refusals (exit 2) explain themselves and suggest `request-limit` — don't retry blindly.

## Important

- This skill never talks to an *existing* agent — that's `/agent send`/`up`. "Create X and tell it Y" is two steps.
- If `/agent` reports the engine script missing, fixing that is this skill's job (step 1).
- What keeps an agent out of its own bookkeeping is a **directory boundary**, not a per-file rule: its cwd *is* the cell, and `dialog.md`/`passport.json` live under `_meta/`, outside it. The `claude` backend adds `_meta/` read-denies on top. Don't describe it as fine-grained per-file protection — the measured behaviour is in `assets/backends/claude.js`'s header, and the directory split is the part that carries across backends.
- The birth call holds `_meta/<address>/locks/main.json` while it runs and clears it afterwards — but the node itself appears in `tree` only after the birth succeeds (the passport is written last), so a birth in flight shows no `[busy: birth]` annotation anywhere; listing that `locks/` directory is how you see it. Locks are per session, one file each — there is no address-wide lock file.

<!-- cah-agent-tree:v1 -->
