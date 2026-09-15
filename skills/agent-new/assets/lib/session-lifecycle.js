// session-lifecycle.js — the "create/transition an identity" verb family:
// retire (permanent), session new (create/fork a named session), session
// close, and compact (squeeze + rebirth). Depends on state.js, meta.js,
// locks-core.js, journal.js, git.js, backend-call.js, and wake.js (compact
// calls wake() directly, twice, under one externally-held lock).

import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import {
  die, assertValidName, resolveSessionFlag, requireFlagValue, resolveBackendModule,
  parseBackendOpts, validateBackendOpts, caseInsensitiveNameClash, backendTimeoutMs,
  charterPath, dialogPath, args,
} from './state.js';
import {
  readMeta, updateMeta, readConfig, resolveLimit, recomputeLedger,
  postCallCellRetry, appendDialog, runStart, runEnd,
} from './meta.js';
import {
  lifecycleMutexLive, acquireLifecycleMutex, lifecycleMutexPath, releaseTokenChecked,
  acquireLock, releaseLock, dieNoSession, markLockSuspectedOrphan,
  isOrphanSuspectResult, releaseLockOrMarkSuspectedOrphan, parentHasLiveBirthInFlight,
} from './locks-core.js';
import { sessionLockLive } from './locks-display.js';
import {
  replayPendingSettlements, journalIntent, reserveBudget, journalSettleFromOut,
  recordPendingSettlement,
} from './journal.js';
import { commitCell, refuseIfCellGitOrphanSuspected, cellGitOrphanSuspected } from './git.js';
import { callBackend } from './backend-call.js';
import { wake } from './wake.js';

export function cmdRetire() {
  const address = args._[0];
  if (!address) die('Usage: retire <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Flip the state only while holding EVERY open session's lock (a node
  // can have several) — the multi-session analogue of sessionClose()'s
  // single-lock pattern. wake() re-checks `retired` fresh under ITS
  // session lock, but that only protects calls that haven't yet acquired
  // their lock when retire's write lands; a call already mid-turn holds
  // its own lock, and retire must refuse against it instead of flipping
  // the state out from under a live call. All acquisitions happen inside
  // the same try whose finally releases everything acquired so far —
  // failing on session 2 must not leak session 1's lock, and a refused
  // flip must not leave any held.
  //
  // LOCK ORDER (shared with sessionNew()): strict two levels — this
  // per-agent lifecycle mutex (locks/_lifecycle.mutex) is always
  // acquired FIRST and released LAST, by exactly these two commands
  // (retire and session new); session locks are only ever acquired
  // AFTER it; the cell mutex (inside updateMeta/commitCell) only after
  // session locks. No other code path takes the lifecycle mutex, so no
  // acquisition cycle can form — no deadlock.
  //
  // WHY retire holds it across its snapshot: a concurrent `session new`
  // is serialized against this whole body, so it has either NOT started
  // (its session is correctly absent from the snapshot below) or has
  // FULLY finished writing the passport (correctly present). Without it,
  // a mid-flight create — lock held, backend call running, name not yet
  // in the passport — was invisible to the Object.keys(meta.sessions)
  // snapshot: retire flipped the state to 'retired', then sessionNew's
  // updateMeta added the new session to the now-retired passport unopposed.
  //
  // Busy-refuse (exit 7), matching the sessionLockLive refusals below —
  // no waiting; a create/retire in flight is transient, retry when it
  // finishes.
  if (lifecycleMutexLive(address)) {
    die(`Agent "${address}" has a session create/retire in flight — retry when it finishes.`, 7);
  }
  const held = [];
  let lifecycleToken = null;
  try {
    lifecycleToken = acquireLifecycleMutex(address, 'retire');
    // Child-birth guard: a `new` under THIS agent holds a durable
    // birth-in-flight marker (locks/_birth-<child>.mutex) in OUR locks/
    // dir for the whole billed backend call, created and removed under
    // this SAME lifecycle mutex — so checking it here has no TOCTOU
    // window. Retiring mid-birth would strand a live, paid child under a
    // permanently retired parent (its every "up" refused forever).
    // Busy-refuse (exit 7, transient): the birth's own finally removes
    // the marker, so this clears by itself; a hard-killed birth's
    // marker ages out via the same staleness rule as every other lock
    // (birthInFlightRecordLive).
    if (parentHasLiveBirthInFlight(address)) {
      die(`Agent "${address}" has a child birth in flight — retry when it finishes.`, 7);
    }
    // The snapshot MUST be taken under the lifecycle lock — the meta
    // read above is only the existence check. (One more subtlety the
    // lock buys: acquireLock of each open session below can take
    // arbitrarily long on a busy sibling; a snapshot taken before it
    // could go stale anyway.)
    const snapshot = readMeta(address);
    if (!snapshot) die(`Agent "${address}" disappeared while retiring.`, 1);
    const openSessions = Object.keys(snapshot.sessions).filter((n) => (snapshot.sessions[n].state || 'open') !== 'closed');
    for (const name of openSessions) {
      // Cheap preflight only — the authoritative check is the
      // acquireLock() below, which holds the SAME lock file a
      // concurrent send/wake() acquires.
      if (sessionLockLive(address, name)) {
        die(`Session "${name}" of "${address}" is busy — retire it once the in-flight call finishes.`, 7);
      }
      held.push({ name, token: acquireLock(address, name, 'retire') });
    }
    updateMeta(address, (m) => { m.state = 'retired'; });
  } finally {
    for (const h of held) releaseLock(address, h.name, h.token);
    // Released LAST — mirror of the acquisition order (see LOCK ORDER
    // above). Guarded on the token: releaseLock(_, _, null) unlinks
    // UNCONDITIONALLY (its documented cleanup semantics), so releasing a
    // never-acquired lock here would delete a LIVE holder's lifecycle
    // mutex on the busy-refuse path — the one outcome this lock must
    // make impossible.
    if (lifecycleToken != null) releaseTokenChecked(lifecycleMutexPath(address), lifecycleToken);
  }
  console.log(`${address} is now retired — cannot be woken, memory and logs remain readable.`);
}

export function sessionNew() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name || args.from === true) { // bare --from parses as `true`
    die('Usage: session new <address> <name> [--from <existing-session>] [--title "..."] [--backend <name>] [--backend-opt key=value]', 1);
  }
  // A name becomes a filename (locks/<name>.json) — same rules as one
  // address segment.
  assertValidName(name);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6); // mirrors send

  // Round 18b (review P1): `session new` is a real billed wake (a session
  // is created by talking to the model) but does NOT go through wake(),
  // so the git-suspected-orphan cell marker needs its own pre-backend gate
  // here — otherwise this cold-start path could start a second WRITER
  // beside a possibly-still-alive git process, the exact hazard the marker
  // exists to prevent. Deliberately the EARLIEST refusal in the command —
  // before the lifecycle mutex, before any session lock, before the
  // journal intent — so nothing has been acquired yet and the typed
  // EngineDie from git.js's exported guard (reused verbatim) can simply
  // propagate to the top level.
  refuseIfCellGitOrphanSuspected(address);
  // (see the lock-order comment inside the try below; the mutex lives
  // at locks/_lifecycle.mutex, not under a session name — see
  // acquireLifecycleMutex). Names are unique FOREVER — closed sessions
  // keep theirs, so their history stays addressable; reuse would make
  // old log lines lie about their context.
  if (meta.sessions[name]) die(`Session "${name}" already exists on "${address}" — names are unique forever, even after close.`, 1);
  // Also unique CASE-INSENSITIVELY (see caseInsensitiveNameClash):
  // `main` and `Main` would pass the exact-match check above yet share
  // one lock file on NTFS.
  const caseClash = caseInsensitiveNameClash(Object.keys(meta.sessions), name);
  if (caseClash) die(`Session "${name}" collides with existing session "${caseClash}" on "${address}" — names must differ beyond case: lock files are case-insensitive on Windows, so both would share one lock.`, 1);

  // Same fail-fast contract as cmdNew: a typo'd backend dies before the
  // billed call, not inside it.
  const backendName = requireFlagValue('backend', '--backend requires a name: --backend <name>') || 'claude';
  resolveBackendModule(backendName);
  const backendOpts = parseBackendOpts(process.argv.slice(3));
  validateBackendOpts(backendName, backendOpts);

  let from = null;
  let src = null;
  if (args.from !== undefined) {
    from = String(args.from);
    assertValidName(from); // must reference a real (hence well-formed) name
    src = meta.sessions[from];
    if (!src) dieNoSession(address, from);
    if (sessionLockLive(address, from)) {
      // Forking MID-APPEND could copy a torn transcript — same
      // transient semantics as a busy wake: refuse now, retry later.
      die(`Source session "${from}" of "${address}" is busy — forking mid-call could copy a torn transcript; retry when the in-flight call finishes.`, 7);
    }
    if (src.state === 'closed') {
      die(`Source session "${from}" of "${address}" is closed — cannot be forked from it.`, 6);
    }
  }

  const config = readConfig();
  // This IS a real billed wake — a session is created by talking to the
  // model, like birth — so gate it like cmdNew's birth check, against
  // the address's own scope where the cost lands. null = no cap (the
  // default): the plain journalIntent path below, nothing else. When a
  // cap IS set, admission happens at the intent write below via
  // reserveBudget(): one short atomic critical section that refuses or
  // commits a reservation, after which the call runs with NO budget
  // lock held — two `session new` sharing one $-capped scope used to
  // both pass the same stale snapshot and land over budget together
  // (reproduced: cap $0.02, two parallel $0.01 calls landed at $0.04),
  // and the whole-call mutex that fixed it serialized every call; the
  // reservation closes the same race while letting genuinely affordable
  // calls overlap. The reservation is retired by the settlement in the
  // inner finally below, or resolves abandoned via its token if this
  // process dies first.
  const { value: budget, scopeAddress: budgetScope } = resolveLimit(address, 'budget_usd', config);
  let sessionLockToken = null;
  let sourceLockToken = null;
  let lifecycleToken = null;
  let sessionLockMarkedOrphan = false; // round 15: set when the target lock was flagged suspectedOrphan instead of released
  let sourceLockMarkedOrphan = false; // round 15 (Finding 1): set when the SOURCE (--from) lock was flagged suspectedOrphan instead of released
  let out;

  // Single line each — backend args must not contain newlines (claude.js).
  const message = from
    ? `You have just been forked from your own session "${from}" into a new session "${name}" — same memory, separate path from this moment. Confirm with one short message.`
    : `You have just been woken in a brand-new session "${name}" (a fresh context, separate from your other sessions) under address ${address}, role: ${meta.role}. Confirm you're awake with one short message.`;

  try {
    // LOCK ORDER (shared with cmdRetire()): strict two levels — this
    // per-agent lifecycle lock is always acquired FIRST (before the
    // target session lock and before any --from source lock) and
    // released LAST, by exactly these two commands (session new and
    // retire); session locks are only ever acquired AFTER it; the cell
    // mutex (inside updateMeta/commitCell) only after session locks. No
    // other code path takes the lifecycle lock, so no acquisition cycle
    // can form — no deadlock.
    //
    // WHY it's held through the durable passport write (the updateMeta
    // below that records the new session): a concurrent `retire` builds
    // its openSessions snapshot from the passport, and a mid-flight
    // create — this lock held, backend call running, name not yet in
    // the passport — used to be invisible to that snapshot: retire
    // flipped the state to 'retired', then this function's updateMeta
    // added the new session to the now-retired passport unopposed. (The
    // fresh `retired` re-check further down only closes the window
    // BEFORE the backend call, not the minutes-long call itself.)
    // Serialized under this lock, retire either runs entirely before us
    // (our own fresh re-check below then refuses with exit 6) or
    // entirely after us (sees the new session, holds it too).
    //
    // Busy-refuse (exit 7), matching the other transient refusals — no
    // waiting. sessionLockLive is the cheap preflight with the clear
    // message; the acquireLock beneath it stays authoritative (it
    // re-decides liveness and reclaims only proven corpses) if the
    // preflight races.
    if (lifecycleMutexLive(address)) {
      die(`A retire or another session create is in flight on "${address}" — retry when it finishes.`, 7);
    }
    lifecycleToken = acquireLifecycleMutex(address, 'session-new');

    sessionLockToken = acquireLock(address, name, 'session-new', backendTimeoutMs(backendName, backendOpts));

    // Re-check retired on a FRESH read, now that the target's own lock
    // is held: the top-of-function check above ran against the
    // caller's snapshot, taken before this lock was even requested — a
    // `retire` landing in that window went unnoticed and the node got a
    // new session anyway.
    const freshForTarget = readMeta(address);
    if (!freshForTarget) die(`Agent "${address}" disappeared while preparing this session.`, 1);
    if (freshForTarget.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
    // Fresh duplicate-name re-check, same reasoning as the retired check
    // above: the top-of-function check ran against the caller's
    // snapshot, taken before the target lock was acquired — a sibling
    // `session new` of the SAME name that finished (and released this
    // lock) while we waited went unnoticed, and this call would
    // otherwise pay for its own backend call and overwrite the
    // sibling's just-created entry via the plain `m.sessions[name] =
    // sess` assignment below.
    if (freshForTarget.sessions[name]) die(`Session "${name}" already exists on "${address}" — names are unique forever, even after close.`, 1);
    const freshCaseClash = caseInsensitiveNameClash(Object.keys(freshForTarget.sessions), name);
    if (freshCaseClash) die(`Session "${name}" collides with existing session "${freshCaseClash}" on "${address}" — names must differ beyond case: lock files are case-insensitive on Windows, so both would share one lock.`, 1);

    // The `from` checks above (busy/closed) ran against a snapshot
    // taken before the session locks were acquired — arbitrarily stale
    // by the time we get here. Target can never collide with an
    // existing session (name must be unused), so acquiring
    // target-then-source below can never deadlock against another
    // `session new --from` doing the reverse. Held only through the
    // fork call itself (not through updateMeta below, unlike the
    // target lock): once the backend has actually forked from it, the
    // source can't be further corrupted by whatever happens to it next.
    let freshSrc = src;
    if (from) {
      sourceLockToken = acquireLock(address, from, 'session-new-fork-src', backendTimeoutMs(backendName, backendOpts));
      const freshForSrc = readMeta(address);
      if (!freshForSrc) die(`Agent "${address}" disappeared while preparing the fork.`, 1);
      freshSrc = freshForSrc.sessions[from];
      if (!freshSrc) dieNoSession(address, from);
      if (freshSrc.state === 'closed') {
        die(`Source session "${from}" of "${address}" is closed — cannot be forked from it.`, 6);
      }
    }

    const jScope = { call: 'session-new', address, session: name, parent: meta.parent ?? null };
    // EVERY admission drains the settlement outbox first (same rule as
    // wake()): a budgeted gate is about to trust the journal, and an
    // unbudgeted birth has no gate that would ever drain it later (round 16).
    replayPendingSettlements();
    const journalId = budget !== null
      ? reserveBudget(jScope, { scopeAddress: budgetScope, budget, scopeLabel: budgetScope || '(whole session)', limitHint: budgetScope || address, suffix: '\nSession cancelled.' })
      : journalIntent(jScope);
    const runId = runStart(address, { call: 'session-new', session: name });
    try {
      // With --from: resume the SOURCE id with fork:true inside THIS
      // cell. Sessions live under the physical cwd, which made
      // cross-cell forks 100% broken — same-cell is exactly the case
      // that works. Without: clean slate. freshSrc.id, not the
      // pre-budget-wait `src.id`: a compact() racing in that wait
      // window would have rewritten the source's session id, and this
      // is read fresh, under the source's own lock, immediately before
      // the call.
      out = callBackend(meta, message, { resumeSessionId: from ? freshSrc.id : undefined, fork: !!from, backendName, backendOpts, runId });
    } finally {
      // Round 15 (Finding 2): the backend call finished — if its
      // outcome says the process may still be alive (timeout-killed,
      // or the backend reported orphanPossible), the TARGET lock is
      // flagged suspectedOrphan here instead of being released by the
      // finally below. A repeated `session new` of the same name is
      // then refused at admission (the suspectedOrphan gate) instead
      // of silently re-admitted for a second paid call. Marking NOW —
      // not at the die below — so the flag lands before anything else
      // can observe the lock; the outer finally skips its release when
      // the flag was set. On every normal outcome nothing changes: the
      // lock is still held through the identity write, exactly as before.
      if (isOrphanSuspectResult(out)) {
        markLockSuspectedOrphan(address, name, sessionLockToken);
        sessionLockMarkedOrphan = true;
        // Round 15 (Finding 1): the SOURCE lock gets the same
        // treatment when this was a --from fork. The fork RESUMES the
        // live source session — if the fork call's outcome says the
        // process may still be alive, it may still be driving the
        // SOURCE session too, so releasing the source lock here would
        // admit an immediate `send --session <src>` alongside it: two
        // writers on one conversation, the exact race the lock exists
        // to prevent. Flag it like the target and skip both release sites.
        if (from && sourceLockToken != null) {
          markLockSuspectedOrphan(address, from, sourceLockToken);
          sourceLockMarkedOrphan = true;
        }
      }
      if (out) runEnd(address, runId, out); // skipped when callBackend died after booking its own terminal run record
      // SETTLEMENT for every outcome — including the isError die below,
      // whose 'error'/unknown settlement is durably paired before that
      // branch runs. A settlement RECORDING failure (mutex contention
      // on the cost journal, disk error, ...) must NOT abort the
      // post-try passport/identity write: the backend genuinely
      // answered and the call's real result IS being kept and recorded
      // — the intent merely stays unpaired (which fail-closes budgeted
      // calls in this scope until resolved), so warn loudly and let the
      // brand-new session's identity still be recorded.
      try {
        journalSettleFromOut(journalId, out, jScope);
      } catch (settleErr) {
        console.error(
          `[agent-tree] JOURNAL SETTLEMENT DID NOT LAND for ${jScope.call} on ${address}, session "${jScope.session}" — the backend call's real result IS being kept and recorded, but the unpaired intent fail-closes budgeted calls in this scope until resolved. Underlying error: ${settleErr && settleErr.message ? settleErr.message : settleErr}`,
        );
        // Round 13: sidecar the failed settlement so the next budgeted
        // admission replays it and un-fail-closes the scope automatically.
        recordPendingSettlement(journalId, out, jScope);
      }
      // Skipped too when the fork outcome was orphan-suspect: the
      // source lock stays held and flagged, exactly like the target
      // (round 15, Finding 1).
      if (from && !sourceLockMarkedOrphan) releaseLock(address, from, sourceLockToken);
    }
    // The lock is deliberately NOT released here (unlike wake(), which
    // releases right after the call): releasing before the name is
    // durably recorded in the passport left a window where a SECOND
    // `session new` of the SAME name saw the lock free, acquired it
    // itself, and paid for its own backend call — one of the two paid
    // sessions then vanished when the later updateMeta overwrote the
    // earlier one's entry (`m.sessions[name] = sess` is a plain
    // assignment, not a merge). Held through updateMeta below, that
    // second attempt's own acquireLock hits EEXIST and busy-dies before
    // it ever touches the network — a die() turned throw unwinds
    // through the finally below, which releases it, since nothing
    // should be recorded for that path.
    // Like cmdNew: NO salvage — nothing prior exists for a brand-new session.
    if (out.isError) {
      // The failed attempt WAS a real, possibly billed call, but the
      // session was never created — there's no session entry (and no
      // ledger sum) to attach a cost to. The journal settlement in the
      // finally above is what subtreeHasUnknownCost actually reads
      // (round 16a: 'error', unknown:true only when the backend didn't
      // price the turn; a PRICED failed session-new already shows up
      // in this node's journal-derived figures). The legacy counter
      // below stays only as the display mirror status/tree/cost show,
      // and — round 16b — is written ONLY for the unpriced case.
      // Recorded BEFORE the lock is released: durably visible before
      // we let go.
      const failedSessionCostKnown = out.costAvailable === true
        || (out.costAvailable !== false && typeof out.costUsd === 'number');
      if (!failedSessionCostKnown) {
        const orphanRecord = postCallCellRetry(address, 'the failed session-new orphan-cost record', () => updateMeta(address, (m) => {
          m.orphan_unknown_cost_calls = (m.orphan_unknown_cost_calls || 0) + 1;
        }));
        if (!orphanRecord.ok) {
          console.error(`[agent-tree] FAILED-BIRTH BOOKKEEPING DID NOT LAND for ${address}, session "${name}" — the session-new call genuinely ran and its durable money record is the journal settlement already written in the finally above; only the display-mirror orphan counter (the passport counter that status/tree/cost show) timed out twice against a live mutex holder. This is bookkeeping degradation, not a lost or unrecorded paid call. Underlying: ${orphanRecord.cause.message}`);
        }
      }
      die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
    }

    // Same rule as wake()/cmdNew(): known iff explicitly vouched for,
    // or no verdict at all but a real number came back.
    const costKnown = out.costAvailable === true
      || (out.costAvailable !== false && typeof out.costUsd === 'number');
    const sessionCostUsd = typeof out.costUsd === 'number' ? out.costUsd : 0;

    const now = new Date().toISOString();
    const sess = {
      id: out.sessionId,
      title: args.title ? String(args.title) : name,
      created: now,
      last_used: now,
      calls: 1,
      cost_usd: sessionCostUsd,
      unknown_cost_calls: costKnown ? 0 : 1,
      last_cache_read_tokens: out.cacheReadTokens || 0,
      failed_calls: 0,
      history: [],
      state: 'open',
    };
    if (from) sess.forked_from = from;
    sess.backend = backendName;
    if (Object.keys(backendOpts).length > 0) sess.backendOpts = backendOpts;
    // Same stale-snapshot hazard as wake(), and the site where it was
    // observed: three `session new` launched together each wrote back
    // the passport read before its own call, so only the last one's
    // session survived.
    const bookkeeping = postCallCellRetry(address, 'the post-call session-identity write', () =>
      updateMeta(address, (m) => {
        m.sessions[name] = sess;
        recomputeLedger(m);
        // Latest observation, not a sum — this newest session ran last.
        m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
      }));
    let bookkeepingCause = bookkeeping.ok ? null : bookkeeping.cause;
    if (bookkeeping.ok) {
      // Round 19 (review P1-2): the pre-backend admission check
      // (refuseIfCellGitOrphanSuspected above) is point-in-time only — a
      // concurrent writer can flag this cell while the billed call runs.
      // Skip THIS command's own git commit (loudly) rather than run it
      // beside a possibly-still-alive process; the paid backend result is
      // still delivered below and the identity IS recorded.
      if (cellGitOrphanSuspected(address)) {
        console.error(`[agent-tree] SKIPPING session-new's cell git commit on ${address}, session "${name}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The session identity IS recorded and the paid call's result is still delivered below; this command just runs no git beside the possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
      } else {
        try {
          const commit = postCallCellRetry(address, 'the post-call cell commit', () =>
            commitCell(address, `session new: ${name}`));
          if (!commit.ok) bookkeepingCause = commit.cause;
        } catch (commitThrew) {
          // Round 19 (review P1-3): the session lock is STILL HELD here (its
          // release sits below the commit on purpose) — a commit-pipeline
          // throw (the marker double-failure's GitOrphanMarkerUnrecordedError
          // wrapped by postCallCellRetry, or anything else) must transition
          // the STILL-HELD lock into suspected-orphan instead of letting the
          // finally below release it clean for the next writer, then
          // rethrow so this command still fails loudly. Mirrors wake().
          const marked = markLockSuspectedOrphan(address, name, sessionLockToken);
          if (!marked) {
            console.error(`[agent-tree] ${address}: could not durably flag session "${name}" as suspected-orphan after the post-call git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
          }
          sessionLockMarkedOrphan = true; // the finally below must NOT release what the flag now holds
          throw commitThrew;
        }
      }
    }
    if (bookkeepingCause) {
      console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for session-new on ${address}, session "${name}" — the backend call genuinely answered and its cost is settled in the journal, but the session-identity write timed out twice against a live mutex holder: "${name}" is NOT recorded in the passport and the paid session id is recoverable only from the journal and runs.jsonl. A retry of session new with the same name will be admitted again and PAY AGAIN (the recorded identity it would clash with was never written) — that is the honest state, reported here rather than hidden. Underlying: ${bookkeepingCause.message}`);
      // Unlike wake()'s double-timeout path — where the session already
      // existed and delivering the paid answer with exit 0 is right — a
      // session new's ENTIRE product is the new, addressable session
      // identity, and that identity was never recorded. A normal
      // success footer under a "NOT recorded" warning is a
      // contradictory signal that a footer/exit-code-parsing router
      // reads as "session created". So this one outcome gets its own
      // verdict: no answer on stdout, no footer, a DEGRADED marker
      // instead, and exit 9 — distinct from every other engine code (1
      // usage, 2 limit refusal, 3 missing agent, 4 backend error, 5
      // pending limit ask, 6 retired/closed, 7 busy/mutex, 8 missing
      // session). The finally below still releases the held locks;
      // appendDialog and the answer print are skipped — nothing more
      // is recorded for a session that doesn't exist.
      die('[session new: DEGRADED — identity NOT recorded, backend call already paid, see warning above]', 9);
    }
    // NOW — the name is durably recorded, so a concurrent `session new`
    // of the same name will die() on meta.sessions[name] existing
    // rather than race this lock for a chance to pay for the same name
    // twice. (On the degraded path above the name is NOT durably
    // recorded — the warning says so, and the release is still
    // unconditional.)
    releaseLock(address, name, sessionLockToken);
  } finally {
    // Every path out of here — budget refusal, a die() turned throw, or
    // success — releases both locks. Token-checked, so these are
    // no-ops where the explicit releases above already ran.
    // Token-guarded like the lifecycle release below (round 14):
    // releaseLock's null-token branch is UNCONDITIONAL cleanup,
    // documented for the explicit `locks release --force` admin
    // command. A null here means this call never acquired the lock
    // (busy-refused at the lifecycle mutex, or the target/source
    // acquireLock died) — releasing anyway deleted whatever lock
    // currently lived at that path, including a LIVE concurrent
    // holder's (reproduced: session A mid-backend-call, session B
    // busy-refused, B's finally deleted A's lock). Same guard class as
    // cmdRetire()'s below.
    // Round 15: skipped for EITHER lock the inner finally flagged
    // suspectedOrphan (the target — Finding 2; the --from source —
    // Finding 1): a release here would delete the flag the same way a
    // second release would in cmdNew.
    if (sessionLockToken != null && !sessionLockMarkedOrphan) releaseLock(address, name, sessionLockToken);
    if (from && sourceLockToken != null && !sourceLockMarkedOrphan) releaseLock(address, from, sourceLockToken);
    // Released LAST — mirror of the acquisition order (see LOCK ORDER
    // above). Token-guarded for the same reason as in cmdRetire(): a
    // null token here (busy-refuse before we ever acquired it) must
    // not unlink the LIVE holder's lifecycle mutex.
    if (lifecycleToken != null) releaseTokenChecked(lifecycleMutexPath(address), lifecycleToken);
  }
  appendDialog(address, 'router', address, message, out.result);
  console.log(out.result);
  console.error(`[session new: ${address}/${name}${from ? ` (forked from ${from})` : ''} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)}]`);
}

export function sessionClose() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name) die('Usage: session close <address> <name>', 1);
  assertValidName(name);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  const sess = meta.sessions[name];
  if (!sess) dieNoSession(address, name);
  if (sess.state === 'closed') die(`Session "${name}" of "${address}" is already closed.`, 1);
  // Cheap preflight only — the authoritative check is the acquireLock()
  // call below, which holds the SAME lock file a concurrent send/wake()
  // acquires. The old cold sessionLockLive() check here (with no lock
  // held afterward) let a `send` acquire the lock and pass its own
  // fresh state check in the window between this check and the
  // updateMeta() write below, so a call could dispatch — and be billed
  // — against a session this command had already logically decided to
  // close. Taking the lock ourselves makes close and send mutually
  // exclusive on this exact session, closing that window.
  if (sessionLockLive(address, name)) {
    die(`Session "${name}" of "${address}" is busy — close it once the in-flight call finishes.`, 7);
  }
  const closeLockToken = acquireLock(address, name, 'close');
  // The "at least one open session" invariant, AND the session's own
  // current state, are re-checked on a FRESH read INSIDE the mutex, not
  // the `meta` snapshot above: two concurrent closes on an address with
  // exactly two open sessions both saw openCount=2 against that stale
  // snapshot, both passed, and both closes landed — an agent with zero
  // open sessions, the exact state this check exists to prevent.
  let refusal = null;
  try {
    updateMeta(address, (m) => {
      const s = m.sessions[name];
      if (!s || s.state === 'closed') { refusal = 'already-closed'; return; }
      const openCount = Object.values(m.sessions).filter((x) => x.state !== 'closed').length;
      if (openCount <= 1) { refusal = 'last-open'; return; }
      s.state = 'closed';
    });
  } finally {
    releaseLock(address, name, closeLockToken);
  }
  if (refusal === 'last-open') {
    die(`Refusing: closing "${name}" would leave "${address}" with zero open sessions — an agent must always keep one open session.`, 1);
  }
  if (refusal === 'already-closed') die(`Session "${name}" of "${address}" is already closed.`, 1);
  console.log(`${address}/${name} is now closed — cannot be woken; stays readable in session list, log, status.`);
}

// Rebirth: ask the agent to condense itself into charter.md on its OLD
// (possibly bloated) session, then start a FRESH session whose system
// prompt carries that charter as inherited context. Old session id is
// archived.
export function cmdCompact() {
  const address = args._[0];
  if (!address) die('Usage: compact <address> [--session <name>] [--backend-opt key=value]', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  const session = resolveSessionFlag();
  // Validated here, not just inside the wake() calls below: this
  // indexes meta.sessions[session] directly, and wake()'s own check
  // wouldn't run until after that read.
  assertValidName(session);
  // Unknown name is a typo, not a birth — compacting must not bring a
  // nonexistent session into being.
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);

  // The one point in a session's life where its config can change:
  // compact already creates a materially NEW instance (resume: false,
  // fresh id) under the same name, so giving it different options here
  // is a rebirth property, not a live mutation of a running identity —
  // backend/backendOpts stay fixed for every OTHER command, and there
  // is deliberately no bare "edit a live session" command. Validated up
  // front, before the squeeze call is billed, same fail-fast contract
  // as `new`/`session new`. Backend itself does not change — only its
  // options — so validation runs against the EXISTING backend.
  const newBackendOpts = parseBackendOpts(process.argv.slice(3));
  const changingOpts = Object.keys(newBackendOpts).length > 0;
  if (changingOpts) validateBackendOpts(sess.backend || 'claude', newBackendOpts);

  // Directive phrasing is load-bearing, not style: a soft "use the Edit
  // tool if needed" made cheap/low-effort models describe the action
  // instead of performing it (plan §18.3-18.4).
  const squeeze = 'Condense yourself right now: call the Edit or Write tool immediately to rewrite your charter.md file in full — contract, children map, key decisions, everything needed to rebuild yourself from scratch. Do not just describe what you would write — actually call the tool. When the tool call is done, reply with a single word: DONE.';

  // ONE session lock held across BOTH wake() calls below (squeeze, then
  // rebirth) via wake()'s externalLock parameter — wake() normally
  // acquires and releases its own lock per call, which used to leave
  // the lock free between squeeze and rebirth: an ordinary send could
  // land a whole turn in that gap, and the rebirth's resume:false then
  // silently discarded it.
  const compactLockToken = acquireLock(address, session, 'compact', backendTimeoutMs(sess.backend || 'claude', sess.backendOpts || {}));
  let squeezeOut, out;
  // Round 16 (16a): the last backend outcome wake() observed for the
  // compact leg in flight; null = this leg's call never went out (a
  // pre-call refusal, or a die inside callBackend — wake() resets the
  // slot through the callback below before each call, so a die can
  // never leave the previous leg's outcome in place). Round 16b:
  // captured via wake()'s onBackendOutcome callback the INSTANT
  // callBackend returns — not via the typed OrphanSuspectWakeError the
  // failure path throws, since appendDialog/runEnd/settlement inside
  // the same wake() can throw FIRST (a dialog.md swapped for a
  // directory, a disk error) and the generic unwinding error used to
  // leave lastOut stale: the finally then released the lock cleanly for
  // a process that may still be running. Fed to the shared
  // release-or-mark helper in the finally below, so an orphan-suspect
  // leg flags the lock instead of releasing it.
  let lastOut = null;
  // Round 18 (Finding 1): the identity-persistence verdict for the MOST
  // RECENT leg — wake()'s post-call region now hands this through the
  // SAME callback as a second argument the instant it knows whether
  // out.sessionId actually landed on disk (see wake.js's onBackendOutcome
  // call in the externalLock branch). Overwritten by each leg on purpose:
  // each wake() call's own passport write re-reads a FRESH passport and
  // either fully applies (including this leg's own out.sessionId) or
  // not at all, so whichever leg ran LAST determines what is actually on
  // disk when compact finishes — a squeeze whose write failed but whose
  // rebirth write later landed leaves the passport correctly holding the
  // rebirth's id, safe to release; the reverse (squeeze landed, rebirth's
  // own write failed) is exactly the bug this closes.
  let lastIdentity = null;
  // Round 19 (review P2-3): set in the finally's identityUnsafe branch —
  // after the lock has been flagged suspected-orphan instead of released,
  // this process must NOT report plain success (exit 0).
  let compactDegraded = false;
  const captureOutcome = (o, identity) => { lastOut = o; if (identity) lastIdentity = identity; };
  try {
    // Squeezed on the OLD identity, with its OLD options — the new ones
    // apply to the instance being born next, not to this last call
    // under the old one.
    squeezeOut = wake(address, meta, squeeze, { callKind: 'compact', session, externalLock: compactLockToken, onBackendOutcome: captureOutcome });
    appendDialog(address, 'router', address, squeeze, squeezeOut.result);

    const charter = existsSync(charterPath(address)) ? readFileSync(charterPath(address), 'utf8') : '';
    const rebirth = `You are being reborn on a new session. Here is your charter.md, restore yourself from it: ${charter.replace(/\s+/g, ' ').trim()}. Confirm with one short message.`;

    // Taken from the SQUEEZE call's own result, not the pre-squeeze
    // `sess` snapshot: the squeeze turn itself can change the
    // session's id, and the old snapshot would archive a stale,
    // already-superseded id into history.
    const oldSessionId = squeezeOut.sessionId;
    // wake() reads backendOpts off THIS `meta` object (not a fresh
    // re-read), so mutating it here — after the old-identity squeeze,
    // before the new-identity rebirth — is what makes the rebirth call
    // itself carry the new options.
    if (changingOpts) meta.sessions[session].backendOpts = newBackendOpts;
    out = wake(address, meta, rebirth, { resume: false, callKind: 'compact', session, externalLock: compactLockToken, onBackendOutcome: captureOutcome });

    // The rebirth stays in the SAME session entry; its predecessor id
    // joins THAT session's history. Delta against a FRESH passport,
    // not the `meta` snapshot: both wakes above already wrote a new
    // sessionId, call counts and cost via updateMeta, and writing the
    // pre-call snapshot back erased all of it — compact undid itself,
    // billed two calls for nothing, and the next send resumed the old
    // bloated session. The options change is folded into the SAME
    // delta, applied only after the rebirth actually succeeded — a
    // rejected or failed rebirth leaves the old options in place, not
    // a half-applied change.
    const rebirthRecord = postCallCellRetry(address, 'the rebirth history record', () => updateMeta(address, (m) => {
      m.sessions[session].history.push(oldSessionId);
      if (changingOpts) m.sessions[session].backendOpts = newBackendOpts;
    }));
    if (!rebirthRecord.ok) {
      // Round 18: the "already recorded it" claim only holds when the
      // rebirth's OWN identity write actually landed — when it didn't
      // (lastIdentity below), the new id may not even be live on disk,
      // which the finally's suspected-orphan mark (not a clean release)
      // now reflects.
      const idNote = lastIdentity && lastIdentity.identityPersisted === false
        ? 'the rebirth call itself genuinely succeeded, but its own identity write also failed to land on disk (see the suspected-orphan flag on this lock)'
        : 'the rebirth genuinely succeeded (the new session id below IS live — wake() already recorded it)';
      console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for compact on ${address}, session "${session}" — ${idNote}, but the history archive write timed out twice against a live mutex holder: the old session id is NOT in sessions[].history, and when a --backend-opt change was requested it did NOT apply (the reborn session still runs the OLD options) — a re-compact would pay for a full squeeze+rebirth pair again. This is a bookkeeping loss, not a lost rebirth. Underlying: ${rebirthRecord.cause.message}`);
    }
    appendFileSync(dialogPath(address), `\n---\n\n=== REBIRTH: ${oldSessionId} -> ${out.sessionId} ===\n`);
    appendDialog(address, 'router', address, rebirth, out.result);

    console.log(out.result);
    console.error(`\n[compact ${address} | old session: ${oldSessionId} | new: ${out.sessionId}${changingOpts ? ` | backend-opt updated: ${JSON.stringify(newBackendOpts)}` : ''}]`);
  } finally {
    // Round 18 (Finding 1): a leg whose BACKEND call succeeded but whose
    // identity write never landed durably is invisible to
    // isOrphanSuspectResult(lastOut) below — the outcome itself isn't an
    // error, so the shared release-or-mark helper would release this
    // lock clean, handing the next send the STALE pre-that-leg id while
    // a genuinely paid-for new id (e.g. a successful rebirth) sits only
    // in the process that is about to exit. Checked FIRST and, when true,
    // forces the SAME durable mark orphan-suspect outcomes already use
    // (markLockSuspectedOrphan) instead of ever calling the plain
    // release path — the reverse is safe (see lastIdentity's own
    // comment: whichever leg ran last determines what's actually on
    // disk).
    // Round 19 (review P2-3): the degraded verdict now ALSO covers a leg
    // whose git pipeline threw (gitOrphanUnrecorded — wake() re-emits it
    // through onBackendOutcome), not just a lost identity write.
    const identityUnsafe = lastIdentity
      && (lastIdentity.identityPersisted === false || lastIdentity.gitOrphanUnrecorded === true);
    if (identityUnsafe) {
      compactDegraded = true;
      const marked = markLockSuspectedOrphan(address, session, compactLockToken);
      if (!marked) {
        console.error(`[agent-tree] ${address}: could not durably hold session "${session}" as suspected-orphan after compact's identity write failed to land — a concurrent send may now resume from a stale id. Confirm the real session id (${lastIdentity.sessionId}) before trusting this session again, then \`locks release ${address} ${session} --force\` once confirmed safe.`);
      }
    } else {
      // Round 16: the ONE shared release-or-mark decision (round 15), not
      // an unconditional release — this lock spans BOTH compact legs, and
      // an orphan-suspect outcome on either means the underlying process
      // may still be alive: leave it flagged suspectedOrphan (in-lock
      // flag + sidecar), never hand it back cleanly to a second writer.
      releaseLockOrMarkSuspectedOrphan(address, session, compactLockToken, lastOut);
    }
  }
  // Round 19 (review P2-3): reached only when no leg's own exception already
  // propagated — the paid rebirth result was already printed to stdout
  // inside the try, but its identity bookkeeping silently failed (the
  // identity write never landed, or a git pipeline threw and the cell's
  // git-suspected-orphan marker could not be durably recorded). Reporting
  // plain success (exit 0) there told a footer/exit-code-parsing router
  // "compact finished fine" while the session was left manually blocked and
  // the new identity untrusted — the exact contradiction `session new`'s own
  // degraded case (exit 9) was built to prevent. Same contract here: keep
  // the paid stdout above, add an explicit DEGRADED marker, exit 9.
  if (compactDegraded) {
    const why = lastIdentity && lastIdentity.gitOrphanUnrecorded === true
      ? 'a git pipeline on this compact leg threw and the cell\'s git-suspected-orphan marker could not be durably recorded'
      : 'the rebirth leg\'s session identity was never durably recorded';
    die(`[compact: DEGRADED — the paid rebirth result above is real, but ${why}; this session's lock is flagged suspected-orphan instead of released — reconcile, then \`locks release ${address} ${session} --force\` once confirmed safe]`, 9);
  }
}
