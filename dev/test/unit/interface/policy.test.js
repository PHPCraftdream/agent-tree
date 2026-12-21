// Tree policy: argv parsing, stored-object validation, per-key resolution down
// the passport chain, backend honor checks and the birth-time format guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const registry = await import('../../../../skills/agent-new/assets/lib/foundation/state/registry.js');
const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
const retentionLayout = await import('../../../../skills/agent-new/assets/lib/work/prompts/layout.js');
const retentionPrompts = await import('../../../../skills/agent-new/assets/lib/work/prompts/record.js');
const retentionKnowledge = await import('../../../../skills/agent-new/assets/lib/views/subtree/knowledge.js');
const retentionConfigView = await import('../../../../skills/agent-new/assets/lib/views/display/config.js');
const retentionAddress = 'root/child';
const retentionConfigPath = join(root, '_meta', 'config.json');
const rootKtavPath = join(root, 'config.ktav');
const localKtavPath = join(root, '_meta', 'local.ktav');
const schema = await import('../../../../skills/agent-new/assets/settings/schema.js');
const migrate = await import('../../../../skills/agent-new/assets/lib/views/cold/migrate.js');

const codeOf = (code, pattern) => (error) => error instanceof state.EngineDie && error.code === code && pattern.test(error.message);

// config.ktav lives at the agents root, outside _meta; tests that seed a legacy
// config.json directly need both gone to see an empty/default tree.
function reset() {
  rmSync(join(root, '_meta'), { recursive: true, force: true });
  rmSync(rootKtavPath, { force: true });
}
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

test('legacy prompt retention migrates on to local and off to off, warning without modifying stored data', () => {
  reset();
  meta.writeLegacyConfig({ prompt_journal: 'on' });
  const oldWrite = console.error;
  let warning = '';
  console.error = (text) => { warning += text; };
  try {
    assert.equal(meta.readConfig().prompt_retention, 'local');
  } finally { console.error = oldWrite; }
  assert.match(warning, /existing prompts\/ copies and history were left unchanged/);
  assert.equal(meta.readConfig().prompt_retention, 'local');
  meta.writeLegacyConfig({ prompt_journal: 'off' });
  assert.equal(meta.readConfig().prompt_retention, 'off');
  meta.writeLegacyConfig({ prompt_journal: 'on', prompt_retention: 'off' });
  assert.equal(meta.readConfig().prompt_retention, 'off', 'explicit new setting wins');
  assert.equal(readFileSync(retentionConfigPath, 'utf8'), JSON.stringify({ prompt_journal: 'on', prompt_retention: 'off' }, null, 2) + '\n', 'reading never rewrites the legacy bytes');
});

test('existing config without retention warns and defaults privately; legacy values normalize without disk rewrite', () => {
  reset();
  meta.writeLegacyConfig({ depth_max: 2 });
  const oldWrite = console.error;
  let warning = '';
  console.error = (text) => { warning += text; };
  let config;
  try { config = meta.readConfig(); } finally { console.error = oldWrite; }
  assert.equal(config.prompt_retention, 'local');
  assert.match(warning, /existing config has no prompt_retention setting; using private local retention/);
  assert.deepEqual(JSON.parse(readFileSync(retentionConfigPath, 'utf8')), { depth_max: 2 });

  meta.writeLegacyConfig({ prompt_journal: 'on' });
  assert.equal(meta.readConfig().prompt_retention, 'local');
  assert.deepEqual(JSON.parse(readFileSync(retentionConfigPath, 'utf8')), { prompt_journal: 'on' });
  meta.writeLegacyConfig({ prompt_journal: 'off' });
  assert.equal(meta.readConfig().prompt_retention, 'off');
  meta.writeLegacyConfig({ prompt_journal: 'on', prompt_retention: 'tracked' });
  assert.equal(meta.readConfig().prompt_retention, 'tracked');
  meta.writeLegacyConfig({ prompt_journal: 'legacy-invalid' });
  assert.throws(() => meta.readConfig(), codeOf(1, /unsupported legacy prompt_journal/));
});

function captureRetention(fn) {
  const oldLog = console.log, oldError = console.error;
  let output = '', error = '';
  console.log = (text) => { output += `${text}\n`; };
  console.error = (text) => { error += `${text}\n`; };
  try { return { value: fn(), output, error }; } finally { console.log = oldLog; console.error = oldError; }
}
function setRetentionArgs(values) {
  for (const key of Object.keys(state.args)) delete state.args[key];
  Object.assign(state.args, { _: ['config', 'set'], ...values });
}

test('config set refuses nonempty format-5 trees until migration, preserving legacy shape for old-engine refusal', () => {
  reset();
  meta.writeLegacyConfig({ format_version: 5, prompt_journal: 'on', depth_max: 3 });
  writeNode('legacy');
  const before = readFileSync(retentionConfigPath, 'utf8');

  // A format-5 engine ignores prompt_retention and therefore must refuse a
  // tree stamped format 6, rather than reading the new config shape.
  assert.throws(() => format.checkTreeFormat('config', { readFormat: () => 6, engineVersion: 5 }),
    codeOf(1, /format 6, newer than this engine \(format 5\)/));

  setRetentionArgs({ 'depth-max': '4' });
  assert.throws(() => retentionConfigView.cmdConfig('set'), codeOf(1, /config set requires an existing tree to be migrated to format 7 first.*migrate --check/));
  assert.equal(readFileSync(retentionConfigPath, 'utf8'), before, 'ordinary config changes cannot normalize format-5 legacy config');
  assert.equal(meta.readConfig().prompt_retention, 'local', 'config get/read compatibility remains available');

  // Migration's format stamp is the compatibility boundary; after it lands
  // (a real format 5 -> 7 settings migration), normal config updates are
  // permitted and edit the Ktav layers comment-preservingly.
  migrate.applyMigration();
  setRetentionArgs({ 'depth-max': '4' });
  captureRetention(() => retentionConfigView.cmdConfig('set'));
  const config = meta.readConfig();
  assert.equal(config.format_version, 7);
  assert.equal(config.depth_max, 4);
  assert.equal(config.prompt_retention, 'local');
  const portable = schema.parseConfigKtav(readFileSync(rootKtavPath, 'utf8'), 'config.ktav');
  assert.equal(portable.depth_max, 4);
  assert.equal(portable.format_version, 7);
  assert.equal(Object.hasOwn(portable, 'prompt_journal'), false);
  const local = schema.parseLocalKtav(readFileSync(localKtavPath, 'utf8'), 'local.ktav');
  assert.equal(local.prompt_retention, 'local');
  assert.equal(Object.hasOwn(local, 'prompt_journal'), false);
  assert.deepEqual(JSON.parse(readFileSync(retentionConfigPath, 'utf8')), { format_version: 7 });
});

test('legacy --prompt-journal aliases refuse format-5 config writes before locking or changing bytes', () => {
  for (const value of ['on', 'off']) {
    reset();
    meta.writeLegacyConfig({ format_version: 5, prompt_journal: value, depth_max: 3 });
    writeNode('legacy');
    const before = readFileSync(retentionConfigPath, 'utf8');
    setRetentionArgs({ 'prompt-journal': value });

    assert.throws(() => retentionConfigView.cmdConfig('set'), codeOf(1, /config set requires an existing tree to be migrated to format 7 first.*migrate --check/));
    assert.equal(readFileSync(retentionConfigPath, 'utf8'), before, `legacy --prompt-journal ${value} leaves config bytes unchanged`);
    assert.equal(existsSync(join(root, '_meta', 'locks', '_config.mutex')), false, `legacy --prompt-journal ${value} refusal creates no config lock`);
    assert.equal(existsSync(rootKtavPath), false, `legacy --prompt-journal ${value} refusal creates no Ktav files`);
  }
});

test('config set accepts an empty tree by bootstrapping a format-7 Ktav tree; first birth is then a no-op', () => {
  reset();
  setRetentionArgs({ 'depth-max': '4' });
  captureRetention(() => retentionConfigView.cmdConfig('set'));
  const config = meta.readConfig();
  assert.equal(config.depth_max, 4);
  assert.equal(config.format_version, format.ENGINE_FORMAT_VERSION);
  assert.equal(existsSync(rootKtavPath), true, 'config set bootstrapped config.ktav');
  assert.deepEqual(JSON.parse(readFileSync(retentionConfigPath, 'utf8')), { format_version: 7 }, 'config.json is only a format fence');
  assert.equal(format.treeHasNodes(), false);

  const fenceBefore = readFileSync(retentionConfigPath, 'utf8');
  format.stampFirstBirth('first-birth');
  assert.equal(readFileSync(retentionConfigPath, 'utf8'), fenceBefore, 'the tree is already current: first-birth stamping changed nothing');
  assert.equal(meta.readConfig().depth_max, 4);
});

test('config set accepts all retention modes, warns on tracked, and rejects invalid modes without persistence', () => {
  reset();
  meta.writeConfig({ format_version: format.ENGINE_FORMAT_VERSION });
  const before = {
    ktav: readFileSync(rootKtavPath, 'utf8'),
    fence: readFileSync(retentionConfigPath, 'utf8'),
  };
  for (const mode of ['local', 'off', 'tracked']) {
    setRetentionArgs({ 'prompt-retention': mode });
    const oldLog = console.log, oldError = console.error;
    let output = '', error = '';
    console.log = (text) => { output += `${text}\n`; };
    console.error = (text) => { error += `${text}\n`; };
    try { retentionConfigView.cmdConfig('set'); } finally { console.log = oldLog; console.error = oldError; }
    assert.match(output, new RegExp(`"prompt_retention": "${mode}"`));
    assert.equal(meta.readConfig().prompt_retention, mode);
    assert.match(readFileSync(localKtavPath, 'utf8'), new RegExp(`prompt_retention: ${mode}`), 'the private local layer stores the mode');
    if (mode === 'tracked') assert.match(error, /tracked prompt retention writes raw prompts/);
  }
  assert.deepEqual(JSON.parse(readFileSync(retentionConfigPath, 'utf8')), { format_version: 7 }, 'config.json stays a format-only fence');
  assert.equal(readFileSync(rootKtavPath, 'utf8'), before.ktav, 'retention edits never touch config.ktav');
  setRetentionArgs({ 'prompt-retention': 'sometimes' });
  assert.throws(() => retentionConfigView.cmdConfig('set'), codeOf(1, /takes local, off or tracked/));
  assert.equal(readFileSync(rootKtavPath, 'utf8'), before.ktav);
  assert.equal(readFileSync(retentionConfigPath, 'utf8'), before.fence);
});

test('recordPrompt routes off, local and tracked modes; listing combines histories chronologically', () => {
  reset();
  rmSync(join(root, '_meta'), { recursive: true, force: true });
  rmSync(join(root, ...retentionAddress.split('/'), 'prompts'), { recursive: true, force: true });
  const options = { kind: 'send', from: null, to: retentionAddress, text: 'mode routing', chainOverride: [retentionAddress], now: new Date(2026, 11, 9, 16, 59, 35) };
  assert.equal(retentionPrompts.recordPrompt({ ...options, retention: 'off' }), null);
  assert.equal(existsSync(retentionLayout.privatePromptRoot(retentionAddress)), false);
  assert.equal(retentionPrompts.recordPrompt({ ...options, retention: 'local' }).placed[0], retentionAddress);
  const privateFiles = retentionLayout.collectPromptFiles(retentionLayout.privatePromptRoot(retentionAddress));
  assert.equal(privateFiles.length, 1);
  assert.match(privateFiles[0], /_meta[\\/]root[\\/]child[\\/]prompt-journal/);
  assert.match(readFileSync(privateFiles[0], 'utf8'), /mode routing/);

  const old = { ...options, now: new Date(2026, 11, 8, 12, 0, 0) };
  retentionPrompts.recordPrompt({ ...old, retention: 'tracked' });
  const trackedFiles = retentionLayout.collectPromptFiles(retentionLayout.promptDir(retentionAddress, '2026-12/08'));
  assert.equal(trackedFiles.length, 1);
  assert.match(readFileSync(trackedFiles[0], 'utf8'), /mode routing/);
  assert.deepEqual(retentionLayout.listPromptFiles(retentionAddress), [...trackedFiles, ...privateFiles]);
});

test('private prompt journals are node-scoped and root passports remain intact', () => {
  reset();
  const rootPrompt = { kind: 'send', from: null, to: 'prompts', text: 'root journal', now: new Date(2026, 11, 10, 9, 0, 0), retention: 'local' };
  assert.doesNotThrow(() => state.assertValidBirthAddress('prompts'));
  assert.doesNotThrow(() => state.assertValidBirthAddress('_prompt-journal'));
  retentionPrompts.recordPrompt(rootPrompt);
  const rootMeta = join(root, '_meta', 'prompts');
  assert.doesNotThrow(() => state.assertValidBirthAddress('prompts/child'));
  writeNode('prompts');
  const promptsPassport = readFileSync(join(rootMeta, 'passport.json'), 'utf8');
  retentionPrompts.recordPrompt({ ...rootPrompt, to: 'prompts/child', chainOverride: ['prompts/child'], text: 'child private journal' });
  assert.equal(readFileSync(join(rootMeta, 'passport.json'), 'utf8'), promptsPassport, 'private journal leaves the actual passport intact');
  writeNode('_prompt-journal');
  const legacyMeta = join(root, '_meta', '_prompt-journal');
  const legacyPassport = readFileSync(join(legacyMeta, 'passport.json'), 'utf8');
  retentionPrompts.recordPrompt({ ...rootPrompt, to: '_prompt-journal', chainOverride: ['_prompt-journal'], text: 'legacy-name journal' });
  assert.equal(readFileSync(join(legacyMeta, 'passport.json'), 'utf8'), legacyPassport, 'legacy root passport remains intact');
  assert.equal(retentionKnowledge.promptSummary('prompts').count, 1);
  assert.equal(retentionKnowledge.promptSummary('prompts/child').count, 1);
  assert.equal(retentionKnowledge.promptSummary('_prompt-journal').count, 1);
  const listed = retentionLayout.listPromptFiles('prompts');
  assert.equal(listed.length, 1, 'the parent does not recursively include the child journal');
  assert.match(readFileSync(listed[0], 'utf8'), /root journal/);
  assert.equal(meta.readMeta('prompts').address, 'prompts');
  assert.equal(retentionLayout.listPromptFiles('prompts/child').length, 1);
  assert.equal(retentionLayout.listPromptFiles('_prompt-journal').length, 1);
});
test('prompt-journal child path admission closes the private metadata namespace collision', () => {
  reset();
  assert.doesNotThrow(() => state.assertValidBirthAddress('root'));
  assert.throws(() => state.assertValidBirthAddress('root/prompt-journal'), codeOf(1, /child name "prompt-journal".*reserved path "prompt-journal"/));

  // Model an imported legacy child whose metaDir is the parent's private journal.
  writeNode('root');
  const now = new Date(2026, 11, 11, 9, 0, 0);
  retentionPrompts.recordPrompt({ kind: 'send', from: null, to: 'root', text: 'parent private copy', now, retention: 'local' });
  writeNode('root/prompt-journal', { born_from: 'legacy' });
  retentionPrompts.recordPrompt({ kind: 'send', from: 'root/prompt-journal', to: 'root', text: 'legacy child private copy', chainOverride: ['root/prompt-journal'], now, retention: 'local' });

  const parentFiles = retentionLayout.listPromptFiles('root');
  assert.equal(parentFiles.length, 1, 'the parent excludes the imported child private journal');
  assert.ok(parentFiles.every((file) => !readFileSync(file, 'utf8').includes('legacy child private copy')));
  const childFiles = retentionLayout.listPromptFiles('root/prompt-journal');
  assert.equal(childFiles.length, 1, 'the imported child sees its own private journal');
  assert.match(readFileSync(childFiles[0], 'utf8'), /legacy child private copy/);
});
test('private path helpers preserve nested addresses and date folders', () => {
  assert.equal(retentionLayout.privatePromptDir('root/child', '2026-12/09'), join(root, '_meta', 'root', 'child', 'prompt-journal', '2026-12', '09'));
  assert.equal(retentionLayout.privatePromptRoot('root/child'), join(root, '_meta', 'root', 'child', 'prompt-journal'));
});

test('recordPrompt rejects an unknown retention mode without writing', () => {
  reset();
  const oldError = console.error;
  let warning = '';
  console.error = (text) => { warning += text; };
  try {
    assert.equal(retentionPrompts.recordPrompt({ kind: 'send', to: 'root', text: 'private', retention: 'unknown' }), null);
  } finally { console.error = oldError; }
  assert.match(warning, /unknown retention mode "unknown"; nothing recorded/);
});

test('unknown legacy prompt_journal fails closed rather than enabling retention', () => {
  reset();
  meta.writeLegacyConfig({ prompt_journal: 'maybe' });
  assert.throws(() => meta.readConfig(), codeOf(1, /unsupported legacy prompt_journal/));
});

test('readConfig rejects invalid stored prompt_retention values', () => {
  reset();
  for (const prompt_retention of ['sometimes', null, 3]) {
    meta.writeLegacyConfig({ prompt_retention });
    assert.throws(() => meta.readConfig(), codeOf(1, /invalid prompt_retention/), JSON.stringify(prompt_retention));
  }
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
