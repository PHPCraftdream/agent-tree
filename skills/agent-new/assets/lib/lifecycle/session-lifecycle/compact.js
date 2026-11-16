
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import {
  die, assertValidName, resolveSessionFlag, requireFlagValue, resolveBackendModule,
  parseBackendOpts, validateBackendOpts, caseInsensitiveNameClash, backendTimeoutMs,
  charterPath, dialogPath, args,
} from '../../foundation/state.js';
import {
  readMeta, updateMeta, readConfig, resolveLimit, recomputeLedger,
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
import { wake } from '../wake.js';

let compactBackendCall = callBackend;
let compactWake = wake;
let compactPostCall = postCallCellRetry;
let compactMarkLock = markLockSuspectedOrphan;
export function setCompactDeps({ backendCall, wakeImpl, postCall, markLock } = {}) {
  compactBackendCall = backendCall || callBackend;
  compactWake = wakeImpl || wake;
  compactPostCall = postCall || postCallCellRetry;
  compactMarkLock = markLock || markLockSuspectedOrphan;
}

export function cmdCompact() {
  const address = args._[0];
  if (!address) die('Usage: compact <address> [--session <name>] [--backend-opt key=value]', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  const session = resolveSessionFlag();

  assertValidName(session);

  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);

  const newBackendOpts = parseBackendOpts(process.argv.slice(3));
  const changingOpts = Object.keys(newBackendOpts).length > 0;
  if (changingOpts) validateBackendOpts(sess.backend || 'claude', newBackendOpts);

  const squeeze = 'Condense yourself right now: call the Edit or Write tool immediately to rewrite your charter.md file in full — contract, children map, key decisions, everything needed to rebuild yourself from scratch. Do not just describe what you would write — actually call the tool. When the tool call is done, reply with a single word: DONE.';

  const compactLockToken = acquireLock(address, session, 'compact', backendTimeoutMs(sess.backend || 'claude', sess.backendOpts || {}));
  let squeezeOut, out;

  let lastOut = null;

  let lastIdentity = null;

  let compactDegraded = false;
  const captureOutcome = (o, identity) => { lastOut = o; if (identity) lastIdentity = identity; };
  try {

    squeezeOut = compactWake(address, meta, squeeze, { callKind: 'compact', session, externalLock: compactLockToken, onBackendOutcome: captureOutcome, backendCall: compactBackendCall });
    appendDialog(address, 'router', address, squeeze, squeezeOut.result);

    const charter = existsSync(charterPath(address)) ? readFileSync(charterPath(address), 'utf8') : '';
    const rebirth = `You are being reborn on a new session. Here is your charter.md, restore yourself from it: ${charter.replace(/\s+/g, ' ').trim()}. Confirm with one short message.`;

    const oldSessionId = squeezeOut.sessionId;

    if (changingOpts) meta.sessions[session].backendOpts = newBackendOpts;
    out = compactWake(address, meta, rebirth, { resume: false, callKind: 'compact', session, externalLock: compactLockToken, onBackendOutcome: captureOutcome, backendCall: compactBackendCall });

    const rebirthRecord = compactPostCall(address, 'the rebirth history record', () => updateMeta(address, (m) => {
      m.sessions[session].history.push(oldSessionId);
      if (changingOpts) m.sessions[session].backendOpts = newBackendOpts;
    }));
    if (!rebirthRecord.ok) {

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

    const identityUnsafe = lastIdentity
      && (lastIdentity.identityPersisted === false || lastIdentity.gitOrphanUnrecorded === true);
    if (identityUnsafe) {
      compactDegraded = true;
      const marked = compactMarkLock(address, session, compactLockToken);
      if (!marked) {
        const gitCause = lastIdentity.gitOrphanUnrecorded === true;
        console.error(`[agent-tree] ${address}: could not durably hold session "${session}" as suspected-orphan after ${gitCause ? "compact's git orphan marker could not be recorded" : "compact's identity write failed to land"} — ${gitCause ? 'a concurrent send may now run against a cell whose git state is uncertain' : 'a concurrent send may now resume from a stale id'}. Confirm the real session id (${lastIdentity.sessionId}) before trusting this session again, then \`locks release ${address} ${session} --force\` once confirmed safe.`);
      }
    } else {

      releaseLockOrMarkSuspectedOrphan(address, session, compactLockToken, lastOut);
    }
  }

  if (compactDegraded) {
    const why = lastIdentity && lastIdentity.gitOrphanUnrecorded === true
      ? 'a git pipeline on this compact leg threw and the cell\'s git-suspected-orphan marker could not be durably recorded'
      : 'the rebirth leg\'s session identity was never durably recorded';
    die(`[compact: DEGRADED — the paid rebirth result above is real, but ${why}; this session's lock is flagged suspected-orphan instead of released — reconcile, then \`locks release ${address} ${session} --force\` once confirmed safe]`, 9);
  }
}
