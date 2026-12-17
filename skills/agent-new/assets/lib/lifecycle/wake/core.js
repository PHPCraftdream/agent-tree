
import { readFileSync } from 'node:fs';
import {
  die, EngineDie, MutexTimeoutError, PostCallBookkeepingError, OrphanSuspectWakeError,
  assertValidName, resolveSessionFlag, isSafeShortName, shortName, args,
} from '../../foundation/state.js';
import {
  readMeta, readConfig, resolveLimit, admitCallPolicy, updateMeta, recomputeLedger,
  postCallCellRetry, appendDialog, runStart, runEnd, walkMeta, foldFailedBirthCost,
} from '../../coordination/meta.js';
import {
  acquireLock, releaseLock, releaseLockOrMarkSuspectedOrphan, markLockSuspectedOrphan,
  dieNoSession, sessionBusyDie, isOrphanSuspectResult,
} from '../../coordination/locks-core.js';
import { sessionLockLive } from '../../views/locks-display.js';
import { backendTimeoutMs } from '../../foundation/state.js';
import {
  replayPendingSettlements, journalIntent, reserveBudget, journalSettleFromOut,
  recordPendingSettlement, journalEntries, nodeOrphanUnknownCount, nodeLedgerFromJournal,
  failedBirthKnownCost,
} from '../../coordination/journal.js';
import { cellGitOrphanSuspected, turnCommitCell, refuseIfCellGitOrphanSuspected } from '../../foundation/git.js';
import { callBackend } from '../../foundation/backend-call.js';
import { recordWakePrompt } from '../../work/prompts/record.js';
import { localDateTime } from '../../work/prompts/layout.js';

export let dispatchedBrief = null;
export function setDispatchedBrief(v) { dispatchedBrief = v; }

export function wake(address, meta, messageOrThunk, { resume = true, fork = false, callKind = 'send', session = 'main', externalLock = null, onBackendOutcome = null, backendCall = callBackend, postCall = postCallCellRetry, commit = turnCommitCell, cellGitOrphan = cellGitOrphanSuspected, settle = journalSettleFromOut, markLock = markLockSuspectedOrphan, prompt = null, presetRunId = null } = {}) {

  assertValidName(session);

  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);

  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);

  const backendName = sess.backend || 'claude';

  const config = readConfig();
  const { value: budget, scopeAddress } = resolveLimit(address, 'budget_usd', config);
  // Admitted before the lock, journal intent or any billed work.
  const policy = admitCallPolicy(backendName, address, config);

const sessionOpts = sess.backendOpts || {};

const sessionLockToken = externalLock || acquireLock(address, session, callKind, backendTimeoutMs(backendName, sessionOpts));

const freshPre = readMeta(address);
if (!freshPre) {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  die(`Agent "${address}" disappeared while preparing the call.`, 1);
}
if (freshPre.state === 'retired' || (freshPre.restored_from_profile === true && freshPre.restored_portable_state === 'retired')) {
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

try {
  refuseIfCellGitOrphanSuspected(address);
} catch (e) {
  if (!externalLock) releaseLock(address, session, sessionLockToken);
  throw e;
}

let message = null;
let runId = null;
let journalId = null;
let jScope = null;
let out;
let deferredLockDecision = false;
try {

  jScope = { call: callKind, address, session, parent: meta.parent ?? null };

  replayPendingSettlements();
  journalId = budget !== null
    ? reserveBudget(jScope, { scopeAddress, budget, scopeLabel: scopeAddress || '(whole session)', limitHint: address })
    : journalIntent(jScope);
  message = typeof messageOrThunk === 'function' ? messageOrThunk() : messageOrThunk;
  // Before the backend call: a failed or killed call still leaves its prompt on record.
  if (prompt) recordWakePrompt(address, prompt, message, { enabled: true, session });
  runId = runStart(address, { call: callKind, session, brief: dispatchedBrief, id: presetRunId });

  if (onBackendOutcome) onBackendOutcome(null);
  out = backendCall(meta, message, {
    resumeSessionId: resume ? freshSess.id : undefined,
    fork,
    backendName,
    backendOpts: sessionOpts,
    runId,
    policy,
  });

  if (onBackendOutcome) onBackendOutcome(out);
} finally {

  if (!externalLock && (!out || out.isError)) {
    if (out && out.isError) {

      deferredLockDecision = true;
    } else {
      releaseLockOrMarkSuspectedOrphan(address, session, sessionLockToken, out); // undefined out — nothing git-side will run
    }
  }
  if (out) runEnd(address, runId, out); // skipped when callBackend died after booking its own terminal run record

  if (journalId) {
    try {
      settle(journalId, out, jScope);
    } catch (settleErr) {
      console.error(
        `[agent-tree] JOURNAL SETTLEMENT DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call's real result IS being kept and recorded, but the unpaired intent fail-closes budgeted calls in this scope until resolved. Underlying error: ${settleErr && settleErr.message ? settleErr.message : settleErr}`,
      );

      recordPendingSettlement(journalId, out, jScope);
    }
  }
}
if (out.isError) {

  const finishLockDecision = () => {
    if (!deferredLockDecision) return;
    deferredLockDecision = false;
    if (!externalLock) {

      releaseLockOrMarkSuspectedOrphan(address, session, sessionLockToken, out);
    }
  };
  try {

  if (out.launchFailed) die(`Backend "${backendName}" never launched a process: ${out.result}`, 4);

  const failedCostKnown = out.costAvailable === true
    || (out.costAvailable !== false && typeof out.costUsd === 'number');
  const failedCostUsd = typeof out.costUsd === 'number' ? out.costUsd : 0;

  appendDialog(address, address, address, message, `[TURN FAILED: ${out.result}]`);

  let salvageCommit = null;
  try {
    if (cellGitOrphan(address)) {

      console.error(`[agent-tree] SKIPPING this failed turn's salvage cell commit for ${callKind} on ${address}, session "${session}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The turn's [TURN FAILED] dialog line and the backend verdict below are kept; this turn just runs no git beside the possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
    } else {
    salvageCommit = postCall(address, 'the failed-turn cell commit', () =>
        commit(address, 'partial: failed turn'));
    }
  } catch (salvageThrew) {

    deferredLockDecision = false; // decision MADE: marked, never released
    if (!externalLock) {
      const marked = markLock(address, session, sessionLockToken);
      if (!marked) {
        console.error(`[agent-tree] ${address}: could not durably flag session "${session}" as suspected-orphan after the salvage git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
      }
    } else if (onBackendOutcome) {
      onBackendOutcome(out, { identityPersisted: false, sessionId: out.sessionId, cause: salvageThrew, gitOrphanUnrecorded: true });
    }
    throw salvageThrew;
  }
  let salvageCause = salvageCommit ? (salvageCommit.ok ? null : salvageCommit.cause) : null;

  if (salvageCommit && salvageCommit.ok) {

    const salvageMeta = postCall(address, 'the failed-turn passport write', () =>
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

  if (externalLock && isOrphanSuspectResult(out)) {
    throw new OrphanSuspectWakeError(`Backend "${backendName}" returned an error: ${out.result}`, out);
  }
  die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
}

const costKnown = out.costAvailable === true
  || (out.costAvailable !== false && typeof out.costUsd === 'number');

let bookkeeping;
let identityThrew = null;
try {
  bookkeeping = postCall(address, 'the post-call passport write', () =>
    updateMeta(address, (m) => {
      const s = m.sessions[session];
      s.id = out.sessionId;
      s.calls++;
      s.cost_usd += (typeof out.costUsd === 'number' ? out.costUsd : 0);
      if (!costKnown) s.unknown_cost_calls = (s.unknown_cost_calls || 0) + 1;
      s.last_cache_read_tokens = out.cacheReadTokens || 0;
      s.last_used = new Date().toISOString();
      recomputeLedger(m);

      m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
    }));
} catch (e) {
  identityThrew = e;
  bookkeeping = { ok: false, cause: e };
}
let bookkeepingCause = bookkeeping.ok ? null : bookkeeping.cause;

if (bookkeeping.ok) {
  if (cellGitOrphan(address)) {

    console.error(`[agent-tree] SKIPPING this turn's cell git commit for ${callKind} on ${address}, session "${session}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The backend call already ran and was billed; its answer is still delivered below, but this turn runs no git beside a possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
  } else {
    try {
      const commitResult = postCall(address, 'the post-call cell commit', () =>
        commit(address, `turn ${bookkeeping.value.ledger.calls} [${session}]: ${localDateTime(new Date())}`));
      if (!commitResult.ok) bookkeepingCause = commitResult.cause;
    } catch (commitThrew) {

      if (!externalLock) {
        const marked = markLock(address, session, sessionLockToken);
        if (!marked) {
          console.error(`[agent-tree] ${address}: could not durably flag session "${session}" as suspected-orphan after the post-call git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
        }
      } else if (onBackendOutcome) {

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

    const marked = markLock(address, session, sessionLockToken);
    if (!marked) {
      console.error(`[agent-tree] ${address}: could not durably hold session "${session}" as suspected-orphan after a failed passport identity write — a concurrent send may now resume from the stale id. Confirm the real session id (${out.sessionId}) before trusting this session again.`);
    }
  }
} else if (onBackendOutcome) {

  onBackendOutcome(out, { identityPersisted: bookkeeping.ok, sessionId: out.sessionId, cause: bookkeepingCause });
}

if (bookkeepingCause) {

  if (bookkeeping.ok) {
    console.error(`[agent-tree] POST-CALL BOOKKEEPING PARTIALLY LANDED for ${callKind} on ${address}, session "${session}" — the passport write succeeded, but the cell git commit timed out twice against a live mutex holder; the turn IS recorded, only the cell's git history misses it. This is transient bookkeeping degradation, not a lost answer. Underlying: ${bookkeepingCause.message}`);
  } else if (externalLock) {

    console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call genuinely answered and the real result below IS kept, but the passport write ${identityThrew ? 'threw something other than a mutex timeout' : 'timed out twice against a live mutex holder'}: calls/cost/session id for THIS turn are NOT recorded in the passport. The caller holding this lock across its own multi-call sequence is responsible for flagging it suspected-orphan instead of releasing it clean — reconcile the real id (${out.sessionId}) into the passport, then \`locks release ${address} ${session} --force\` once confirmed safe. This is a bookkeeping loss, not a lost answer; the journal settlement and runs.jsonl still record that the call happened. Underlying: ${bookkeepingCause.message}`);
  } else {
    console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for ${callKind} on ${address}, session "${session}" — the backend call genuinely answered and the real result below IS kept, but the passport write ${identityThrew ? 'threw something other than a mutex timeout' : 'timed out twice against a live mutex holder'}: calls/cost/session id for THIS turn are NOT recorded in the passport. The session lock is held and flagged suspected-orphan instead of released, so a concurrent send cannot silently resume from the now-stale id — reconcile the real id (${out.sessionId}) into the passport, then \`locks release ${address} ${session} --force\`. This is a bookkeeping loss, not a lost answer; the journal settlement and runs.jsonl still record that the call happened. Underlying: ${bookkeepingCause.message}`);
  }
}

if (identityThrew) throw identityThrew;
return out;
}
