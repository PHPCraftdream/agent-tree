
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

  if (sessionLockLive(address, name)) {
    die(`Session "${name}" of "${address}" is busy — close it once the in-flight call finishes.`, 7);
  }
  const closeLockToken = acquireLock(address, name, 'close');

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
