// `area approve <address>` / `area refuse <address>`: the senior decides a pending area request.
// Approval births the node through birthNode, the internal birth path, which re-checks every
// refusal `new` makes at this moment. A failed birth leaves the request pending.
import { args, die, requireFlagValue } from '../../foundation/state.js';
import { birthNode } from '../birth/impl.js';
import { assertMayDecide, pendingAreaFor, dropAreaRequest, journalArea, noteDialog } from './store.js';

export function cmdArea({ caller } = {}) {
  const verb = args._[0];
  const address = args._[1];
  if ((verb !== 'approve' && verb !== 'refuse') || !address) {
    die('Usage: area list [address] [--json] | area approve <address> [--model M] [--effort E] | area refuse <address> --reason "..."', 1);
  }
  const requester = assertMayDecide(caller, address, verb);
  const pending = requester ? pendingAreaFor(address) : null;
  if (!pending) die(`No pending area request for "${address}" — nothing to ${verb}. See: area list`, 3);
  const decider = caller?.agent ?? null;
  const ctx = { address, requester, pending, decider, caller, who: decider ?? 'the user' };
  if (verb === 'refuse') return refuseArea(ctx);
  return approveArea(ctx);
}

function approveArea({ address, requester, pending, decider, caller, who }) {
  const model = requireFlagValue('model', '--model requires a name: --model <model>') || pending.model;
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || pending.effort;
  // Same spec path as `new`, under the requester as parent: every limit is checked again here, and
  // any refusal or failed birth throws before the request is removed.
  const born = birthNode({
    address, role: pending.role, model, effort, forkFrom: pending.source ?? null,
    backendName: 'claude', backendOpts: {}, policyArgv: [], limits: {},
  });
  dropAreaRequest(address);
  const text = `Area "${address}" approved by ${who}: born under "${requester}" with role "${pending.role}", model ${model}, effort ${effort}`
    + `${pending.source ? `, charter from "${pending.source}"` : ''}. Cost: $${born.costUsd.toFixed(4)}. Outcome: approved.`;
  journalArea({ kind: 'area_decision', from: decider, to: requester, text, slugText: `area ${address}: approved`, caller });
  noteDialog(requester, `area approved: ${address} (born, decided by ${who})`);
}

function refuseArea({ address, requester, decider, caller, who }) {
  const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"') || '(no reason given)';
  dropAreaRequest(address);
  const text = `Area "${address}" refused by ${who}: the node was NOT created. Reason: ${reason}. Outcome: refused.`;
  journalArea({ kind: 'area_decision', from: decider, to: requester, text, slugText: `area ${address}: refused`, caller });
  noteDialog(requester, `area refused: ${address} — ${reason}`);
  console.log(`Area request for "${address}" refused by ${who}; the node was NOT created. Reason sent to "${requester}": ${reason}`);
}
