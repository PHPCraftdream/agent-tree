// Fenced ownership of a task brief or an area checkpoint (§13, #94). The token is
// returned once and only its hash is stored; identity comes from the trusted caller.
import { createHash, randomBytes } from 'node:crypto';
import { inSubtree } from '../../../foundation/state.js';
import { readTaskMemoryState, writeTaskMemoryState } from '../private-state.js';
import { TaskMemoryError } from '../record.js';

export const claimDeps = { randomBytes, now: () => new Date().toISOString() };

const TOKEN = /^([1-9][0-9]{0,8})\.[0-9a-f]{48}$/;

function fail(code, message) {
  throw new TaskMemoryError(code, message);
}
function digest(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
export function claimKey(brief) {
  return brief === null ? 'checkpoint' : `task:${brief}`;
}
export function holderName(agent) {
  return agent === null ? 'the tree owner' : agent;
}
function targetName(address, brief) {
  return brief === null ? `checkpoint of ${address}` : `task ${brief} of ${address}`;
}
function trustedAgent(context) {
  const agent = context?.agent;
  if (agent !== null && (typeof agent !== 'string' || agent === '')) {
    fail('invalid_context', 'context.agent must be explicitly null (tree owner) or a specialist address');
  }
  return agent;
}

// The stored claim of one target, or null. A damaged record fails closed.
export function findClaim(state, key) {
  const claims = state.claims ?? {};
  if (!Object.hasOwn(claims, key)) return null;
  const record = claims[key];
  if (record === null || typeof record !== 'object' || !Number.isSafeInteger(record.epoch) || record.epoch < 1
    || typeof record.active !== 'boolean' || typeof record.attempt !== 'string'
    || !(record.agent === null || typeof record.agent === 'string')) {
    fail('private_state_invalid', 'private task memory state has a damaged claim record');
  }
  return record;
}

function assertHolds(record, agent, claim, what) {
  if (claim === undefined) {
    if (record === null) return { claimed: false };
    fail('claim_required', `${what} is fenced (epoch ${record.epoch}, ${record.active ? `held by ${holderName(record.agent)}` : 'released'}): `
      + 'pass --claim <token> from your own "recovery claim"');
  }
  if (record === null) fail('claim_superseded', `no claim exists for the ${what}; the presented claim is not valid here`);
  const match = typeof claim === 'string' ? TOKEN.exec(claim) : null;
  if (match === null) fail('claim_mismatch', `the presented claim is not a claim token for the ${what}`);
  if (!record.active || Number(match[1]) < record.epoch) {
    fail('claim_superseded', `control of the ${what} moved on (now epoch ${record.epoch}${record.active ? '' : ', released'}); this claim can no longer confirm anything`);
  }
  if (record.tokenHash !== digest(claim) || record.agent !== agent) {
    fail('claim_mismatch', `the presented claim does not own the ${what} for this caller`);
  }
  return { claimed: true, epoch: record.epoch, attempt: record.attempt };
}

// Exported for every writer that confirms a result (task update, checkpoint save, task
// close). Call it under the address task mutex, in the same section as the write.
export function assertAttemptOwnership(root, { address, brief = null }, context, claim) {
  const agent = trustedAgent(context);
  const record = findClaim(readTaskMemoryState(root, address).state, claimKey(brief));
  return assertHolds(record, agent, claim, targetName(address, brief));
}

// Same reach as the guarded writes: an area checkpoint is the area's own.
export function assertClaimAuthority(agent, address, brief) {
  if (agent === null) return;
  if (brief === null ? agent === address : inSubtree(agent, address)) return;
  fail('forbidden', `specialist ${agent} may not take control of the ${targetName(address, brief)}`);
}

// Caller holds the address task mutex. `takeOver` is the epoch the caller observed: a
// held claim moves only by compare-and-swap, so two takers cannot both win.
export function takeClaim(root, { address, brief, agent, attempt, takeOver, worktree }) {
  assertClaimAuthority(agent, address, brief);
  const { stored, state } = readTaskMemoryState(root, address);
  const key = claimKey(brief);
  const what = targetName(address, brief);
  const record = findClaim(state, key);
  const epoch = record === null ? 0 : record.epoch;
  if (takeOver !== undefined && takeOver !== epoch) {
    fail('claim_conflict', `the ${what} is at epoch ${epoch}, not ${takeOver}: control changed since it was read`);
  }
  const held = record !== null && record.active;
  if (held) {
    if (takeOver === undefined) {
      fail('claim_held', `the ${what} is held by ${holderName(record.agent)} (epoch ${epoch}); after checking that the previous leader stopped, pass --take-over ${epoch}`);
    }
    if (agent !== null && !(record.agent !== null && inSubtree(agent, record.agent))) {
      fail('forbidden', `specialist ${agent} may not take over a claim held by ${holderName(record.agent)}`);
    }
  }
  const next = epoch + 1;
  const token = `${next}.${claimDeps.randomBytes(24).toString('hex')}`;
  const created = {
    epoch: next, active: true, agent, attempt: attempt ?? `epoch-${next}`,
    tokenHash: digest(token), at: claimDeps.now(), worktree,
  };
  state.claims = { ...state.claims, [key]: created };
  writeTaskMemoryState(root, address, state, stored);
  return { token, epoch: next, attempt: created.attempt, previous: held ? { agent: record.agent, epoch } : null };
}

// Caller holds the address task mutex. The target stays fenced: the next writer claims.
export function releaseClaim(root, { address, brief, agent, claim }) {
  assertClaimAuthority(agent, address, brief);
  if (claim === undefined) fail('claim_required', 'release needs --claim <token> of the current holder');
  const { stored, state } = readTaskMemoryState(root, address);
  const key = claimKey(brief);
  const record = findClaim(state, key);
  assertHolds(record, agent, claim, targetName(address, brief));
  state.claims = { ...state.claims, [key]: { ...record, active: false, tokenHash: null, at: claimDeps.now() } };
  writeTaskMemoryState(root, address, state, stored);
  return { epoch: record.epoch };
}
