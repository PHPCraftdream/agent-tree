// Tree policy: argv parsing, stored-object validation, per-key resolution down
// the passport chain, backend honor checks and the birth-time format guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const registry = await import('../../../../skills/agent-new/assets/lib/foundation/state/registry.js');
const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');

const codeOf = (code, pattern) => (error) => error instanceof state.EngineDie && error.code === code && pattern.test(error.message);

function reset() { rmSync(join(root, '_meta'), { recursive: true, force: true }); }
function writeNode(address, extra = {}) {
  const parent = address.includes('/') ? address.slice(0, address.lastIndexOf('/')) : null;
  meta.writeMeta(address, { address, role: 'r', parent, children: [], contacts: [], ledger: {}, sessions: {}, ...extra });
}

test('parsePolicyArgv reads repeated --policy pairs and ignores other argv', () => {
  assert.deepEqual(
    state.parsePolicyArgv(['x', '--policy', 'agent_engine=allow', '--role', 'r', '--policy', 'initiative=free']),
    { agent_engine: 'allow', initiative: 'free' },
  );
  assert.deepEqual(state.parsePolicyArgv(['--role', 'r']), {});
});

test('parsePolicyArgv refuses a missing value, a missing "=", unknown keys and bad values', () => {
  assert.throws(() => state.parsePolicyArgv(['--policy']), codeOf(1, /requires a value/));
  assert.throws(() => state.parsePolicyArgv(['--policy', '--role']), codeOf(1, /requires a value/));
  assert.throws(() => state.parsePolicyArgv(['--policy', 'agent_push']), codeOf(1, /expected key=value/));
  assert.throws(() => state.parsePolicyArgv(['--policy', 'bogus=allow']), codeOf(1, /Unknown policy key "bogus"/));
  assert.throws(() => state.parsePolicyArgv(['--policy', 'agent_engine=yes']), codeOf(1, /Invalid value for policy agent_engine: "yes"/));
  assert.throws(() => state.parsePolicyArgv(['--policy', 'initiative=bold']), codeOf(1, /Allowed: reactive, free/));
});

test('assertPolicyObject accepts a stored object of known keys and refuses anything else', () => {
  assert.deepEqual(state.assertPolicyObject(undefined, 'x'), {});
  assert.deepEqual(state.assertPolicyObject({ initiative: 'free' }, 'x'), { initiative: 'free' });
  for (const bad of [[], 'deny', null, { nope: 'deny' }, { initiative: 'yes' }]) {
    assert.throws(() => state.assertPolicyObject(bad, 'x'), codeOf(1, /policy in x|Invalid policy in x/), JSON.stringify(bad));
  }
});

test('readConfig merges policy per key over the defaults; a missing file is all defaults', () => {
  reset();
  assert.deepEqual(meta.readConfig().policy, { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' });
  meta.writeConfig({ depth_max: 3, policy: { initiative: 'free' } });
  const config = meta.readConfig();
  assert.deepEqual(config.policy, { agent_engine: 'deny', agent_push: 'deny', initiative: 'free' });
  assert.equal(config.depth_max, 3);
});

test('resolvePolicy: nearest ancestor override per key, else the tree default, own overrides first', () => {
  reset();
  meta.writeConfig({ policy: { agent_push: 'allow' } });
  writeNode('a', { policy: { agent_engine: 'allow' } });
  writeNode('a/b', { policy: { initiative: 'free' } });
  writeNode('a/b/c');
  const config = meta.readConfig();
  assert.deepEqual(meta.resolvePolicy('a/b/c', config), { agent_engine: 'allow', agent_push: 'allow', initiative: 'free' });
  writeNode('a/b', { policy: { initiative: 'reactive' } });
  assert.equal(meta.resolvePolicy('a/b/c', config).initiative, 'reactive', 'a node override beats the tree default');
  writeNode('a/b/c', { policy: { agent_engine: 'deny' } });
  assert.equal(meta.resolvePolicy('a/b/c', config).agent_engine, 'deny', 'the nearest passport wins over a farther one');
  assert.equal(meta.resolvePolicy('a/b/c', config, { agent_engine: 'allow' }).agent_engine, 'allow', 'a birth-time own override wins over the passports');
  assert.deepEqual(meta.resolvePolicy(null, config), config.policy, 'no node: the tree default alone');
});

test('a passport carrying an invalid policy value is refused when resolved', () => {
  reset();
  writeNode('bad', { policy: { agent_engine: 'maybe' } });
  assert.throws(() => meta.resolvePolicy('bad', meta.readConfig()), codeOf(1, /Invalid policy in the passport of "bad"/));
});

// Registers a backend module the way discoverBackends would see a file in backends/.
async function register(file, mod) {
  await registry.discoverBackends('new', undefined, {
    existsSync: () => true,
    readdirSync: () => [file],
    importModule: async () => mod,
    pathToFileURL: () => ({ href: 'file:///unused' }),
  });
}
const fake = (name, extra = {}) => ({ name, permissionModel: 'sandbox', call() {}, ...extra });

test('a backend that does not list a relaxed key is refused before any billed work', async () => {
  await register('bare.js', fake('bare'));
  const defaults = meta.readConfig();
  assert.deepEqual(meta.admitCallPolicy('bare', null, defaults), defaults.policy);
  const relaxed = { ...defaults, policy: { ...defaults.policy, agent_engine: 'allow' } };
  assert.throws(() => meta.admitCallPolicy('bare', null, relaxed),
    codeOf(1, /does not honor tree policy agent_engine=allow — refusing the call before anything is billed/));
});

test('a backend honors exactly the keys it lists in policyKeys', async () => {
  await register('some.js', fake('some', { policyKeys: ['initiative'] }));
  const config = { ...meta.readConfig(), policy: { agent_engine: 'deny', agent_push: 'allow', initiative: 'free' } };
  assert.throws(() => meta.admitCallPolicy('some', null, config), codeOf(1, /agent_push=allow/));
  const onlyInitiative = { ...config, policy: { agent_engine: 'deny', agent_push: 'deny', initiative: 'free' } };
  assert.equal(meta.admitCallPolicy('some', null, onlyInitiative).initiative, 'free');
});

test('a backend module whose policyKeys names an unknown key fails the contract check', async () => {
  await register('bad.js', fake('bad', { policyKeys: ['agent_engine', 'bogus'] }));
  assert.throws(() => registry.resolveBackendModule('bad'), codeOf(1, /exports policyKeys that is not an array of agent_engine, agent_push, initiative/));
});

test('the claude adapter honors all three keys, so every relaxed value admits', () => {
  const config = { ...meta.readConfig(), policy: { agent_engine: 'allow', agent_push: 'allow', initiative: 'free' } };
  assert.deepEqual(meta.admitCallPolicy('claude', null, config), config.policy);
});

test('admitPolicyAtBirth: overrides are parsed and admitted under the parent chain on an engine-format tree', () => {
  reset();
  writeNode('p', { policy: { agent_push: 'allow' } });
  meta.writeConfig({ format_version: format.ENGINE_FORMAT_VERSION }); // admitted case: stamped with the engine format
  const config = meta.readConfig();
  const { overrides, policy } = meta.admitPolicyAtBirth('claude', 'p', config, ['--policy', 'initiative=free']);
  assert.deepEqual(overrides, { initiative: 'free' });
  assert.deepEqual(policy, { agent_engine: 'deny', agent_push: 'allow', initiative: 'free' });
  assert.deepEqual(meta.admitPolicyAtBirth('claude', 'p', config, []).overrides, {});
});

test('admitPolicyAtBirth: an older-stamped tree refuses an override, and still admits without one', () => {
  reset();
  writeNode('p');
  const older = { ...meta.readConfig(), format_version: state.POLICY_FORMAT - 1 };
  assert.throws(() => meta.admitPolicyAtBirth('claude', 'p', older, ['--policy', 'initiative=free']),
    codeOf(1, new RegExp(`needs format ${state.POLICY_FORMAT}`)));
  assert.doesNotThrow(() => meta.admitPolicyAtBirth('claude', 'p', older, []));
});

test('admitPolicyAtBirth: an unstamped tree takes a policy only while it has no node', () => {
  reset();
  const unstamped = meta.readConfig();
  delete unstamped.format_version;
  assert.equal(meta.admitPolicyAtBirth('claude', null, unstamped, ['--policy', 'initiative=free']).policy.initiative, 'free');
  writeNode('q');
  assert.throws(() => meta.admitPolicyAtBirth('claude', 'q', unstamped, ['--policy', 'initiative=free']),
    codeOf(1, new RegExp(`needs format ${state.POLICY_FORMAT}`)));
});

// Advisory keys (initiative) are prompt words, not rules: never an ack, never policyEnforced.
test('advisory keys: initiative is not a rule, so no backend needs the ack for it', async () => {
  const policy = await import('../../../../skills/agent-new/assets/lib/foundation/state/policy.js');
  assert.deepEqual(policy.POLICY_ADVISORY, ['initiative']);
  assert.deepEqual(policy.POLICY_RULE_KEYS, ['agent_engine', 'agent_push']);
  await register('quiet.js', fake('quiet', { policyKeys: ['agent_engine', 'agent_push', 'initiative'], policyEnforced: [] }));
  const defaults = meta.readConfig().policy;
  let message = '';
  try { registry.assertRestrictionsEnforced('quiet', defaults, {}); } catch (e) { message = e.message; }
  assert.match(message, /restrictive tree policy agent_engine=deny, agent_push=deny: .*--backend-opt policy-unenforced=ack/);
  assert.doesNotMatch(message, /initiative/, 'the refusal names only the real restrictions');
  assert.doesNotThrow(() => registry.assertRestrictionsEnforced('quiet', { ...defaults, agent_engine: 'allow', agent_push: 'allow', initiative: 'reactive' }, {}));
});

test('advisory keys: claude enforces both rule keys, so the default policy is admitted with no ack', () => {
  assert.doesNotThrow(() => registry.assertRestrictionsEnforced('claude', meta.readConfig().policy, {}));
});

test('advisory keys: an advisory key listed in policyEnforced is a contract error that says so', async () => {
  await register('adv.js', fake('adv', { policyEnforced: ['initiative'] }));
  assert.throws(() => registry.resolveBackendModule('adv'), codeOf(1, /lists advisory policy key initiative in policyEnforced/));
});
