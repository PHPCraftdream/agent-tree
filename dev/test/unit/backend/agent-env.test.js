// The AGENT_TREE_* environment an agent gets under agent_engine=allow: built by
// callBackend, passed by the Claude adapter, declared in envKeys, admitted only when
// the backend declares it, and described in the system prompt. Never spawns claude.
// Under the default policy nothing changes: no env key, same argv, same prompt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import * as claude from '../../../../skills/agent-new/assets/backends/claude.js';
import { callBackend, callBackendDeps } from '../../../../skills/agent-new/assets/lib/foundation/backend-call/invoke.js';
import { agentEnv } from '../../../../skills/agent-new/assets/lib/foundation/backend-call/agent-env.js';
import { systemPrompt, ENGINE_CALL_PARAGRAPH } from '../../../../skills/agent-new/assets/lib/foundation/backend-call/prompt.js';
import {
  AGENT_ENV_KEYS, backendRegistry, assertPolicyHonored, projectDir, EngineDie,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const DEFAULT = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const ALLOW = { ...DEFAULT, agent_engine: 'allow' };
const meta = { address: 'a/b', role: 'r', model: 'test-model', effort: 'low', children: [], contacts: [] };
const OK = { isError: false, result: 'ok', sessionId: 's', costUsd: 0 };
const ENV = agentEnv('a/b');

// The opts callBackend hands the backend for one call under `policy`.
function optsFor(policy) {
  const seen = [];
  const original = { ...callBackendDeps };
  callBackendDeps.resolveBackendModule = () => ({ call: (opts) => { seen.push(opts); return OK; } });
  callBackendDeps.mkdirSync = () => {};
  try { callBackend(meta, 'hello', { policy }); } finally { Object.assign(callBackendDeps, original); }
  return seen[0];
}

// The command and worker options the Claude adapter produces for one call.
function spawnFor(env) {
  let seen = null;
  const input = { cwd: 'cell', addDir: 'project', agentsRootAbs: 'project/.agents', model: 'm', effort: 'low', systemPrompt: 'p', message: 'hi', env };
  claude.call(input, {
    runViaWorker: (cmd, opts) => { seen = { cmd, opts }; return { status: 0, signal: null, stdout: JSON.stringify({ result: 'ok', session_id: 's', total_cost_usd: 0 }), stderr: '' }; },
    findClaudeExecutable: () => 'CLAUDE-EXE',
    platform: 'linux',
  });
  return seen;
}

test('agentEnv names the running engine entry, the project, and the node (twice)', () => {
  assert.deepEqual(Object.keys(ENV).sort(), [...AGENT_ENV_KEYS].sort());
  assert.equal(ENV.AGENT_TREE_PROJECT, projectDir);
  assert.equal(ENV.AGENT_TREE_ADDRESS, 'a/b');
  assert.equal(ENV.AGENT_TREE_CALLER, 'a/b');
  assert.ok(ENV.AGENT_TREE_ENGINE.endsWith('agent-tree.js'));
  assert.ok(existsSync(ENV.AGENT_TREE_ENGINE), 'the engine entry the agent is told to run exists');
});

test('callBackend passes env only under agent_engine=allow; the default call carries no env key', () => {
  assert.deepEqual(optsFor(ALLOW).env, ENV);
  assert.equal('env' in optsFor(DEFAULT), false);
  assert.equal('env' in optsFor(undefined), false);
});

test('the adapter merges env over process.env and leaves the argv exactly as without it', () => {
  const plain = spawnFor(undefined);
  const withEnv = spawnFor(ENV);
  assert.equal(withEnv.cmd, plain.cmd);
  assert.equal('env' in plain.opts, false, 'default spawn keeps inheriting the environment');
  assert.equal(withEnv.opts.env.AGENT_TREE_ENGINE, ENV.AGENT_TREE_ENGINE);
  assert.equal(withEnv.opts.env.AGENT_TREE_ADDRESS, 'a/b');
  for (const key of Object.keys(process.env)) assert.equal(withEnv.opts.env[key], process.env[key], key);
});

test('the Claude adapter declares all four names it passes', () => {
  assert.deepEqual([...claude.envKeys].sort(), [...AGENT_ENV_KEYS].sort());
});

test('agent_engine=allow is refused before billing for a backend that cannot pass the environment', () => {
  backendRegistry.bare = { name: 'bare', permissionModel: 'sandbox', policyKeys: ['agent_engine', 'agent_push', 'initiative'], call() {} };
  try {
    assert.throws(
      () => assertPolicyHonored('bare', ALLOW),
      (error) => error instanceof EngineDie && error.code === 1 && error.message.includes('AGENT_TREE_ENGINE'),
    );
    assert.doesNotThrow(() => assertPolicyHonored('bare', DEFAULT));
    assert.doesNotThrow(() => assertPolicyHonored('claude', ALLOW));
  } finally {
    delete backendRegistry.bare;
  }
});

test('the system prompt gains the engine paragraph only under agent_engine=allow, and nothing else changes', () => {
  const defaultPrompt = systemPrompt(meta, DEFAULT);
  const allowPrompt = systemPrompt(meta, ALLOW);
  assert.doesNotMatch(defaultPrompt, /AGENT_TREE_/);
  assert.match(allowPrompt, /node "\$AGENT_TREE_ENGINE" <command> --cwd "\$AGENT_TREE_PROJECT"/);
  assert.match(allowPrompt, /The engine refuses these to an agent: new \(ask with delegate area instead\), config set, limits approve/);
  assert.match(allowPrompt, /a detached run you started can be stopped with runs cancel <run-id>, which only its starter may do: exit 0 means stopped, 9 means not confirmed/);
  assert.doesNotMatch(defaultPrompt, /runs cancel/);
  // The paragraph comes from the prompt module itself, normalized the way systemPrompt normalizes.
  const paragraph = ENGINE_CALL_PARAGRAPH.replace(/\s+/g, ' ').trim();
  assert.ok(allowPrompt.includes(paragraph), 'the allow prompt carries the engine paragraph verbatim');
  assert.equal(allowPrompt.replace(`${paragraph} `, ''), defaultPrompt);
  assert.equal(systemPrompt(meta), defaultPrompt, 'an omitted policy is the default prompt');
});
