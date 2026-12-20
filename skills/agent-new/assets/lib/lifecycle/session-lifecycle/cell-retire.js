// Shared durable retire/unretire primitive for one cell (#47 parity): the
// lifecycle mutex + open-session locks are held for the whole write, the
// portable profile changes first, the passport update rolls the profile back on
// failure, and the cell commit follows a successful passport update. Every
// failure it throws is staged (`profile`/`passport`/`commit`) so the area-return
// refusal detail can match the observed state.
import { randomUUID } from 'node:crypto';
import { AGENTS_ROOT, die } from '../../foundation/state.js';
import { readMeta, updateMeta } from '../../coordination/meta.js';
import {
  lifecycleMutexLive, acquireLifecycleMutex, lifecycleMutexPath, releaseTokenChecked,
  acquireLock, releaseLock, parentHasLiveBirthInFlight,
} from '../../coordination/locks-core.js';
import { sessionLockLive } from '../../views/locks-display.js';
import { commitCell } from '../../foundation/git.js';
import { writeNodeProfile, captureNodeProfile, rollbackNodeProfile } from '../../work/profile-export.js';

export class CellLifecycleBusyError extends Error {
  constructor(message, { kind, session = null } = {}) {
    super(message);
    this.name = 'CellLifecycleBusyError';
    this.kind = kind;
    this.session = session;
  }
}

export const cellRetireDeps = { updatePassport: updateMeta, commit: commitCell, writeProfile: writeNodeProfile };
export function setCellRetireDeps({ updatePassport, commit, writeProfile } = {}) {
  cellRetireDeps.updatePassport = updatePassport || updateMeta;
  cellRetireDeps.commit = commit || commitCell;
  cellRetireDeps.writeProfile = writeProfile || writeNodeProfile;
}

function withCellLocks(address, what, fn) {
  if (lifecycleMutexLive(address)) {
    throw new CellLifecycleBusyError(`Agent "${address}" has a session create/retire in flight — retry when it finishes.`, { kind: 'lifecycle' });
  }
  const held = [];
  let token = null;
  try {
    token = acquireLifecycleMutex(address, what);
    if (parentHasLiveBirthInFlight(address)) {
      throw new CellLifecycleBusyError(`Agent "${address}" has a child birth in flight — retry when it finishes.`, { kind: 'birth' });
    }
    const snapshot = readMeta(address);
    if (!snapshot) die(`Agent "${address}" not found.`, 3);
    const openSessions = Object.keys(snapshot.sessions).filter((name) => (snapshot.sessions[name].state || 'open') !== 'closed');
    for (const name of openSessions) {
      if (sessionLockLive(address, name)) {
        throw new CellLifecycleBusyError(`Session "${name}" of "${address}" is busy — retire it once the in-flight call finishes.`, { kind: 'session', session: name });
      }
      held.push({ name, token: acquireLock(address, name, what) });
    }
    return fn(snapshot);
  } finally {
    for (const h of held) releaseLock(address, h.name, h.token);
    if (token != null) releaseTokenChecked(lifecycleMutexPath(address), token);
  }
}

function staged(error, stage) { error.stage = stage; return error; }

function restoreOnPassportFailure(address, expected, prior, published, error, label) {
  try {
    if (!rollbackNodeProfile(address, expected, prior, published, { root: AGENTS_ROOT })) {
      error.rollbackError = new Error(`Could not safely restore the prior profile for ${address}; passport ${label} failed.`);
    }
  } catch (rollbackError) { error.rollbackError = rollbackError; }
  return error;
}

export function retireCell(address, { adoptedId = null, commitMessage = 'retire: mark cell retired', what = 'retire' } = {}) {
  return withCellLocks(address, what, (snapshot) => {
    const priorProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
    const id = adoptedId ?? priorProfile.profile?.id ?? snapshot.node_id ?? snapshot.id ?? randomUUID();
    let retiredProfile, publishedProfile;
    try {
      retiredProfile = cellRetireDeps.writeProfile(address, { ...snapshot, state: 'retired', node_id: id }, { root: AGENTS_ROOT, lifecycle: true });
      publishedProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
    } catch (error) { throw staged(error, 'profile'); }
    try {
      cellRetireDeps.updatePassport(address, (m) => { m.state = 'retired'; m.node_id ??= retiredProfile.id; m.competencies ??= retiredProfile.competencies ?? []; m.boundaries ??= retiredProfile.boundaries ?? []; });
    } catch (error) {
      throw staged(restoreOnPassportFailure(address, retiredProfile, priorProfile, publishedProfile, error, 'retirement'), 'passport');
    }
    try { cellRetireDeps.commit(address, commitMessage); } catch (error) { throw staged(error, 'commit'); }
    return { id, profile: retiredProfile, priorProfile };
  });
}

export function unretireCell(address, { commitMessage = 'unretire: mark cell active', what = 'retire' } = {}) {
  return withCellLocks(address, what, (snapshot) => {
    const priorProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
    const retired = snapshot.state === 'retired' || (priorProfile.exists && priorProfile.profile.state === 'retired');
    if (retired) {
      let activeProfile, publishedProfile;
      try {
        activeProfile = cellRetireDeps.writeProfile(address, { ...snapshot, state: 'live' }, { root: AGENTS_ROOT, lifecycle: true });
        publishedProfile = captureNodeProfile(address, { root: AGENTS_ROOT });
      } catch (error) { throw staged(error, 'profile'); }
      try {
        cellRetireDeps.updatePassport(address, (m) => { m.state = 'live'; });
      } catch (error) {
        throw staged(restoreOnPassportFailure(address, activeProfile, priorProfile, publishedProfile, error, 'unretirement'), 'passport');
      }
    }
    try { cellRetireDeps.commit(address, commitMessage); } catch (error) { throw staged(error, 'commit'); }
    return { changed: retired };
  });
}
