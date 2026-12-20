// birth/preflight.js — the refusals a birth gives before any billed call. Shared by `new`
// (birth/impl.js), `delegate area` (the request) and `area approve` (the re-check at approval),
// so all three refuse with the same messages and exit codes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EngineDie, die, resolveBackendModule, validateBackendOpts, assertRestrictionsEnforced, charterPath, metaDir, engineHint,
  assertValidBirthAddress,
} from '../../foundation/state.js';
import {
  readMeta, parentAddress, segCount, resolveLimit, readConfig, admitPolicyAtBirth,
} from '../../coordination/meta.js';
import { reservationLooksLive } from '../../coordination/locks-core.js';

// Live children (have a passport) plus reserved-but-not-yet-born ones (a live `.reserving`
// marker and nothing else). A count of passports alone let every concurrent birth past one stale count.
export function countLiveOrReservedChildren(parent) {
  const dir = metaDir(parent);
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const childAddress = `${parent}/${entry.name}`;
    if (existsSync(join(dir, entry.name, 'passport.json')) || reservationLooksLive(childAddress)) n++;
  }
  return n;
}

export function fanoutRefusal(parent, count, fanoutMax) {
  return new EngineDie(`Refused: "${parent}" already has ${count} children (live or in flight), fanout_max=${fanoutMax}.\nTo ask for more: ${engineHint(`request-limit ${parent} --field fanout_max --value <N> --reason "..."`)}`, 2);
}

// The checks `new` makes before the billed call, in its order. Returns what the birth needs.
// `policyArgv` is the argv the --policy flags are read from (none for a request or approval).
// `deferEnforcement`: an area request skips only the owner-decided acknowledgement (the restrictive
// keys the backend cannot enforce); the approval runs every check, with the owner's ack if given.
export function preflightBirth({ address, backendName, backendOpts, forkFrom = null, policyArgv = [], deferEnforcement = false }) {
  assertValidBirthAddress(address);
  if (readMeta(address)) die(`Agent "${address}" already exists.`, 1);
  const parent = parentAddress(address);
  const parentMeta = parent ? readMeta(parent) : null;
  if (parent && !parentMeta) die(`Parent "${parent}" does not exist — create it first.`, 1);
  // Mirror wake()'s retired refusal (exit 6, permanent) before the billed call: a child under a retired
  // parent could never be reached from above, and only the birth's price would have shown it.
  if (parentMeta && parentMeta.state === 'retired') {
    die(`Refused: parent "${parent}" is retired — cannot be woken, so a child born under it could never reach it ("up" from "${address}" would always be refused). Create "${address}" under a live parent.`, 6);
  }
  // An imported restored parent may only pay for a child after the owner
  // selected backend/model/limits locally (profile configure). Refused here —
  // before any backend invocation — so a restored node can never spend money
  // on a birth it was never locally admitted for.
  if (parentMeta && parentMeta.restored_from_profile === true && parentMeta.restored_portable_state !== 'retired') {
    const activation = parentMeta.local_activation;
    const complete = activation && typeof activation.backend === 'string' && activation.backend
      && typeof activation.model === 'string' && activation.model && parentMeta.model === activation.model
      && Number.isInteger(activation.depth_max) && Number.isInteger(activation.fanout_max)
      && typeof activation.budget_usd === 'number' && Number.isFinite(activation.budget_usd) && activation.budget_usd >= 0;
    if (!complete) {
      die(`Refused: parent "${parent}" is an imported restored profile with no local activation — a restored node cannot pay for a child until backend, model and limits are selected. Run "profile configure ${parent} --backend <name> --model <name> --depth-max N --fanout-max N --budget N" first.`, 6);
    }
  }
  const config = readConfig();
  // depth: relative to the nearest ancestor (or session root) that pinned depth_max.
  const { value: depthMax, scopeAddress: depthScope } = resolveLimit(parent, 'depth_max', config);
  const relDepth = segCount(address) - segCount(depthScope);
  if (relDepth > depthMax) {
    throw new EngineDie(`Refused: depth ${relDepth} exceeds depth_max=${depthMax} (bound at: ${depthScope || '(session)'}).\nTo ask for more: ${engineHint(`request-limit ${parent} --field depth_max --value <N> --reason "..."`)}`, 2);
  }
  // Validated before the billed call: a typo must die here, not inside it.
  resolveBackendModule(backendName);
  validateBackendOpts(backendName, backendOpts);
  const { overrides: policyOverrides, policy: birthPolicy } = admitPolicyAtBirth(backendName, parent, config, policyArgv);
  if (!deferEnforcement) assertRestrictionsEnforced(backendName, birthPolicy, backendOpts);
  // Charter-injection fork, NOT a session resume: the new address is a new agent with its own cell, so it
  // inherits the SOURCE's curated charter, not its transcript. Live continuity under one identity is `session new --from`.
  let forkCharter = '';
  if (forkFrom) {
    if (!readMeta(forkFrom)) die(`Cannot fork — "${forkFrom}" does not exist.`, 1);
    forkCharter = existsSync(charterPath(forkFrom)) ? readFileSync(charterPath(forkFrom), 'utf8') : '';
  }
  // Fast-fail only: the authoritative fanout check runs under the parent's cell mutex in reserveChildSlot.
  if (parent) {
    const { value: fanoutMax } = resolveLimit(parent, 'fanout_max', config);
    const count = countLiveOrReservedChildren(parent);
    if (count >= fanoutMax) throw fanoutRefusal(parent, count, fanoutMax);
  }
  return { parent, config, policyOverrides, birthPolicy, forkCharter };
}
