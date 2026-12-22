# Durable tasks and checkpoints

Use a task brief for substantial work. All commands still need `--cwd "<PROJECT>"`.

```sh
# Create and immediately dispatch a new brief; brief body on stdin.
node "<ENGINE>" send backend/db --task schema --cwd "<PROJECT>"

# Or prepare first (no backend call), then dispatch; empty stdin for the second command.
node "<ENGINE>" task open backend/db --slug schema --cwd "<PROJECT>"
node "<ENGINE>" send backend/db --task-file "tasks/<printed-filename>.md" --cwd "<PROJECT>"

# Continue the same open brief; follow-up message on stdin.
node "<ENGINE>" send backend/db --task-resume schema --reason "address review findings" --cwd "<PROJECT>"

# The executor records its claim (the output prints the checkpoint revision).
node "<ENGINE>" checkpoint save --area backend/db --done "schema added" --verification "unit tests in CI" --cwd "<PROJECT>"

# After verifying the work, accept it; verification report on stdin.
node "<ENGINE>" task done backend/db schema --checkpoint <revision> --verification "reviewed the diff" --ci passed --no-knowledge "no reusable knowledge changed" --cwd "<PROJECT>"
```

`task open` prints the created `tasks/...` path on stdout and a status message
on stderr; use that actual path. Read the brief file if its contents need review.
`--task`, `--task-file` and `--task-resume` are
mutually exclusive. An existing open slug requires resume, not another creation.
Closing moves the brief into `tasks/done/` and records the report, the executor's
claim (the pinned checkpoint) and your acceptance as separate sections; include what
the agent delivered and what you verified. Do not mark it done solely on the
agent's claim, and never report `--ci passed` without a CI result you actually saw.
`task open`, `send --task`, `delegate task` and `--task-resume` link the brief in the area's
`index.md` and sync the local index before any backend call; under `current` the link is committed
with the brief. A failure only warns on stderr and never fails the call; the next task open or
close of the area retries.
The close also moves the brief's link in the area's `index.md` and syncs the local index; if
the result says `navigation` failed, fix the cause and repeat the same command.
Under `cell_commits=task` the owner's close also commits the changed `checkpoint.md`
and `--knowledge` documents (plus `index.md` when `--confirm index.md@<sha256>` is
given; otherwise only the closed brief's link is committed into an already tracked `index.md`); an agent's close leaves the documents uncommitted for the owner. Task writes/closure and agent turns can create commits in the
project repository, limited to the agent's own folder (`config set --cell-commits off` stops them). Under `cell_commits=task` nothing commits per turn, at `task open` or at birth: `task open` accepts repeatable `--track <cell-relative-file>[@<sha256>]` (at most 8 per task; cell-relative, forward-slashed, safe segments, at most 200 chars, not `tasks/…` or `_meta/…`, not inside a child cell, an existing regular non-symlink file; the file's sha256 is recorded at open; a file with uncommitted changes at open is refused in the plain form — the engine cannot attribute pre-existing changes — unless the owner pins the exact baseline with `@<64-hex sha256>`), and `task done` commits the brief (post-move `tasks/done/<name>`, pre-move `tasks/<name>` only if it still exists and holds no staged version) plus tracked files whose content changed since open, whose attribution is unambiguous, and whose exact final bytes the close CONFIRMS with repeatable `--confirm <path>@<64-hex-sha256>` (OWNER-ONLY — an agent caller is refused with exit 1 before any write; agents close plain and never confirm bytes; task mode only; refused before any write under `current`/`off`, and for a path no open binding tracks) — the open-time `--track` hash proves only the baseline, so a manual owner edit after a clean-at-open bind, a hash that does not match the current content, and deletions are NEVER committed: they are reported on stderr ("unconfirmed by the close, kept uncommitted …") and their bindings stay retained flagged `contested`-unconfirmed (never pruned; they do not block other tasks — only a co-tracked ambiguous binding does; a brief path with staged content is excluded and a refused shared file keeps its binding flagged `contested` so closing both overlapping tasks refuses both), the close publishes through git plumbing (hash-object --stdin --path — bytes as git would store them, attributes honored → level-by-level mktree merge of the ROOT tree preserving every foreign entry and mode, refusing non-UTF-8 names → commit-tree → ONE atomic update-ref; a staged change on a task path whose blob differs from HEAD refuses BEFORE publication with no pending; the full new index is PREPARED OUTSIDE the real index (the current index bytes are copied first and the `ls-files -s --full-name -z -- ':/'` capture is derived from that same copy, so the capture and the bytes can never disagree), then installed atomically under EXCLUSIVE ownership of `<gitDir>/index.lock` ('wx' write of the prepared bytes) after ONE CAS update-ref — drift after the close shows as unstaged, never staged; a TEMPORARILY busy index (the exclusive create hits an existing lock) records a pending retry at the next close, a stale (meanwhile-changed) index refuses with no pending, a rename failure leaves the commit published but the index unaligned with a quoted manual-command diagnostic, and an unconfirmed kill at update-ref is reported as an unknown outcome with no retry; an unborn repository refuses cleanly with no pending; a bytes-changed-before-publication refusal records no pending), and pending retries commit only byte-identical versions with an unchanged index; anything else is reported on stderr and left for the owner's manual git commit; they do not merge changes into the user's branch.

## Checkpoints

- Update the checkpoint (`checkpoint save`) on a stage change, when a blocker
  appears or resolves, at handoff, and before normal task completion when the
  state changed.
- The engine records only observed facts (IDs, revisions, attempt timestamps);
  the agent formulates the meaning (goal, done, decisions, blockers,
  verification, next step, knowledge links). Unreported thoughts can be lost
  on a crash; only explicitly reported state is persisted.
- No model or backend call is made, and the installer and the commands create
  no active background job, timer, cron or daemon — for long work the
  supporting harness calls `checkpoint save` at its own interval.
- Recovery reads the published Markdown and manifests without an original
  TaskList; clean clones lack the private `_meta` state. Retries are
  idempotent. See `dev/docs/knowledge/task-memory.md`.

## Taking over from a previous leader

Run `recovery show <address>` first. Do not repeat a launch or external action
whose outcome is unknown. Then `recovery claim`, write with `--claim`, and
before handing over `checkpoint save` and `recovery release`. The same CLI
serves Claude Code, Codex, OpenCode and Rush; see
[recovery.md](recovery.md).

New briefs can render `{{variables}}` from `.agents/<address>/preamble.md`, falling
back to `.agents/_meta/preamble.md`. Pass repeatable `--task-var key=value` only
with `send --task`, `delegate task` or `task open`. Missing and unused variables are refused.

`delegate task` is for handing work down the tree: the brief names the delegator
(`user` for the owner, else the caller's node) and the chain of nodes it passes
through, and the prompt journal copies it into each node of that chain. It waits for
nothing and creates no node: a busy target answers with exit 7.
`--task-file` and `--task-resume` use already-rendered rules and reject this flag.
