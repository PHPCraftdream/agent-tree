// Who is calling the engine: the tree owner (user or harness), or one agent.
// resolveCaller() is the only place that decides it; the dispatcher refuses owner-only
// commands to an agent through refuseAgentOwnerCommand(), and node reach through
// refuseOutOfReach(). Both are a guard rail against accidents, NOT a security boundary:
// an agent with Bash can still edit files, a shell started outside its cell is the
// owner, and clearing the variable is enough. Reach is the table in reachOf(); commands
// outside it (config get, migrate --check, ...) are open to an agent.
import { existsSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { die } from './errors.js';
import { AGENTS_ROOT, unsafeSegmentReason } from './paths.js';

export const CALLER_ENV = 'AGENT_TREE_CALLER';

// Why `address` is not a usable node address, or null. Never dies: the value comes
// from the environment or a path, so the refusal is worded here.
function addressProblem(address) {
  if (!address) return 'empty';
  for (const seg of address.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\')) return `bad segment "${seg}"`;
    if (seg === '_meta') return 'the _meta service directory is not a node';
    const reason = unsafeSegmentReason(seg);
    if (reason) return reason;
  }
  return null;
}

function passportOf(agentsRoot, address) {
  return join(agentsRoot, '_meta', ...address.split('/'), 'passport.json');
}

// The deepest cell (a node with a passport) that contains `cwd`, or null.
function addressFromCwd(cwd, agentsRoot) {
  const rel = relative(resolve(agentsRoot), resolve(cwd));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const segs = rel.split(sep);
  for (let n = segs.length; n > 0; n--) {
    const address = segs.slice(0, n).join('/');
    if (addressProblem(address) === null && existsSync(passportOf(agentsRoot, address))) return address;
  }
  return null;
}

// A process serving one agent (`mcp`) pins it: a later resolution never becomes another identity.
let pinned = null;
export function pinCaller(agent) { pinned = agent; }

// The caller of this process: { agent: <address> | null, via: 'env' | 'cwd' | 'owner' }.
// 1. AGENT_TREE_CALLER is set (even to ""): that agent. A value that is not a valid
//    address of an existing node dies with exit 1 — a forged or stale value must never
//    fall back to the owner.
// 2. Otherwise a working directory inside <agents-root>/<address>/ of an existing cell.
// 3. Otherwise the owner.
export function resolveCaller(options) {
  const caller = identify(options);
  if (pinned && caller.agent !== pinned) {
    die(`Refused: this server was started as agent "${pinned}" and now resolves to ${caller.agent ? `agent "${caller.agent}"` : 'the tree owner'} `
      + '(the node was moved or removed). Its rights never change while it runs: restart it with the current identity.', 1);
  }
  return caller;
}

function identify({ env = process.env, cwd = process.cwd(), agentsRoot = AGENTS_ROOT } = {}) {
  const value = env[CALLER_ENV];
  if (value !== undefined) {
    const problem = addressProblem(value) ?? (existsSync(passportOf(agentsRoot, value)) ? null : 'no such node');
    if (problem) die(`Refused: ${CALLER_ENV}="${value}" does not name an existing agent (${problem}). A stale or forged value is refused, never taken for the owner.`, 1);
    return { agent: value, via: 'env' };
  }
  const agent = addressFromCwd(cwd, agentsRoot);
  return agent ? { agent, via: 'cwd' } : { agent: null, via: 'owner' };
}

// The owner-only command this invocation is, or null. Read from the dispatcher's own
// parse: command, subcommand and parsed flags. `migrate --check` only reads; `request-limit`
// stays open (own node only, see reachOf) because it is how an agent asks for a change.
// `new` is owner-only as a whole (any agent-created node bypasses the senior's approval),
// so its limit flags need no entry.
export function ownerOnlyName(commandName, subName, parsedArgs) {
  if (commandName === 'new') return 'new';
  if (commandName === 'config' && subName === 'set') return 'config set';
  if (commandName === 'limits' && subName === 'approve') return 'limits approve';
  if (commandName === 'migrate' && parsedArgs.check === undefined) return 'migrate';
  if (commandName === 'index') return 'index';
  if (commandName === 'integrity' || commandName === 'doctor') return commandName;
  if (commandName === 'knowledge' && (subName === 'impact' || (Array.isArray(parsedArgs?._) && parsedArgs._[0] === 'impact'))) return 'knowledge impact';
  if (commandName === 'profile' && subName === 'configure') return 'profile configure';
  if (commandName === 'profile' && subName === 'update') return 'profile update';
  if (commandName === 'profile' && subName === 'export' && parsedArgs.apply === true) return 'profile export --apply';
  if (commandName === 'profile' && subName === 'restore' && parsedArgs.apply === true) return 'profile restore --apply';
  if (commandName === 'specialist' && subName === 'search') return null;
  if (commandName === 'locks' && (subName === 'release' || subName === 'clear-git-orphan')) return `locks ${subName}`;
  if (commandName === 'cost' && subName === 'acknowledge') return 'cost acknowledge';
  if (commandName === 'contacts' && (subName === 'add' || subName === 'remove')) return `contacts ${subName}`;
  if (commandName === 'session' && subName === 'new' && parsedArgs.memory !== undefined
    && parsedArgs.backend !== undefined) return 'session new --memory --backend';
  if (parsedArgs.policy !== undefined) return '--policy';
  return null;
}

// Exit 1 with a clear message when an agent asks for an owner-only command.
export function refuseAgentOwnerCommand(commandName, subName, parsedArgs, caller) {
  if (!caller || !caller.agent) return;
  const name = ownerOnlyName(commandName, subName, parsedArgs);
  if (!name) return;
  const how = caller.via === 'env' ? `${CALLER_ENV}` : 'its working directory';
  if (name === 'new') {
    die(`Refused: an agent cannot create a node. "${caller.agent}" is an agent (identified by ${how}); ask for a node directly below it with `
      + '"delegate area <address> --role ...", and its senior decides. Use request-limit for a limit change.', 1);
  }
  die(`Refused: "${name}" is owner-only, and "${caller.agent}" is an agent (identified by ${how}). `
    + 'Ask the tree owner; to ask for a limit change, use request-limit.', 1);
}

// `scope` and every address below it: "x/y" covers "x/y" and "x/y/..." but never "x/yz".
export function inSubtree(scope, address) {
  return address === scope || address.startsWith(`${scope}/`);
}

// The refusal an agent gets for a node outside its subtree when it only reads (`subtree`
// and the read commands). No-op for the owner and for a node inside the subtree.
export function refuseOutsideSubtree(caller, address) {
  if (!caller || !caller.agent || inSubtree(caller.agent, address)) return;
  const how = caller.via === 'env' ? CALLER_ENV : 'its working directory';
  die(`Refused: "${address}" is outside your subtree. "${caller.agent}" is an agent (identified by ${how}) and may read only `
    + `itself and its descendants ("${caller.agent}" and "${caller.agent}/...").`, 1);
}

// The node a command acts on, read from the dispatcher's parse, or null when the command
// names no node for reach. `mode`:
//   'strict' — strict descendants only (never the agent's own node);
//   'own'    — the agent's own node or a descendant;
//   'self'   — the agent's own node only (up, request-limit);
//   'read'   — own node or descendant, refused with the subtree message; with no address the
//              dispatcher hands the command the agent's subtree as its scope.
// `required`: an agent must name the node (a listing would show the whole tree).
export function reachOf(commandName, subName, parsedArgs) {
  const at = parsedArgs._;
  const read = (verb, address) => ({ verb, address: address ?? null, mode: 'read' });
  switch (commandName) {
    case 'send': case 'relay': case 'retire':
      return { verb: commandName, address: at[0] ?? null, mode: 'strict' };
    case 'compact':
      return { verb: commandName, address: at[0] ?? null, mode: 'own' };
    case 'up': case 'request-limit':
      return { verb: commandName, address: at[0] ?? null, mode: 'self' };
    case 'delegate':
      if (subName === 'area') return { verb: 'delegate area', address: at[1] ?? null, mode: 'strict' };
      return subName === 'task' ? { verb: 'delegate task', address: at[1] ?? null, mode: 'strict' } : null;
    // `area list` names the caller itself (its own view); approve and refuse name a node the caller must senior.
    // Handoff actions carry an operation ID rather than a node address. The handoff module
    // must resolve the actual caller and enforce sender/recipient or senior identity itself.
    case 'area':
      // handoff and return carry operation ids, not node addresses: both modules
      // resolve the actual caller and enforce sender/recipient identity themselves.
      if (subName === 'handoff' || subName === 'return') return null;
      if (subName === 'list') return { verb: 'area list', address: at[1] ?? null, mode: 'self' };
      return ['approve', 'refuse'].includes(subName)
        ? { verb: `area ${subName}`, address: at[1] ?? null, mode: 'strict', required: true } : null;
    case 'task':
      if (subName === 'update' || (subName === undefined && at[0] === 'update')) {
        return { verb: 'task update', address: at[1] ?? null, mode: 'own' };
      }
      // Listing only reads, so it covers the own node; acceptance of a task stays with a senior.
      if (subName === 'list') return { verb: 'task list', address: at[1] ?? null, mode: 'own', required: true };
      return ['open', 'done', 'resolve'].includes(subName)
        ? { verb: `task ${subName}`, address: at[1] ?? null, mode: 'strict' } : null;
    case 'recovery':
      return ['show', 'claim', 'release'].includes(subName)
        ? { verb: `recovery ${subName}`, address: at[1] ?? null, mode: 'own', required: true } : null;
    case 'session':
      return ['new', 'close', 'list'].includes(subName)
        ? { verb: `session ${subName}`, address: at[1] ?? null, mode: 'own', required: subName === 'list' } : null;
    // `runs wait|result|cancel <run-id>` names a run, not a node: its reach is checked against the
    // run's descriptor (wake/runs-wait.js readRunForCaller; wake/runs-cancel.js for cancel).
    case 'runs':
      if (['wait', 'result', 'cancel'].includes(subName)) return null;
      return read(commandName, at[0]);
    case 'specialist': return subName === 'search' ? read('specialist search', null) : null;
    // The `move` verbs are owner-only (preview read-only; apply/rollback mutate; each is
    // refused inside the command itself, before any tree read): null here so no reach
    // applies and the command's own gate produces the refusal.
    case 'move': return null;
    case 'tree': case 'status': case 'log':
      return read(commandName, at[0]);
    // `events` reads the safe-event journal for a subtree: same read rule.
    case 'events':
      return read(commandName, at[0]);
    case 'cost':
      if (subName === 'acknowledge') return null;
      return subName === 'unresolved' ? read('cost unresolved', at[1]) : read('cost', at[0]);
    case 'locks':
      return subName === 'list' ? read('locks list', at[1]) : null;
    case 'contacts':
      return subName === 'list' ? read('contacts list', at[1]) : null;
    default:
      return null;
  }
}

// The addresses each mode accepts, for the refusal of a missing one.
const ACCEPTED = {
  strict: (agent) => `a node below "${agent}" ("${agent}/...")`,
  own: (agent) => `"${agent}" or a node below it`,
  read: (agent) => `"${agent}" or a node below it`,
  self: (agent) => `"${agent}" only`,
};

// Exit 1 when an agent names a node outside its reach. The owner is never restricted.
// Runs before the node is read, so an out-of-reach address looks the same whether or not it exists.
export function refuseOutOfReach(caller, reach) {
  if (!caller || !caller.agent || !reach) return;
  const { verb, address, mode = 'strict', required } = reach;
  const agent = caller.agent;
  if (!address) {
    if (required) die(`Refused: "${verb}" for an agent needs a node it may reach: ${verb} <address>, where <address> is ${ACCEPTED[mode](agent)}.`, 1);
    return;
  }
  if (mode === 'read') { refuseOutsideSubtree(caller, address); return; }
  const how = caller.via === 'env' ? CALLER_ENV : 'its working directory';
  if (mode === 'self') {
    if (address === agent) return;
    die(`Refused: "${address}" is outside your reach. "${agent}" is an agent (identified by ${how}) and "${verb}" may name only itself ("${agent}"). Ask the tree owner.`, 1);
  }
  const inReach = mode === 'own' ? inSubtree(agent, address) : address !== agent && inSubtree(agent, address);
  if (inReach) return;
  if (address === agent && verb.startsWith('task ')) {
    die(`Refused: "${verb}" may not name your own node "${agent}" (identified by ${how}): a task is opened, resolved and closed by the owner or the parent who accepts it, not by its executor. `
      + 'Next: save a checkpoint ("checkpoint save --verification <text> --next-step <text>", plus --claim if you hold one), then report to whoever accepts the task: '
      + 'the brief name, the revision the save prints, what you verified, the CI result (passed, failed or absent), '
      + `and each changed knowledge document as <doc-id>@<revision> or why none changed. "task list ${agent}" shows the brief names.`, 1);
  }
  die(`Refused: "${address}" is outside your reach. "${agent}" is an agent (identified by ${how}) and "${verb}" may name only the nodes below it ("${agent}/...")`
    + `${mode === 'own' ? ` and "${agent}" itself` : ''}. Ask the tree owner, or go through your parent with up.`, 1);
}

// A delegation goes down the tree only: refuse a target that is the caller or one of its
// ancestors. Redundant with refuseOutOfReach's strict rule, kept as its own guard.
export function refuseOnOwnChain(caller, address) {
  if (!caller || !caller.agent || !address) return;
  const segs = caller.agent.split('/');
  for (let n = 1; n <= segs.length; n++) {
    if (segs.slice(0, n).join('/') === address) {
      die(`Refused: "${address}" is on your own chain upward ("${caller.agent}" and its parents). A delegation goes down the tree only.`, 1);
    }
  }
}
