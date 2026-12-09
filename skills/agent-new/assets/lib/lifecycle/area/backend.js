// The backend an area request asks for, and the rules around it. Shared by `delegate area` (the request)
// and `area approve` (the decision). This module decides WHICH backend, options and model; checking that
// the chosen backend may be born (its options, its policy keys, the owner's acknowledgement) is
// preflightBirth's job, the same function `new` runs.
import { MODEL_DEFAULT, POLICY_KEYS, die, parseBackendOpts, requireFlagValue, resolveBackendModule } from '../../foundation/state.js';
import { readMeta } from '../../coordination/meta.js';

export const DEFAULT_BACKEND = 'claude';
export const ACK_OPT = 'policy-unenforced';

// The requester's main session: its backend and options, never the owner's acknowledgement.
export function mainSessionOf(requester) {
  const meta = readMeta(requester) || {};
  const main = (meta.sessions || {}).main || {};
  const { [ACK_OPT]: _ack, ...backendOpts } = main.backendOpts || {};
  return { backendName: main.backend || DEFAULT_BACKEND, backendOpts, model: meta.model ?? null };
}

// `--backend`, `--backend-opt` of this command. Without a flag the backend is `base`'s. Explicit
// options replace the base's; inherited options apply only to the same backend (another backend's
// options mean nothing to it).
export function backendFlags(base) {
  const backendName = requireFlagValue('backend', '--backend requires a name: --backend <name>') || base.backendName;
  const explicit = parseBackendOpts(process.argv.slice(3));
  const backendOpts = Object.keys(explicit).length
    ? explicit
    : (backendName === base.backendName ? base.backendOpts : {});
  return { backendName, backendOpts, ackGiven: Object.prototype.hasOwnProperty.call(explicit, ACK_OPT) };
}

// The model of a request. A Claude id defaults to MODEL_DEFAULT; another backend's model names must be
// given, unless the requester runs that same backend (then its own model is the default).
export function requestModel({ backendName, base }) {
  const flagModel = requireFlagValue('model', '--model requires a name: --model <model>');
  if (flagModel) return flagModel;
  if (backendName === DEFAULT_BACKEND) return MODEL_DEFAULT;
  if (backendName === base.backendName && base.model) return base.model;
  return die(`Refused: backend "${backendName}" needs its own model name: --model <model> (a ${DEFAULT_BACKEND} model id is not a ${backendName} model).`, 1);
}

// The model of an approval: the request's, unless the backend changed (then --model is needed).
export function approvalModel({ backendName, pending }) {
  const flagModel = requireFlagValue('model', '--model requires a name: --model <model>');
  if (flagModel) return flagModel;
  const requested = pending.backend ?? DEFAULT_BACKEND;
  if (backendName === requested) return pending.model;
  if (backendName === DEFAULT_BACKEND) return MODEL_DEFAULT;
  return die(`Refused: the approval changes the backend to "${backendName}", so it needs its own model: --model <model> (the request's model is for "${requested}").`, 1);
}

// A request never carries the acknowledgement: it is the owner's decision, made at approval.
export function refuseAckInRequest(ackGiven) {
  if (ackGiven) {
    die(`Refused: --backend-opt ${ACK_OPT}=ack is the tree owner's decision, given to "area approve", not to a request. Nothing was recorded.`, 1);
  }
}

// An agent decider may not accept an unenforced restrictive policy; the message names the keys.
export function refuseAgentAck(caller, backendName) {
  if (!caller?.agent) return;
  const enforced = resolveBackendModule(backendName).policyEnforced ?? [];
  const keys = POLICY_KEYS.filter((key) => !enforced.includes(key));
  const what = keys.length
    ? `the restrictive keys ${keys.join(', ')} that ${backendName} cannot enforce`
    : `${backendName} enforces every restrictive key`;
  die(`Refused: "${caller.agent}" is an agent, and --backend-opt ${ACK_OPT}=ack is the tree owner's decision (it accepts ${what}). `
    + 'Ask the owner to approve, or refuse the request.', 1);
}
