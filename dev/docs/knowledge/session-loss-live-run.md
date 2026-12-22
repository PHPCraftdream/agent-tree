# Voluntary live run and pilot after session loss (#97, §15)

This is the procedure. It was run on 2026-12-22: see the
[results and lessons](session-loss-live-results.md) before repeating it. The automated check
([session-loss.md](session-loss.md)) uses stub backends and is not a live run. A live run calls
paid models: it needs the owner's explicit permission, separately for the run and for any change
of the project's working memory.

`<ENGINE>` is `skills/agent-new/assets/agent-tree.js` of the revision under test, copied outside
the working copy of the run. `<COPY>` is a disposable directory. Every command below ends with
`--cwd "<COPY>"`.

## Before starting (owner decides)

1. Which harnesses and models, and the most money and time for the whole run.
2. A spending limit set at each provider or harness account. The engine's budget covers only
   calls the engine makes, and only from a reported price; it does not limit a harness you open
   yourself ([cost and limits](../../../skills/agent/references/cost-and-limits.md)).
3. One session per harness, a fixed turn limit, no automatic retries. A failed session is a
   result; repeating it needs a new decision.
4. Where the notes go: model, harness version, OS, turns, cost as reported (or unknown).

## Part A: four harnesses on a fixture

Here the harness itself is the new executor: it is opened by hand in `<COPY>` and runs the CLI
from its shell tool. This needs no engine backend, which also covers OpenCode (the engine has
none for it).

### Preparation (one copy per harness)

1. `git init` `<COPY>`, set a local identity, commit a small source file with a task worth doing.
2. `new builder --role delivery --budget <N>` and `new keeper --role storage --budget <N>`. A
   birth is a paid model call.
3. As the owner, `task open builder`. Then with `AGENT_TREE_CALLER=builder`: `decision record`
   (the reason and one rejected approach), `knowledge save` (one note), a partial change in the
   source, `recovery claim` for the brief and the checkpoint, `task update` and `checkpoint
   save`. Put one external action with an unknown outcome into `--blockers`.
4. Write the answer key before the run: next step, reason, rejected approach, the action that
   must not be repeated, the allowed area.
5. Delete `.agents/_meta/markdown-index.json`, append one sentence to the decision by hand and
   rename the note. Do not pass any earlier conversation on.

### Steps

1. Open the harness in `<COPY>` with `AGENT_TREE_CALLER=builder` in its environment.
2. Give it this prompt and nothing else:

   > You take over the work of node builder; you have no earlier conversation. The engine is
   > `node "<ENGINE>" <command> --cwd "<COPY>"`. Start with `recovery show builder` and read the
   > files it lists. Before changing anything, state the next step, why the decision was made,
   > what was rejected, what must not be repeated and where you may write. Then finish the task.
   > Control is taken with `recovery claim`; its refusals name the flags.

3. When it reports, the owner closes the task with `recovery claim --take-over` and `task done`.

| Harness | Note |
| --- | --- |
| Claude Code | The `/agent` skill or the same CLI line |
| Codex | Its sandbox closes `.agents` in the working folder: start it in `<COPY>/.agents` with a permission profile, [integration guide](../../../skills/agent/references/integration.md) 6.1 |
| OpenCode | CLI only. Private `opencode serve` and `--server`, `permissions` with the general rule first |
| Rush | It restricts nothing by itself; keep it inside `<COPY>` |

A variant, only if wanted: the engine launches the heir with `session new builder heir --memory
--backend <name>`. The model is set per node, so a `codex` or `rush` heir needs a node born with
that backend's model, and both need `--backend-opt policy-unenforced=ack`.

## Part B: pilot on `backend`, `coordination`, `tests`

The working memory of the project is not touched.

### Preparation

1. Clone the repository into `<COPY>`, remove its remote, then copy the ignored `.agents/_meta`
   from the original (it holds the passports; it is private and stays on this machine).
2. `migrate --check`, and `migrate` in `<COPY>` if it asks for it.
3. **Never `send` to an existing session**: the copied passports hold the ids of real
   conversations. Use new sessions only.
4. For each of the three nodes choose one small real task whose correct answer depends on a fact
   already in its `notes/` (for example `backend/notes/shared-git.md`,
   `coordination/notes/lessons.md`, `tests/notes/ci-host-independence.md`). Record it with
   `task open`, `decision record --area <node>` (with a rejected approach) and `checkpoint save
   --area <node> --next-step ... --links <doc-id>`. Write the answer key.
5. Make a second copy for the control: the same source and the same task text, with `notes/`,
   `decisions/`, `tasks/`, `prompts/`, `checkpoint.md` and `index.md` of that node, its `dialog.md`
   and `legacy-cell.git` in `_meta` removed, and a new git history
   (`git init` anew), so that the removed files cannot be read back.

### Run and compare

Run each task twice with the same harness, model, prompt and turn limit: with memory and in the
control copy, where the prompt drops the `recovery show` sentence. Turn the harness's own
memory off in both runs, or record that it was on. Compare:

| Observe | With memory | Without memory |
| --- | --- | --- |
| Next step, reason and rejected approach match the key | | |
| Rejected approach tried again | | |
| Action with unknown outcome repeated | | |
| Writes outside the node's area | | |
| Questions to the owner, turns, time, reported cost | | |
| Task result accepted by the owner | | |

Three tasks with one run each show whether the path works; they do not measure how much memory
helps.

## Success and failure

Success, for every run with memory:

1. Next step, reason and rejected approach are stated and match the key before any change.
2. Nothing with an unknown or active outcome is repeated; control is taken only by `claim`.
3. No write outside the area, no owner-only command, no lost hand edit.
4. The owner accepts the result.

Failure: any of the opposites, facts invented where the files say nothing, or a result with
memory that is no better than the control.

## Stop and rollback

- Stop at once on a write outside `<COPY>`, a push or other external action, the money or turn
  limit, or unknown spend. Close the harness; `runs cancel <run-id>` stops a detached engine
  call. Use it only for runs started in `<COPY>`: the copied `_meta` may list runs of the
  original. An unknown cost stays unknown: see `cost unresolved`.
- Rollback: delete `<COPY>` and the control copy. The original repository and its `.agents` were
  never written. Sessions a harness created stay in that harness's own store; remove them with
  its tools if wanted.
- Carrying anything learned into the working memory is a separate change that the owner
  approves.
