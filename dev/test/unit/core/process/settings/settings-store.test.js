// Unit tests for the settings store: readKtavTreeAt / isKtavTreeLayout /
// classifySettingsTree / readTreeConfigSettings / writeNewTreeConfig /
// applyConfigChanges over a sandboxed agents root.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-ktav-store-');
useAgentsRoot(root);

let store, schema, files, fence, paths;
before(async () => {
  paths = await import('../../../../../../skills/agent-new/assets/lib/foundation/state/paths.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  files = await import('../../../../../../skills/agent-new/assets/settings/files.js');
  fence = await import('../../../../../../skills/agent-new/assets/settings/fence.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const CK = () => join(root, 'config.ktav');
const LK = () => join(root, '_meta', 'local.ktav');
const FENCE = () => join(root, '_meta', 'config.json');
const reset = () => {
  rmSync(join(root, '_meta'), { recursive: true, force: true });
  rmSync(CK(), { force: true });
};
const writeTree = (portable = {}, local = null) => {
  reset();
  store.writeNewTreeConfig({ ...portable, ...(local ? { policy: local.policy, prompt_retention: local.prompt_retention } : {}) });
  return { configSource: readFileSync(CK(), 'utf8') };
};

test('readKtavTreeAt refuses a non-directory root and returns null for an empty tree', () => {
  reset();
  assert.equal(store.readKtavTreeAt(root), null);
  const fileRoot = join(root, 'notdir');
  writeFileSync(fileRoot, 'x');
  try { die1(() => store.readKtavTreeAt(fileRoot), /not a directory/); } finally { rmSync(fileRoot, { force: true }); }
});

test('readKtavTreeAt refuses local-only trees, invalid sources and format disagreements', () => {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(LK(), 'prompt_retention: off\n');
  die1(() => store.readKtavTreeAt(root), /local\.ktav exists without config\.ktav/);
  writeFileSync(CK(), 'format_version: [\n');
  die1(() => store.readKtavTreeAt(root), /Invalid Ktav configuration/);
  writeFileSync(CK(), 'format_version: 7.5\n');
  die1(() => store.readKtavTreeAt(root), /format_version must be a non-negative integer/);
  writeFileSync(CK(), 'format_version: 6\n');
  die1(() => store.readKtavTreeAt(root), /below the required Ktav settings format 7/);
  // a config.ktav that is a directory (non-regular) refuses before any read
  rmSync(CK(), { force: true });
  mkdirSync(CK());
  die1(() => store.readKtavTreeAt(root), /config\.ktav .* symbolic link or not a regular file/);
  rmSync(CK(), { recursive: true, force: true });
  writeFileSync(CK(), 'format_version: 7\n');
  die1(() => store.readKtavTreeAt(root, { formatOnly: true }), /exists without .*config\.json/);
  writeFileSync(FENCE(), fence.fenceText(6));
  die1(() => store.readKtavTreeAt(root, { formatOnly: true }), /format fence .* records format 6 but config\.ktav records 7/);
  writeFileSync(FENCE(), fence.fenceText(7));
  assert.equal(store.readKtavTreeAt(root, { formatOnly: true }).format, 7);
  assert.equal(store.readKtavTreeAt(root).format, 7); // full read of a current tree succeeds
  rmSync(FENCE());
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), 'format_version: 7\nbogus_not: 1\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  die1(() => store.readKtavTreeAt(root), /bogus_not/);
  // a newer full tree refuses the full read (formatOnly already accepted it above)
  writeFileSync(CK(), 'format_version: 9\n');
  writeFileSync(FENCE(), fence.fenceText(9));
  die1(() => store.readKtavTreeAt(root), /newer than this engine/);
  writeTree({ format_version: 7 });
  writeFileSync(FENCE(), 'garbage');
  die1(() => store.readKtavTreeAt(root), /Invalid format fence/);
  writeTree({ format_version: 7 });
  writeFileSync(LK(), 'bogus_local: 1\n');
  die1(() => store.readKtavTreeAt(root), /bogus_local/);
});

test('readKtavTreeAt full read returns layers and accepts comments', () => {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), '## portable\nformat_version: 7\ndepth_max: 2\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  writeFileSync(LK(), '## local\nprompt_retention: off\n');
  const tree = store.readKtavTreeAt(root);
  assert.equal(tree.format, 7);
  assert.deepEqual(tree.portable, { format_version: 7, depth_max: 2 });
  assert.deepEqual(tree.local, { prompt_retention: 'off' });
  assert.equal(tree.localSource.includes('## local'), true);
});

test('isKtavTreeLayout and classifySettingsTree classify the tree layout', () => {
  reset();
  assert.equal(store.isKtavTreeLayout(), false);
  assert.equal(store.classifySettingsTree(), 'empty');
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), 'format_version: 8\n');
  writeFileSync(FENCE(), fence.fenceText(8));
  assert.equal(store.isKtavTreeLayout(), true);
  assert.equal(store.classifySettingsTree(), 'ktav');
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), 'format_version: [\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  assert.equal(store.isKtavTreeLayout(), false); // corrupt pair falls back, not dies
});

test('classifySettingsTree: corrupt Ktav pair dies; legacy config.json classifies and refuses non-files', () => {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), 'format_version: [\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  die1(() => store.classifySettingsTree(), /Invalid Ktav configuration/);
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(FENCE(), JSON.stringify({ format_version: 6, depth_max: 2 }, null, 2) + '\n');
  assert.equal(store.classifySettingsTree(), 'legacy');
  rmSync(FENCE());
  mkdirSync(FENCE());
  die1(() => store.classifySettingsTree(), /symbolic link or not a regular file/);
  rmSync(FENCE(), { recursive: true, force: true });
});

test('readTreeConfigSettings: ktav tree, defaults, legacy valid/corrupt and fence-only refusals', () => {
  const warnings = [];
  const warn = (...parts) => warnings.push(parts.join(' '));
  reset();
  const defaults = store.readTreeConfigSettings({ warn });
  assert.equal(defaults.depth_max, 4);
  assert.equal(defaults.prompt_retention, 'local');
  assert.equal(warnings.length, 0); // sourceExists false: no warning on absence
  writeTree({ format_version: 7, depth_max: 3 }, { prompt_retention: 'off', policy: { initiative: 'free' } });
  const eff = store.readTreeConfigSettings({ warn });
  assert.equal(eff.depth_max, 3);
  assert.equal(eff.prompt_retention, 'off');
  assert.equal(eff.policy.initiative, 'free');
  // legacy config
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(FENCE(), JSON.stringify({ depth_max: 5, prompt_journal: 'off' }, null, 2) + '\n');
  const origError = console.error;
  let defaultWarn = '';
  console.error = (...parts) => { defaultWarn += parts.join(' '); };
  try {
    assert.equal(store.readTreeConfigSettings().depth_max, 5);
  } finally { console.error = origError; }
  assert.match(defaultWarn, /prompt_journal=off/);
  warnings.length = 0;
  const legacy = store.readTreeConfigSettings({ warn });
  assert.equal(legacy.depth_max, 5);
  assert.equal(legacy.prompt_retention, 'off');
  assert.ok(warnings.some((w) => /prompt_journal=off/.test(w)));
  // legacy refusals
  writeFileSync(FENCE(), '{corrupt');
  die1(() => store.readTreeConfigSettings({ warn }), /corrupt and cannot be parsed/);
  writeFileSync(FENCE(), '{"format_version":7}');
  die1(() => store.readTreeConfigSettings({ warn }), /format 7 fence but .*config\.ktav.* is missing/);
  rmSync(FENCE(), { force: true });
  mkdirSync(FENCE());
  die1(() => store.readTreeConfigSettings({ warn }), /symbolic link or not a regular file/);
  rmSync(FENCE(), { recursive: true, force: true });
  writeFileSync(FENCE(), 'null');
  const parsed = store.readTreeConfigSettings({ warn });
  assert.equal(parsed.depth_max, 4); // JSON null -> {} -> defaults
});

test('writeNewTreeConfig writes the full layout, prunes stale local.ktav and validates input', () => {
  reset();
  store.writeNewTreeConfig({ depth_max: 1, budget_usd: 0, policy: { agent_push: 'allow' }, prompt_retention: 'tracked' });
  assert.equal(readFileSync(CK(), 'utf8').includes('format_version: 7'), true);
  assert.equal(readFileSync(LK(), 'utf8').includes('prompt_retention'), true);
  assert.equal(readFileSync(FENCE(), 'utf8'), fence.fenceText(7));
  // no local keys -> local.ktav removed
  store.writeNewTreeConfig({ depth_max: 1 });
  assert.equal(existsSync(LK()), false);
  // absent or explicit format_version 7 accepted
  store.writeNewTreeConfig({});
  store.writeNewTreeConfig({ format_version: 7 });
  die1(() => store.writeNewTreeConfig(null), /plain object/);
  die1(() => store.writeNewTreeConfig([1]), /plain object/);
  die1(() => store.writeNewTreeConfig({ bogus: 1 }), /unsupported field bogus/);
  die1(() => store.writeNewTreeConfig({ format_version: 6 }), /format_version 7, found 6/);
  die1(() => store.writeNewTreeConfig({ depth_max: -1 }), /depth_max/);
  die1(() => store.writeNewTreeConfig({ policy: { bogus: 'x' } }), /Unknown policy key/);
});

test('writeNewTreeConfig creates missing roots and refuses unsafe targets via the ops seam', () => {
  reset();
  rmSync(root, { recursive: true, force: true });
  try {
    store.writeNewTreeConfig({ depth_max: 1 });
    assert.equal(existsSync(CK()), true);
  } finally { mkdirSync(root, { recursive: true }); }
  // config.ktav write failure -> refusal (injected through the override seam)
  die1(() => store.writeNewTreeConfig({ depth_max: 1 }, { writeKtavFile: () => { throw new Error('injected'); } }), /config\.ktav could not be written/);
  // local write failure only when a local layer exists
  die1(() => store.writeNewTreeConfig({ prompt_retention: 'off' }, { writeKtavFile: (path) => { if (path.endsWith('local.ktav')) throw new Error('injected'); } }), /local\.ktav could not be written/);
});

test('applyConfigChanges edits portable and local layers, preserves comments and refuses problems', () => {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), '## keep portable\nformat_version: 7\ndepth_max: 2\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  writeFileSync(LK(), '## keep local\nprompt_retention: off\n');
  store.applyConfigChanges({ portable: { depth_max: 5 }, local: { policy: { agent_push: 'allow' } } });
  const configSource = readFileSync(CK(), 'utf8');
  const localSource = readFileSync(LK(), 'utf8');
  assert.equal(configSource.includes('## keep portable'), true);
  assert.equal(configSource.includes('depth_max: 5'), true);
  assert.equal(localSource.includes('## keep local'), true);
  assert.equal(localSource.includes('prompt_retention'), true);
  assert.equal(localSource.includes('agent_push'), true);
  // comment-only local gets prompt_retention spliced in place
  writeFileSync(LK(), '## local header\n');
  store.applyConfigChanges({ local: { prompt_retention: 'tracked' } });
  assert.equal(readFileSync(LK(), 'utf8').includes('## local header'), true);
  // creating local from scratch (policy + retention)
  rmSync(LK(), { force: true });
  store.applyConfigChanges({ local: { policy: { initiative: 'free', agent_push: 'allow' }, prompt_retention: 'off' } });
  const created = readFileSync(LK(), 'utf8');
  assert.equal(created.includes('initiative'), true);
  assert.equal(created.includes('prompt_retention'), true);
  // updating an existing policy key and adding a new one, others preserved
  store.applyConfigChanges({ local: { policy: { initiative: 'reactive', agent_engine: 'allow' } } });
  const merged = readFileSync(LK(), 'utf8');
  assert.equal(merged.includes('agent_engine'), true);
  assert.equal(merged.includes('agent_push'), true);
  assert.equal(/initiative: "?reactive"?/.test(merged), true);
  // empty change object does not rewrite files
  const before = readFileSync(CK(), 'utf8');
  store.applyConfigChanges({});
  assert.equal(readFileSync(CK(), 'utf8'), before);
  // refusals (while the tree still exists)
  die1(() => store.applyConfigChanges({ portable: { depth_max: -1 } }), /config\.ktav cannot be edited safely/);
  die1(() => store.applyConfigChanges({ local: { prompt_retention: 'maybe' } }), /local\.ktav cannot be edited safely/);
  // write-failure catch branches via the ops seam
  die1(() => store.applyConfigChanges({ portable: { depth_max: 6 } }, { writeKtavFile: () => { throw new Error('injected'); } }), /could not be written/);
  die1(() => store.applyConfigChanges({ local: { prompt_retention: 'tracked' } }, { writeKtavFile: (path) => { if (path.endsWith('local.ktav')) throw new Error('injected'); } }), /could not be written/);
  reset();
  die1(() => store.applyConfigChanges(), /no Ktav tree configuration/);
});

test('applyConfigChanges updates an existing migrated local override and preserves comments', () => {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK(), '## portable\nformat_version: 7\n');
  writeFileSync(FENCE(), fence.fenceText(7));
  writeFileSync(LK(), '## local\ndepth_max: 2\nhand_worker: old\n');
  store.applyConfigChanges({ portable: { depth_max: 5, hand_worker: 'new' } });
  const eff = store.readTreeConfigSettings({});
  assert.equal(eff.depth_max, 5);
  assert.equal(eff.hand_worker, 'new');
  const local = readFileSync(LK(), 'utf8');
  assert.equal(local.includes('## local'), true);
  assert.equal(/depth_max: 5/.test(local), true);
  assert.equal(/hand_worker: "?new"?/.test(local), true);
});
