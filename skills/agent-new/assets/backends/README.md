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

Three required exports, plus optional ones:

- `name: string` — what `--backend <name>` selects.
- `permissionModel: string` — a declarative label for the write containment
  the backend's own implementation claims: `path-scoped` (file patterns inside
  the working directory — can allow charter.md while denying dialog.md beside
  it), `sandbox` (whole-directory at best: codex's workspace-write, task #44), `tool-scoped` (gates tool
  NAMES, not where they reach), or `none`. `none` means plainly that the
  adapter can enforce NO restriction at all: no write containment, no tool
  gating, no path rule (rush, task #43). Pick `none` rather than a label that
  overstates what is enforced.
  **Self-reported, not certified.** The engine's only use of the string is a
  load-time check that it names one of the three values — nothing reads it at
  call time, and no enforcement is built from it. What the engine itself
  provides is the directory boundary anchored at `cwd` (below); beyond that,
  containment is whatever this backend's implementation actually does. A wrong
  claim is a silent hole — hence checklist item 2.
- `policyKeys?: string[]` — the tree policy keys this backend HONORS, each one of
  `agent_engine`, `agent_push`, `initiative` (`lib/foundation/state/policy.js`).
  The engine refuses a call, before anything is billed, when the resolved policy
  carries a non-default value for a key not listed here: a backend never ignores a
  relaxed setting silently. Omitted means none listed. Anything that is not an array
  of those names fails the load-time contract check. Defaults: `deny`, `deny`,
  `reactive`. `policyKeys` means the adapter can REALIZE a relaxed value; it does
  not mean the restrictive value is enforced. `initiative` is ADVISORY (a sentence
  in the engine's system prompt that no tool applies); every backend can realize it.
- `policyEnforced?: string[]` — the RULE keys (`agent_engine`, `agent_push`) whose
  RESTRICTIVE value (the default) the backend can ENFORCE as a rule its tool applies
  (Claude: both, through its argv denies). An ADVISORY key (`initiative`) listed here
  is a load-time contract error: advisory keys are never enforced rules. For a
  restrictive rule key not listed here, `new` and `session new` refuse before anything
  is billed or created, naming those keys, and say the restriction would exist only as
  prompt text. Advisory keys never need the ack. The
  operator accepts that with `--backend-opt policy-unenforced=ack`. The ack is an
  engine-level option: it is validated by the engine (only `ack`), stored with the
  session (`session list` shows it), and never passed to the backend's
  `validateOpts` or `call`. Omitted means none enforced. Malformed values fail the
  load-time contract check.
- `envKeys?: string[]` — the environment variables the backend PASSES to the process
  it spawns, each one of `AGENT_TREE_ENGINE`, `AGENT_TREE_PROJECT`,
  `AGENT_TREE_ADDRESS`, `AGENT_TREE_CALLER` (`lib/foundation/state/policy.js`). A
  backend that cannot pass environment omits it. The engine needs all four for
  `agent_engine=allow` and refuses that policy before anything is billed otherwise,
  because the agent is told to run `$AGENT_TREE_ENGINE`. Anything that is not an array
  of those names fails the load-time contract check.
- `call(opts)` — one turn, synchronous (the engine already runs the whole CLI as
  a blocking background job). Returns:

  - `isError` (required) — the process ran and the turn FAILED. The engine
    salvages what the agent wrote (`[TURN FAILED]` dialog entry plus a partial
    commit) and books a failed call. THROW instead for input-shape problems
    catchable before the network (a newline or `%` in an argument): a throw
    becomes a clean fatal error, releases the session lock, and is journaled as a terminal `rejected` line in `runs.jsonl` (cost 0) — never as `unknown`.
    The mirror case — RETURNING a value that fails the engine's response
    shape-check (a missing or wrong-typed `isError`/`result`/`sessionId`, a
    non-numeric `costUsd`, an impossible flag combination) — is booked the
    opposite way: such a value can only exist AFTER the call ran, so the
    engine journals the run as `error` and settles it as `error`/unknown-cost
    — the scope taints until `cost unresolved` / `cost acknowledge` resolves
    it. (This is why a backend that already started its call must never
    throw: return `isError` — plus `orphanPossible: true` when supervision
    was lost — and return a well-formed value.)
  - `result` (required) — reply text, or failure text when `isError`.
  - `sessionId` (REQUIRED on a successful call — a non-empty string; optional
    only when `isError`) — the id a later wake passes back as
    `opts.resumeSessionId`, stored verbatim in the passport. The engine does
    not invent one: a stateless backend that omits it on success silently
    breaks every later `--resume` on that session (the next wake starts a
    fresh session and the passport's id points at nothing).
  - `costUsd?` — booked into the ledger, gated by `budget_usd`. See item 3.
  - `costAvailable?` — the engine's rule, precisely: known iff `costAvailable
    === true`, OR `costAvailable` is absent AND `costUsd` is a real number.
    `costAvailable: false` always wins, even over a numeric `costUsd` — set it
    when the number is a structural zero (flat-rate/subscription tier, item
    3), not a real "this call cost nothing". A backend written before this
    field existed, returning a genuine number and nothing else, is trusted
    (the common case for anything not yet updated). One that returns NEITHER
    a number NOR `costAvailable: true` is treated as unknown too — silence is
    not the same as a vouched-for zero. Unknown calls make `tree`/`cost`/
    `send` warn instead of showing a clean number that quietly under-counts,
    and once one exists anywhere in a budget-capped scope, further calls
    under that scope are refused outright — an uncounted call means the real
    spend could already be over budget with no way to tell.
  - `cacheReadTokens?` — drives the "consider compact" hint.
  - `launchFailed?` — `true` ONLY when the process never started; the engine
    then skips salvage and bookkeeping. The reference backend resolves
    `claude` across PATH/PATHEXT before spawning and reports a missing
    binary as launchFailed itself — a local-install problem, not a failed
    turn, and the reactive alternative (matching cmd.exe's `is not
    recognized` or exit 127/9009 on stderr) misfires, because the agent's
    own Bash tool produces that exact output on real turns. Anything that
    ran must not set it (item 4).
  - `orphanPossible?` — `true` ONLY when the backend lost supervision of an
    ALREADY-SPAWNED process and cannot prove it is gone: a dead spawn worker,
    or a timeout kill whose process tree could not be confirmed dead. The
    engine cannot know from the outside whether a killed call's underlying
    process really exited, and that uncertainty is exactly the
    two-writers-on-one-session race the engine's lock layer exists to prevent.
    On `isError: true` + `orphanPossible: true` the engine therefore keeps the
    session lock in place, flagged `suspectedOrphan`: admission refuses the
    session with exit 7 until a human confirms the orphan is really gone and
    runs `locks release --force`. A CONFIRMED tree kill must come back as an
    explicit `orphanPossible: false` — the engine honors the typed verdict and
    never overrides it with its legacy fallback, which applies only to results
    that omit the field entirely (backends written before it existed; for
    those, a failed result matching the "Killed by the N-minute call timeout"
    text is classified orphan-suspect as before). Invariant, enforced by the
    engine's response shape check (a violation dies as a malformed response):
    `orphanPossible: true` beside `isError: false` is semantically impossible
    and is rejected, exactly like `launchFailed: true` beside `isError: false`
    — both flags describe a call that RAN; a process that never started can
    orphan nothing, so that case is `launchFailed: true` instead.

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
  mid-flight. The reference backend (`claude.js`) additionally rejects a
  `--backend-opt timeout` that's non-finite or exceeds a practical 24h cap —
  worth mirroring if your own backend accepts an open-ended duration string:
  an unparseable/overflowing value silently degrading back to the short
  default staleness window defeats the exact guarantee this hook exists for.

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
- `policy` — the resolved tree policy for this call: `agent_engine` (`deny` or
  `allow`: may an agent run the engine), `agent_push` (`deny` or `allow`) and
  `initiative` (`reactive` or `free`, advisory). Each key resolves from the node's own
  `new --policy` override, else the nearest ancestor's, else the tree default.
  The engine already builds `systemPrompt` from `initiative`; a backend maps the
  other two onto its own permissions. Omitted means the defaults.
- `env?` — present ONLY when `policy.agent_engine` is `allow`: the four
  `AGENT_TREE_*` variables (see `envKeys`). `AGENT_TREE_ENGINE` is the absolute path of
  the running engine entry, `AGENT_TREE_PROJECT` the project directory,
  `AGENT_TREE_ADDRESS` and `AGENT_TREE_CALLER` the node's own address. Merge them over
  the environment of the spawned process. Absent means the child inherits the
  environment exactly as before; the engine never sends an empty object.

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
   Lesson (rush): a zero reported by an unpriced model is not a real zero. Book
   the cost only when it is positive; otherwise `costAvailable: false`.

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

### Lessons from the rush adapter (apply to any backend)

- Continuity is keyed to a store, not to the id alone. A session id is findable
  only in the store that wrote it; the same id under another working directory
  was a silently NEW session with exit 0 (item 1). Pin the store explicitly and
  probe that the id exists before the turn: a missing id must throw, not resume.
- Cost fields: book a cost only when it is positive; a zero from an unpriced
  model is `costAvailable: false` (item 3).
- Model override: check which slot or default an override really replaces
  (item 5). Record the model the call used, not the one requested.
- Declare only what is verified. `envKeys` for rush was declared once a live
  probe showed the variables reach the agent's shell. A restrictive value the
  backend cannot enforce is not silent: it lands in `policyEnforced`'s
  complement and needs the operator's ack at birth.

### Lessons from the codex adapter (task #44)

- A CLI that parses `-c key=value` values as TOML treats a raw prompt as a
  literal only when it does not parse. Through `cmd.exe` on Windows, an odd
  count of double quotes or a `%` breaks the argument. Refuse such a prompt
  before the spawn; do not try to repair it.
- Help text is not a live check. A flag can say "workspace-write" and still
  not hold in practice; until a boundary is observed live, leave
  `policyEnforced` empty and say so in `permissionModel`'s knowledge notes.
- A CLI that reports tokens and no price makes `costAvailable: false` on every
  completed turn. Under a budget cap the engine then permits one such call,
  not an unlimited run. State that to the operator.
- Declare `envKeys` only after a live probe shows the variables reach the
  agent's shell tool. A CLI may filter the shell environment by default; a
  per-run override that re-enables it must not weaken the sandbox.

## Registering a new backend

1. Write `backends/<name>.js` implementing the contract.
2. That's the registration — the engine scans this directory on commands that
   can wake something. There is no map to edit.
3. Select it per session: `new <address> --backend <name> [--backend-opt
   key=value ...]`, or `session new <address> <sessionName> --backend <name>`.
   Omit `--backend` and nothing changes: the default is `claude`, and session
   entries written before this field existed fall back to it lazily.
