// backends/rush.js — the rush harness (rush run --json) as a backend. The contract it
// implements is in backends/README.md; the mapping, probes and limits are in
// dev/docs/knowledge/backend.md (rush section). Implementation: ./rush/ (opts, args,
// envelope, call); the supervised worker and argv quoting are shared in ./shared/.
//
// permissionModel 'none': the adapter enforces NO restriction at all. Probes (rush
// 0.3.0-alpha.1) showed the write, edit, view and bash tools reach paths above the cell
// (../ and absolute). --cwd and --data-dir pin where rush keeps its state, not what the
// agent may touch. Tool-name gating exists only in rush.json or custom roles
// (`rush roles set --tools`), neither set by this adapter. Rush's own help: non-interactive
// runs auto-approve every permission request.
//
// policyKeys: all three. Relaxing a key means "do not deny", which rush satisfies:
// agent_engine=allow and agent_push=allow pass through (the agent's shell gets the
// AGENT_TREE_* variables, live-verified). policyEnforced: none. The restrictive values
// (deny, deny) are prompt text only, so birth and session new need --backend-opt
// policy-unenforced=ack for them. initiative is advisory and needs no ack.
//
// envKeys: all four AGENT_TREE_* names, merged over the environment of the rush process.
// Live-verified: with AGENT_TREE_PROBE=zebra-42 set for `rush run`, the agent's bash tool
// printed zebra-42. The adapter does not scope the agent's shell tool: the engine's reach
// rules and owner-only list are the only restrictions on what the agent runs there.

export { validateOpts, timeoutMs } from './rush/opts.js';
export { call } from './rush/call.js';
export const name = 'rush';
export const permissionModel = 'none';
export const policyKeys = ['agent_engine', 'agent_push', 'initiative'];
export const policyEnforced = [];
export const envKeys = ['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER'];
