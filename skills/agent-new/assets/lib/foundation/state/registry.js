// Backend discovery and contract validation.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as claudeBackend from '../../../backends/claude.js';
import { die } from './errors.js';
import { POLICY_KEYS, POLICY_DEFAULTS, POLICY_ADVISORY, POLICY_RULE_KEYS, AGENT_ENV_KEYS } from './policy.js';

const BACKENDS_DIR = join(fileURLToPath(new URL('../../..', import.meta.url)), 'backends');
const BACKENDS = { claude: claudeBackend };
// 'none': the backend gives no write containment and no tool-name gating of its own (rush).
const PERMISSION_MODELS = ['path-scoped', 'sandbox', 'tool-scoped', 'none'];
const BACKEND_ERRORS = {};

export const backendRegistry = BACKENDS;
export const registryDeps = { existsSync, readdirSync, importModule: (url) => import(url), pathToFileURL };

function recordContractError(name, file, mod) {
  if (typeof mod.call !== 'function') return `backends/${file} exports no call() function — see backends/README.md for the contract.`;
  if (typeof mod.name !== 'string' || !mod.name) return `backends/${file} exports no (or empty) 'name' string — see backends/README.md for the contract.`;
  if (mod.name !== name) return `backends/${file} exports name '${mod.name}', but is selected as '${name}' (its filename) — rename the file or the export to match.`;
  if (typeof mod.permissionModel !== 'string' || !mod.permissionModel) return `backends/${file} exports no (or empty) 'permissionModel' string — see backends/README.md for the contract.`;
  if (!PERMISSION_MODELS.includes(mod.permissionModel)) return `backends/${file} exports permissionModel '${mod.permissionModel}', not one of ${PERMISSION_MODELS.join(', ')} — see backends/README.md for the contract.`;
  if (mod.policyKeys !== undefined && !(Array.isArray(mod.policyKeys) && mod.policyKeys.every((key) => POLICY_KEYS.includes(key)))) return `backends/${file} exports policyKeys that is not an array of ${POLICY_KEYS.join(', ')} — see backends/README.md for the contract.`;
  if (mod.envKeys !== undefined && !(Array.isArray(mod.envKeys) && mod.envKeys.every((key) => AGENT_ENV_KEYS.includes(key)))) return `backends/${file} exports envKeys that is not an array of ${AGENT_ENV_KEYS.join(', ')} — see backends/README.md for the contract.`;
  if (mod.policyEnforced !== undefined && !(Array.isArray(mod.policyEnforced) && mod.policyEnforced.every((key) => POLICY_KEYS.includes(key)))) return `backends/${file} exports policyEnforced that is not an array of ${POLICY_KEYS.join(', ')} — see backends/README.md for the contract.`;
  const advisory = Array.isArray(mod.policyEnforced) ? mod.policyEnforced.filter((key) => POLICY_ADVISORY.includes(key)) : [];
  if (advisory.length) return `backends/${file} lists advisory policy key ${advisory.join(', ')} in policyEnforced: an advisory key is a prompt sentence no tool applies, so it is a contract error there — list it in policyKeys only (backends/README.md).`;
  return null;
}

export async function discoverBackends(command, sub, deps = registryDeps) {
  // `area approve` births a node (birthNode), so it loads the backends a `new` can name.
  const wakes = ['new', 'send', 'up', 'relay', 'delegate', 'compact'].includes(command)
    || (command === 'session' && sub === 'new') || (command === 'area' && sub === 'approve');
  const profileConfigure = command === 'profile' && sub === 'configure';
  if ((!wakes && !profileConfigure) || !deps.existsSync(BACKENDS_DIR)) return;
  for (const file of deps.readdirSync(BACKENDS_DIR)) {
    if (!file.endsWith('.js') || file === 'claude.js') continue;
    const name = file.slice(0, -3);
    try {
      const mod = await deps.importModule(deps.pathToFileURL(join(BACKENDS_DIR, file)).href);
      const error = recordContractError(name, file, mod);
      if (error) { BACKEND_ERRORS[name] = error; continue; }
      BACKENDS[name] = mod;
    } catch (e) {
      BACKEND_ERRORS[name] = `backends/${file} failed to load: ${e.message}`;
    }
  }
}

export function resolveBackendModule(name) {
  const backend = BACKENDS[name];
  if (!backend && BACKEND_ERRORS[name]) die(BACKEND_ERRORS[name], 1);
  if (!backend) die(`Unknown backend "${name}". Available: ${Object.keys(BACKENDS).join(', ')}`, 1);
  return backend;
}

export function backendTimeoutMs(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.timeoutMs !== 'function') return null;
  try {
    const ms = backend.timeoutMs(backendOpts || {});
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch { return null; }
}

// A non-default policy key the backend does not list in policyKeys is refused
// here, before any billed work: a backend must never ignore a relaxed setting.
// agent_engine=allow also needs the AGENT_TREE_* environment (envKeys): without
// it the agent would be told to call $AGENT_TREE_ENGINE and could not.
export function assertPolicyHonored(backendName, policy) {
  const backend = resolveBackendModule(backendName);
  const honored = Array.isArray(backend.policyKeys) ? backend.policyKeys : [];
  const refused = POLICY_KEYS.filter((key) => policy[key] !== POLICY_DEFAULTS[key] && !honored.includes(key));
  if (refused.length) {
    die(`Backend "${backendName}" does not honor tree policy ${refused.map((key) => `${key}=${policy[key]}`).join(', ')} — refusing the call before anything is billed. `
      + 'Reset those keys to their defaults, or use a backend that lists them in policyKeys (backends/README.md).', 1);
  }
  if (policy.agent_engine === 'allow') {
    const passed = Array.isArray(backend.envKeys) ? backend.envKeys : [];
    const missing = AGENT_ENV_KEYS.filter((key) => !passed.includes(key));
    if (missing.length) {
      die(`Backend "${backendName}" does not pass the environment an agent needs for agent_engine=allow (${missing.join(', ')}) — refusing the call before anything is billed. `
        + 'Use a backend that lists them in envKeys (backends/README.md).', 1);
    }
  }
}

// Engine-level option: the operator accepts a restrictive policy the backend cannot enforce.
// It is stored with the session like any option, but never reaches the backend.
export const POLICY_ACK_OPT = 'policy-unenforced';

export function backendOptsForBackend(backendOpts = {}) {
  const { [POLICY_ACK_OPT]: _ack, ...rest } = backendOpts || {};
  return rest;
}

// A restrictive RULE key (its default value; advisory keys excluded) the backend cannot ENFORCE
// (policyEnforced) is refused at birth and session new: the restriction would exist only as prompt
// text. The operator accepts that with --backend-opt policy-unenforced=ack, stored with the session.
export function assertRestrictionsEnforced(backendName, policy, backendOpts = {}) {
  const backend = resolveBackendModule(backendName);
  const enforced = Array.isArray(backend.policyEnforced) ? backend.policyEnforced : [];
  const unenforced = POLICY_RULE_KEYS.filter((key) => policy[key] === POLICY_DEFAULTS[key] && !enforced.includes(key));
  if (!unenforced.length || (backendOpts || {})[POLICY_ACK_OPT] === 'ack') return;
  die(`Backend "${backendName}" cannot enforce the restrictive tree policy ${unenforced.map((key) => `${key}=${policy[key]}`).join(', ')}: `
    + 'the restriction would exist only as prompt text, not as a rule the tool enforces. '
    + `To accept that for this session, pass --backend-opt ${POLICY_ACK_OPT}=ack; or use a backend that enforces these keys (backends/README.md). Nothing was created or billed.`, 1);
}

export function validateBackendOpts(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  const ack = (backendOpts || {})[POLICY_ACK_OPT];
  if (ack !== undefined && ack !== 'ack') die(`--backend-opt ${POLICY_ACK_OPT} takes only the value "ack", got "${ack}".`, 1);
  if (typeof backend.validateOpts !== 'function') return;
  try { backend.validateOpts(backendOptsForBackend(backendOpts)); }
  catch (e) { die(`Backend "${backendName}" rejected --backend-opt: ${e.message}`, 1); }
}
