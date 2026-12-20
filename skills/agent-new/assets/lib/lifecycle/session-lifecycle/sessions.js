
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import {
  die, assertValidName, resolveSessionFlag, requireFlagValue, resolveBackendModule,
  parseBackendOpts, validateBackendOpts, assertRestrictionsEnforced, caseInsensitiveNameClash, backendTimeoutMs,
  charterPath, dialogPath, args,
} from '../../foundation/state.js';
import {
  readMeta, updateMeta, readConfig, resolveLimit, admitCallPolicy, recomputeLedger,
  postCallCellRetry, appendDialog, runStart, runEnd,
} from '../../coordination/meta.js';
import {
  lifecycleMutexLive, acquireLifecycleMutex, lifecycleMutexPath, releaseTokenChecked,
  acquireLock, releaseLock, dieNoSession, markLockSuspectedOrphan,
  isOrphanSuspectResult, releaseLockOrMarkSuspectedOrphan, parentHasLiveBirthInFlight,
} from '../../coordination/locks-core.js';
import { sessionLockLive } from '../../views/locks-display.js';
import {
  replayPendingSettlements, journalIntent, reserveBudget, journalSettleFromOut,
  recordPendingSettlement,
} from '../../coordination/journal.js';
import { commitCell, refuseIfCellGitOrphanSuspected, cellGitOrphanSuspected } from '../../foundation/git.js';
import { callBackend } from '../../foundation/backend-call.js';
import { memoryMessage } from './memory.js';
import { wake } from '../wake.js';

let sessionBackendCall = callBackend;
let sessionCellGitOrphan = cellGitOrphanSuspected;
let sessionCommitCell = commitCell;
let sessionMarkLock = markLockSuspectedOrphan;
let sessionPostCall = postCallCellRetry;
let sessionSettle = journalSettleFromOut;
let sessionRecordPending = recordPendingSettlement;
let sessionAcquireLock = acquireLock;
export function setSessionDeps({ backendCall, cellGitOrphan, commit, markLock, postCall, settle, recordPending, acquireLock: acquire } = {}) {
  sessionBackendCall = backendCall || callBackend;
  sessionCellGitOrphan = cellGitOrphan || cellGitOrphanSuspected;
  sessionCommitCell = commit || commitCell;
  sessionMarkLock = markLock || markLockSuspectedOrphan;
  sessionPostCall = postCall || postCallCellRetry;
  sessionSettle = settle || journalSettleFromOut;
  sessionRecordPending = recordPending || recordPendingSettlement;
  sessionAcquireLock = acquire || acquireLock;
}

export function sessionNew() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name || args.from === true) { // bare --from parses as `true`
    die('Usage: session new <address> <name> [--from <existing-session>] [--memory] [--title "..."] [--backend <name>] [--backend-opt key=value]', 1);
  }

  // Task #37: --memory launches a brand-new backend session from the cell's file
  // memory. It is the explicit opposite of --from: no backend-owned session id
  // is resumed or forked, so none can leak to another backend either.
  // A bare flag value ("--memory false") is refused, never silently truthy.
  if (args.memory !== undefined && args.memory !== true) {
    die('--memory is a switch — pass it bare. A value ("--memory false") is refused so it can never silently become a memory launch.', 1);
  }
  const memoryLaunch = args.memory !== undefined;
  if (memoryLaunch && args.from !== undefined) {
    die('--memory launches a fresh session from the cell\'s file memory; it cannot be combined with --from, which forks an existing backend conversation.', 1);
  }

  assertValidName(name);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired' || (meta.restored_from_profile === true && meta.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6); // mirrors send and portable retired permanence
  const restored = meta.restored_from_profile === true;
  const activation = meta.local_activation;
  if (restored && (!activation || typeof activation.backend !== 'string' || !activation.backend
    || typeof activation.model !== 'string' || !activation.model || meta.model !== activation.model
    || !Number.isInteger(activation.depth_max) || !Number.isInteger(activation.fanout_max)
    || typeof activation.budget_usd !== 'number' || !Number.isFinite(activation.budget_usd) || activation.budget_usd < 0)) {
    die(`Restored profile "${address}" has no complete local configuration; owner must run profile configure before session new.`, 1);
  }

  refuseIfCellGitOrphanSuspected(address);

  if (meta.sessions[name]) die(`Session "${name}" already exists on "${address}" — names are unique forever, even after close.`, 1);

  const caseClash = caseInsensitiveNameClash(Object.keys(meta.sessions), name);
  if (caseClash) die(`Session "${name}" collides with existing session "${caseClash}" on "${address}" — names must differ beyond case: lock files are case-insensitive on Windows, so both would share one lock.`, 1);

  const requestedBackend = requireFlagValue('backend', '--backend requires a name: --backend <name>');
  if (restored && requestedBackend && requestedBackend !== activation.backend) {
    die(`Restored profile "${address}" is locally configured for backend "${activation.backend}"; conflicting --backend override refused.`, 1);
  }
  // Task #37: a --memory launch with no explicit --backend preserves the node's
  // current backend (main's recorded backend, else any session's) — falling back
  // to the claude default only when the node has no prior backend to preserve —
  // so a fresh launch never silently changes the executor. An EXPLICIT backend
  // choice stays owner-only (see state/caller.js ownerOnlyName).
  const priorBackend = (sessions) => sessions.main?.backend
    || Object.values(sessions).map((s) => s.backend).find(Boolean)
    || null;
  let from = null;
  let src = null;
  if (args.from !== undefined) {
    from = String(args.from);
    assertValidName(from); // must reference a real (hence well-formed) name
    src = meta.sessions[from];
    if (!src) dieNoSession(address, from);
    if (sessionLockLive(address, from)) {

      die(`Source session "${from}" of "${address}" is busy — forking mid-call could copy a torn transcript; retry when the in-flight call finishes.`, 7);
    }
    if (src.state === 'closed') {
      die(`Source session "${from}" of "${address}" is closed — cannot be forked from it.`, 6);
    }
    // Task #37 review: a forked session id is backend-owned — it must never be
    // handed to a different backend. The fork's EFFECTIVE target backend is
    // computed here — a restored profile's locally configured activation
    // backend, else an explicit --backend, else the source's recorded backend —
    // and the fork is refused unless it matches the source's recorded backend,
    // before any lock, journal, budget reservation or backend call. (A restored
    // profile configured for beta must not fork an alpha-owned session id into
    // beta even with no explicit --backend; a stale/corrupted restored passport
    // cannot steer the id cross-backend.) A source with no recorded backend
    // also refuses: fail closed, never guess.
    if (typeof src.backend !== 'string' || !src.backend) {
      die(`Source session "${from}" of "${address}" has no recorded backend — refusing the fork: a backend-owned session id is never passed to an unverified backend. The source session is unchanged.`, 1);
    }
    const forkTargetBackend = restored ? activation.backend : (requestedBackend || src.backend);
    if (forkTargetBackend !== src.backend) {
      die(`Source session "${from}" of "${address}" is recorded on backend "${src.backend}", but this fork would run on "${forkTargetBackend}"${restored ? ' — the restored profile\'s locally configured backend' : requestedBackend ? ` (--backend "${requestedBackend}")` : ''} — refusing: a forked session id is never passed to a different backend. The source session is unchanged.`, 1);
    }
  }
  const backendName = restored ? activation.backend
    : from ? src.backend
    : memoryLaunch && !requestedBackend
      ? (priorBackend(meta.sessions) || 'claude')
      : (requestedBackend || 'claude');
  resolveBackendModule(backendName);
  const backendOpts = parseBackendOpts(process.argv.slice(3));
  validateBackendOpts(backendName, backendOpts);
  const policy = admitCallPolicy(backendName, address, readConfig()); // before any lock or billed work
  assertRestrictionsEnforced(backendName, policy, backendOpts);

  const config = readConfig();

  const { value: budget, scopeAddress: budgetScope } = resolveLimit(address, 'budget_usd', config);
  let sessionLockToken = null;
  let sourceLockToken = null;
  let lifecycleToken = null;
  let sessionLockMarkedOrphan = false; // round 15: set when the target lock was flagged suspectedOrphan instead of released
  let sourceLockMarkedOrphan = false; // round 15 (Finding 1): set when the SOURCE (--from) lock was flagged suspectedOrphan instead of released
  let out;

  const message = memoryLaunch
    ? memoryMessage(address, meta, name)
    : from
    ? `You have just been forked from your own session "${from}" into a new session "${name}" — same memory, separate path from this moment. Confirm with one short message.`
    : `You have just been woken in a brand-new session "${name}" (a fresh context, separate from your other sessions) under address ${address}, role: ${meta.role}. Confirm you're awake with one short message.`;

  try {

    if (lifecycleMutexLive(address)) {
      die(`A retire or another session create is in flight on "${address}" — retry when it finishes.`, 7);
    }
    lifecycleToken = acquireLifecycleMutex(address, 'session-new');

    sessionLockToken = sessionAcquireLock(address, name, 'session-new', backendTimeoutMs(backendName, backendOpts));

    const freshForTarget = readMeta(address);
    if (!freshForTarget) die(`Agent "${address}" disappeared while preparing this session.`, 1);
    if (freshForTarget.state === 'retired' || (restored && freshForTarget.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6);
    if (restored && (freshForTarget.restored_from_profile !== true || !freshForTarget.local_activation
      || freshForTarget.local_activation.backend !== backendName
      || freshForTarget.local_activation.model !== meta.model || freshForTarget.model !== meta.model)) die(`Restored profile "${address}" local configuration changed; refusing session new.`, 1);

    if (freshForTarget.sessions[name]) die(`Session "${name}" already exists on "${address}" — names are unique forever, even after close.`, 1);
    const freshCaseClash = caseInsensitiveNameClash(Object.keys(freshForTarget.sessions), name);
    if (freshCaseClash) die(`Session "${name}" collides with existing session "${freshCaseClash}" on "${address}" — names must differ beyond case: lock files are case-insensitive on Windows, so both would share one lock.`, 1);

    let freshSrc = src;
    if (from) {
      sourceLockToken = sessionAcquireLock(address, from, 'session-new-fork-src', backendTimeoutMs(backendName, backendOpts));
      const freshForSrc = readMeta(address);
      if (!freshForSrc) die(`Agent "${address}" disappeared while preparing the fork.`, 1);
      freshSrc = freshForSrc.sessions[from];
      if (!freshSrc) dieNoSession(address, from);
      if (freshSrc.state === 'closed') {
        die(`Source session "${from}" of "${address}" is closed — cannot be forked from it.`, 6);
      }
      // Task #37 review: re-verified UNDER the source lock, after re-reading the
      // passport: the fresh source still exists and is open (above) and its
      // recorded backend is known and still matches the selected backendName —
      // before any journal, budget or backend work. Fail closed if unknown or
      // changed mid-flight; the source id is never passed cross-backend.
      if (typeof freshSrc.backend !== 'string' || !freshSrc.backend) {
        die(`Source session "${from}" of "${address}" no longer records a backend — refusing the fork. The source session is unchanged.`, 1);
      }
      if (freshSrc.backend !== backendName) {
        die(`Source session "${from}" of "${address}" is recorded on backend "${freshSrc.backend}", not the selected "${backendName}" — refusing the fork: a forked session id is never passed to a different backend. The source session is unchanged.`, 1);
      }
    }

    const jScope = { call: 'session-new', address, session: name, parent: meta.parent ?? null };

    replayPendingSettlements();
    const journalId = budget !== null
      ? reserveBudget(jScope, { scopeAddress: budgetScope, budget, scopeLabel: budgetScope || '(whole session)', limitHint: budgetScope || address, suffix: '\nSession cancelled.' })
      : journalIntent(jScope);
    const runId = runStart(address, { call: 'session-new', session: name });
    try {

      const callMeta = restored ? { ...meta, model: meta.model } : meta;
      // Task #37: only a --memory launch selects the constrained system prompt
      // (backend-call/invoke.js); ordinary sends and session starts are unchanged.
      out = sessionBackendCall(callMeta, message, { resumeSessionId: from ? freshSrc.id : undefined, fork: !!from, backendName, backendOpts, runId, policy, memoryLaunch });
    } finally {

      if (isOrphanSuspectResult(out)) {
        sessionMarkLock(address, name, sessionLockToken);
        sessionLockMarkedOrphan = true;

        if (from && sourceLockToken != null) {
          sessionMarkLock(address, from, sourceLockToken);
          sourceLockMarkedOrphan = true;
        }
      }
      if (out) runEnd(address, runId, out); // skipped when callBackend died after booking its own terminal run record

      try {
        sessionSettle(journalId, out, jScope);
      } catch (settleErr) {
        console.error(
          `[agent-tree] JOURNAL SETTLEMENT DID NOT LAND for ${jScope.call} on ${address}, session "${jScope.session}" — the backend call's real result IS being kept and recorded, but the unpaired intent fail-closes budgeted calls in this scope until resolved. Underlying error: ${settleErr && settleErr.message ? settleErr.message : settleErr}`,
        );

        sessionRecordPending(journalId, out, jScope);
      }

      if (from && !sourceLockMarkedOrphan) releaseLock(address, from, sourceLockToken);
    }

    if (out.isError) {

      const failedSessionCostKnown = out.costAvailable === true
        || (out.costAvailable !== false && typeof out.costUsd === 'number');
      if (!failedSessionCostKnown) {
        const orphanRecord = sessionPostCall(address, 'the failed session-new orphan-cost record', () => updateMeta(address, (m) => {
          m.orphan_unknown_cost_calls = (m.orphan_unknown_cost_calls || 0) + 1;
        }));
        if (!orphanRecord.ok) {
          console.error(`[agent-tree] FAILED-BIRTH BOOKKEEPING DID NOT LAND for ${address}, session "${name}" — the session-new call genuinely ran and its durable money record is the journal settlement already written in the finally above; only the display-mirror orphan counter (the passport counter that status/tree/cost show) timed out twice against a live mutex holder. This is bookkeeping degradation, not a lost or unrecorded paid call. Underlying: ${orphanRecord.cause.message}`);
        }
      }
      die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
    }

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
    if (memoryLaunch) sess.memory_launch = true;
    sess.backend = backendName;
    if (Object.keys(backendOpts).length > 0) sess.backendOpts = backendOpts;

    const bookkeeping = sessionPostCall(address, 'the post-call session-identity write', () =>
      updateMeta(address, (m) => {
        m.sessions[name] = sess;
        recomputeLedger(m);

        m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
      }));
    let bookkeepingCause = bookkeeping.ok ? null : bookkeeping.cause;
    if (bookkeeping.ok) {

      if (sessionCellGitOrphan(address)) {
        console.error(`[agent-tree] SKIPPING session-new's cell git commit on ${address}, session "${name}" — a git-suspected-orphan flag appeared on this cell mid-flight (a concurrent writer's git tree-kill could not be confirmed). The session identity IS recorded and the paid call's result is still delivered below; this command just runs no git beside the possibly-still-alive process. Investigate with \`locks list\`, then \`locks clear-git-orphan ${address} --force\` once confirmed safe.`);
      } else {
        try {
          const commit = sessionPostCall(address, 'the post-call cell commit', () =>
            sessionCommitCell(address, `session new: ${name}`));
          if (!commit.ok) bookkeepingCause = commit.cause;
        } catch (commitThrew) {

          const marked = sessionMarkLock(address, name, sessionLockToken);
          if (!marked) {
            console.error(`[agent-tree] ${address}: could not durably flag session "${name}" as suspected-orphan after the post-call git pipeline threw — the lock is still held, but on disk it no longer proves anything; do not treat this cell as safe until inspected.`);
          }
          sessionLockMarkedOrphan = true; // the finally below must NOT release what the flag now holds
          throw commitThrew;
        }
      }
    }
    if (bookkeepingCause) {
      if (bookkeeping.ok) {
        console.error(`[agent-tree] POST-CALL BOOKKEEPING PARTIALLY LANDED for session-new on ${address}, session "${name}" — the backend genuinely answered, its cost is settled in the journal, and the paid call result is kept; the passport identity IS recorded. The separate cell git commit timed out twice against a live mutex holder. Session "${name}" already exists, so retrying session new with the same name will be rejected as 'already exists' without another backend call; work with the existing session. Underlying: ${bookkeepingCause.message}`);
      } else {
        console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for session-new on ${address}, session "${name}" — the backend call genuinely answered and its cost is settled in the journal, but the session-identity write timed out twice against a live mutex holder: "${name}" is NOT recorded in the passport and the paid session id is recoverable only from the journal and runs.jsonl. A retry of session new with the same name will be admitted again and PAY AGAIN (the recorded identity it would clash with was never written) — that is the honest state, reported here rather than hidden. Underlying: ${bookkeepingCause.message}`);
      }

      die(`[session new: DEGRADED — identity ${bookkeeping.ok ? 'recorded' : 'NOT recorded'}, backend call already paid, see warning above]`, 9);
    }

    releaseLock(address, name, sessionLockToken);
  } finally {

    if (sessionLockToken != null && !sessionLockMarkedOrphan) releaseLock(address, name, sessionLockToken);
    if (from && sourceLockToken != null && !sourceLockMarkedOrphan) releaseLock(address, from, sourceLockToken);

    if (lifecycleToken != null) releaseTokenChecked(lifecycleMutexPath(address), lifecycleToken);
  }
  appendDialog(address, 'router', address, message, out.result);
  console.log(out.result);
  console.error(`[session new: ${address}/${name}${from ? ` (forked from ${from})` : ''}${memoryLaunch ? ' (fresh from file memory)' : ''} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)}]`);
}
