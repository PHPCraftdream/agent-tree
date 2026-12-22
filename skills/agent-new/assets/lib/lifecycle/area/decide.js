// `area approve <address>` / `area refuse <address>`: the senior decides a pending area request.
// Handoff reservations must use their operation-bound approval path; ordinary approvals birth
// through birthNode, which re-checks every refusal `new` makes at this moment.
import { args, die, preWork, requireFlagValue, EFFORT_DEFAULT } from '../../foundation/state.js';
import { birthNode } from '../birth/impl.js';
import { assertMayDecide, pendingAreaFor, dropAreaRequest, journalArea, noteDialog } from './store.js';
import { appendEvent } from '../../events/capture.js';
import { DEFAULT_BACKEND, backendFlags, approvalModel, refuseAgentAck } from './backend.js';
import { cmdApproveHandoff } from './handoff.js';

export function cmdArea({ caller } = {}) {
  const verb = args._[0];
  const address = args._[1];
  if ((verb !== 'approve' && verb !== 'refuse') || !address) {
    die('Usage: area list [address] [--json] | area approve <address> [--backend <name>] [--backend-opt key=value] [--model M] [--effort E] [--handoff <operation-id>] | area refuse <address> --reason "..."', 1);
  }
  const requester = preWork('outside_reach', () => assertMayDecide(caller, address, verb));
  const pending = requester ? pendingAreaFor(address) : null;
  const handoffId = requireFlagValue('handoff', '--handoff requires an operation ID.');
  const hasHandoffReservation = pending && Object.prototype.hasOwnProperty.call(pending, 'handoff_operation_id');
  if (verb === 'approve' && hasHandoffReservation) {
    if (typeof pending.handoff_operation_id !== 'string' || !pending.handoff_operation_id) { /* node:coverage ignore next 2 */ // corrupt pending record
      die('This pending handoff has no usable operation ID; refusing legacy approval.', 1);
    }
    if (typeof handoffId !== 'string') die(`This pending handoff requires --handoff ${pending.handoff_operation_id}.`, 1);
    if (handoffId !== pending.handoff_operation_id) {
      die(`--handoff ${handoffId} does not match the pending operation ${pending.handoff_operation_id}.`, 1);
    }
    return cmdApproveHandoff({ address, caller });
  }
  if (verb === 'approve' && handoffId) return cmdApproveHandoff({ address, caller });
  if (!pending) die(`No pending area request for "${address}" — nothing to ${verb}. See: area list`, 3);
  const decider = caller?.agent ?? null;
  const ctx = { address, requester, pending, decider, caller, who: decider ?? 'the user' };
  if (verb === 'refuse') return refuseArea(ctx);
  return approveArea(ctx);
}

function approveArea({ address, requester, pending, decider, caller, who }) {
  // The request's backend and options are the base; --backend / --backend-opt may override them. Only the
  // owner may pass the acknowledgement (policy-unenforced=ack), so an agent decider is refused here.
  const { backendName, backendOpts, ackGiven } = backendFlags({
    backendName: pending.backend ?? DEFAULT_BACKEND, backendOpts: pending.backend_opts ?? {},
  });
  if (ackGiven) refuseAgentAck(caller, backendName);
  const model = approvalModel({ backendName, pending });
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || pending.effort || EFFORT_DEFAULT;
  // Same spec path as `new`, under the requester as parent: every limit and every backend check is run
  // again here, and any refusal or failed birth throws before the request is removed.
  const born = birthNode({
    address, role: pending.role, model, effort, forkFrom: pending.source ?? null,
    backendName, backendOpts, policyArgv: [], limits: {},
  });
  dropAreaRequest(address);
  const text = `Area "${address}" approved by ${who}: born under "${requester}" with role "${pending.role}", backend ${backendName}, model ${model}, effort ${effort}`
    + `${pending.source ? `, charter from "${pending.source}"` : ''}. Cost: $${born.costUsd.toFixed(4)}. Outcome: approved.`;
  journalArea({ kind: 'area_decision', from: decider, to: requester, text, slugText: `area ${address}: approved`, caller });
  noteDialog(requester, `area approved: ${address} (born on ${backendName}, decided by ${who})`);
  appendEvent('area_decision', { requester, address, decision: 'approved' });
}

function refuseArea({ address, requester, decider, caller, who }) {
  const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"') || '(no reason given)';
  dropAreaRequest(address);
  const text = `Area "${address}" refused by ${who}: the node was NOT created. Reason: ${reason}. Outcome: refused.`;
  journalArea({ kind: 'area_decision', from: decider, to: requester, text, slugText: `area ${address}: refused`, caller });
  noteDialog(requester, `area refused: ${address} — ${reason}`);
  appendEvent('area_decision', { requester, address, decision: 'refused' });
  console.log(`Area request for "${address}" refused by ${who}; the node was NOT created. Reason sent to "${requester}": ${reason}`);
}
