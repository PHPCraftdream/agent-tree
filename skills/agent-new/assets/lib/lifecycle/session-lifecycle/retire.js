
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import {
  die, assertValidName, resolveSessionFlag, requireFlagValue, resolveBackendModule,
  parseBackendOpts, validateBackendOpts, caseInsensitiveNameClash, backendTimeoutMs,
  charterPath, dialogPath, args, AGENTS_ROOT,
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
import { writeNodeProfile, captureNodeProfile, rollbackNodeProfile } from '../../work/profile-export.js';

let retireUpdateMeta = updateMeta;
let retireCommitCell = commitCell;
export function setRetireDeps({ updatePassport, commit } = {}) {
  retireUpdateMeta = updatePassport || updateMeta;
  retireCommitCell = commit || commitCell;
}

export function cmdRetire() {
  const address = args._[0];
  if (!address) die('Usage: retire <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  if (lifecycleMutexLive(address)) {
    die(`Agent "${address}" has a session create/retire in flight — retry when it finishes.`, 7);
  }
  const held = [];
  let lifecycleToken = null;
  try {
    lifecycleToken = acquireLifecycleMutex(address, 'retire');

    if (parentHasLiveBirthInFlight(address)) {
      die(`Agent "${address}" has a child birth in flight — retry when it finishes.`, 7);
    }

    const snapshot = readMeta(address);
    if (!snapshot) die(`Agent "${address}" disappeared while retiring.`, 1);
    const openSessions = Object.keys(snapshot.sessions).filter((n) => (snapshot.sessions[n].state || 'open') !== 'closed');
    for (const name of openSessions) {

      if (sessionLockLive(address, name)) {
        die(`Session "${name}" of "${address}" is busy — retire it once the in-flight call finishes.`, 7);
      }
      held.push({ name, token: acquireLock(address, name, 'retire') });
    }
  const priorProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
  const retiredProfile = writeNodeProfile(address, { ...snapshot, state: 'retired' }, { root: AGENTS_ROOT, lifecycle: true });
  const publishedProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
  try {
    retireUpdateMeta(address, (m) => { m.state = 'retired'; m.node_id ??= retiredProfile.id; m.competencies ??= retiredProfile.competencies ?? []; m.boundaries ??= retiredProfile.boundaries ?? []; });
  } catch (error) {
    try {
      if (!rollbackNodeProfile(address, retiredProfile, priorProfile, publishedProfile, { root: AGENTS_ROOT })) {
        error.rollbackError = new Error(`Could not safely restore the prior profile for ${address}; passport retirement failed.`);
      }
    } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  }
  retireCommitCell(address, 'retire: mark cell retired');
  } finally {
    for (const h of held) releaseLock(address, h.name, h.token);

    if (lifecycleToken != null) releaseTokenChecked(lifecycleMutexPath(address), lifecycleToken);
  }
  console.log(`${address} is now retired — cannot be woken, memory and logs remain readable.`);
}
