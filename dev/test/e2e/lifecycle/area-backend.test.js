// Area requests and the backend they choose, through the spawned engine (stub backends, no paid call).
// The requester's main session is the default backend; --backend / --backend-opt name another; the owner's
// acknowledgement (policy-unenforced=ack) is never inherited and only the owner may pass it at approval.
// Lives under e2e/lifecycle with area-cli.test.js (the same setup, plus a rush stub).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Stub backends with the declared contract of the shipped ones; the call returns a fixed answer.
const STUB_CLAUDE = [
  "export const name = 'claude';",
  "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];",
  "export const policyKeys = ['agent_engine', 'agent_push', 'initiative'];",
  "export const envKeys = ['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER'];",
  'export function timeoutMs() { return 5000; }',
  'export function validateOpts() {}',
  'export function call({ resumeSessionId }) {',
  "  return { isError: false, result: 'stub born', sessionId: resumeSessionId || 'stub-claude', costUsd: 0, costAvailable: true };",
  '}',
].join('\n');
// rush declares no enforcement: a restrictive default needs the owner's ack (policyEnforced empty).
const STUB_RUSH = [
  "export const name = 'rush';",
  "export const permissionModel = 'none';",
  "export const policyKeys = ['agent_engine', 'agent_push', 'initiative'];",
  'export const policyEnforced = [];',
  "export const envKeys = ['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER'];",
  'export function timeoutMs() { return 5000; }',
  'export function validateOpts(opts) { for (const key of Object.keys(opts)) if (key !== "timeout") throw new Error(`unknown ${key}`); }',
  'export function call({ resumeSessionId }) {',
  "  return { isError: false, result: 'stub rush born', sessionId: resumeSessionId || 'stub-rush', costUsd: 0, costAvailable: true };",
  '}',
].join('\n');

function setup() {
  const root = sandbox('agent-tree-area-backend-');
  const engine = join(root, 'engine');
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'claude.js'), STUB_CLAUDE);
  writeFileSync(join(engine, 'backends', 'rush.js'), STUB_RUSH);
  mkdirSync(project, { recursive: true });
  const run = (args, { input = '', caller } = {}) => {
    const env = { ...process.env };
    delete env.AGENT_TREE_CALLER;
    if (caller !== undefined) env.AGENT_TREE_CALLER = caller;
    return spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
      '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8', env });
  };
  return { run, agents };
}

function must(out, status = 0) {
  assert.equal(out.status, status, out.stderr);
  return out;
}

function passportOf(agents, address) {
  const path = join(agents, '_meta', ...address.split('/'), 'passport.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

// `root` runs on rush with a model and the owner's acknowledgement; its children below are the cases.
function treeWithRushRoot(run) {
  must(run(['new', 'root', '--role', 'lead', '--backend', 'rush', '--model', 'rush-model',
    '--backend-opt', 'policy-unenforced=ack']));
  must(run(['new', 'root/lead', '--role', 'worker']));
}

test('a request defaults to the requester main session: its backend, its model, and not the owner ack', () => {
  const { run, agents } = setup();
  treeWithRushRoot(run);
  assert.equal(passportOf(agents, 'root').sessions.main.backendOpts['policy-unenforced'], 'ack');

  const asked = run(['delegate', 'area', 'root/kid', '--role', 'helper'], { caller: 'root' });
  must(asked, 5);
  const request = passportOf(agents, 'root').pending_requests[0];
  assert.equal(request.backend, 'rush');
  assert.equal(request.model, 'rush-model');
  assert.deepEqual(request.backend_opts, {});
  assert.equal('policy-unenforced' in request.backend_opts, false);
});

test('--backend names another backend; its model must be its own name; a Claude id is the default for claude', () => {
  const { run, agents } = setup();
  treeWithRushRoot(run);

  // A Claude id needs no --model: the default is recorded.
  must(run(['delegate', 'area', 'root/kid', '--role', 'x', '--backend', 'claude'], { caller: 'root' }), 5);
  assert.equal(passportOf(agents, 'root').pending_requests[0].backend, 'claude');
  assert.equal(passportOf(agents, 'root').pending_requests[0].model, 'claude-haiku-4-5');

  // Another backend's model must be named: refused, nothing recorded.
  const refused = run(['delegate', 'area', 'root/kid2', '--role', 'x', '--backend', 'codex'], { caller: 'root' });
  must(refused, 1);
  assert.match(refused.stderr, /needs its own model name: --model <model>/);
  assert.equal(passportOf(agents, 'root').pending_requests.length, 1);
});

test('a request that cannot pass admission for its backend is refused at request time, with nothing recorded', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  // The tree policy relaxes agent_engine; codex does not honor that key, so its request is impossible.
  must(run(['config', 'set', '--policy', 'agent_engine=allow']));

  const refused = run(['delegate', 'area', 'root/kid', '--role', 'x', '--backend', 'codex', '--model', 'gpt-x'], { caller: 'root' });
  must(refused, 1);
  assert.match(refused.stderr, /does not honor tree policy agent_engine=allow/);
  assert.deepEqual(passportOf(agents, 'root').pending_requests, []);
});

test('the ack: an agent decider is refused and the message names the keys; the owner approves with it', () => {
  const { run, agents } = setup();
  treeWithRushRoot(run);
  // root/lead asks for a rush child; the request is recorded (the ack is decided at approval, not here).
  must(run(['delegate', 'area', 'root/lead/x', '--role', 'helper', '--backend', 'rush', '--model', 'rush-model'],
    { caller: 'root/lead' }), 5);
  assert.equal(passportOf(agents, 'root/lead').pending_requests[0].backend, 'rush');

  // A request may not carry the ack.
  must(run(['delegate', 'area', 'root/lead/y', '--role', 'h', '--backend', 'rush', '--model', 'm',
    '--backend-opt', 'policy-unenforced=ack'], { caller: 'root/lead' }), 1);

  // The senior (root) is an agent: it may not accept the restriction; the refusal names the keys.
  const agentAck = run(['area', 'approve', 'root/lead/x', '--backend-opt', 'policy-unenforced=ack'], { caller: 'root' });
  must(agentAck, 1);
  assert.match(agentAck.stderr, /tree owner's decision/);
  assert.match(agentAck.stderr, /agent_engine, agent_push, initiative/);
  assert.equal(passportOf(agents, 'root/lead/x'), null);

  // Without the ack, the owner's approval is refused by the birth checks; the request stays pending.
  const noAck = run(['area', 'approve', 'root/lead/x']);
  must(noAck, 1);
  assert.match(noAck.stderr, /policy-unenforced=ack/);
  assert.equal(passportOf(agents, 'root/lead').pending_requests.length, 1);

  // The owner's approval with the ack births the child on rush; the ack is stored with its session.
  must(run(['area', 'approve', 'root/lead/x', '--backend-opt', 'policy-unenforced=ack']));
  const born = passportOf(agents, 'root/lead/x');
  assert.equal(born.sessions.main.backend, 'rush');
  assert.equal(born.sessions.main.backendOpts['policy-unenforced'], 'ack');
  assert.deepEqual(passportOf(agents, 'root/lead').pending_requests, []);
});

test('area list shows the backend, and a senior sees the decide hint in its own form', () => {
  const { run } = setup();
  treeWithRushRoot(run);
  must(run(['delegate', 'area', 'root/lead/x', '--role', 'helper', '--backend', 'rush', '--model', 'rush-model'],
    { caller: 'root/lead' }), 5);

  // root is the senior of root/lead: its list carries the decide hint in the agent form.
  const asAgent = must(run(['area', 'list'], { caller: 'root' })).stdout;
  assert.match(asAgent, /backend rush/);
  assert.match(asAgent, /decide: node "\$AGENT_TREE_ENGINE" area approve root\/lead\/x --cwd "\$AGENT_TREE_PROJECT"/);

  const asOwner = must(run(['area', 'list'])).stdout;
  assert.match(asOwner, /decide: node "<ENGINE>" area approve root\/lead\/x --cwd "<PROJECT>"/);

  const json = JSON.parse(must(run(['area', 'list', '--json'])).stdout);
  assert.equal(json.requests[0].backend, 'rush');
  assert.deepEqual(json.requests[0].backend_opts, {});
});

test('a request written before format 5 (no backend fields) is approved as claude, as it always was', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  must(run(['delegate', 'area', 'root/old', '--role', 'helper'], { caller: 'root' }), 5);
  const path = join(agents, '_meta', 'root', 'passport.json');
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  for (const request of meta.pending_requests) {
    delete request.backend;
    delete request.backend_opts;
  }
  writeFileSync(path, JSON.stringify(meta));

  must(run(['area', 'approve', 'root/old']));
  assert.equal(passportOf(agents, 'root/old').sessions.main.backend, 'claude');
});
