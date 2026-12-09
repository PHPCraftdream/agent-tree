// `delegate area <address> --role "..."`: an agent asks for a NEW node directly below itself. Nothing
// is created here: the request is recorded in the caller's passport and journaled, and the senior
// decides (`area approve` / `area refuse`). Exit 5 = pending, like request-limit. With --json the
// pending request is one document on stdout (same shape as `delegate task --json`, see json-output.md).
import { format } from 'node:util';
import {
  args, die, EngineDie, requireFlagValue, assertValidAddress, MODEL_DEFAULT, EFFORT_DEFAULT,
} from '../../foundation/state.js';
import { parentAddress, updateMeta } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../../views/json.js';
import { treePath } from '../../work/prompts/chain.js';
import { preflightBirth } from '../birth/preflight.js';
import { assertForkSourceInReach, journalArea, noteDialog, seniorOf } from './store.js';

export function cmdDelegateArea({ caller } = {}) {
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
  if (json) {
    emitJson({
      address, session: null, answer: null, cost_usd: 0, exit: 5, asks: [], partial: false,
      warnings, cost_footer: null, error: null, delegated_by: agent, chain, pending_request: request,
    });
  } else {
    console.log(`Request recorded, area NOT created. ${who} decides: approve with node "$AGENT_TREE_ENGINE" area approve ${address} --cwd "$AGENT_TREE_PROJECT", or refuse with node "$AGENT_TREE_ENGINE" area refuse ${address} --reason "..." --cwd "$AGENT_TREE_PROJECT".`);
  }
  throw new EngineDie('', 5);
}

// Checks, records and journals the request. Refusals throw before anything is written.
function recordRequest(caller, agent) {
  const address = args._[1];
  if (!address) die('Usage: delegate area <address> --role "..." [--model M] [--effort E] [--from <address>] [--reason "..."]', 1);
  assertValidAddress(address);
  if (parentAddress(address) !== agent) {
    die(`Refused: "${address}" is not directly below you. "${agent}" may ask only for a direct child ("${agent}/<name>"); a deeper node is asked for by the node it will sit under.`, 1);
  }
  const role = requireFlagValue('role', '--role requires the responsibility: --role "<text>"');
  if (!role) die('delegate area needs --role "<responsibility>": what the new node is for.', 1);
  const model = requireFlagValue('model', '--model requires a name: --model <model>') || MODEL_DEFAULT;
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || EFFORT_DEFAULT;
  const source = requireFlagValue('from', '--from requires an address: --from <address>') || null;
  const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"') || '(no reason given)';
  assertForkSourceInReach(caller, source);
  // The same refusals `new` gives, before anything is recorded. The birth re-checks them at approval.
  preflightBirth({ address, backendName: 'claude', backendOpts: {}, forkFrom: source });

  const request = { kind: 'area', address, role, model, effort, source, reason, time: new Date().toISOString(), requester: agent };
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
    `- model: ${model}`,
    `- effort: ${effort}`,
    `- charter from (source): ${source ?? '(none)'}`,
    `- reason: ${reason}`,
    `Decide with: node "$AGENT_TREE_ENGINE" area approve ${address} --cwd "$AGENT_TREE_PROJECT", or node "$AGENT_TREE_ENGINE" area refuse ${address} --reason "..." --cwd "$AGENT_TREE_PROJECT".`,
  ].join('\n');
  journalArea({
    kind: 'area_request', from: agent, to: senior ?? 'user', chain: chainOfRequest,
    text, slugText: `area ${address}: ${role}`, caller,
  });
  noteDialog(agent, `area request: ${address} (${role}) — ${reason}`);
  return { request, chain: chainOfRequest };
}
