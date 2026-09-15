# backends/ — the plug-in contract

A backend module is a plain file here named `<name>.js`, where `<name>` is what
`--backend <name>` selects; it adapts this engine's one `call()` shape to some
underlying coding CLI. The engine discovers it by reading this directory.

Nothing else is edited — durability, not convenience: `agent-tree.js` and
`claude.js` are installed files, overwritten on every skill update, so a
registration hand-added inside one would vanish at the next update and take
every session pinned to that backend with it. A file nobody manages doesn't
vanish. A module that throws while loading, or exports no `call()`, is reported
by name only when that backend is requested — one broken file never disables the
others.

`claude.js` is the reference implementation and the default, but nothing in the
contract depends on it. A node's identity — charter.md, notes/, contacts, role —
is backend-independent; the backend is chosen per SESSION, so one address can run
`main` on one and `task-47` on another.

## The contract

Three required exports, plus two optional ones:

- `name: string` — what `--backend <name>` selects.
- `permissionModel: string` — the write containment actually enforced:
  `path-scoped` (file patterns inside the working directory — can allow
  charter.md while denying dialog.md beside it), `sandbox` (whole-directory at
  best), or `tool-scoped` (gates tool NAMES, not where they reach).
  **Self-reported, not certified.** The engine builds its model of what a node
  may touch from this string, so a wrong claim is a silent hole — hence
  checklist item 2.
- `call(opts)` — one turn, synchronous (the engine already runs the whole CLI as
  a blocking background job). Returns:

  - `isError` (required) — the process ran and the turn FAILED. The engine
    salvages what the agent wrote (`[TURN FAILED]` dialog entry plus a partial
    commit) and books a failed call. THROW instead for input-shape problems
    catchable before the network (a newline or `%` in an argument): a throw
    becomes a clean fatal error, releases the session lock, and is journaled as a terminal `rejected` line in `runs.jsonl` (cost 0) — never as `unknown`.
  - `result` (required) — reply text, or failure text when `isError`.
  - `sessionId?` — the id a later wake passes back as `opts.resumeSessionId`;
    stored verbatim in the passport.
  - `costUsd?` — booked into the ledger, gated by `budget_usd`. See item 3.
  - `costAvailable?` — set `false` when `costUsd` is a structural zero (flat-rate/
    subscription tier, item 3), not a real "this call cost nothing". Omitting
    it reads as "not reported" too, but setting it explicitly is what makes
    `tree`/`cost`/`send` show the reader a warning instead of a clean number
    that quietly under-counts.
  - `cacheReadTokens?` — drives the "consider compact" hint.
  - `launchFailed?` — `true` ONLY when the process never started; the engine
    then skips salvage and bookkeeping. Anything that ran must not set it (item 4).

Optional, and worth implementing if the backend takes options at all:

- `validateOpts(backendOpts)` — throw on anything you won't honor. The engine
  calls it at birth, at `session new`, and at `compact --backend-opt` (the one
  place an existing session's options can change), BEFORE a call is billed, so
  a typo'd `--backend-opt` dies at the command line. Treat an unknown key as an error:
  accepting it silently is how an operator ends up certain they configured
  something they didn't — the whole reason this hook exists is that the
  reference backend once ignored the entire bag without a word.
- `timeoutMs(backendOpts)` — the ceiling a call under these options may run
  for. The engine does not enforce it (that stays yours); it records it on the
  session lock so staleness tracks the REAL ceiling. Without it, a lock is
  judged abandoned on the default schedule, and a backend that legitimately
  runs longer would have its live session declared dead and taken over
  mid-flight.

`opts` — honoring each is the backend's responsibility:

- `cwd` — ALWAYS the node's cell (`.agents/<address>/`). The write boundary is a
  directory boundary anchored here, which is what makes it portable; a backend
  that can't confine writes to `cwd` is not safe, whatever else it documents.
- `addDir` — the real project directory the node works on, granted alongside
  `cwd` (separate, so the memory boundary stays a clean directory split).
- `agentsRootAbs` — absolute glob-flavored `.agents` root, granted only so the
  backend can DENY `_meta/**`: passports and dialog logs live there,
  deliberately outside both `cwd` and `addDir`.
- `model`, `effort` — NODE-level, same for every session; map them onto whatever
  the tool accepts (item 5).
- `systemPrompt` — engine-authored policy (identity, boundaries, escalation
  markers), single-line by construction; deliver as the tool's system-prompt
  append, not as a user message.
- `resumeSessionId` — continue this conversation; absent means fresh. With
  `fork: true`, branch instead of moving it (the source must stay intact).
- `fork` — only meaningful with `resumeSessionId`.
- `message` — this turn's user message; feed via stdin, never argv (length and
  quoting hazards).
- `backendOpts` — the `key=value` bag from repeatable `--backend-opt`, stored on
  the session entry and passed through untouched. Opaque to the engine:
  interpreting AND validating it is the backend's job.

## Due-diligence checklist — verify empirically

Trusting a tool's documentation has already caused real bugs here. Check each
item against the actual tool before trusting a backend with billed work, and
again after tool updates — all of it can change silently.

1. **Session continuity: what is a resume keyed to?** Have a session remember a
   fact only it knows, then resume from a state where your assumed key is wrong
   (different working directory, mangled id) and ask for the fact. A real resume
   answers; a silently restarted context answers confidently from a blank slate
   that looks like success. If the tool can fail this way, the backend must probe
   for continuity and surface the loss as an error, not book an amnesiac reply as
   a normal turn.

2. **Restricted mode: containment, or just a tool-name gate?** Grant only
   non-shell file tools, then ask the agent to READ a file one level above its
   working directory via a relative path, and separately to WRITE one. If either
   succeeds, it is not a containment boundary here: `_meta/` and every sibling
   cell sit outside `cwd` on purpose. The engine's `_meta` denies assume the
   backend can deny paths; one that can't must say so in `permissionModel`.

3. **Reported cost: real, or a structural zero?** Flat-rate and subscription
   tiers can report `0` for calls that are anything but free — indistinguishable
   from "free" or "not computed". Test with real calls under production billing.
   A backend that can report `0` must not feed `budget_usd` accounting (the cap
   would never trip); use a token-count limit and say so loudly in the header.

4. **Hard timeout: "never started" vs "killed mid-work".** Force both. The first
   has nothing to salvage (`launchFailed: true`). The second may have written
   real files, so it must come back as a plain `isError`. A backend that can't
   tell them apart must report the ambiguous case as ran-and-failed:
   over-salvaging an empty cell costs a no-op commit, under-salvaging a
   half-written one loses real work. `wake()` plus `claude.js` is the worked
   example.

5. **The model actually used: observable, or only inferable?** A tool that
   resolves an abstract slot/profile/role to a concrete model can have that
   mapping changed externally between two wakes of one long-lived session. Test
   exactly that. If `call()` exposes only what was requested, the passport
   records intent, not truth — surface the model actually used.

This applies to `claude.js` too: it satisfies every item, which is not the same
as being exempt.

## Registering a new backend

1. Write `backends/<name>.js` implementing the contract.
2. That's the registration — the engine scans this directory on commands that
   can wake something. There is no map to edit.
3. Select it per session: `new <address> --backend <name> [--backend-opt
   key=value ...]`, or `session new <address> <sessionName> --backend <name>`.
   Omit `--backend` and nothing changes: the default is `claude`, and session
   entries written before this field existed fall back to it lazily.
