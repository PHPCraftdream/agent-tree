import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeAgent, runCli, withTempProject,
} from '../../../helpers/interface/cli.js';
import { cmdProfile } from '../../../../../skills/agent-new/assets/lib/work/profile-export.js';
import { cmdProfileRestore } from '../../../../../skills/agent-new/assets/lib/work/profile-restore.js';
import { cmdProfileUpdate } from '../../../../../skills/agent-new/assets/lib/work/profiles/profile-update.js';
import { NODE_PROFILE_SCHEMA_VERSION } from '../../../../../skills/agent-new/assets/lib/work/profiles/profile-schema.js';

const PROFILE_ID = '12345678-1234-4234-8234-123456789abc';
const profileAt = (root, address, profile = {}) => {
  const directory = join(root, ...address.split('/'));
  mkdirSync(directory, { recursive: true });
  const body = {
    schema_version: NODE_PROFILE_SCHEMA_VERSION, id: PROFILE_ID, role: 'worker', state: 'active',
    competencies: [], boundaries: [], ...profile,
  };
  writeFileSync(join(directory, 'node.json'), `${JSON.stringify(body, null, 2)}\n`);
  return join(directory, 'node.json');
};

test('specialist search refuses a symlinked ancestor in the caller scope chain before any traversal', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  const link = (target, path) => symlinkSync(target, path, 'junction');
  makeAgent(project, 'root', { role: 'coordinates' });
  makeAgent(project, 'root/inside', { role: 'worker' });
  makeAgent(project, 'root/inside/worker', { role: 'worker' });
  profileAt(agents, 'root/inside/worker', { competencies: ['matrix'] });
  // A decoy subtree the link will point at: matching profile, but outside the
  // declared scope path — it must never be enumerated through the link.
  makeAgent(project, 'root/decoy/worker', { role: 'worker' });
  profileAt(agents, 'root/decoy/worker', { competencies: ['matrix'] });

  // 1. The scope component itself is a symlink to the decoy.
  renameSync(join(agents, 'root', 'inside'), join(agents, 'root', 'moved'));
  link(join(agents, 'root', 'decoy'), join(agents, 'root', 'inside'));
  const linkedScope = search(project, 'root/inside', 'matrix');
  assert.notEqual(linkedScope.status, 0);
  assert.match(linkedScope.stderr, /[Rr]efused linked or non-directory specialist search path/);
  assert.ok(!linkedScope.stdout.includes('root/decoy'), 'linked decoy was never surfaced');

  // The same subtree reached through the real directory still works.
  makeAgent(project, 'root/moved', { role: 'worker' });
  makeAgent(project, 'root/moved/worker', { role: 'worker' });
  profileAt(agents, 'root/moved/worker', { competencies: ['matrix'] });
  const realScope = search(project, 'root/moved', 'matrix');
  assert.equal(realScope.status, 0, realScope.stderr);
  assert.deepEqual(JSON.parse(realScope.stdout).matches.map((row) => row.address), ['root/moved/worker']);

  // 2. A symlinked scope ANCESTOR (above every searched component) is refused too.
  renameSync(join(agents, 'root'), join(agents, 'root.real'));
  link(join(agents, 'root.real'), join(agents, 'root'));
  try {
    makeAgent(project, 'root.real/moved/worker', { role: 'worker' });
    profileAt(agents, 'root.real/moved/worker', { competencies: ['matrix'] });
    const refused = search(project, 'root/moved', 'matrix');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /[Rr]efused linked or non-directory specialist search path/);
    assert.ok(!refused.stdout.includes('root.real'), 'linked ancestor content was never surfaced');
  } finally {
    rmSync(join(agents, 'root'), { recursive: true, force: true });
    renameSync(join(agents, 'root.real'), join(agents, 'root'));
  }
}));

test('specialist search excludes profiles whose local passport mismatches id, role, or state', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  const otherId = 'bbbbbbbb-1234-4234-8234-123456789abc';
  makeAgent(project, 'ok', { role: 'worker', state: 'live', node_id: PROFILE_ID });
  profileAt(agents, 'ok', { competencies: ['matrix'] });
  // Passport identity differs from profile.id -> excluded.
  makeAgent(project, 'id-mismatch', { role: 'worker', state: 'live', node_id: otherId });
  profileAt(agents, 'id-mismatch', { competencies: ['matrix'] });
  // Profile claims a role the passport never granted -> excluded.
  makeAgent(project, 'role-mismatch', { role: 'worker', state: 'live', node_id: PROFILE_ID });
  profileAt(agents, 'role-mismatch', { role: 'db-worker', competencies: ['matrix'] });
  // Passport retired while profile still says active -> excluded.
  makeAgent(project, 'state-mismatch', { role: 'worker', state: 'retired', node_id: PROFILE_ID });
  profileAt(agents, 'state-mismatch', { competencies: ['matrix'] });
  // No local passport at all -> excluded.
  profileAt(agents, 'no-passport', { competencies: ['matrix'] });

  const found = search(project, null, 'matrix');
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout).matches.map((row) => row.address), ['ok']);
}));

function callerRun(project, caller, command) {
  const prior = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = caller;
  try { return runCli(project, command); }
  finally {
    if (prior === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = prior;
  }
}

function search(project, caller, query, flags = '--json') {
  const command = `specialist search "${query}" ${flags}`;
  return caller ? callerRun(project, caller, command) : runCli(project, command);
}

test('specialist search is a deterministic, read-only caller-subtree query with safe explanations', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  makeAgent(project, 'root', { role: 'coordinates' });
  makeAgent(project, 'root/inside', { role: 'worker' });
  makeAgent(project, 'root/inside/leaf', { role: 'worker' });
  makeAgent(project, 'root/insider', { role: 'worker' });
  makeAgent(project, 'elsewhere', { role: 'worker' });
  makeAgent(project, 'retired', { role: 'worker', state: 'retired' });
  profileAt(agents, 'root', { competencies: ['matrix'] });
  profileAt(agents, 'root/inside', {
    competencies: ['matrix storage'], boundaries: ['matrix write access PRIVATE_BOUNDARY_CANARY'],
  });
  profileAt(agents, 'root/inside/leaf', { competencies: ['matrix query design'] });
  profileAt(agents, 'root/insider', { competencies: ['matrix'] });
  profileAt(agents, 'elsewhere', { competencies: ['matrix'] });
  profileAt(agents, 'retired', { state: 'retired', competencies: ['matrix'] });
  const retiredBefore = readFileSync(join(agents, 'retired', 'node.json'));
  const before = readFileSync(join(agents, 'root', 'inside', 'node.json'));

  const found = search(project, 'root/inside', 'matrix');
  assert.equal(found.status, 0, found.stderr);
  const result = JSON.parse(found.stdout);
  assert.deepEqual(result.matches.map((match) => match.address), ['root/inside', 'root/inside/leaf']);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.selected, null);
  assert.deepEqual(result.matches[0].explanation, { role: false, competencies: [1], boundaries: [1] });
  assert.ok(!found.stdout.includes('PRIVATE_BOUNDARY_CANARY'));
  assert.ok(!found.stdout.includes('matrix write access'));
  assert.deepEqual(readFileSync(join(agents, 'root', 'inside', 'node.json')), before);
  assert.deepEqual(readFileSync(join(agents, 'retired', 'node.json')), retiredBefore);
  assert.equal(existsSync(join(agents, '_meta', 'runs')), false, 'search did not wake a node');
}));

test('specialist search preserves Unicode matching and supports legacy schema-1 profiles', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  makeAgent(project, 'unicode', { role: 'worker' });
  makeAgent(project, 'legacy', { role: 'matrix specialist' });
  profileAt(agents, 'unicode', { competencies: ['Cafe\u0301 indexing'] });
  const legacyDirectory = join(agents, 'legacy');
  mkdirSync(legacyDirectory, { recursive: true });
  writeFileSync(join(legacyDirectory, 'node.json'), `${JSON.stringify({
    schema_version: 1, id: '22345678-1234-4234-8234-123456789abc', role: 'matrix specialist', state: 'active',
  })}\n`);
  const unicode = search(project, null, 'Café');
  assert.equal(unicode.status, 0, unicode.stderr);
  assert.deepEqual(JSON.parse(unicode.stdout).matches.map((row) => row.address), ['unicode']);
  const old = search(project, null, 'matrix');
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(JSON.parse(old.stdout).matches.map((row) => row.address), ['legacy']);
  assert.deepEqual(JSON.parse(old.stdout).matches[0].explanation, { role: true, competencies: [], boundaries: [] });
}));

test('schema-2 search result is allowlisted and never selects, creates, or wakes a profile match', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  makeAgent(project, 'db', { role: 'db', private_text: 'PRIVATE_PASSPORT_CANARY' });
  profileAt(agents, 'db', {
    role: 'db', competencies: ['authority-claim'], boundaries: ['keep PRIVATE_PROFILE_CANARY private'],
  });
  const before = readFileSync(join(agents, 'db', 'node.json'));
  const output = search(project, null, 'authority', '--output-format json-v2');
  assert.equal(output.status, 0, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.schema, 2);
  assert.equal(result.command, 'specialist search');
  assert.deepEqual(result.ids, {});
  assert.deepEqual(result.result.matches.map((row) => row.address), ['db']);
  assert.equal(result.result.selected, null);
  assert.ok(!output.stdout.includes('PRIVATE_PROFILE_CANARY'));
  assert.ok(!output.stdout.includes('PRIVATE_PASSPORT_CANARY'));
  assert.ok(!output.stdout.includes('keep '));
  assert.deepEqual(readFileSync(join(agents, 'db', 'node.json')), before);
  assert.equal(existsSync(join(agents, '_meta', 'runs')), false);
}));

test('portable profile clone restore preserves stable IDs and responsibility fields; retired profile is excluded', () => withTempProject((project) => {
  const source = join(project, 'source');
  const clone = join(project, 'clone');
  mkdirSync(source, { recursive: true });
  const competencies = ['Unicode café search', 'portable expertise'];
  const boundaries = ['never publish confidential prompts'];
  const branch = profileAt(source, 'branch', { id: '42345678-1234-4234-8234-123456789abc', role: 'branch coordinator' });
  assert.equal(JSON.parse(readFileSync(branch, 'utf8')).id, '42345678-1234-4234-8234-123456789abc');
  const profile = profileAt(source, 'branch/expert', { id: PROFILE_ID, role: 'search specialist', competencies, boundaries });
  const legacyProfilePath = profileAt(source, 'branch/legacy', { schema_version: 1, id: '52345678-1234-4234-8234-123456789abc', role: 'legacy worker', competencies: undefined, boundaries: undefined });
  assert.equal(JSON.parse(readFileSync(legacyProfilePath, 'utf8')).schema_version, 1);
  profileAt(source, 'branch/old', {
    id: '32345678-1234-4234-8234-123456789abc', role: 'retired specialist', state: 'retired', competencies: ['matrix'], boundaries: [],
  });
  const report = cmdProfileRestore({
    _: ['restore'], 'agents-root': source, apply: true, 'confirm-root': source,
  }, () => {});
  assert.deepEqual(report.nodes.map(({ address, status }) => [address, status]), [
    ['branch', 'restored-active'], ['branch/expert', 'restored-active'], ['branch/legacy', 'restored-active'], ['branch/old', 'restored-retired'],
  ]);
  mkdirSync(join(clone, 'branch'), { recursive: true });
  mkdirSync(join(clone, 'branch', 'expert'), { recursive: true });
  mkdirSync(join(clone, 'branch', 'legacy'), { recursive: true });
  mkdirSync(join(clone, 'branch', 'old'), { recursive: true });
  writeFileSync(join(clone, 'branch', 'node.json'), readFileSync(join(source, 'branch', 'node.json')));
  const sourceProfile = readFileSync(join(source, 'branch', 'expert', 'node.json'));
  const sourceExpertID = JSON.parse(sourceProfile.toString('utf8')).id;
  writeFileSync(join(clone, 'branch', 'expert', 'node.json'), sourceProfile);
  writeFileSync(join(clone, 'branch', 'legacy', 'node.json'), readFileSync(legacyProfilePath));
  writeFileSync(join(clone, 'branch', 'old', 'node.json'), readFileSync(join(source, 'branch', 'old', 'node.json')));
  const cloneRestore = cmdProfileRestore({ _: ['restore'], 'agents-root': clone, apply: true, 'confirm-root': clone }, () => {});
  assert.deepEqual(cloneRestore.nodes.map((node) => node.address), ['branch', 'branch/expert', 'branch/legacy', 'branch/old']);
  const passport = JSON.parse(readFileSync(join(clone, '_meta', 'branch', 'expert', 'passport.json'), 'utf8'));
  assert.equal(passport.node_id, sourceExpertID);
  assert.deepEqual(passport.competencies, competencies);
  assert.deepEqual(passport.boundaries, boundaries);
  const exported = [];
  cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': clone }, output: (line) => exported.push(line) });
  const exportedProfile = JSON.parse(readFileSync(join(clone, 'branch', 'expert', 'node.json'), 'utf8'));
  assert.equal(exportedProfile.id, sourceExpertID);
  assert.deepEqual(exportedProfile.competencies, competencies);
  assert.deepEqual(exportedProfile.boundaries, boundaries);
  assert.ok(exported.length > 0);
}));

test('owner profile update is explicit and bounded; invalid and retired updates are refused before writing', () => withTempProject((project) => {
  makeAgent(project, 'active', { role: 'search specialist', state: 'live', competencies: ['old'], boundaries: ['old-boundary'], node_id: PROFILE_ID });
  const passportPath = join(project, '.agents', '_meta', 'active', 'passport.json');
  const passport = JSON.parse(readFileSync(passportPath, 'utf8'));
  passport.competencies = ['old'];
  passport.boundaries = ['old-boundary'];
  writeFileSync(passportPath, JSON.stringify(passport, null, 2));
  makeAgent(project, 'old', { role: 'search specialist', state: 'retired' });
  const retiredPassportPath = join(project, '.agents', '_meta', 'old', 'passport.json');
  const retiredPassport = JSON.parse(readFileSync(retiredPassportPath, 'utf8'));
  retiredPassport.competencies = [];
  retiredPassport.boundaries = [];
  writeFileSync(retiredPassportPath, JSON.stringify(retiredPassport, null, 2));
  const agents = join(project, '.agents');
  const active = profileAt(agents, 'active', { role: 'search specialist', competencies: ['old'], boundaries: ['old-boundary'] });
  const old = profileAt(agents, 'old', { role: 'search specialist', state: 'retired', boundaries: [] });
  const update = runCli(project, 'profile update active --competencies matrix;unicode --boundaries read-only --json');
  assert.equal(update.status, 0, update.stderr);
  assert.deepEqual(JSON.parse(update.stdout), {
    schema: 1, address: 'active', status: 'updated', competencies_count: 2, boundaries_count: 1,
  });
  const saved = JSON.parse(readFileSync(active, 'utf8'));
  assert.deepEqual(saved.competencies, ['matrix', 'unicode']);
  assert.deepEqual(saved.boundaries, ['read-only']);
  const oldBytes = readFileSync(old);
  const retired = runCli(project, 'profile update old --competencies matrix --boundaries none');
  assert.equal(retired.status, 6);
  assert.deepEqual(readFileSync(old), oldBytes);
  const refused = callerRun(project, 'active', 'profile update active --competencies matrix --boundaries none');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /owner-only/);
  assert.throws(() => cmdProfileUpdate({
    parsedArgs: { _: ['update', 'active'], competencies: 'x;x', boundaries: '' }, root: agents,
  }), /Duplicate portable competencies/);
}));

test('profile export catches passport/node.json stable ID conflicts but allows legacy passports without an ID', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  const otherId = 'aaaaaaaa-1234-4234-8234-123456789abc';
  makeAgent(project, 'conflict', { role: 'worker', node_id: otherId });
  profileAt(agents, 'conflict');
  const exported = [];
  assert.throws(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': agents }, output: (line) => exported.push(line) }),
    /Passport and node\.json identities conflict/);

  rmSync(join(agents, '_meta', 'conflict'), { recursive: true });
  rmSync(join(agents, 'conflict'), { recursive: true });
  makeAgent(project, 'self-conflict', { role: 'worker', node_id: otherId, id: PROFILE_ID });
  profileAt(agents, 'self-conflict');
  assert.throws(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': agents }, output: () => {} }),
    /conflicting portable identities/);

  rmSync(join(agents, '_meta', 'self-conflict'), { recursive: true });
  rmSync(join(agents, 'self-conflict'), { recursive: true });
  makeAgent(project, 'legacy', { role: 'worker' });
  profileAt(agents, 'legacy');
  const lines = [];
  cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': agents }, output: (line) => lines.push(line) });
  assert.ok(lines.length > 0);
}));

test('responsibility fields are bounded to 7 entries and 500 UTF-8 bytes per entry', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  makeAgent(project, 'bounded', { role: 'worker', state: 'live', node_id: PROFILE_ID });
  const passportPath = join(agents, '_meta', 'bounded', 'passport.json');
  const passport = JSON.parse(readFileSync(passportPath, 'utf8'));
  passport.competencies = [];
  passport.boundaries = [];
  writeFileSync(passportPath, JSON.stringify(passport, null, 2));
  profileAt(agents, 'bounded');
  const eightEntries = Array.from({ length: 8 }, (_, index) => `entry-${index}`).join(';');
  assert.throws(() => cmdProfileUpdate({ parsedArgs: { _: ['update', 'bounded'], competencies: eightEntries, boundaries: '' }, root: agents }),
    /at most 7/);
  const tooLong = 'x'.repeat(501);
  assert.throws(() => cmdProfileUpdate({ parsedArgs: { _: ['update', 'bounded'], competencies: tooLong, boundaries: '' }, root: agents }),
    /500 UTF-8 bytes/);
}));
