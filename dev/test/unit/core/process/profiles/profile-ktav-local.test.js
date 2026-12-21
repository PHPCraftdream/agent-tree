// Task #81 §4: pure tests for the portable Ktav profile (agent.ktav) and the
// local.ktav address-section layer: profile-ktav parse/serialize, settings
// schema local sections + normalizeLocalLayer, and local-settings read/
// extract/strip/apply/merge/edit/write.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-local-');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let ktavMod, schema, ls, metaLocal;
before(async () => {
  ktavMod = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  ls = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js');
  metaLocal = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta/local.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const LK = join(A, '_meta', 'local.ktav');
const reset = () => rmSync(A, { recursive: true, force: true });
const seed7 = (local = {}) => { reset(); writeKtavTreeConfig(A, { local }); };
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const node1 = (over = {}) => ({ schema_version: 1, id: UUID, role: 'worker', state: 'active', ...over });

// --- profile-ktav ----------------------------------------------------------------

test('parseProfileKtav accepts schema 1 and 2 ktav profiles and dies on bad source', async () => {
  const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  const good = ktavMod.parseProfileKtav(ktav.serializeKtav(node1()), 'agent.ktav at one');
  assert.equal(good.id, UUID);
  const two = ktavMod.parseProfileKtav(
    ktav.serializeKtav({ schema_version: 2, id: UUID, role: 'w', state: 'retired', competencies: ['a'], boundaries: [] }),
    'agent.ktav at one');
  assert.deepEqual(two.competencies, ['a']);
  die1(() => ktavMod.parseProfileKtav('not: [valid', 'agent.ktav at one'), /Invalid Ktav profile/);
  die1(() => ktavMod.parseProfileKtav(ktav.serializeKtav({ schema_version: 1, id: 'nope', role: 'w', state: 'active' }), 'agent.ktav at one'),
    /Unknown agent.ktav schema/);
});

test('serializeProfileObject round-trips and refuses invalid profiles', async () => {
  const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  const text = ktavMod.serializeProfileObject(node1());
  assert.deepEqual(ktavMod.parseProfileKtav(text, 'x'), node1());
  die1(() => ktavMod.serializeProfileObject({ ...node1(), state: 'zombie' }), /Invalid Ktav profile for/);
  die1(() => ktavMod.serializeProfileObject({ ...node1(), schema_version: 2 }), /Invalid Ktav profile for/);
});

// --- settings schema local sections ----------------------------------------------

test('normalizeLocalLayer canonicalizes camelCase backendOpts and keeps valid layers', async () => {
  const out = schema.normalizeLocalLayer({
    depth_max: 0,
    one: {
      model: null,
      limits: { depth_max: 2, fanout_max: 3, budget_usd: null },
      sessions: { main: { backend: 'claude', backendOpts: { timeout: 5 } }, side: { backend: 'claude' } },
    },
  });
  assert.deepEqual(out.one.sessions.main, { backend: 'claude', backend_opts: { timeout: 5 } });
  assert.deepEqual(out.one.sessions.side, { backend: 'claude' });
  assert.equal(out.one.model, null);
  assert.equal(out.depth_max, 0);
});

test('normalizeLocalLayer refusals: non-object layer, bad section, bad session, both opts, bad opts, bad timeout', () => {
  die1(() => schema.normalizeLocalLayer(null), /must be a plain object/);
  die1(() => schema.normalizeLocalLayer([1]), /must be a plain object/);
  die1(() => schema.normalizeLocalLayer({ one: null }), /section one must be a plain object/);
  die1(() => schema.normalizeLocalLayer({ one: { sessions: { main: null } } }), /session main in one must be a plain object/);
  die1(() => schema.normalizeLocalLayer({ one: { sessions: { main: { backend_opts: {}, backendOpts: {} } } } }), /both backend_opts and backendOpts/);
  die1(() => schema.normalizeLocalLayer({ one: { sessions: { main: { backend_opts: 5 } } } }), /not a plain object/);
  die1(() => schema.normalizeLocalLayer({ one: { sessions: { main: { backend_opts: { timeout: true } } } } }), /timeout that is not a string or finite number/);
});

test('parseLocalKtav/serializeLocalObject wrap failures as Invalid Ktav configuration', async () => {
  const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  die1(() => schema.parseLocalKtav('garbage {', 'local.ktav'), /Invalid Ktav configuration in local.ktav/);
  die1(() => schema.parseLocalKtav('policy: []', 'local.ktav'), /Invalid Ktav configuration in local.ktav/);
  const text = schema.serializeLocalObject({ one: { model: 'm' } });
  assert.deepEqual(schema.parseLocalKtav(text, 'local.ktav'), { one: { model: 'm' } });
  // validate-before-normalize: a section key that is not a valid address dies.
  die1(() => schema.serializeLocalObject({ _meta: { model: 'm' } }), /local.ktav/);
  die1(() => schema.serializeLocalObject({ one: { sessions: { s: { backend_opts: { timeout: null } } } } }), /local.ktav/);
  assert.equal(typeof ktav.serializeKtav({ a: 1 }), 'string');
});

test('LOCAL_* schema constants and LOCAL_TREE_KEYS are exported', () => {
  assert.deepEqual(schema.LOCAL_TREE_KEYS, ls.LOCAL_TREE_KEYS);
  assert.equal(schema.LOCAL_SESSION_SCHEMA.type, 'object');
  assert.ok(schema.LIMITS_SECTION_SCHEMA.fields.depth_max);
  assert.ok(schema.LOCAL_ACTIVATION_SCHEMA.fields.backend);
  assert.equal(schema.LOCAL_KTAV_SCHEMA.additional, schema.LOCAL_SECTION_SCHEMA);
  assert.equal(schema.LOCAL_SECTION_SCHEMA.fields.sessions.additional, schema.LOCAL_SESSION_SCHEMA);
  assert.ok(schema.LOCAL_SESSION_SCHEMA.fields.backend && schema.LOCAL_SESSION_SCHEMA.fields.backend_opts && schema.LOCAL_SESSION_SCHEMA.fields.backendOpts);
});

// --- local-settings ---------------------------------------------------------------

test('isKtavSettingsTree: false when absent, true on format 7, dies on newer format', async () => {
  reset();
  assert.equal(ls.isKtavSettingsTree(A), false);
  seed7();
  assert.equal(ls.isKtavSettingsTree(A), true);
  const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  writeFileSync(join(A, 'config.ktav'), ktav.serializeKtav({ format_version: 8 }));
  writeFileSync(join(A, '_meta', 'config.json'), JSON.stringify({ format_version: 8 }, null, 2) + '\n');
  die1(() => ls.isKtavSettingsTree(A), /newer than this engine/);
  seed7();
});

test('assertLocalSectionAddress: valid passes, tree-key and invalid addresses die', () => {
  assert.equal(ls.assertLocalSectionAddress('a/b'), 'a/b');
  die1(() => ls.assertLocalSectionAddress('policy'), /collides with a tree setting/);
  die1(() => ls.assertLocalSectionAddress('a//b'), /address/i);
});

test('readLocalSection: absent, present, malformed', () => {
  seed7();
  assert.equal(ls.readLocalSection('one', { root: A }), null);
  writeFileSync(LK, schema.serializeLocalObject({ one: { model: 'm' }, policy: { agent_push: 'allow' } }));
  assert.deepEqual(ls.readLocalSection('one', { root: A }), { model: 'm' });
  assert.equal(ls.readLocalSection('two', { root: A }), null);
  assert.equal(ls.readLocalSection('policy', { root: A }), null);
  writeFileSync(LK, 'garbage {');
  die1(() => ls.readLocalSection('one', { root: A }), /local.ktav/);
  seed7();
});

test('readLocalSection refuses an unsafe settings layout instead of reading it as absent', () => {
  seed7({ one: { model: 'm' } });
  assert.deepEqual(ls.readLocalSection('one', { root: A }), { model: 'm' });
  rmSync(LK, { recursive: true, force: true });
  mkdirSync(LK, { recursive: true });
  die1(() => ls.readLocalSection('one', { root: A }), /local\.ktav/);
  seed7({ one: { model: 'm' } });
  rmSync(join(A, 'config.ktav'), { recursive: true, force: true });
  mkdirSync(join(A, 'config.ktav'), { recursive: true });
  die1(() => ls.readLocalSection('one', { root: A }), /config\.ktav/);
  seed7({ one: { model: 'm' } });
  const fence = join(A, '_meta', 'config.json');
  rmSync(fence, { recursive: true, force: true });
  mkdirSync(fence, { recursive: true });
  die1(() => ls.readLocalSection('one', { root: A }), /config\.json/);
  // The overlay readMeta uses refuses too — the section is never treated as absent.
  seed7({ one: { model: 'm' } });
  rmSync(LK, { recursive: true, force: true });
  mkdirSync(LK, { recursive: true });
  die1(() => metaLocal.overlayLocalSettings('one', { address: 'one' }), /local\.ktav/);
  // A legacy tree (no Ktav settings files) has no local section.
  reset();
  mkdirSync(join(A, '_meta'), { recursive: true });
  writeFileSync(join(A, '_meta', 'config.json'), '{"depth_max":4}\n');
  assert.equal(ls.readLocalSection('one', { root: A }), null);
});

test('extractLocalSection: null, empty, scalars+objects, null model, camel sessions', () => {
  assert.equal(ls.extractLocalSection(null), null);
  assert.equal(ls.extractLocalSection('text'), null);
  assert.equal(ls.extractLocalSection({ role: 'x' }), null);
  const meta = {
    model: null, effort: 'high', restored_from_profile: true, restored_portable_state: 'active',
    limits: { depth_max: 3 }, policy: { agent_push: 'allow' },
    local_activation: { backend: 'claude', model: 'm', depth_max: 1, fanout_max: 1, budget_usd: 0 },
    sessions: { main: { id: 's', title: 'main', backend: 'claude', backendOpts: { timeout: 9 } }, other: { id: 'o' } },
  };
  const section = ls.extractLocalSection(meta);
  assert.deepEqual(section, {
    model: null, effort: 'high', restored_from_profile: true, restored_portable_state: 'active',
    limits: { depth_max: 3 }, policy: { agent_push: 'allow' },
    local_activation: { backend: 'claude', model: 'm', depth_max: 1, fanout_max: 1, budget_usd: 0 },
    sessions: { main: { backend: 'claude', backend_opts: { timeout: 9 } } },
  });
});

test('stripLocalSection removes moved fields and keeps non-backend session fields', () => {
  const meta = {
    model: 'm', limits: { a: 1 }, role: 'r', sessions: { main: { id: 's', backend: 'b', backendOpts: { t: 1 }, keep: 'yes' } },
  };
  const out = ls.stripLocalSection(meta);
  assert.deepEqual(out, { role: 'r', sessions: { main: { id: 's', keep: 'yes' } } });
  assert.deepEqual(meta.sessions.main, { id: 's', backend: 'b', backendOpts: { t: 1 }, keep: 'yes' }); // untouched
  const noSessions = ls.stripLocalSection({ model: 'm', role: 'r' });
  assert.deepEqual(noSessions, { role: 'r' });
});

test('applyLocalSection overlays and refuses scalar/limits/policy/local_activation conflicts', () => {
  const base = () => ({ role: 'r', model: 'm', limits: { depth_max: 1 }, policy: { agent_push: 'allow' },
    local_activation: { backend: 'claude', extra: 0 } });
  const baseNoActivation = () => { const b = base(); delete b.local_activation; return b; };
  die1(() => ls.applyLocalSection(base(), { local_activation: { fanout_max: 2 } }, 'one'), /on local_activation/);
  const ok = ls.applyLocalSection(baseNoActivation(), { model: 'm', limits: { depth_max: 1 }, policy: { agent_push: 'allow' },
    local_activation: { fanout_max: 2 } }, 'one');
  assert.equal(ok.model, 'm');
  assert.deepEqual(ok.local_activation, { fanout_max: 2 });
  die1(() => ls.applyLocalSection(base(), { model: 'other' }, 'one'), /disagree for one on model/);
  die1(() => ls.applyLocalSection(base(), { limits: 5 }, 'one'), /on limits/);
  die1(() => ls.applyLocalSection(base(), { limits: { depth_max: 9 } }, 'one'), /on limits.depth_max/);
  die1(() => ls.applyLocalSection(base(), { policy: { agent_push: 'deny' } }, 'one'), /on policy\.agent_push/);
  die1(() => ls.applyLocalSection(base(), { local_activation: 7 }, 'one'), /on local_activation/);
  die1(() => ls.applyLocalSection(base(), { local_activation: { backend: 'other' } }, 'one'), /on local_activation/);
  const equal = ls.applyLocalSection(base(), { local_activation: { extra: 0, backend: 'claude' } }, 'one');
  assert.deepEqual(equal.local_activation, { extra: 0, backend: 'claude' });
});

test('applyLocalSection session handling: missing runtime, backend conflict, opts equal/nonplain/diff, snake opts', () => {
  const withSession = () => ({ sessions: { main: { id: 's', backend: 'claude', backendOpts: { timeout: 5 } } } });
  die1(() => ls.applyLocalSection({}, { sessions: { main: { backend: 'claude' } } }, 'one'), /no local session runtime/);
  die1(() => ls.applyLocalSection({ sessions: null }, { sessions: { main: { backend: 'claude' } } }, 'one'), /no local session runtime/);
  die1(() => ls.applyLocalSection(withSession(), { sessions: { main: { backend: 'other' } } }, 'one'), /sessions.main.backend/);
  const same = ls.applyLocalSection(withSession(), { sessions: { main: { backend: 'claude', backend_opts: { timeout: 5 } } } }, 'one');
  assert.deepEqual(same.sessions.main, { id: 's', backend: 'claude', backendOpts: { timeout: 5 } });
  die1(() => ls.applyLocalSection(withSession(), { sessions: { main: { backend_opts: { timeout: 6 } } } }, 'one'), /sessions.main.backendOpts/);
  die1(() => ls.applyLocalSection({ sessions: { main: { backendOpts: 5 } } }, { sessions: { main: { backend_opts: {} } } }, 'one'), /sessions.main.backendOpts/);
  const snake = ls.applyLocalSection({ sessions: { main: { id: 's' } } }, { sessions: { main: { backend_opts: { timeout: '5s' } } } }, 'one');
  assert.deepEqual(snake.sessions.main, { id: 's', backendOpts: { timeout: '5s' } });
});

test('mergeLocalSections merges scalars, objects and sessions without mutating inputs', () => {
  const base = { model: 'a', limits: { depth_max: 1 }, sessions: { main: { backend: 'claude' } }, keep: 1 };
  const patch = { model: 'b', limits: { fanout_max: 2 }, sessions: { main: { backend_opts: { t: 1 } }, side: { backend: 'claude' } } };
  const out = ls.mergeLocalSections(base, patch);
  assert.deepEqual(out, {
    model: 'b', keep: 1,
    limits: { depth_max: 1, fanout_max: 2 },
    sessions: { main: { backend: 'claude', backend_opts: { t: 1 } }, side: { backend: 'claude' } },
  });
  assert.deepEqual(base, { model: 'a', limits: { depth_max: 1 }, sessions: { main: { backend: 'claude' } }, keep: 1 });
  const sparse = ls.mergeLocalSections({ limits: 5 }, { limits: { depth_max: 2 }, sessions: { s: { backend: 'claude' } } });
  assert.deepEqual(sparse.limits, { depth_max: 2 });
  assert.deepEqual(sparse.sessions, { s: { backend: 'claude' } });
});

test('applyLocalSectionEdit: null source, absent address insert, scalar/object splices with comments kept', async () => {
  const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  const fresh = ls.applyLocalSectionEdit(null, 'one', { model: 'm', limits: { depth_max: 1 } });
  assert.deepEqual(schema.parseLocalKtav(fresh, 'x').one, { model: 'm', limits: { depth_max: 1 } });
  die1(() => ls.applyLocalSectionEdit(null, 'policy', { model: 'm' }), /collides with a tree setting/);

  const withComments = [
    '## header comment',
    'one:',
    '  ## keep me',
    '  model: old',
    '  limits:',
    '    depth_max: 1',
    'sessions:',
    '  main:',
    '    backend: claude',
    'backend_comment: no',
  ].join('\n');
  // First insert the section programmatically so ktav syntax is guaranteed valid.
  let source = schema.serializeLocalObject({ one: { model: 'old', limits: { depth_max: 1 } } });
  const edited = ls.applyLocalSectionEdit(source, 'one', { model: 'new', effort: 'high', limits: { depth_max: 2, fanout_max: 4 } });
  const parsed = schema.parseLocalKtav(edited, 'x');
  assert.equal(parsed.one.model, 'new');
  assert.deepEqual(parsed.one.limits, { depth_max: 2, fanout_max: 4 });
  // Comments survive a splice on a commented source: insert a valid comment
  // line before the field line (never between the key and its opening brace)
  // and prove the fixture parses before and after the edit.
  const commented = source.replace(/^(\s*)model: old$/m, '$1## keep me\n$1model: old');
  assert.deepEqual(schema.parseLocalKtav(commented, 'x'), schema.parseLocalKtav(source, 'x'));
  assert.ok(commented.includes('## keep me'));
  const edited2 = ls.applyLocalSectionEdit(commented, 'one', { model: 'new2' });
  const parsed2 = schema.parseLocalKtav(edited2, 'x');
  assert.equal(parsed2.one.model, 'new2');
  assert.equal(parsed2.one.limits.depth_max, 1);
  assert.ok(edited2.includes('## keep me'));
  assert.equal(typeof ktav.serializeKtav({ a: 1 }), 'string');
});

test('applyLocalSectionEdit: empty vs nonempty group branches, sessions insert and leaf edits, final validation', () => {
  // Existing section WITHOUT a limits group: insert whole branch.
  let source = schema.serializeLocalObject({ one: { model: 'm' } });
  let out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { limits: { depth_max: 3 } }), 'x');
  assert.deepEqual(out.one.limits, { depth_max: 3 });
  // Existing EMPTY group + nonempty patch: insert whole branch once.
  source = schema.serializeLocalObject({ one: { model: 'm', limits: {} } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { limits: { depth_max: 4 } }), 'x');
  assert.deepEqual(out.one.limits, { depth_max: 4 });
  // Existing EMPTY group + section key absent from patch: no-op, still valid.
  source = schema.serializeLocalObject({ one: { model: 'm', limits: {} } });
  const emptyNoop = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { model: 'm' }), 'x');
  assert.deepEqual(emptyNoop, schema.parseLocalKtav(source, 'x'));
  // Nonempty group: per-leaf edits.
  source = schema.serializeLocalObject({ one: { model: 'm', limits: { depth_max: 1 } } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { limits: { depth_max: 5, budget_usd: 2 } }), 'x');
  assert.deepEqual(out.one.limits, { depth_max: 5, budget_usd: 2 });
  // Sessions group absent: insert whole groups.
  source = schema.serializeLocalObject({ one: { model: 'm' } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { sessions: { main: { backend: 'claude', backend_opts: { timeout: 1 } } } }), 'x');
  assert.deepEqual(out.one.sessions.main, { backend: 'claude', backend_opts: { timeout: 1 } });
  // Existing session without backend_opts: replace whole opts object.
  source = schema.serializeLocalObject({ one: { sessions: { main: { backend: 'claude' } } } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { sessions: { main: { backend_opts: { timeout: 2 } } } }), 'x');
  assert.deepEqual(out.one.sessions.main, { backend: 'claude', backend_opts: { timeout: 2 } });
  // Existing session with nonempty backend_opts: per-leaf update.
  source = schema.serializeLocalObject({ one: { sessions: { main: { backend: 'claude', backend_opts: { timeout: 1 } } } } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { sessions: { main: { backend_opts: { timeout: 3, 'policy-unenforced': 'ack' } } } }), 'x');
  assert.deepEqual(out.one.sessions.main.backend_opts, { timeout: 3, 'policy-unenforced': 'ack' });
  // Empty backend_opts patch on an existing nonempty group: replace with empty.
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { sessions: { main: { backend_opts: {} } } }), 'x');
  assert.deepEqual(out.one.sessions.main.backend_opts, {});
  // Session absent inside an existing group: insert the session.
  source = schema.serializeLocalObject({ one: { sessions: { main: { backend: 'claude' } } } });
  out = schema.parseLocalKtav(ls.applyLocalSectionEdit(source, 'one', { sessions: { side: { backend: 'claude' } } }), 'x');
  assert.deepEqual(out.one.sessions.side, { backend: 'claude' });
  // Final validation: the resulting source must parse back identically.
  const final = ls.applyLocalSectionEdit(source, 'one', { model: 'mm' });
  assert.deepEqual(schema.parseLocalKtav(final, 'x').one.model, 'mm');
});

test('writeLocalSection: dies without a tree, writes and preserves tree keys and other sections', () => {
  reset();
  die1(() => ls.writeLocalSection('one', { model: 'm' }, { root: A }), /no Ktav tree configuration/);
  seed7({ depth_max: 2, policy: { agent_push: 'allow' } });
  ls.writeLocalSection('one', { model: 'm', sessions: { main: { backend: 'claude' } } }, { root: A });
  const treeText = readFileSync(LK, 'utf8');
  const parsed = schema.parseLocalKtav(treeText, 'x');
  assert.deepEqual(parsed.one, { model: 'm', sessions: { main: { backend: 'claude' } } });
  assert.equal(parsed.depth_max, 2);
  assert.deepEqual(parsed.policy, { agent_push: 'allow' });
  // Second write merges into the existing section.
  ls.writeLocalSection('one', { effort: 'high' }, { root: A });
  assert.deepEqual(schema.parseLocalKtav(readFileSync(LK, 'utf8'), 'x').one.effort, 'high');
});
