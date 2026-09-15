// wake.js — "send a message and get an answer back": the core wake()
// primitive shared by send/up/relay/compact, cmdSend and its preflight/
// display helpers, and the consult (ASK/ASK_SIBLING) machinery used by
// cmdUp/cmdRelay. Depends on state.js, meta.js, locks-core.js, journal.js,
// git.js, and backend-call.js.

import { readFileSync } from 'node:fs';
import {
  die, EngineDie, MutexTimeoutError, PostCallBookkeepingError, OrphanSuspectWakeError,
  assertValidName, resolveSessionFlag, isSafeShortName, shortName, args,
} from './state.js';
import {
  readMeta, readConfig, resolveLimit, updateMeta, recomputeLedger,
  postCallCellRetry, appendDialog, runStart, runEnd, stamp, walkMeta, foldFailedBirthCost,
} from './meta.js';
import {
  acquireLock, releaseLock, releaseLockOrMarkSuspectedOrphan, markLockSuspectedOrphan,
  dieNoSession, sessionBusyDie, isOrphanSuspectResult,
} from './locks-core.js';
import { sessionLockLive } from './locks-display.js';
import { backendTimeoutMs } from './state.js';
import {
  replayPendingSettlements, journalIntent, reserveBudget, journalSettleFromOut,
  recordPendingSettlement, journalEntries, nodeOrphanUnknownCount, nodeLedgerFromJournal,
  failedBirthKnownCost,
} from './journal.js';
import { cellGitOrphanSuspected, commitCell, refuseIfCellGitOrphanSuspected } from './git.js';
import { callBackend } from './backend-call.js';

/// The brief a `send` is dispatching, so runStart can name it without
/// threading a parameter through cmdSend -> wake -> callBackend — three
/// layers, only one of which ever has a brief (up/relay/compact never
/// do). Written from agent-tree.js's own `case 'send':` dispatch block
/// (the --task* branches), which is why a setter is exported: ES modules
/// make an imported `let` binding read-only from outside this module.
export let dispatchedBrief = null;
export function setDispatchedBrief(v) { dispatchedBrief = v; }

// Core "wake" primitive shared by send/up-relay/compact. Enforces session
// existence/state and the budget check (the one limit that gates a wake,
// not a birth) before ever touching the network; concurrent callers of
// the SAME session serialize on its lock.
//
// messageOrThunk is usually a plain string; it may be a FUNCTION (the
// send case's --task* branches pass one). A function is invoked — with
// no arguments — only AFTER every admission check has passed (session
// lock held, fresh retired/closed re-read done, budget-mutex gate open)
// and IMMEDIATELY before callBackend(): a thunk that writes a task brief
// therefore runs inside the same protected window as the backend call,
// so a refused dispatch never leaves a brief on disk, since the
// brief-writing code was never invoked.
export function wake(address, meta, messageOrThunk, { resume = true, fork = false, callKind = 'send', session = 'main', externalLock = null, onBackendOutcome = null } = {}) {
  // Form-check even though callers validate: wake builds
  // locks/<session>.json, so this is the last defense against a name
  // escaping META_ROOT.
  assertValidName(session);
  // Session ENTRY first: a typo'd or closed --session must fail with
  // "which session did you mean", never as a budget refusal for a
  // session that isn't there.
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);
  // Like the retired refusal: closed is PERMANENT, so neither
  // request-limit advice (exit 2) nor busy-retry advice (exit 7) applies.
  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
  // The backend is the session's own property, fixed at creation.
  // `|| 'claude'` lazily covers entries written before the field
  // existed — no forced write-back, mirroring readMeta()'s cold migration.
  const backendName = sess.backend || 'claude';

  const config = readConfig();
  const { value: budget, scopeAddress } = resolveLimit(address, 'budget_usd', config);
  // null = no cap (the default): the plain journalIntent path below,
  // nothing else. When a cap IS set, admission happens at the intent
  // write below via reserveBudget(): one short atomic critical section
  // that refuses or commits a reservation, after which the call runs
  // with NO budget lock held — two `send`s sharing one $-capped scope
  // used to both pass the same stale snapshot and land over budget
  // together (reproduced: cap $0.02, two parallel $0.01 calls landed at
  // $0.04), and the whole-call mutex that fixed it serialized every
  // call; the reservation closes the same race while letting genuinely
  // affordable calls overlap. The reservation is retired by the
  // settlement in the inner finally below, or resolves abandoned via its
  // token if this process dies first.

const sessionOpts = sess.backendOpts || {};
// externalLock: a caller (currently only cmdCompact) that already holds
// this session's lock across a SEQUENCE of wake() calls passes its own
// token through here instead of letting wake() acquire-and-release its
// own — otherwise the lock is free between two calls in that sequence
// and an ordinary send/up/relay can interleave a turn that the
// sequence's later call then silently overwrites.
// Round 16b: pass onBackendOutcome (a callback) alongside it — wake()
// invokes it with null right before the call goes out (resetting the
// owner's slot, so a die inside callBackend can never leave a previous
// leg's outcome in place) and with the outcome the instant callBackend
// returns, before appendDialog/runEnd/settlement can throw and pre-empt
// the typed error hand-off.
const sessionLockToken = externalLock || acquireLock(address, session, callKind, backendTimeoutMs(backendName, sessionOpts));
// Re-check on a FRESH read, under the session lock: `sess`/`meta.state`
// are the caller's snapshot, read before this lock was even requested,
// and can be arbitrarily stale by the time it's held — a concurrent
// `session close` or `retire` flipping state in that window went
// unnoticed and the call booked against a closed session or a retired
// node. cmdSend's own `meta.state === 'retired'` check runs cold, before
// this lock is even requested, so it catches nothing that changes after
// it — this is the authoritative check.
const freshPre = readMeta(address);
if (!freshPre) {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  die(`Agent "${address}" disappeared while preparing the call.`, 1);
}
if (freshPre.state === 'retired') {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  die(`Agent "${address}" is retired — cannot be woken.`, 6);
}
const freshSess = freshPre.sessions[session];
if (!freshSess) {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  dieNoSession(address, session);
}
if (freshSess.state === 'closed') {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
}

// Round 18b (review P1): the cell-level git-suspected-orphan marker means a
// git supervisor's tree-kill could not be confirmed — a stale filter/hook
// process may STILL be alive and mutating this cell's files. That marker
// used to be consulted only inside initCellGit/commitCell — i.e. only AFTER
// a backend call had already been paid and had already written into the
// cell beside the possibly-live process: it protected the git INDEX from a
// second git invocation, never the CELL from a second WRITER. Gate the
// writer here instead — same admission region, same release-then-refuse
// shape as the fresh retired/closed checks above: the session lock goes
// back (when this call acquired it), nothing is journaled, nothing is
// billed, and git.js's own exported guard is reused verbatim (no
// duplicated marker logic) so its typed EngineDie and recovery advice stay
// the single source of truth. Only an explicit operator clear
// (clearCellGitOrphanSuspected / deleting the marker) re-admits the cell.
try {
  refuseIfCellGitOrphanSuspected(address);
} catch (e) {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  throw e;
}

// Money admission is the LAST admission step: the budget reservation (or
// the unbilled intent) is placed before ANY other side effect in this try
// — in particular before the messageOrThunk thunk, the brief-writing
// closure from the --task* branches. The thunk is NOT idempotent: it
// writes a fresh brief file or APPENDS a follow-up round to a durable one.
// If it ran first, a budget refusal (reserveBudget's die) would leave a
// phantom brief on disk, or an undelivered round baked into a brief — so
// the reservation now lands first and a refusal happens before ANY disk
// mutation.
// The thunk itself is invoked right after admission, still BEFORE
// runStart(), so the dispatchedBrief it records is what the run log
// names. A thunk refusal (an EngineDie, already converted inside the
// thunk) unwinds through the finally below: session lock released, the
// reservation/intent settled (see below), and — runStart not having run
// — no run record and no brief for a dispatch that never went out.
let message = null;
let runId = null;
let journalId = null;
let jScope = null;
let out;
let deferredLockDecision = false;
try {
  // Money journal INTENT is the FIRST side effect — before the message
  // thunk below, which writes/appends a task brief on disk, so a budget
  // refusal (reserveBudget's die) happens before ANY mutation: no brief,
  // no follow-up. It also precedes runStart, so even a runStart failure
  // leaves behind the intent the settlement pairs with. If the THUNK
  // itself throws after this reservation/intent has landed (task mutex
  // contention, slug collision, anything), `out` stays undefined and the
  // finally below calls journalSettleFromOut(journalId, undefined,
  // jScope) — which, per its own comment, books a 'rejected', $0-cost,
  // trusted settlement: the money side never shows an open reservation
  // for a call that never happened.
  jScope = { call: callKind, address, session, parent: meta.parent ?? null };
  // EVERY admission drains the settlement outbox first: a budgeted gate
  // is about to TRUST the journal (a settlement whose original write
  // failed would otherwise read as abandoned and fail-close this scope
  // forever), and an uncapped call has no gate — without the drain here
  // its stranded settlements would sit unreported on the display forever,
  // since the only other replays are the cost commands (round 16 made
  // this unconditional; before, unbudgeted calls skipped it).
  replayPendingSettlements();
  journalId = budget !== null
    ? reserveBudget(jScope, { scopeAddress, budget, scopeLabel: scopeAddress || '(whole session)', limitHint: address })
    : journalIntent(jScope);
  message = typeof messageOrThunk === 'function' ? messageOrThunk() : messageOrThunk;
  runId = runStart(address, { call: callKind, session, brief: dispatchedBrief });
  // The resume id must come from the fresh read (freshSess, re-read under
  // the session lock), not the caller's snapshot (sess/meta): a compact
  // landing between the two reads rewrites the session id, and resuming
  // the stale id would undo the compaction bookkeeping (same reasoning as
  // sessionNew's freshSrc.id).
  // Round 16b: reset the externalLock owner's outcome slot BEFORE the
  // call — a die INSIDE callBackend (a pre-call throw, or a malformed
  // return) must leave it null, never a previous leg's outcome, so the
  // owner's finally re-derives the safety verdict for THIS call
  // (including from the malformed raw response callBackend preserves)
  // instead of reusing a stale one across a multi-leg sequence.
  if (onBackendOutcome) onBackendOutcome(null);
  out = callBackend(meta, message, {
    resumeSessionId: resume ? freshSess.id : undefined,
    fork,
    backendName,
    backendOpts: sessionOpts,
    runId,
  });
  // Round 16b: hand the outcome to an externalLock owner the INSTANT it's
  // known — appendDialog/runEnd/the settlement below can each throw on
  // their own (dialog.md swapped for a directory, a disk error), and any
  // such throw would pre-empt the typed OrphanSuspectWakeError hand-off
  // at the bottom of the failure path, leaving the owner's finally blind
  // and releasing a lock a live process may still be using. cmdCompact
  // captures into its own lastOut with this callback; the typed throw
  // stays as the no-earlier-throw path's failure contract (same message,
  // exit 4).
  if (onBackendOutcome) onBackendOutcome(out);
} finally {
  // Round 17: a SUCCESSFUL out still has to get out.sessionId durably
  // written into the passport before this lock is safe to free — a
  // release here, before that write lands, is exactly the window a
  // concurrent send on the same session used to win, reading the STALE
  // id still on disk (see the release site right after the passport
  // write below). Failure/undefined out never touch s.id, so only THOSE
  // release/mark immediately, unchanged.
  if (!externalLock && (!out || out.isError)) {
    if (out && out.isError) {
      // Round 19 (review P1-3): the failure path's git activity (the salvage
      // commit) runs AFTER this finally — releasing here would free the
      // session for the next writer while this turn's salvage git pipeline
      // was still about to run beside a possibly-live orphan. The decision
      // moves to the failure branch below, which runs it before EVERY exit
      // (including the out.launchFailed die — a decision skipped by that die
      // permanently stranded the lock once already: a never-launched turn
      // left a "started 0m ago" BUSY lock with nothing running behind it).
      deferredLockDecision = true;
    } else {
      releaseLockOrMarkSuspectedOrphan(address, session, sessionLockToken, out); // undefined out — nothing git-side will run
    }
  }
  if (out) runEnd(address, runId, out); // skipped when callBackend died after booking its own terminal run record
  // SETTLEMENT for every outcome — ok/error here, rejected/launch-failed,
  // and undefined-out (a pre-call backend throw, or a malformed return —
  // see backendReturnedMalformed). A crash BEFORE this line leaves the
  // intent unpaired, which IS the unknown-cost record; nothing has to
  // remember to increment anything.
  // A settlement RECORDING failure (mutex contention on the cost
  // journal, disk error, ...) must NOT abort the post-try passport
  // writes: the backend genuinely answered and the call's real result is
  // kept and recorded — the intent merely stays unpaired (which
  // fail-closes budgeted calls in this scope until resolved), so we warn
  // loudly and continue.
  if (journalId) {
    try {
      journalSettleFromOut(journalId, out, jScope);
    } catch (settleErr) {
      console.error(
        `[agent-tree] JOURNAL SETTLEMENT DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call's real result IS being kept and recorded, but the unpaired intent fail-closes budgeted calls in this scope until resolved. Underlying error: ${settleErr && settleErr.message ? settleErr.message : settleErr}`,
      );
      // Round 13: record the settlement to the outbox so the next
      // budgeted admission can replay it and un-fail-close the scope
      // automatically, instead of leaving it poisoned until someone
      // edits the journal.
      recordPendingSettlement(journalId, out, jScope);
    }
  }
}
if (out.isError) {
  // Runs the deferred lock decision exactly once, before ANY exit of the
  // failure branch — the out.launchFailed die included (round 19, review
  // P1-3's regression: a decision skipped by an early die stranded the lock).
  const finishLockDecision = () => {
    if (!deferredLockDecision) return;
    deferredLockDecision = false;
    if (!externalLock) {
      // Round 14/15 (unchanged shape, relocated by round 19): a
      // timeout-classified failure or a backend-reported `orphanPossible`
      // result marks the held lock suspectedOrphan via the ONE shared
      // helper; every other outcome — model error, launch failure — is a
      // provably-finished turn that never rewrites s.id: normal release.
      releaseLockOrMarkSuspectedOrphan(address, session, sessionLockToken, out);
    }
  };
  try {
  // launchFailed = the child NEVER STARTED (claude.js retried spawn
  // ETIMEDOUT/EAGAIN and gave up). Nothing ran, so nothing to salvage or
  // book: counting it would record a turn that never existed.
  if (out.launchFailed) die(`Backend "${backendName}" never launched a process: ${out.result}`, 4);

  // Round 16b: the SAME known/unknown rule the journal settlement uses
  // (journalSettleFromOut) — the failure-path mirrors below must agree
  // with it. A backend that priced the failed turn (claude.js carries
  // total_cost_usd out of the is_error JSON branch) books the real
  // figure; one that didn't stays unknown.
  const failedCostKnown = out.costAvailable === true
    || (out.costAvailable !== false && typeof out.costUsd === 'number');
  const failedCostUsd = typeof out.costUsd === 'number' ? out.costUsd : 0;

  // SALVAGE — a turn that RAN for minutes and then died (e.g. the
  // 20-minute kill) may have written real content into charter.md/notes/.
  // Commit what's there and log the failure, so the turn leaves a trace.
  appendDialog(address, address, address, message, `[TURN FAILED: ${out.result}]`);
  // The [TURN FAILED] dialog line above landed BEFORE the mutex sections
  // and lands regardless. The two mutex sections below are the same
  // post-call class as the success path's bookkeeping: a stall here used
  // to escape as a plain code 7 — which consultPeer() would misread as a
  // pre-call admission refusal for a turn that genuinely ran and was billed.
  let salvageCommit = null;
  try {
    if (cellGitOrphanSuspected(address)) {
      // Round 19 (review P1-2): the pre-call admission check is
      // point-in-time only — a concurrent writer can flag the cell
      // mid-flight. Skip THIS turn's own git activity (loudly), but still
      // report the already-run, already-billed backend result below; a paid
      // answer is never silently swallowed, and nothing new is run beside a
      // possibly-still-alive process.
      console.error(`[agent-tree] SKIPPING this failed turn's salvage cell commit for ${callKind} on ${address}, session "${session}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The turn's [TURN FAILED] dialog line and the backend verdict below are kept; this turn just runs no git beside the possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
    } else {
      salvageCommit = postCallCellRetry(address, 'the failed-turn cell commit', () =>
        commitCell(address, 'partial: failed turn'));
    }
  } catch (salvageThrew) {
    // Round 19 (review P1-3): the session lock is STILL HELD here (the
    // decision was deferred) — a git-pipeline throw means the cell's git
    // state may be unsafe AND could not even be durably flagged (a
    // GitOrphanMarkerUnrecordedError from the marker double-failure, or any
    // other commit-pipeline throw). Transition the STILL-HELD lock into
    // suspected-orphan instead of ever releasing it clean, then rethrow so
    // this command still fails loudly.
    deferredLockDecision = false; // decision MADE: marked, never released
    if (!externalLock) {
      const marked = markLockSuspectedOrphan(address, session, sessionLockToken);
      if (!marked) {
        console.error(`[agent-tree] ${address}: could not durably flag session "${session}" as suspected-orphan after the salvage git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
      }
    } else if (onBackendOutcome) {
      onBackendOutcome(out, { identityPersisted: false, sessionId: out.sessionId, cause: salvageThrew, gitOrphanUnrecorded: true });
    }
    throw salvageThrew;
  }
  let salvageCause = salvageCommit ? (salvageCommit.ok ? null : salvageCommit.cause) : null;
  // (the mid-flight skip above is not a bookkeeping failure: it has its own
  // dedicated SKIPPING warning, and the journal settlement in the earlier
  // finally is the durable money record either way)
  if (salvageCommit && salvageCommit.ok) {
    // Round 16b (was: "cost is NOT recorded", unconditionally): the
    // mirrors follow the journal's own rule. An UNPRICED failed turn
    // books no figure and increments unknown_cost_calls — "no figure" IS
    // the definition of unknown cost, counting toward it the same way a
    // backend's explicit costAvailable:false would: a call that ran for
    // real minutes and was billed for real tokens before dying must not
    // leave the cap thinking nothing happened. A PRICED failed turn books
    // its real figure and call count instead — taxing it as unknown ON
    // TOP of its real cost would both under-state `cost` and fail-close
    // the scope for a turn the backend already accounted.
    const salvageMeta = postCallCellRetry(address, 'the failed-turn passport write', () =>
      updateMeta(address, (m) => {
        const s = m.sessions[session];
        s.failed_calls = (s.failed_calls || 0) + 1;
        if (failedCostKnown) {
          s.calls++;
          s.cost_usd += failedCostUsd;
        } else {
          s.unknown_cost_calls = (s.unknown_cost_calls || 0) + 1;
        }
        recomputeLedger(m);
      }));
    if (!salvageMeta.ok) salvageCause = salvageMeta.cause;
  }
  if (salvageCause) {
    console.error(`[agent-tree] FAILED-TURN BOOKKEEPING DID NOT LAND for ${callKind} on ${address}, session "${session}" — the turn genuinely ran and failed, but its bookkeeping timed out twice against a live mutex holder. The journal settlement in the finally above is the durable money record; the command still reports the backend error below. Underlying: ${salvageCause.message}`);
  }
  } finally {
    finishLockDecision();
  }
  // Round 16: with an externalLock the caller owns the release-or-mark
  // decision, and the orphan-suspect fact must reach it — hand the
  // failed outcome over as a typed EngineDie (same message, same exit 4)
  // instead of dying blind, so the owner's finally can flag the lock
  // suspectedOrphan instead of releasing it back to a second writer that
  // may still be alive. (Round 16b: the outcome was ALSO handed to the
  // owner synchronously via onBackendOutcome right after callBackend
  // returned, so this typed throw is no longer the only path that
  // carries it — it remains the failure contract when nothing earlier
  // threw.)
  if (externalLock && isOrphanSuspectResult(out)) {
    throw new OrphanSuspectWakeError(`Backend "${backendName}" returned an error: ${out.result}`, out);
  }
  die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
}

// known iff the backend explicitly vouched for it (costAvailable: true),
// or said nothing about costAvailable at all but DID return a real
// number — the common shape from a backend written before this field
// existed. costAvailable: false always wins even over a numeric costUsd
// (claude.js always sends a number; costAvailable is what actually
// carries the verdict there) — omitting costAvailable must not read as
// "confirmed known" just because SOME third-party backends coincidentally
// still are.
const costKnown = out.costAvailable === true
  || (out.costAvailable !== false && typeof out.costUsd === 'number');
// Applied to a FRESHLY READ passport, not `meta`: that's a snapshot from
// before a call that may have run twenty minutes, during which a
// sibling session booked its own turn. Writing it back is what deleted
// siblings.
// Round 18 (Finding 2): wrapped in its own try/catch — postCallCellRetry
// only converts a MutexTimeoutError into { ok: false }; anything else
// (corrupted passport JSON, ENOENT, EACCES, an atomic-rename failure)
// throws a PostCallBookkeepingError immediately, which used to escape
// wake() from right here, skipping the whole release/mark decision below
// and leaving the session lock exactly as acquireLock left it — neither
// released nor marked, aging toward an ordinary stale-corpse reclaim that
// knows nothing about the identity write it never saw. Folding a caught
// throw into the SAME { ok: false } shape the double-mutex-timeout case
// already produces means every post-call identity failure, whatever its
// cause, drives the same lock decision below; the caught error is
// rethrown UNCHANGED once that decision has been made (see identityThrew
// at the bottom), preserving `instanceof PostCallBookkeepingError` for
// every existing catch site (consultPeer, cmdUp, cmdRelay).
let bookkeeping;
let identityThrew = null;
try {
  bookkeeping = postCallCellRetry(address, 'the post-call passport write', () =>
    updateMeta(address, (m) => {
      const s = m.sessions[session];
      s.id = out.sessionId;
      s.calls++;
      s.cost_usd += (typeof out.costUsd === 'number' ? out.costUsd : 0);
      if (!costKnown) s.unknown_cost_calls = (s.unknown_cost_calls || 0) + 1;
      s.last_cache_read_tokens = out.cacheReadTokens || 0;
      s.last_used = new Date().toISOString();
      recomputeLedger(m);
      // Latest observation, NOT a sum (see recomputeLedger): the node
      // value tracks whichever session ran last.
      m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
    }));
} catch (e) {
  identityThrew = e;
  bookkeeping = { ok: false, cause: e };
}
let bookkeepingCause = bookkeeping.ok ? null : bookkeeping.cause;

// Round 17 (history): the earliest point out.sessionId is either durably on
// disk (bookkeeping.ok) or provably NOT — so the session-lock release/degrade
// decision waits for the passport write instead of firing in the finally
// above, closing the window where a concurrent send could grab the freed
// lock and resume from the OLD id still sitting in the passport. Round 17
// also kept the trailing git commit OUTSIDE the held window ("it never
// gates resume correctness — readMeta reads passport.json directly").
// Round 19 (review P1-3) reversed that order: the commit now runs while the
// lock is still held and the decision moved BELOW it — releasing before the
// cell's git activity finished is exactly the bug: it would admit the next
// process right beside a possibly-live orphan. The stale-id window round 17
// closed stays closed (the release is strictly LATER now), and a
// commit-pipeline throw never even reaches this point — the catch above
// already marked the STILL-HELD lock and rethrew.

if (bookkeeping.ok) {
  if (cellGitOrphanSuspected(address)) {
    // Round 19 (review P1-2): the pre-backend admission check is
    // point-in-time only — a concurrent writer can flag this cell while the
    // billed call runs. Skip THIS turn's own git commit (loudly) rather than
    // run it beside a possibly-still-alive process; the backend call already
    // ran and was billed, so its answer is still delivered below.
    console.error(`[agent-tree] SKIPPING this turn's cell git commit for ${callKind} on ${address}, session "${session}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The backend call already ran and was billed; its answer is still delivered below, but this turn runs no git beside a possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
  } else {
    try {
      const commit = postCallCellRetry(address, 'the post-call cell commit', () =>
        commitCell(address, `turn ${bookkeeping.value.ledger.calls} [${session}]: ${stamp()}`));
      if (!commit.ok) bookkeepingCause = commit.cause;
    } catch (commitThrew) {
      // Round 19 (review P1-3): the session lock is STILL HELD here — see
      // the failure-path catch for the full rationale. A commit-pipeline
      // throw (the marker double-failure's GitOrphanMarkerUnrecordedError
      // wrapped by postCallCellRetry, or anything else) must transition the
      // STILL-HELD lock to suspected-orphan, never leave it released clean.
      if (!externalLock) {
        const marked = markLockSuspectedOrphan(address, session, sessionLockToken);
        if (!marked) {
          console.error(`[agent-tree] ${address}: could not durably flag session "${session}" as suspected-orphan after the post-call git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
        }
      } else if (onBackendOutcome) {
        // Round 19: re-emit to the externalLock owner with the git-pipeline
        // verdict folded in — captureOutcome overwrites its slot, so the
        // full identity shape is repeated (not merged) plus the new field.
        onBackendOutcome(out, { identityPersisted: bookkeeping.ok, sessionId: out.sessionId, cause: commitThrew, gitOrphanUnrecorded: true });
      }
      throw commitThrew;
    }
  }
}
if (!externalLock) {
  if (bookkeeping.ok) {
    releaseLock(address, session, sessionLockToken);
  } else {
    // Both retries failed (or the write threw outright): out.sessionId
    // never reached disk. A plain release now would hand the next send
    // the STALE id — the exact race this closes. Reuses the orphan
    // gate's durable, human-cleared refusal (admission's suspectedOrphan
    // check fires ahead of and regardless of staleness) for a different
    // reason than it was built for — not "process may still be alive"
    // but "identity write never landed" — either way an unattended
    // second writer must not trust passport truth this call never got
    // to update.
    const marked = markLockSuspectedOrphan(address, session, sessionLockToken);
    if (!marked) {
      console.error(`[agent-tree] ${address}: could not durably hold session "${session}" as suspected-orphan after a failed passport identity write — a concurrent send may now resume from the stale id. Confirm the real session id (${out.sessionId}) before trusting this session again.`);
    }
  }
} else if (onBackendOutcome) {
  // Round 18 (Finding 1): an externalLock caller (cmdCompact) that holds
  // this session's lock across a SEQUENCE of wake() calls is skipped by
  // the fork above — it owns the release/mark decision for the WHOLE
  // sequence, not wake() — but it still needs to know whether THIS leg's
  // identity write actually landed: isOrphanSuspectResult(out) alone says
  // nothing about identity persistence, so a backend call that answered
  // cleanly while its passport write silently failed used to read as an
  // ordinary success and get the lock released clean, handing the next
  // send the pre-this-call stale id. Handed through the SAME callback the
  // caller already uses for the raw backend outcome (see cmdCompact's
  // captureOutcome) — a second, distinguishable argument, not a new
  // wake() option, since this round only owns wake()'s post-call region.
  onBackendOutcome(out, { identityPersisted: bookkeeping.ok, sessionId: out.sessionId, cause: bookkeepingCause });
}

if (bookkeepingCause) {
  // Post-call bookkeeping degraded, the RESULT did not: the backend
  // answered and out is returned either way — a billed answer must never
  // be reported as a failure (or as "never happened") because its own
  // paperwork stalled.
  if (bookkeeping.ok) {
    console.error(`[agent-tree] POST-CALL BOOKKEEPING PARTIALLY LANDED for ${callKind} on ${address}, session "${session}" — the passport write succeeded, but the cell git commit timed out twice against a live mutex holder; the turn IS recorded, only the cell's git history misses it. This is transient bookkeeping degradation, not a lost answer. Underlying: ${bookkeepingCause.message}`);
  } else if (externalLock) {
    // externalLock (compact): the caller owns the release-or-mark
    // decision for this leg (see the onBackendOutcome identity hand-off
    // above) — it is responsible for flagging the lock suspected-orphan
    // instead of releasing it clean, so a concurrent send cannot silently
    // resume from the stale id.
    console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call genuinely answered and the real result below IS kept, but the passport write ${identityThrew ? 'threw something other than a mutex timeout' : 'timed out twice against a live mutex holder'}: calls/cost/session id for THIS turn are NOT recorded in the passport. The caller holding this lock across its own multi-call sequence is responsible for flagging it suspected-orphan instead of releasing it clean — reconcile the real id (${out.sessionId}) into the passport, then \`locks release ${address} ${session} --force\` once confirmed safe. This is a bookkeeping loss, not a lost answer; the journal settlement and runs.jsonl still record that the call happened. Underlying: ${bookkeepingCause.message}`);
  } else {
    console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call genuinely answered and the real result below IS kept, but the passport write ${identityThrew ? 'threw something other than a mutex timeout' : 'timed out twice against a live mutex holder'}: calls/cost/session id for THIS turn are NOT recorded in the passport. The session lock is held and flagged suspected-orphan instead of released, so a concurrent send cannot silently resume from the now-stale id — reconcile the real id (${out.sessionId}) into the passport, then \`locks release ${address} ${session} --force\`. This is a bookkeeping loss, not a lost answer; the journal settlement and runs.jsonl still record that the call happened. Underlying: ${bookkeepingCause.message}`);
  }
}
// Round 18 (Finding 2): the lock decision above has already run — safe to
// let the real, typed error surface now. Never swallowed: this is the
// SAME error postCallCellRetry threw, so every existing `instanceof
// PostCallBookkeepingError` catch site is unaffected.
if (identityThrew) throw identityThrew;
return out;
}

// Pure send: wakes the node, returns the raw result. Does NOT log to
// dialog.md — the right "from" differs per caller (`send` logs 'router',
// `up` logs the relaying child), and logging here would double-log every
// `up` hop.
export function cmdSend(addressOverride, messageOverride, callKind = 'send', session = 'main') {
  const address = addressOverride || args._[0];
  if (!address) die('Usage: send <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Not exit 2 (limit refusal, plan §9.2/§18.4): retirement isn't a limit
  // problem, and 2 would prompt the router to suggest request-limit.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  // NAME FORM only — existence and state are wake()'s job (exit 3/6).
  assertValidName(session);

  // messageOverride may be a plain string OR a thunk (the send case's
  // --task* branches pass one): it goes to wake() UNRESOLVED, since
  // wake() invokes a thunk only after its own admission checks have
  // passed — resolving it here would write the brief before the gate and
  // reopen the phantom-brief window. (A function is truthy, so the
  // empty-message guard below still can't fire for one; the send case
  // has already rejected empty stdin for the branches that read stdin.)
  const message = messageOverride !== undefined ? messageOverride : readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  return wake(address, meta, message, { callKind, session });
}

/// Cheap, cold fast-fail shared by the brief-writing branches of `send`
/// and by consultPeer(): the same refusals cmdSend/wake() make anyway,
/// run EARLY so an obviously-unusable target (retired, missing, closed
/// session, live lock) fails before any task-file argument is even
/// resolved — and, for consultPeer, before the OTHER hop's billed
/// backend call goes out.
/// ADVISORY ONLY, not the safety guarantee: between this cold read and
/// wake()'s own checks another process can retire the agent or take the
/// lock. The guarantee for `send --task*` is structural now: the
/// brief-writing code runs inside wake()'s protected window (after the
/// fresh re-checks and the budget gate, immediately before callBackend),
/// so ANY refusal — including ones this preflight can't see, like
/// budget exhaustion — lands before a single byte is written to tasks/.
export function preflightSend(address, session) {
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);
  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
  if (sessionLockLive(address, session)) sessionBusyDie(address, session, 'send');
}

export function printSendResult(out, address, meta, session = 'main') {
  // Drain the settlement outbox before the journal-derived figures below
  // are read (round 16): an unbudgeted tree's stranded settlements have
  // no budgeted admission to replay them, so the send's own display
  // footer is a drain point too. Never throws; a failed drain leaves the
  // sidecar for the next replay point.
  replayPendingSettlements();
  console.log(out.result);
  // ONE guarded journal read feeds every figure below (per-node
  // cost/unknown and the orphan count), journal-derived like
  // cmdTree/cmdCost so an operator settle-override is visible the moment
  // it lands. A journal-mutex timeout here must degrade the display, not
  // turn the command into a failure exit code — the send has fully
  // succeeded by now (backend answered, passport written, settlement
  // recorded or deliberately degraded; round 13).
  let journal = null; // null = degraded: MutexTimeoutError, fall back to passport mirrors
  try {
    journal = journalEntries();
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    console.error("[agent-tree] couldn't refresh the cost journal (the journal mutex is still held by a concurrent section) — showing passport-mirror figures for this footer; the send itself succeeded and the result above is unaffected.");
  }
  const led = journal ? nodeLedgerFromJournal(address, journal)
    : { cost: meta.ledger.cost_usd, calls: meta.ledger.calls, unknown: meta.ledger.unknown_cost_calls || 0 };
  // Round 18 (Finding 3): fold in this node's own KNOWN-cost failed child
  // births (meta.js's foldFailedBirthCost — the SAME fold cmdCost/cmdTree
  // now use), with the GLOBAL liveAddresses set the round-17 cmdCost fix
  // established (a live sibling elsewhere in the tree must never misread
  // as this address's failed birth). Before this, a known $0.25 failed
  // child birth showed on `cost` ($0.2600/2 calls) but this footer still
  // showed the raw $0.0100/1 call — a different answer for the same scope.
  const liveAddresses = journal ? new Set(walkMeta()) : null;
  const fb = journal ? failedBirthKnownCost(address, journal, liveAddresses) : { cost: 0, calls: 0 };
  const folded = foldFailedBirthCost(led, fb);
  console.error(`\n[${address} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)} | total for this node: $${folded.cost.toFixed(4)}]`);
  if (out.costAvailable === false || led.unknown > 0) {
    console.error(`Warning: this backend did not report a cost for ${led.unknown} call(s) on this node — the totals above are a floor, not the real spend.`);
  }
  if (folded.failedBirthCalls > 0) {
    console.error(`(+${folded.failedBirthCalls} priced failed birth${folded.failedBirthCalls === 1 ? '' : 's'} included above: $${folded.failedBirthCost.toFixed(4)})`);
  }
  const orphanCalls = journal ? nodeOrphanUnknownCount(address, journal) : 0;
  if (orphanCalls > 0) {
    console.error(`Warning: ${orphanCalls} orphan call(s) on this node (failed birth / failed session-new) also reported no cost figure — not counted in "total for this node" above.`);
  }
  if (meta.ledger.last_cache_read_tokens > 60000) {
    // Name the session we JUST bloated: compacting a different one
    // squeezes nothing and bills a redundant call.
    const target = session === 'main' ? address : `${address} --session ${session}`;
    console.error(`Hint: cache_read_input_tokens=${meta.ledger.last_cache_read_tokens} — consider compact ${target}.`);
  }
}

// One consult hop, shared by `up`'s ASK_SIBLING auto-resolve and by
// `relay`, so the logic exists once: wake the target with an enveloped
// question (envelopes are stamped by the ENGINE, never by model text —
// plan §7), log both sides, feed the answer back to the asker, log that,
// return the final answer. `label` is what the asker knows the target
// by; dialog.md stays address-based.
/// Admission-refusal exit codes safe to convert into a PARTIAL consult
/// result: 2 limit/budget refusal, 3 not found, 6 retired/closed, 7
/// busy, 8 no such session. All fire BEFORE the asker's backend call
/// goes out, so converting them can never throw away a final answer the
/// asker actually produced — the answer preserved is always the
/// TARGET's, which was already paid for. Any other failure (including a
/// non-EngineDie throw) is rethrown: a genuine bug must still crash
/// loud. Post-call bookkeeping failures (PostCallBookkeepingError) are
/// rethrown before this check: the asker's backend call already ran, so
/// they're the exact opposite of a pre-call admission refusal (round 13).
export const CONSULT_PARTIAL_ADMIT_CODES = new Set([2, 3, 6, 7, 8]);

/// Build the structured PARTIAL result consultPeer() returns when the
/// asker leg died on an admission refusal AFTER the target leg was
/// already woken and billed: the target's answer exists, is real, and is
/// saved in the target's dialog, but can no longer be fed back through
/// the asker's session. The old behavior rethrew, so the whole relay/up
/// died with empty stdout — a paid-for answer silently discarded. The
/// answer now goes out on stdout verbatim; the caller prints the
/// PARTIAL banner (reason + next step) on stderr from the `partial`
/// block. Exit code stays 0 on purpose: a non-zero tells routers the
/// whole command failed and invites a blind retry, which would bill the
/// target a SECOND time for an answer already delivered.
export function partialConsultResult(sOut, dieError, { askerAddress, targetAddress, label, session }) {
  return {
    result: sOut.result,
    sessionId: sOut.sessionId,
    costUsd: sOut.costUsd,
    costAvailable: sOut.costAvailable,
    partial: {
      reason: dieError.message,
      code: dieError.code,
      askerAddress,
      targetAddress,
      label,
      session,
      targetCostUsd: sOut.costUsd || 0,
    },
  };
}

export function partialConsultBanner(p) {
  return `[PARTIAL RESULT — the consult answer from ${p.targetAddress} was produced and billed ($${p.targetCostUsd.toFixed(4)}) but could NOT be fed back through ${p.askerAddress} session "${p.session}": ${p.reason}. The full answer is on stdout above and in ${p.targetAddress}'s dialog; nothing was billed for the undelivered follow-up. Re-running the same relay/up does NOT deliver this saved answer — it re-invokes the target and RE-PAYS for a fresh round. To deliver it without new spend, forward the answer above to ${p.askerAddress} yourself (e.g. send ${p.askerAddress} --session "${p.session}" with the answer text).]`;
}

export function consultPeer(askerAddress, targetAddress, label, question, callKind, session = 'main') {
  const sQuestion = `[from: ${askerAddress} -> to: ${targetAddress}]\n${question}`;
  // Preflight the ASKER before waking the target: the SECOND hop below
  // runs in the asker's chosen session, and when that session is already
  // closed/missing/retired/busy — fully deterministic for
  // `relay <a> --to <child> --session <a-closed-session>` — the first
  // hop used to be woken and billed first, money spent on an answer that
  // could then never be delivered. Same cheap cold check `send` uses;
  // the pure race (the asker's session dying between this check and the
  // second cmdSend) stays open — but since the target leg is already
  // billed by then, it degrades to a PARTIAL result below instead of
  // discarding the paid-for answer.
  preflightSend(askerAddress, session);
  // The CONSULTED hop is pinned to 'main': --session names the session
  // of the node producing the FINAL answer (the asker); intermediate
  // consults aren't that flag's addressee.
  const sOut = cmdSend(targetAddress, sQuestion, callKind, 'main');
  appendDialog(targetAddress, askerAddress, targetAddress, sQuestion, sOut.result);

  const followup = `Answer from ${label}: ${sOut.result}`;
  // This follow-up produces the final answer, so it runs in the ASKER's
  // chosen session. If the asker leg dies here — busy/closed/retired/
  // budget, anything that landed in the window between the cold
  // preflight above and this call — the target's answer is already paid
  // for and sitting in the target's dialog. Throwing would discard real
  // money for a retrievable answer, so an admission refusal is converted
  // to a structured PARTIAL result instead (see partialConsultResult):
  // the answer itself goes out on stdout and the reason + next steps go
  // to stderr via the caller. Only the admission-refusal codes convert;
  // everything else still crashes loud.
  try {
    const out = cmdSend(askerAddress, followup, callKind, session);
    appendDialog(askerAddress, targetAddress, askerAddress, followup, out.result);
    return out;
  } catch (e) {
    // A POST-CALL bookkeeping failure is the opposite of an admission
    // refusal: the asker's backend call genuinely ran and was billed, so
    // converting it to a PARTIAL would announce "nothing was billed for
    // the undelivered follow-up" about a call that really happened
    // (round 13 defect 1, hit in the wild as a code-7 cell-mutex
    // deadline during the post-call passport write). Typed, not
    // inferred — the two collide on code 7 by design, so no numeric set
    // can tell them apart.
    if (e instanceof PostCallBookkeepingError) throw e;
    if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
    return partialConsultResult(sOut, e, { askerAddress, targetAddress, label, session });
  }
}

// `up <address>`: relay the message to the parent in an engine-stamped
// envelope. If the reply carries ASK_SIBLING(name): question, wake that
// one sibling, feed the answer back, return the parent's final answer.
// One hop, no chains. Guard: a parent naming the ORIGINAL sender as the
// "sibling" (observed — it tried to relay its own answer through the
// marker) isn't a real consult; treat that reply as final and wake nobody.
export function cmdUp() {
  const address = args._[0];
  if (!address) die('Usage: up <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const message = readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  if (!meta.parent) {
    console.log(`[addressed to the user — "${address}" has no parent in the tree]\n${message}`);
    return;
  }

  // --session names the PARENT's session — that node produces the final
  // answer (and, on ASK_SIBLING auto-resolve, its own follow-up; the
  // sibling hop itself stays pinned to 'main').
  const session = resolveSessionFlag();
  const parent = meta.parent;
  const senderShort = shortName(address);
  const envelope = `[from: ${address} -> to: ${parent}]\n${message}`;
  let out = cmdSend(parent, envelope, 'up', session);
  appendDialog(parent, address, parent, envelope, out.result);

  // Anchored (^ + m): an unanchored match fired on an ASK_SIBLING merely
  // quoted/explained in prose; real replies carry it as the whole single
  // line.
  const m = out.result.match(/^ASK_SIBLING\(([^)]+)\):\s*(.+)/m);
  if (m && m[1].trim() !== senderShort) {
    const siblingShort = m[1].trim();
    const question = m[2].trim();
    // Validated BEFORE ever building an address from it or calling
    // readMeta(): readMeta() dies (an EngineDie aborting the command) on
    // an unsafe address, which would discard the parent's
    // already-paid-for reply below instead of just falling back to "no
    // such sibling, return the reply as-is".
    if (!isSafeShortName(siblingShort)) {
      console.log(out.result);
      console.error(`[${parent} asked to consult "${siblingShort}", which isn't a valid child name — returning the reply as-is]`);
      return;
    }
    const siblingAddress = `${parent}/${siblingShort}`;
    if (!readMeta(siblingAddress)) {
      // The parent's reply was paid for and is all the answer there is —
      // dropping it (stdout empty, exit 0) left the router nothing to
      // relay. Full reply to stdout like the normal path; the
      // explanation is a stderr hint in the same voice as the engine's
      // other notes.
      console.log(out.result);
      console.error(`[${parent} asked to consult a nonexistent sibling "${siblingShort}" — no such address; returning the reply as-is]`);
      return;
    }
    // The sibling EXISTS but may refuse admission for any normal,
    // expected reason — retired, closed 'main', busy, over budget (codes
    // 2/3/6/7/8). The parent's reply above is already PAID FOR; letting
    // the refusal abort `up` (the old behavior: the sibling's raw exit
    // code, EMPTY stdout) discarded that answer and invited a blind
    // retry that bills the PARENT a second time. Same treatment as the
    // nonexistent-sibling case above: reply to stdout, specific refusal
    // to stderr, exit 0.
    // Cheap cold check first (the same one cmdSend runs): catches
    // retired / closed / busy deterministically, before any call. The
    // budget check is NOT part of preflightSend — it runs at admission
    // inside wake() — so an over-budget sibling passes this and is
    // caught by the wrapper below.
    try {
      preflightSend(siblingAddress, 'main');
    } catch (e) {
      if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
      console.log(out.result);
      console.error(`[${parent} asked to consult sibling "${siblingShort}" (${siblingAddress}), but the sibling refused admission before any call: ${e.message} — returning the parent's reply as-is. Re-running up would re-pay the parent's leg; forward the reply above to its addressee manually if it is still what you need.]`);
      return;
    }
    try {
      out = consultPeer(parent, siblingAddress, siblingShort, question, 'up', session);
    } catch (e) {
      // Inherent TOCTOU window: the sibling passed its own preflight
      // above, then refused (or vanished) when the real wake went out a
      // moment later (an over-budget sibling always lands here — the
      // money check runs at admission inside wake(), not in the cold
      // preflight). Still PARTIAL-style: the parent's paid answer is
      // printed, the refusal is named, exit 0 — never the sibling's raw
      // refusal code for the whole command. A PostCallBookkeepingError
      // is NOT converted: it means the sibling's call genuinely ran and
      // was billed, so a "refused before any call" framing would be
      // false (same rule as consultPeer's own catch).
      if (e instanceof PostCallBookkeepingError) throw e;
      if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
      console.log(out.result);
      console.error(`[${parent} asked to consult sibling "${siblingShort}" (${siblingAddress}), which passed its preflight but refused admission when the real wake went out (inherent race window): ${e.message} — returning the parent's reply as-is. Re-running up would re-pay the parent's leg; forward the reply above to its addressee manually if it is still what you need.]`);
      return;
    }
  }

  if (out.partial) {
    console.log(out.result);
    console.error(partialConsultBanner(out.partial));
    console.error(`\n[up ${address} -> ${parent} | PARTIAL — the peer's answer above was NOT processed by ${parent}]`);
    return;
  }
  console.log(out.result);
  console.error(`\n[up ${address} -> ${parent} | final answer above]`);
}

// relay <address> --to <name>: the asker's OWN child or one of its
// contacts. Deliberately no `--to parent` — that direction is `up`, and
// two names for one direction is confusion, not a feature. The engine
// attributes both hops.
export function cmdRelay() {
  const address = args._[0];
  if (!address || !args.to || args.to === true) die('Usage: relay <address> --to <childShortName|contactAlias>   (question from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Mirrors cmdSend's retired check: without it a retired asker would
  // waste a billed target wake before dying at the second hop.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  const toName = String(args.to);
  const contacts = meta.contacts || [];
  // meta.children[] is the fast path, but it can lag a real, billed
  // child by exactly one crash window: writeMeta(child) can succeed
  // while a later crash skips updateMeta(parent, push child), leaving a
  // live, paid-for agent that its own parent's children[] never learned
  // of. Falling back to a real passport on disk is the same ground
  // truth walkMeta/countLiveOrReservedChildren already use for the
  // identical reason — it makes the inconsistency harmless here instead
  // of stranding the child.
  const childAddress = `${address}/${toName}`;
  const asChild = ((meta.children || []).includes(toName) || readMeta(childAddress)) ? childAddress : null;
  const asContact = (contacts.find((c) => c.name === toName) || {}).address || null;
  // A name that is BOTH a child and a contact alias is a collision only
  // the router can have created (usually two different agents) — refuse
  // rather than silently prefer a side; the router renames one and re-runs.
  if (asChild && asContact) {
    die(`"${toName}" names BOTH a child (${asChild}) and a contact (${asContact}) of "${address}" — rename one of them before relaying. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  if (!asChild && !asContact) {
    die(`"${toName}" is neither a child nor a contact of "${address}" — relay reaches own children and contacts only. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  const targetAddress = asChild || asContact;
  const question = readFileSync(0, 'utf8').trim();
  if (!question) die('No message (stdin was empty).', 1);
  // --session names the ASKER's session: the final answer comes from it
  // after the consulted hop feeds back (that hop stays pinned to 'main').
  const session = resolveSessionFlag();
  const out = consultPeer(address, targetAddress, toName, question, 'send', session);
  if (out.partial) {
    console.log(out.result);
    console.error(partialConsultBanner(out.partial));
    console.error(`\n[relay ${address} -> ${targetAddress} | PARTIAL — the peer's answer above was NOT processed by ${address}]`);
    return;
  }
  console.log(out.result);
  console.error(`\n[relay ${address} -> ${targetAddress} | final answer above]`);
}
