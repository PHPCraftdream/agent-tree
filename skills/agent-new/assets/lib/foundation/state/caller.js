// Who is calling the engine: the tree owner (user or harness), or one agent.
// resolveCaller() is the only place that decides it; the dispatcher refuses owner-only
// commands to an agent through refuseAgentOwnerCommand(). Both are a guard rail against
// accidents, NOT a security boundary: an agent with Bash can still edit files, a
// shell started outside its cell is the owner, and clearing the variable is enough.
// Agents may run every other command for now; confining them to their own subtree is a
// later task.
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

// The caller of this process: { agent: <address> | null, via: 'env' | 'cwd' | 'owner' }.
// 1. AGENT_TREE_CALLER is set (even to ""): that agent. A value that is not a valid
//    address of an existing node dies with exit 1 — a forged or stale value must never
//    fall back to the owner.
// 2. Otherwise a working directory inside <agents-root>/<address>/ of an existing cell.
// 3. Otherwise the owner.
export function resolveCaller({ env = process.env, cwd = process.cwd(), agentsRoot = AGENTS_ROOT } = {}) {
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
// stays open because it is how an agent asks for a change. `new` is owner-only as a whole
// (any agent-created node bypasses the senior's approval), so its limit flags need no entry.
export function ownerOnlyName(commandName, subName, parsedArgs) {
  if (commandName === 'new') return 'new';
  if (commandName === 'config' && subName === 'set') return 'config set';
  if (commandName === 'limits' && subName === 'approve') return 'limits approve';
  if (commandName === 'migrate' && parsedArgs.check === undefined) return 'migrate';
  if (commandName === 'locks' && (subName === 'release' || subName === 'clear-git-orphan')) return `locks ${subName}`;
  if (commandName === 'cost' && subName === 'acknowledge') return 'cost acknowledge';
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
    die(`Refused: an agent cannot create a node. "${caller.agent}" is an agent (identified by ${how}); creating a node from an agent will be done through delegation, not directly. `
      + 'Ask the tree owner, or use request-limit for a limit change.', 1);
  }
  die(`Refused: "${name}" is owner-only, and "${caller.agent}" is an agent (identified by ${how}). `
    + 'Ask the tree owner; to ask for a limit change, use request-limit.', 1);
}
