// Tree policy: what the tree owner allows agents to do. Pure data and validation
// (no engine state), so args, the backend registry and the meta layer can all
// import it without a cycle. Set tree-wide with `config set --policy key=value`,
// per node at birth with `new <address> --policy key=value`.
import { die } from './errors.js';

export const POLICY_KEYS = ['agent_engine', 'agent_push', 'initiative'];
export const POLICY_DEFAULTS = Object.freeze({ agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' });
export const POLICY_VALUES = Object.freeze({
  agent_engine: ['deny', 'allow'],
  agent_push: ['deny', 'allow'],
  initiative: ['reactive', 'free'],
});
// Advisory keys are words, not rules: the engine writes them into the system prompt
// and no tool applies them. They never need policy-unenforced=ack and never belong in
// a backend's policyEnforced. Listing one in policyKeys still means the backend can
// realize the relaxed value (the prompt is engine-built, so every backend can).
export const POLICY_ADVISORY = Object.freeze(['initiative']);
// The keys a backend can enforce as rules: every policy key that is not advisory.
export const POLICY_RULE_KEYS = Object.freeze(POLICY_KEYS.filter((key) => !POLICY_ADVISORY.includes(key)));
// First tree format whose config and passports may carry a policy. An older
// engine ignores unknown fields, so it would silently run the defaults.
export const POLICY_FORMAT = 2;
// Environment the engine hands an agent when agent_engine=allow (backend-call/agent-env.js).
// A backend that passes it declares all four names in `envKeys`; without that, the
// relaxed key is refused at admission, before anything is billed.
export const AGENT_ENV_KEYS = Object.freeze(['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER']);

// Error text for one key=value entry, or null when it is valid.
export function policyEntryError(key, value) {
  if (!POLICY_KEYS.includes(key)) return `Unknown policy key "${key}". Allowed: ${POLICY_KEYS.join(', ')}.`;
  if (!POLICY_VALUES[key].includes(value)) return `Invalid value for policy ${key}: "${value}". Allowed: ${POLICY_VALUES[key].join(', ')}.`;
  return null;
}

// A stored policy object (config or passport): a plain object of known keys with allowed values.
export function assertPolicyObject(obj, where) {
  if (obj === undefined) return {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) die(`policy in ${where} must be an object, found ${JSON.stringify(obj)}.`, 1);
  for (const [key, value] of Object.entries(obj)) {
    const error = policyEntryError(key, value);
    if (error) die(`Invalid policy in ${where}: ${error}`, 1);
  }
  return obj;
}

// Repeatable --policy key=value. parseArgs keeps only the last value of a
// repeated flag, so read the raw argv here (same reason as --backend-opt).
export function parsePolicyArgv(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--policy') continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) die('--policy requires a value: --policy key=value', 1);
    const eq = next.indexOf('=');
    if (eq === -1) die(`Invalid --policy value "${next}": expected key=value.`, 1);
    const key = next.slice(0, eq);
    const value = next.slice(eq + 1);
    const error = policyEntryError(key, value);
    if (error) die(error, 1);
    out[key] = value;
    i++;
  }
  return out;
}
