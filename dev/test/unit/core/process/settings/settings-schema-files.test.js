// Unit tests for the pure settings layer: schema.js (schemas, legacy
// normalization, layer merge, legacy split plan), files.js (safe fs helpers)
// and fence.js (format fence).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, openSync, closeSync, unlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseConfigKtav, parseLocalKtav, serializeConfigObject, serializeLocalObject,
  normalizeLegacyConfig, effectiveFromLayers, settingsEquivalent, assertSettingsEquivalent,
  planLegacySplit, parsePortableFields, resolvePortableChoice,
} from '../../../../../../skills/agent-new/assets/settings/schema.js';
import {
  sha256, lstatOrNull, assertRegularTarget, assertPlainDir, readRegularText,
  writeTextAtomicSafe, removeRegularFile,
} from '../../../../../../skills/agent-new/assets/settings/files.js';
import { fenceText, parseFenceText, assertFenceMatches } from '../../../../../../skills/agent-new/assets/settings/fence.js';
import * as settingsIndex from '../../../../../../skills/agent-new/assets/settings/index.js';
import { CONFIG_DEFAULTS } from '../../../../../../skills/agent-new/assets/lib/foundation/state/args.js';
import { POLICY_DEFAULTS } from '../../../../../../skills/agent-new/assets/lib/foundation/state/policy.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));

// --- schema.js: parse/serialize ------------------------------------------------

test('parseConfigKtav and parseLocalKtav accept valid Ktav values and refuse invalid ones', () => {
  const source = serializeConfigObject({ format_version: 7, budget_usd: null, depth_max: 0 });
  assert.equal(parseConfigKtav(source, 'config.ktav').format_version, 7);
  assert.equal(parseConfigKtav(source, 'config.ktav').budget_usd, null);
  const local = parseLocalKtav('## comments only\n', 'local.ktav');
  assert.deepEqual(local, {});
  // strict refusal: unknown field
  die1(() => parseConfigKtav('format_version: 7\nbogus: 1\n', 'config.ktav'), /bogus/);
  // wrong enum
  die1(() => parseLocalKtav('cell_commits: sometimes\n', 'local.ktav'), /cell_commits/);
  // wrong type
  die1(() => parseConfigKtav('depth_max: "three"\nformat_version: 7\n', 'config.ktav'), /depth_max/);
  // invalid Ktav syntax
  die1(() => parseConfigKtav('format_version: [\n', 'config.ktav'));
});

test('serializeConfigObject and serializeLocalObject round-trip and refuse invalid input', () => {
  const obj = { format_version: 7, depth_max: 2, fanout_max: 3, budget_usd: 5, hand_worker: 'hw', cell_commits: 'off' };
  const source = serializeConfigObject(obj);
  assert.deepEqual(parseConfigKtav(source, 'config.ktav'), obj);
  const localObj = { depth_max: 1, prompt_retention: 'off', policy: { agent_push: 'allow' }, hand_worker: 'local-hw' };
  assert.deepEqual(parseLocalKtav(serializeLocalObject(localObj), 'local.ktav'), localObj);
  die1(() => serializeConfigObject({ format_version: 7, depth_max: -1 }), /depth_max/);
  die1(() => serializeLocalObject({ policy: { bogus: 'x' } }), /bogus/);
});

// --- schema.js: normalizeLegacyConfig ------------------------------------------

test('normalizeLegacyConfig warns and maps legacy prompt_journal', () => {
  const warnings = [];
  const quiet = normalizeLegacyConfig({ depth_max: 2 }, { configPath: 'x' });
  assert.equal(quiet.depth_max, 2);
  const warn = (...parts) => warnings.push(parts.join(' '));
  const noJournal = normalizeLegacyConfig({ depth_max: 2 }, { configPath: 'x/config.json', warn });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no prompt_retention/);
  assert.equal(noJournal.prompt_retention, CONFIG_DEFAULTS.prompt_retention);
  warnings.length = 0;
  const mapped = normalizeLegacyConfig({ prompt_journal: 'on' }, { configPath: 'x', warn });
  assert.equal(mapped.prompt_retention, 'local');
  assert.ok(warnings.some((w) => /prompt_journal=on/.test(w)));
  warnings.length = 0;
  const off = normalizeLegacyConfig({ prompt_journal: 'off' }, { configPath: 'x', warn });
  assert.equal(off.prompt_retention, 'off');
  assert.ok(warnings.some((w) => /prompt_journal=off/.test(w)));
  die1(() => normalizeLegacyConfig({ prompt_journal: 'sometimes' }, { configPath: 'x', warn }), /unsupported legacy prompt_journal/);
  die1(() => normalizeLegacyConfig({ prompt_retention: 'maybe' }, { configPath: 'x', warn }), /invalid prompt_retention/);
});

test('normalizeLegacyConfig: explicit prompt_retention wins, journal key removed, policy merged per key', () => {
  const warnings = [];
  const out = normalizeLegacyConfig(
    { prompt_retention: 'tracked', prompt_journal: 'off', policy: { initiative: 'free' } },
    { configPath: 'x', warn: (w) => warnings.push(w) },
  );
  assert.equal(warnings.length, 0);
  assert.equal(out.prompt_retention, 'tracked');
  assert.equal('prompt_journal' in out, false);
  assert.deepEqual(out.policy, { ...POLICY_DEFAULTS, initiative: 'free' });
  assert.equal(out.depth_max, CONFIG_DEFAULTS.depth_max);
});

// --- schema.js: effectiveFromLayers ---------------------------------------------

test('effectiveFromLayers defaults, local overrides, explicit null/0, policy merge', () => {
  const empty = effectiveFromLayers({}, {});
  assert.deepEqual(empty, { ...CONFIG_DEFAULTS, format_version: undefined });
  const eff = effectiveFromLayers(
    { format_version: 7, depth_max: 1, hand_worker: 'x' },
    { depth_max: 9, budget_usd: null, cell_commits: 'off', prompt_retention: 'off', policy: { agent_push: 'allow' } },
  );
  assert.equal(eff.format_version, 7);
  assert.equal(eff.depth_max, 9);
  assert.equal(eff.budget_usd, null);
  assert.equal(eff.fanout_max, CONFIG_DEFAULTS.fanout_max);
  assert.equal(eff.hand_worker, 'x');
  assert.equal(eff.cell_commits, 'off');
  assert.equal(eff.prompt_retention, 'off');
  assert.deepEqual(eff.policy, { ...POLICY_DEFAULTS, agent_push: 'allow' });
  // a non-object local policy falls back to the defaults
  assert.deepEqual(effectiveFromLayers({}, { policy: 'x' }).policy, POLICY_DEFAULTS);
  assert.deepEqual(effectiveFromLayers({}, { policy: null }).policy, POLICY_DEFAULTS);
  const withHand = effectiveFromLayers({ format_version: 7, hand_worker: 'hw' }, { hand_worker: 'local-hw' });
  assert.equal(withHand.hand_worker, 'local-hw');
});

// --- schema.js: equivalence ------------------------------------------------------

const eqBase = { ...CONFIG_DEFAULTS, format_version: 7 };

test('settingsEquivalent compares each field and policy order-insensitively', () => {
  assert.equal(settingsEquivalent(eqBase, { ...eqBase }), true);
  for (const key of ['depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits', 'prompt_retention']) {
    const other = { ...eqBase, [key]: key === 'budget_usd' ? 1 : key === 'hand_worker' ? 'z' : 'off' };
    assert.equal(settingsEquivalent(eqBase, other), false, key);
  }
  assert.equal(settingsEquivalent(
    { ...eqBase, policy: { a: 1, b: 2 } },
    { ...eqBase, policy: { b: 2, a: 1 } },
  ), true);
  assert.equal(settingsEquivalent({ ...eqBase, policy: { a: 1 } }, { ...eqBase, policy: { a: 2 } }), false);
  // non-object policy takes the canonicalJson else-branch
  assert.equal(settingsEquivalent({ ...eqBase, policy: 'x' }, { ...eqBase, policy: 'x' }), true);
  assert.equal(settingsEquivalent({ ...eqBase, policy: 'x' }, { ...eqBase, policy: 'y' }), false);
  die1(() => assertSettingsEquivalent(eqBase, { ...eqBase, depth_max: 99 }), /not equivalent/);
});

// --- schema.js: planLegacySplit ---------------------------------------------------

const FULL_LEGACY = {
  format_version: 6, depth_max: 2, fanout_max: 3, budget_usd: null, hand_worker: 'hw',
  cell_commits: 'task', policy: { agent_engine: 'allow', initiative: 'reactive' },
  prompt_retention: 'tracked', prompt_journal: 'off',
};

test('planLegacySplit splits a full legacy config into portable and local layers', () => {
  const plan = planLegacySplit({ ...FULL_LEGACY });
  assert.deepEqual(plan.portable, { format_version: 7 });
  assert.deepEqual(plan.local, {
    depth_max: 2, fanout_max: 3, budget_usd: null, hand_worker: 'hw', cell_commits: 'task',
    policy: { agent_engine: 'allow', initiative: 'reactive' }, prompt_retention: 'tracked',
  });
  assert.deepEqual(plan.portableFields, []);
  assert.equal(plan.effective.format_version, 7);
  // owner choice: explicit portable list wins over the private-by-default split
  const chosen = planLegacySplit({ ...FULL_LEGACY }, undefined, ['depth_max', 'budget_usd']);
  assert.deepEqual(chosen.portable, { format_version: 7, depth_max: 2, budget_usd: null });
  assert.deepEqual(chosen.local, {
    fanout_max: 3, hand_worker: 'hw', cell_commits: 'task',
    policy: { agent_engine: 'allow', initiative: 'reactive' }, prompt_retention: 'tracked',
  });
  assert.deepEqual(chosen.portableFields, ['depth_max', 'budget_usd']);
  // owner choice: compact string form is accepted too
  assert.deepEqual(
    planLegacySplit({ ...FULL_LEGACY }, undefined, { portable: 'cell_commits, hand_worker' }).portable,
    { format_version: 7, hand_worker: 'hw', cell_commits: 'task' },
  );
  // defaults/absent keys are omitted from portable
  const minimal = planLegacySplit({ format_version: 6, prompt_journal: 'on' });
  assert.deepEqual(minimal.portable, { format_version: 7 });
  assert.deepEqual(minimal.local, { prompt_retention: 'local' });
  // empty policy object is omitted from local
  assert.deepEqual(planLegacySplit({ policy: {} }).local, {});
  // format_version inside the legacy object is ignored (rewritten to 7)
  assert.equal(planLegacySplit({ format_version: 99, depth_max: 1 }).portable.format_version, 7);
});

test('planLegacySplit refuses unsupported, invalid and non-equivalent legacy configs', () => {
  die1(() => planLegacySplit({ sessions: {} }), /unsupported field\(s\) sessions/);
  die1(() => planLegacySplit({ depth_max: -1 }), /not valid for Ktav migration/);
  die1(() => planLegacySplit({ cell_commits: 'bad' }), /not valid for Ktav migration/);
  die1(() => planLegacySplit({ budget_usd: 'lots' }), /not valid for Ktav migration/);
  die1(() => planLegacySplit({ policy: null }), /policy .* must be an object/);
  die1(() => planLegacySplit({ policy: { bogus: 'x' } }), /Unknown policy key/);
  die1(() => planLegacySplit({ policy: { initiative: 'wild' } }), /Invalid value for policy/);
  die1(() => planLegacySplit({ prompt_journal: 'sometimes' }), /unsupported legacy prompt_journal/);
  die1(() => planLegacySplit({ prompt_retention: 'maybe' }), /invalid prompt_retention/);
  die1(() => planLegacySplit({ ...FULL_LEGACY }, undefined, ['bogus']), /unknown or duplicate portable field/);
  die1(() => planLegacySplit({ ...FULL_LEGACY }, undefined, ['depth_max', 'depth_max']), /unknown or duplicate portable field/);
  die1(() => planLegacySplit({ hand_worker: 3 }), /not valid for Ktav migration/);
  // a portable value that is invalid against the Ktav schema hits the portable-validation catch
  die1(() => planLegacySplit({ depth_max: -1 }, undefined, ['depth_max']), /not valid for Ktav migration/);
  // a getter whose value changes between reads breaks the equivalence proof
  const shifting = {};
  let reads = 0;
  Object.defineProperty(shifting, 'depth_max', { enumerable: true, get: () => (reads++ === 0 ? 3 : 4) });
  die1(() => planLegacySplit(shifting), /not equivalent/);
  // a policy value that is valid on the first read and invalid on the second
  const flip = {};
  let policyReads = 0;
  Object.defineProperty(flip, 'policy', { enumerable: true, get: () => (policyReads++ === 0 ? { agent_push: 'allow' } : { agent_push: 'bogus' }) });
  die1(() => planLegacySplit(flip), /Invalid value for policy/);
});

test('parsePortableFields and resolvePortableChoice validate explicit forms', () => {
  assert.deepEqual(parsePortableFields(undefined), []);
  assert.deepEqual(parsePortableFields('cell_commits, depth_max'), ['depth_max', 'cell_commits']);
  assert.equal(resolvePortableChoice(undefined), null);
  assert.equal(resolvePortableChoice({}), null);
  assert.deepEqual(resolvePortableChoice({ portableFields: ['hand_worker'] }), ['hand_worker']);
  die1(() => parsePortableFields([1]), /comma-separated string or an array/);
  die1(() => resolvePortableChoice(true), /invalid portable-fields selection/);
});

// --- files.js ---------------------------------------------------------------------

function tempDir(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('sha256 hashes strings and buffers identically', () => {
  assert.equal(sha256('hello\n'), sha256(Buffer.from('hello\n', 'utf8')));
  assert.equal(sha256('x').length, 64);
});

test('lstatOrNull returns null on absence and rethrows non-ENOENT errors', (t) => {
  const root = tempDir(t, 'agent-tree-lstat-');
  assert.equal(lstatOrNull(join(root, 'missing')), null);
  const file = join(root, 'f.txt');
  writeFileSync(file, 'x');
  assert.equal(lstatOrNull(file).isFile(), true);
  assert.throws(() => lstatOrNull(join(root, 'bad\0name')), (e) => e.code !== 'ENOENT');
});

test('assertRegularTarget and assertPlainDir refuse unsafe targets', (t) => {
  const root = tempDir(t, 'agent-tree-target-');
  const file = join(root, 'f.txt');
  writeFileSync(file, 'x');
  assert.ok(assertRegularTarget(file, 'f'));
  assert.equal(assertRegularTarget(join(root, 'absent'), 'a'), null);
  const dir = join(root, 'dir');
  mkdirSync(dir);
  die1(() => assertRegularTarget(dir, 'the config'), /symbolic link or not a regular file/);
  die1(() => assertPlainDir(file, 'the metadata directory'), /symbolic link or not a directory/);
  assert.ok(assertPlainDir(dir, 'dir'));
  assert.equal(assertPlainDir(join(root, 'nope'), 'd'), null);
  // symlink branch: same refusal line, covered only where the platform allows
  const link = join(root, 'link.txt');
  let linked = false;
  try { symlinkSync(file, link); linked = true; } catch { /* no privilege */ }
  if (linked) die1(() => assertRegularTarget(link, 'f'), /symbolic link/);
});

test('readRegularText reads regular files, returns null when absent and refuses unsafe targets', (t) => {
  const root = tempDir(t, 'agent-tree-read-');
  const file = join(root, 'f.txt');
  assert.equal(readRegularText(file, 'f'), null);
  writeFileSync(file, 'body');
  assert.equal(readRegularText(file, 'f'), 'body');
  die1(() => readRegularText(file, 'f', () => { throw new Error('injected'); }), /could not be read/);
  const dir = join(root, 'dir');
  mkdirSync(dir);
  die1(() => readRegularText(dir, 'd'), /not a regular file/);
});

test('writeTextAtomicSafe writes atomically, refuses unsafe targets and cleans up on failure', (t) => {
  const root = tempDir(t, 'agent-tree-atomic-');
  const file = join(root, 'f.txt');
  writeTextAtomicSafe(file, 'one');
  assert.equal(readFileSync(file, 'utf8'), 'one');
  writeTextAtomicSafe(file, 'two', { mode: 0o644 });
  assert.equal(readFileSync(file, 'utf8'), 'two');
  if (process.platform !== 'win32') assert.equal((stat(file).mode & 0o777), 0o644);
  assert.throws(() => writeTextAtomicSafe(file, 42), TypeError);
  const dir = join(root, 'dir');
  mkdirSync(dir);
  die1(() => writeTextAtomicSafe(dir, 'x'), /not a regular file/);
  function stat(p) { return lstatOrNull(p); }

  // EEXIST x5 -> unique-temp refusal
  let eexistCalls = 0;
  die1(() => writeTextAtomicSafe(file, 'x', { deps: { ...baseDeps(), openSync: () => { eexistCalls++; const e = new Error('exists'); e.code = 'EEXIST'; throw e; } } }), /unique temporary/);
  assert.equal(eexistCalls, 5);
  // EACCES -> rethrown
  assert.throws(() => writeTextAtomicSafe(file, 'x', { deps: { ...baseDeps(), openSync: () => { const e = new Error('no'); e.code = 'EACCES'; throw e; } } }), /no/);
  // writeFileSync failure -> close/unlink cleanup and rethrow; closeSync in catch may also throw
  let unlinked = false;
  assert.throws(() => writeTextAtomicSafe(file, 'x', { deps: { ...baseDeps(), writeFileSync: () => { throw new Error('boom'); }, unlinkSync: (path) => { unlinked = true; unlinkSync(path); }, closeSync: (fd) => { closeSync(fd); throw new Error('late'); } } }), /boom/);
  assert.equal(unlinked, true);
  assert.equal(readFileSync(file, 'utf8'), 'two');
  // renameSync failure -> temp cleanup; unlinkSync throwing is ignored
  let cleanupAttempts = 0;
  assert.throws(() => writeTextAtomicSafe(file, 'x', { deps: { ...baseDeps(), renameSync: () => { throw new Error('mv'); }, unlinkSync: (path) => { cleanupAttempts++; unlinkSync(path); throw new Error('rm'); } } }), /mv/);
  assert.equal(cleanupAttempts, 1);
  // success path records open/write/close/rename in order and passes the mode
  const calls = [];
  const realOpen = openSync;
  writeTextAtomicSafe(file, 'three', {
    mode: 0o640,
    deps: {
      lstatSync: (p) => lstatOrNull(p),
      openSync: (p, flag, mode) => { calls.push(['open', mode]); return realOpen(p, flag, mode); },
      writeFileSync: (fd, text, enc) => { calls.push(['write', text]); writeFileSync(fd, text, enc); },
      closeSync: (fd) => { calls.push(['close']); closeSync(fd); },
      renameSync: (a, b) => { calls.push(['rename']); renameSync(a, b); },
      unlinkSync,
    },
  });
  assert.equal(readFileSync(file, 'utf8'), 'three');
  assert.deepEqual(calls.map(([step]) => step), ['open', 'write', 'close', 'rename']);
  assert.equal(calls[0][1], 0o640);

  function baseDeps() {
    return {
      lstatSync: (p) => lstatOrNull(p), openSync, writeFileSync, closeSync, renameSync, unlinkSync,
    };
  }
});

test('removeRegularFile removes regular files, reports absence and refuses non-files', (t) => {
  const root = tempDir(t, 'agent-tree-remove-');
  assert.equal(removeRegularFile(join(root, 'gone'), 'g'), false);
  const file = join(root, 'f.txt');
  writeFileSync(file, 'x');
  assert.equal(removeRegularFile(file, 'f'), true);
  assert.equal(lstatOrNull(file), null);
  const dir = join(root, 'dir');
  mkdirSync(dir);
  die1(() => removeRegularFile(dir, 'd'), /not a regular file/);
});

// --- fence.js ----------------------------------------------------------------------

test('fence helpers parse, refuse and compare the format fence', () => {
  assert.equal(fenceText(), JSON.stringify({ format_version: 7 }, null, 2) + '\n');
  assert.equal(fenceText(6), JSON.stringify({ format_version: 6 }, null, 2) + '\n');
  assert.equal(parseFenceText(fenceText(8), 'f'), 8);
  die1(() => parseFenceText('{oops', 'f'), /Invalid format fence/);
  die1(() => parseFenceText('null', 'f'), /expected a JSON object/);
  die1(() => parseFenceText('[1]', 'f'), /expected a JSON object/);
  die1(() => parseFenceText('"x"', 'f'), /expected a JSON object/);
  die1(() => parseFenceText('{"a":1,"format_version":2}', 'f'), /exactly one key/);
  die1(() => parseFenceText('{"other":1}', 'f'), /exactly one key/);
  die1(() => parseFenceText('{"format_version":1.5}', 'f'), /non-negative integer/);
  die1(() => parseFenceText('{"format_version":-1}', 'f'), /non-negative integer/);
  assert.equal(assertFenceMatches(7, 7, 'f'), 7);
  die1(() => assertFenceMatches(6, 7, 'f'), /records format 6 but config\.ktav records 7/);
});

test('settings index re-exports the public surface', () => {
  assert.equal(settingsIndex.parseConfigKtav, parseConfigKtav);
  assert.equal(settingsIndex.fenceText, fenceText);
  assert.equal(typeof settingsIndex.applyConfigChanges, 'function');
  assert.equal(typeof settingsIndex.rollbackSettingsMigration, 'function');
});
