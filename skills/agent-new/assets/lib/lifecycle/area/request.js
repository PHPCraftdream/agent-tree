// `delegate area <address> --role "..."`: an agent asks for a NEW node directly below itself. Nothing
// is created here: the request is recorded in the caller's passport and journaled, and the senior
// decides (`area approve` / `area refuse`). Exit 5 = pending, like request-limit. With --json the
// pending request is one document on stdout (same shape as `delegate task --json`, see json-output.md).
// The backend is the requester's main session's unless --backend / --backend-opt name another.
import { format } from 'node:util';
import {
  args, die, dieBeforeWork, preWork, EngineDie, requireFlagValue, assertValidAddress, engineHint, EFFORT_DEFAULT,
} from '../../foundation/state.js';
import { parentAddress, updateMeta } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../../views/json.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { appendEvent } from '../../events/capture.js';
import { treePath } from '../../work/prompts/chain.js';
import { preflightBirth } from '../birth/preflight.js';
import { assertForkSourceInReach, journalArea, noteDialog, seniorOf, seniorCaller } from './store.js';
import { cmdDelegateAreaHandoff } from './handoff.js';
import { mainSessionOf, backendFlags, requestModel, refuseAckInRequest } from './backend.js';

export function cmdDelegateArea({ caller } = {}) {
  if (args.handoff !== undefined) return cmdDelegateAreaHandoff({ caller });
  const agent = caller?.agent ?? null;
  if (!agent) {
    die('delegate area is for an agent asking for a node below itself. The tree owner decides directly: new <address> --role "..." creates the node.', 1);
  }
  const json = jsonRequested(args);
  // With --json, stderr is kept (copied) and also collected into the document's `warnings`.
  const warnings = [];
  const realError = console.error;
  if (json) {
    console.error = (...parts) => {
      warnings.push(format(...parts).replace(/^\n+|\n+$/g, ''));
      realError(...parts);
    };
  }
  let request;
  let chain;
  try {
    ({ request, chain } = recordRequest(caller, agent));
  } finally {
    console.error = realError;
  }

  const who = seniorOf(agent);
  const { address } = request;
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success', reason_code: 'area_request_pending', exit_code: 5, work_started: false,
    partial: false, paid_stage: 'not_started', ids: { address },
    safe_next_action: 'wait_for_senior_decision_no_retry',
  } });
  if (json) {
    emitJson({
      address, session: null, answer: null, cost_usd: 0, exit: 5, asks: [], partial: false,
      warnings, cost_footer: null, error: null, delegated_by: agent, chain, pending_request: request,
    });
  } else {
    console.log(`Request recorded, area NOT created. ${who} decides: approve with ${engineHint(`area approve ${address}`, caller)}, `
      + `or refuse with ${engineHint(`area refuse ${address} --reason "..."`, caller)}.`);
  }
  throw new EngineDie('', 5);
}

// Checks, records and journals the request. Refusals throw before anything is written.
function recordRequest(caller, agent) {
  const address = args._[1];
  if (!address) die('Usage: delegate area <address> --role "..." [--model M] [--effort E] [--from <address>] [--backend <name>] [--backend-opt key=value] [--reason "..."]', 1);
  assertValidAddress(address);
  if (parentAddress(address) !== agent) {
    dieBeforeWork('outside_reach', `Refused: "${address}" is not directly below you. "${agent}" may ask only for a direct child ("${agent}/<name>"); a deeper node is asked for by the node it will sit under.`, 1);
  }
  const role = requireFlagValue('role', '--role requires the responsibility: --role "<text>"');
  if (!role) die('delegate area needs --role "<responsibility>": what the new node is for.', 1);
  const base = mainSessionOf(agent);
  const { backendName, backendOpts, ackGiven } = backendFlags(base);
  refuseAckInRequest(ackGiven);
  const model = requestModel({ backendName, base });
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || EFFORT_DEFAULT;
  const source = requireFlagValue('from', '--from requires an address: --from <address>') || null;
  const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"') || '(no reason given)';
  preWork('outside_reach', () => assertForkSourceInReach(caller, source));
  // The refusals `new` gives for this backend, before anything is recorded. The owner's
  // acknowledgement is decided at approval, so it is the one check deferred here.
  preflightBirth({ address, backendName, backendOpts, forkFrom: source, deferEnforcement: true });

  const request = {
    kind: 'area', address, role, model, effort, source, reason, time: new Date().toISOString(), requester: agent,
    backend: backendName, backend_opts: backendOpts,
  };
  let duplicate = false;
  updateMeta(agent, (m) => {
    m.pending_requests = m.pending_requests || [];
    if (m.pending_requests.some((r) => r && r.kind === 'area' && r.address === address)) duplicate = true;
    else m.pending_requests.push(request);
  });
  if (duplicate) die(`"${address}" already has a pending area request from "${agent}" — wait for the senior's decision.`, 1);

  const senior = parentAddress(agent);
  // The chain the message takes: requester to senior; a top-level requester keeps its own cell only.
  const chainOfRequest = senior ? treePath(agent, senior) : [agent];
  const text = [
    `Area request from "${agent}": a new node "${address}" directly below it.`,
    `- role: ${role}`,
    `- backend: ${backendName}`,
    `- model: ${model}`,
    `- effort: ${effort}`,
    `- charter from (source): ${source ?? '(none)'}`,
    `- reason: ${reason}`,
    `Decide with: ${engineHint(`area approve ${address}`, seniorCaller(senior))}, or ${engineHint(`area refuse ${address} --reason "..."`, seniorCaller(senior))}.`,
  ].join('\n');
  journalArea({
    kind: 'area_request', from: agent, to: senior ?? 'user', chain: chainOfRequest,
    text, slugText: `area ${address}: ${role}`, caller,
  });
  noteDialog(agent, `area request: ${address} (${role}) — ${reason}`);
  // Safe-event capture (#41): pending request identity only — no role/reason
  // text, no backend options. Best-effort.
  appendEvent('area_request', { requester: agent, address, status: 'pending' });
  return { request, chain: chainOfRequest };
}
