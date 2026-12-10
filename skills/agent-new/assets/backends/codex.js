// backends/codex.js — the Codex CLI harness (`codex exec`) as a backend. The contract it
// implements is in backends/README.md; the mapping, probes and limits are in
// dev/docs/knowledge/backend.md (codex section). Implementation: ./codex/ (opts, args,
// envelope, call); the supervised worker and argv quoting are shared in ./shared/.
//
// permissionModel 'sandbox': codex's own workspace-write sandbox, a directory-level boundary
// (cwd is the writable workspace; network off by default). The adapter adds no path rules, so
// it cannot keep the agent out of _meta or sibling cells the way the Claude path rules do.
// Not observed live on this machine: every shell and file-change tool call in workspace-write
// did not complete (knowledge page), so the sandbox boundary is read from help, not measured.
//
// policyKeys: agent_push (relaxed = network_access on) and initiative (relaxed = the engine's
// prompt text). agent_engine is NOT listed: no writable root reaches .agents/_meta and no
// AGENT_TREE_* environment is passed, so agent_engine=allow is refused at admission.
// policyEnforced: none. No restrictive value was observed to hold live, so agent_engine and
// agent_push need --backend-opt policy-unenforced=ack at birth and session new (initiative is
// advisory: no ack).
export { validateOpts, timeoutMs } from './codex/opts.js';
export { call } from './codex/call.js';
export const name = 'codex';
export const permissionModel = 'sandbox';
export const policyKeys = ['agent_push', 'initiative'];
export const policyEnforced = [];
