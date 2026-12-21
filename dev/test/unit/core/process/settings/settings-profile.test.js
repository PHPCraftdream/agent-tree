// Unit tests for the format-7 branches of profile export and profile restore:
// Ktav trees accepted at format 7, newer/corrupt layouts refused, and the
// restore bootstrap of config.ktav/local.ktav/fence with cleanup on failure.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sandbox, useAgentsRoot } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-ktav-profile-');
useAgentsRoot(root);

let profileExport, schema, fence, store;
before(async () => {
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  fence = await import('../../../../../../skills/agent-new/assets/settings/fence.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
  profileExport = await import('../../../../../../skills/agent-new/assets/lib/work/profile-export.js');
});
const restoreMod = () => import('../../../../../../skills/agent-new/assets/lib/work/profile-restore.js');
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const CK = (r) => join(r, 'config.ktav');
const LK = (r) => join(r, '_meta', 'local.ktav');
const FENCE = (r) => join(r, '_meta', 'config.json');
const ktavRoot = () => {
  const r = join(root, `tree-${Math.random().toString(36).slice(2)}`);
  mkdirSync(r, { recursive: true });
  return r;
};
const seedKtav = (r) => {
  mkdirSync(join(r, '_meta'), { recursive: true });
  writeFileSync(CK(r), schema.serializeConfigObject({ format_version: 7 }));
  writeFileSync(FENCE(r), fence.fenceText(7));
};
const seedNode = (r, address = 'agent-a') => {
  mkdirSync(join(r, address), { recursive: true });
  writeFileSync(join(r, address, 'node.json'), JSON.stringify({
    schema_version: 1, id: randomUUID(), role: 'dev', state: 'active',
  }));
};

test('profile export accepts format 7 Ktav trees and refuses newer or corrupt layouts', () => {
  const out = [];
  const r = ktavRoot();
  seedKtav(r);
  const report = profileExport.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': r }, output: (v) => out.push(v) });
  assert.equal(report.source_format, 7);
  // future format 8
  const newer = ktavRoot();
  mkdirSync(join(newer, '_meta'), { recursive: true });
  writeFileSync(CK(newer), 'format_version: 8\n');
  writeFileSync(FENCE(newer), fence.fenceText(8));
  die1(() => profileExport.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': newer }, output: () => {} }), /supports source formats .* found 8/);
  // legacy fence-only "format 7" (config.json without config.ktav) is refused
  const fenceOnly = ktavRoot();
  mkdirSync(join(fenceOnly, '_meta'), { recursive: true });
  writeFileSync(FENCE(fenceOnly), JSON.stringify({ format_version: 7 }, null, 2) + '\n');
  die1(() => profileExport.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': fenceOnly }, output: () => {} }), /supports source formats .* found 7/);
  // a corrupt local layer refuses the full validation
  const corrupt = ktavRoot();
  seedKtav(corrupt);
  writeFileSync(LK(corrupt), 'bogus_local: 1\n');
  die1(() => profileExport.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': corrupt }, output: () => {} }), /Invalid Ktav configuration/);
  // a legacy format 6 tree still exports
  const legacy = ktavRoot();
  mkdirSync(join(legacy, '_meta'), { recursive: true });
  writeFileSync(FENCE(legacy), JSON.stringify({ format_version: 6 }, null, 2) + '\n');
  assert.equal(profileExport.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': legacy }, output: () => {} }).source_format, 6);
});

test('profile restore bootstraps the Ktav settings layout from an empty tree', async () => {
  const restore = await restoreMod();
  const r = ktavRoot();
  seedNode(r);
  const out = () => {};
  const result = restore.cmdProfileRestore(
    { apply: true, 'agents-root': r, 'confirm-root': r }, out,
  );
  assert.equal(result.config_bootstrap.status, 'created');
  assert.deepEqual(result.nodes.map((n) => [n.address, n.status]), [['agent-a', 'restored-active']]);
  assert.equal(readFileSync(CK(r), 'utf8'), schema.serializeConfigObject({ format_version: 7 }));
  assert.equal(readFileSync(LK(r), 'utf8'), schema.serializeLocalObject({ prompt_retention: 'local' }));
  assert.equal(readFileSync(FENCE(r), 'utf8'), fence.fenceText(7));
  assert.equal(existsSync(join(r, '_meta', 'agent-a', 'passport.json')), true);
  // dry run only plans the bootstrap
  const planned = ktavRoot();
  seedNode(planned);
  const dry = restore.cmdProfileRestore({ 'agents-root': planned }, out);
  assert.equal(dry.config_bootstrap.status, 'planned');
  assert.equal(existsSync(CK(planned)), false);
});

test('profile restore cleans up published files when the bootstrap publish fails', async () => {
  const restore = await restoreMod();
  const r = ktavRoot();
  seedNode(r);
  let links = 0;
  assert.throws(() => restore.cmdProfileRestore(
    { apply: true, 'agents-root': r, 'confirm-root': r }, () => {},
    { publishLink: (from, to) => { links++; if (links === 2) throw new Error('injected'); linkSync(from, to); } },
  ), /injected/);
  assert.equal(existsSync(CK(r)), false); // the published config.ktav was removed
  const temps = [];
  const collect = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.includes('.restore-')) temps.push(ent.name);
      else if (ent.isDirectory()) collect(join(dir, ent.name));
    }
  };
  collect(r);
  assert.deepEqual(temps, []); // no temp files left behind
});

test('profile restore refuses existing or unsafe bootstrap destinations', async () => {
  const restore = await restoreMod();
  // A destination that appears during the bootstrap: after config.ktav is
  // published a plain local.ktav appears before its own check -> refused,
  // and the file this block already published is removed.
  const appeared = ktavRoot();
  seedNode(appeared);
  let links = 0;
  assert.throws(() => restore.cmdProfileRestore(
    { apply: true, 'agents-root': appeared, 'confirm-root': appeared }, () => {},
    { publishLink: (from, to) => { linkSync(from, to); if (++links === 1) writeFileSync(LK(appeared), 'prompt_retention: local\n'); } },
  ), /Local config appeared/);
  assert.equal(existsSync(CK(appeared)), false);
  // A non-file destination appearing during the bootstrap is refused too.
  const raced = ktavRoot();
  seedNode(raced);
  let linkCalls = 0;
  assert.throws(() => restore.cmdProfileRestore(
    { apply: true, 'agents-root': raced, 'confirm-root': raced }, () => {},
    { publishLink: (from, to) => { linkSync(from, to); if (++linkCalls === 1) mkdirSync(LK(raced), { recursive: true }); } },
  ), /Refused invalid local config path/);
  assert.equal(existsSync(CK(raced)), false);
  // A directory at the legacy _meta/config.json destination is refused in preflight.
  const unsafe = ktavRoot();
  seedNode(unsafe);
  mkdirSync(join(unsafe, '_meta', 'config.json'), { recursive: true });
  die1(() => restore.cmdProfileRestore({ apply: true, 'agents-root': unsafe, 'confirm-root': unsafe }, () => {}), /Refused invalid local config path/);
});

test('profile restore accepts a format 7 Ktav tree and refuses newer or corrupt ones', async () => {
  const restore = await restoreMod();
  const r = ktavRoot();
  seedKtav(r);
  seedNode(r);
  const result = restore.cmdProfileRestore({ apply: true, 'agents-root': r, 'confirm-root': r }, () => {});
  assert.equal(result.config_bootstrap, undefined);
  assert.equal(existsSync(join(r, '_meta', 'agent-a', 'passport.json')), true);
  const newer = ktavRoot();
  mkdirSync(join(newer, '_meta'), { recursive: true });
  writeFileSync(CK(newer), 'format_version: 8\n');
  writeFileSync(FENCE(newer), fence.fenceText(8));
  seedNode(newer);
  die1(() => restore.cmdProfileRestore({ apply: true, 'agents-root': newer, 'confirm-root': newer }, () => {}), /Restore supports local formats/);
  const corrupt = ktavRoot();
  seedKtav(corrupt);
  seedNode(corrupt);
  writeFileSync(LK(corrupt), 'bogus_local: 1\n');
  die1(() => restore.cmdProfileRestore({ apply: true, 'agents-root': corrupt, 'confirm-root': corrupt }, () => {}), /Invalid Ktav configuration/);
});
