// Unit coverage of the portable-profile refusals no installed-copy e2e run counts:
// `profile update` identity/passport guards, schema bounds, `profile configure`
// flag checks, `profile export` conflict/owner-confirmation rows, node.json
// removal and `profile restore` parent-passport validation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const project = mkdtempSync(join(tmpdir(), 'agent-tree-profile-gaps-'));
const agents = join(project, '.agents');
process.argv = [process.execPath, 'unit', 'profile', '--agents-root', agents];
const lib = '../../../../../../skills/agent-new/assets/lib/';
const { makeAgent } = await import('../../../../helpers/interface/cli.js');
const { args } = await import(`${lib}foundation/state.js`);
const { cmdProfileUpdate } = await import(`${lib}work/profiles/profile-update.js`);
const { cmdProfileConfigure } = await import(`${lib}work/profile-configure.js`);
const { cmdProfile, removeNodeProfile, readPortableNodeProfileFile } = await import(`${lib}work/profile-export.js`);
const { cmdProfileRestore } = await import(`${lib}work/profile-restore.js`);
const { NODE_PROFILE_SCHEMA_VERSION, validatePortableList, parsePortableList }
  = await import(`${lib}work/profiles/profile-schema.js`);

test.after(() => rmSync(project, { recursive: true, force: true }));

const ID = '12345678-1234-4234-8234-123456789abc';
const OTHER_ID = 'aaaaaaaa-1234-4234-8234-123456789abc';
const profileBody = (overrides = {}) => ({
  schema_version: NODE_PROFILE_SCHEMA_VERSION, id: ID, role: 'worker', state: 'active',
  competencies: [], boundaries: [], ...overrides,
});
function profileAt(root, address, overrides) {
  const directory = join(root, ...address.split('/'));
  mkdirSync(directory, { recursive: true });
  const body = profileBody(overrides);
  writeFileSync(join(directory, 'node.json'), `${JSON.stringify(body, null, 2)}\n`);
  return body;
}
const passportPath = (address) => join(agents, '_meta', ...address.split('/'), 'passport.json');
function editPassport(address, change) {
  const passport = JSON.parse(readFileSync(passportPath(address), 'utf8'));
  writeFileSync(passportPath(address), JSON.stringify({ ...passport, ...change }, null, 2));
}
const live = (address, extra = {}) => {
  makeAgent(project, address, { role: 'worker', state: 'live', competencies: [], boundaries: [], ...extra });
  return profileAt(agents, address);
};
const update = (parsedArgs, extra = {}) => cmdProfileUpdate({ parsedArgs, root: agents, output: () => {}, ...extra });
const body = { competencies: 'a', boundaries: '' };

test('profile update refuses a malformed command line before reading any state', () => {
  assert.throws(() => update({ _: ['update'] }), /Usage: profile update/);
  assert.throws(() => update({ _: ['other', 'upd-a'] }), /Usage: profile update/);
  assert.throws(() => update({ _: ['update', 'upd-a', 'extra'] }), /Usage: profile update/);
  assert.throws(() => update({ _: ['update', 'upd-a'], competencies: 'x' }), /requires both --competencies and --boundaries/);
  assert.throws(() => update({ _: ['update', 'upd-a'], boundaries: 'x' }), /requires both --competencies and --boundaries/);
});

test('profile update refuses a passport that disagrees with node.json, writing nothing', () => {
  live('conflict-id', { node_id: OTHER_ID });
  assert.throws(() => update({ _: ['update', 'conflict-id'], ...body }), /identity conflicts with node\.json/);
  live('conflict-fields', { competencies: ['x'] });
  assert.throws(() => update({ _: ['update', 'conflict-fields'], ...body }), /passport fields conflict with node\.json/);
});

test('profile update refuses a changed profile identity and a passport that moved during the update', () => {
  live('swap-id');
  const swapped = () => ({ id: OTHER_ID, role: 'worker', competencies: [], boundaries: [] });
  assert.throws(() => update({ _: ['update', 'swap-id'], ...body }, { update: swapped }), /profile identity changed during update/);
  live('swap-comp');
  const fields = () => { editPassport('swap-comp', { competencies: ['late'] }); return profileBody(); };
  assert.throws(() => update({ _: ['update', 'swap-comp'], ...body }, { update: fields }),
    /passport fields changed during portable profile update/);
  live('swap-node');
  const node = () => { editPassport('swap-node', { node_id: OTHER_ID }); return profileBody(); };
  assert.throws(() => update({ _: ['update', 'swap-node'], ...body }, { update: node }), /passport identity conflicts with node\.json/);
});

test('profile update reports the counts in text form and in the returned result', () => {
  live('ok-text');
  const lines = [];
  const result = update({ _: ['update', 'ok-text'], competencies: 'a; b', boundaries: 'c' }, { output: (line) => lines.push(line) });
  assert.deepEqual(result, { address: 'ok-text', status: 'updated', competencies_count: 2, boundaries_count: 1 });
  assert.deepEqual(lines, ['Updated portable specialist profile for ok-text (2 competencies, 1 boundaries).']);
  assert.deepEqual(JSON.parse(readFileSync(join(agents, 'ok-text', 'node.json'), 'utf8')).competencies, ['a', 'b']);
});

test('portable list bounds refuse padded or non-string entries and an oversized value', () => {
  assert.throws(() => validatePortableList([' padded'], 'competencies'), /each entry must be plain text/);
  assert.throws(() => validatePortableList([5], 'boundaries'), /each entry must be plain text/);
  assert.throws(() => parsePortableList('x'.repeat(3600), 'competencies'), /must fit at most/);
  assert.deepEqual(parsePortableList('', 'boundaries'), []);
});

test('profile configure needs every explicit flag', () => {
  for (const key of Object.keys(args)) if (key !== 'agents-root') delete args[key];
  Object.assign(args, { _: ['configure', 'cfg-a'], backend: 'claude', model: 'm', 'depth-max': '2', 'fanout-max': '2' });
  assert.throws(() => cmdProfileConfigure(), /requires explicit --backend, --model, --depth-max N, --fanout-max N and --budget N/);
});

test('profile export reports a passport/node.json field conflict', () => {
  const conflict = join(project, 'export-conflict');
  mkdirSync(join(conflict, '_meta', 'pc'), { recursive: true });
  writeFileSync(join(conflict, '_meta', 'pc', 'passport.json'), JSON.stringify({ role: 'worker', state: 'live', competencies: [], boundaries: [] }));
  profileAt(conflict, 'pc', { competencies: ['x'] });
  assert.throws(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': conflict }, output: () => {} }),
    /Passport fields conflict with node\.json for pc/);

});

test('removeNodeProfile unlinks only an unchanged profile', () => {
  const root = join(project, 'remove-tree');
  const profile = profileAt(root, 'rm-me');
  assert.equal(removeNodeProfile('rm-me', { ...profile, role: 'changed' }, { root }), false);
  assert.equal(existsSync(join(root, 'rm-me', 'node.json')), true);
  assert.equal(removeNodeProfile('rm-me', profile, { root }), true);
  assert.equal(existsSync(join(root, 'rm-me', 'node.json')), false);
  assert.equal(removeNodeProfile('rm-me', profile, { root }), false);
});

test('profile restore refuses an unreadable local parent passport', () => {
  const tree = join(project, 'restore-tree');
  profileAt(tree, 'branch/child', { role: 'child' });
  mkdirSync(join(tree, '_meta', 'branch'), { recursive: true });
  writeFileSync(join(tree, '_meta', 'config.json'), JSON.stringify({ format_version: 6, prompt_retention: 'local' }));
  writeFileSync(join(tree, '_meta', 'branch', 'passport.json'), '{not json');
  assert.throws(() => cmdProfileRestore({ _: ['restore'], 'agents-root': tree, check: true }, () => {}),
    /Invalid local parent passport for branch\/child/);
});

test('readPortableNodeProfileFile returns the validated profile of a cell', () => {
  const root = join(project, 'read-tree');
  const profile = profileAt(root, 'rp', { competencies: ['a'] });
  assert.deepEqual(readPortableNodeProfileFile(join(root, 'rp', 'node.json'), 'rp'), profile);
  assert.equal(readPortableNodeProfileFile(join(root, 'missing', 'node.json'), 'missing'), null);
});

test('profile restore compares an existing local passport entry by entry', () => {
  const localTree = (name, passport) => {
    const tree = join(project, name);
    profileAt(tree, 'solo', { competencies: ['a'], boundaries: ['b'] });
    mkdirSync(join(tree, '_meta', 'solo'), { recursive: true });
    writeFileSync(join(tree, '_meta', 'config.json'), JSON.stringify({ format_version: 6, prompt_retention: 'local' }));
    writeFileSync(join(tree, '_meta', 'solo', 'passport.json'), JSON.stringify({
      address: 'solo', role: 'worker', node_id: ID, state: 'live', competencies: ['a'], boundaries: ['b'], ...passport,
    }));
    return tree;
  };
  const same = cmdProfileRestore({ _: ['restore'], 'agents-root': localTree('restore-same', {}), check: true }, () => {});
  assert.deepEqual(same.nodes.map((node) => node.address), ['solo']);
  assert.throws(() => cmdProfileRestore({ _: ['restore'], 'agents-root': localTree('restore-comp', { competencies: ['z'] }), check: true }, () => {}),
    /Conflicting local passport for solo/);
  assert.throws(() => cmdProfileRestore({ _: ['restore'], 'agents-root': localTree('restore-bound', { boundaries: ['z'] }), check: true }, () => {}),
    /Conflicting local passport for solo/);
});
