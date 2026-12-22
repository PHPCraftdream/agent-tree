import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fakeSource, tempRoot } from '../../helpers/installer/fixtures.js';
import { doctorStatus, install, inspectInstall, uninstall } from '../../../../installer/lib/installer.js';
import { Scope } from '../../../../installer/lib/scope.js';
import { LegacyAgentTree, SentinelAgentTree } from '../../../../installer/lib/sentinel.js';

const sentineledSource = () => fakeSource({
  agent: {
    'SKILL.md': `Agent\n${SentinelAgentTree}\n`,
    'nested/data.bin': Buffer.from([0, 1, 127, 255]),
  },
  'agent-memory': { 'SKILL.md': `Agent Memory\n${SentinelAgentTree}\n` },
  'agent-new': {
    'SKILL.md': `Agent New\n${SentinelAgentTree}\n`,
    'assets/agent-tree.js': 'export default true;\n',
    'assets/package.json': '{"name":"agent-new"}\n',
  },
});

const plainSource = () => fakeSource({
  agent: { 'SKILL.md': 'Agent manifest', 'nested/data.bin': Buffer.from([4, 5, 6]) },
  'agent-memory': { 'SKILL.md': 'Agent Memory manifest' },
  'agent-new': { 'SKILL.md': 'Agent New manifest', 'assets/agent-tree.js': 'asset bytes' },
});

const scopeFor = (cwd) => new Scope({ cwd });
const skillsDir = (scope) => scope.resolveSkillsDir();

function plant(scope, name, rel, content) {
  const path = join(skillsDir(scope), name, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

test('install validates its source and writes owned bytes with manifest sentinels', (t) => {
  const cwd = tempRoot(t, 'installer-install-');
  const scope = scopeFor(cwd);
  assert.throws(() => install(null, scope), /nil source/);
  assert.throws(() => install(fakeSource({ agent: {}, 'agent-memory': {}, 'agent-new': {} }), scope), /empty source tree/);

  const source = plainSource();
  const result = install(source, scope);
  assert.deepEqual(result, { written: 3, skipped: [], pruned: 0, preserved: [] });
  assert.deepEqual(readFileSync(join(skillsDir(scope), 'agent', 'nested/data.bin')), Buffer.from([4, 5, 6]));
  assert.equal(readFileSync(join(skillsDir(scope), 'agent-new', 'assets/agent-tree.js'), 'utf8'), 'asset bytes');
  const manifest = readFileSync(join(skillsDir(scope), 'agent', 'SKILL.md'));
  assert.ok(manifest.subarray(0, Buffer.byteLength('Agent manifest')).equals(Buffer.from('Agent manifest')));
  assert.ok(manifest.toString().endsWith(`\n${SentinelAgentTree}\n`));
});

test('install migrates legacy manifests, skips foreign skills, and preserves user files', (t) => {
  const source = plainSource();
  const legacyCwd = tempRoot(t, 'installer-legacy-');
  const legacyScope = scopeFor(legacyCwd);
  const legacyPath = plant(legacyScope, 'agent', 'SKILL.md', `old\n${LegacyAgentTree}\njunk`);
  install(source, legacyScope);
  const migrated = readFileSync(legacyPath, 'utf8');
  assert.ok(migrated.startsWith('Agent manifest'));
  assert.ok(migrated.endsWith(`\n${SentinelAgentTree}\n`));
  assert.ok(!migrated.includes(LegacyAgentTree));

  const foreignCwd = tempRoot(t, 'installer-foreign-');
  const foreignScope = scopeFor(foreignCwd);
  const foreignPath = plant(foreignScope, 'agent', 'SKILL.md', 'personal manifest');
  const foreignBytes = readFileSync(foreignPath);
  const foreignResult = install(source, foreignScope);
  assert.deepEqual(foreignResult.skipped, ['agent']);
  assert.equal(foreignResult.written, 2);
  assert.deepEqual(readFileSync(foreignPath), foreignBytes);
  assert.ok(existsSync(join(skillsDir(foreignScope), 'agent-new', 'assets/agent-tree.js')));

  const extraCwd = tempRoot(t, 'installer-extra-');
  const extraScope = scopeFor(extraCwd);
  const extraPath = plant(extraScope, 'agent', 'notes.md', 'keep me');
  const extraResult = install(source, extraScope);
  assert.ok(extraResult.preserved.includes('agent/notes.md'));
  assert.equal(readFileSync(extraPath, 'utf8'), 'keep me');
});

test('install prunes owned orphan directories and preserves or ignores the others', (t) => {
  const cwd = tempRoot(t, 'installer-orphans-');
  const scope = scopeFor(cwd);
  plant(scope, 'orphan-only', 'SKILL.md', `orphan\n${SentinelAgentTree}`);
  const keepManifest = plant(scope, 'orphan-keep', 'SKILL.md', `orphan\n${SentinelAgentTree}`);
  const extra = plant(scope, 'orphan-keep', 'extra.txt', 'user data');
  plant(scope, 'orphan-foreign', 'SKILL.md', 'someone else');

  const result = install(sentineledSource(), scope);
  assert.equal(result.pruned, 1);
  assert.ok(!existsSync(join(skillsDir(scope), 'orphan-only')));
  assert.ok(result.preserved.includes('orphan-keep/ (orphan dir with user files)'));
  assert.ok(existsSync(keepManifest) && existsSync(extra));
  assert.ok(existsSync(join(skillsDir(scope), 'orphan-foreign', 'SKILL.md')));
  assert.ok(!result.preserved.includes('orphan-foreign/ (orphan dir with user files)'));
});

test('uninstall distinguishes absent, foreign, clean, and user-extended installs', (t) => {
  const source = sentineledSource();
  const freshScope = scopeFor(tempRoot(t, 'installer-uninstall-fresh-'));
  assert.deepEqual(uninstall(source, freshScope), { removed: 0, skipped: [], preserved: [] });

  const foreignScope = scopeFor(tempRoot(t, 'installer-uninstall-foreign-'));
  plant(foreignScope, 'agent', 'SKILL.md', 'foreign');
  assert.deepEqual(uninstall(source, foreignScope).skipped, ['agent']);

  const cleanScope = scopeFor(tempRoot(t, 'installer-uninstall-clean-'));
  install(source, cleanScope);
  const cleanResult = uninstall(source, cleanScope);
  assert.equal(cleanResult.removed, 3);
  assert.ok(!existsSync(join(skillsDir(cleanScope), 'agent')));
  assert.ok(!existsSync(join(skillsDir(cleanScope), 'agent-new')));

  const extraScope = scopeFor(tempRoot(t, 'installer-uninstall-extra-'));
  install(source, extraScope);
  const userPath = plant(extraScope, 'agent', 'notes.md', 'user data');
  const extraResult = uninstall(source, extraScope);
  assert.equal(extraResult.removed, 2);
  assert.deepEqual(extraResult.preserved, ['agent']);
  assert.ok(!existsSync(join(skillsDir(extraScope), 'agent', 'SKILL.md')));
  assert.ok(existsSync(userPath));
  assert.ok(existsSync(join(skillsDir(extraScope), 'agent')));
});

test('inspectInstall classifies manifests, owned files, and user files', (t) => {
  const source = sentineledSource();
  const mineScope = scopeFor(tempRoot(t, 'installer-inspect-mine-'));
  install(source, mineScope);
  assert.ok(inspectInstall(source, mineScope).every((row) => row.state === 'mine'));

  const missingScope = scopeFor(tempRoot(t, 'installer-inspect-missing-'));
  assert.ok(inspectInstall(source, missingScope).every((row) => row.state === 'missing'));

  const foreignScope = scopeFor(tempRoot(t, 'installer-inspect-foreign-'));
  plant(foreignScope, 'agent', 'SKILL.md', 'foreign');
  const foreignRows = inspectInstall(source, foreignScope);
  assert.equal(foreignRows.find((row) => row.name === 'agent/SKILL.md').state, 'foreign');
  assert.ok(foreignRows.filter((row) => row.name.startsWith('agent/') && row.name !== 'agent/SKILL.md')
    .every((row) => row.state === 'missing'));

  const legacyScope = scopeFor(tempRoot(t, 'installer-inspect-legacy-'));
  plant(legacyScope, 'agent', 'SKILL.md', LegacyAgentTree);
  const legacyRows = inspectInstall(source, legacyScope);
  assert.equal(legacyRows.find((row) => row.name === 'agent/SKILL.md').state, 'legacy');
  assert.ok(legacyRows.filter((row) => row.name.startsWith('agent/') && row.name !== 'agent/SKILL.md')
    .every((row) => row.state === 'missing'));

  const userScope = scopeFor(tempRoot(t, 'installer-inspect-user-'));
  plant(userScope, 'agent', 'notes.md', 'user file');
  assert.ok(inspectInstall(source, userScope).some((row) => row.name === 'agent/notes.md'
    && row.kind === 'user-file' && row.state === 'user'));

  const bundledRows = inspectInstall(null, scopeFor(tempRoot(t, 'installer-inspect-bundled-')));
  assert.ok(bundledRows.length > 4);
  assert.ok(bundledRows.every((row) => row.kind === 'skill-file' && row.state === 'missing'));
  assert.ok(bundledRows.some((row) => row.name === 'agent/SKILL.md'));
  assert.ok(bundledRows.some((row) => row.name === 'agent-new/assets/agent-tree.js'));
});

test('doctorStatus prioritizes foreign rows over missing rows', (t) => {
  const source = sentineledSource();
  const freshScope = scopeFor(tempRoot(t, 'installer-doctor-fresh-'));
  const fresh = doctorStatus(source, freshScope);
  assert.equal(fresh.code, 1);
  assert.ok(fresh.missing > 0);
  assert.equal(fresh.foreign, 0);

  const healthyScope = scopeFor(tempRoot(t, 'installer-doctor-healthy-'));
  install(source, healthyScope);
  assert.equal(doctorStatus(source, healthyScope).code, 0);

  const mixedScope = scopeFor(tempRoot(t, 'installer-doctor-mixed-'));
  plant(mixedScope, 'agent', 'SKILL.md', 'foreign');
  const mixed = doctorStatus(source, mixedScope);
  assert.equal(mixed.code, 2);
  assert.ok(mixed.foreign >= 1);
  assert.ok(mixed.missing > 0);

  const userHealthyScope = scopeFor(tempRoot(t, 'installer-doctor-user-healthy-'));
  install(source, userHealthyScope);
  plant(userHealthyScope, 'agent', 'notes.md', 'user file');
  assert.equal(doctorStatus(source, userHealthyScope).code, 0);

  const userMissingScope = scopeFor(tempRoot(t, 'installer-doctor-user-missing-'));
  plant(userMissingScope, 'agent', 'notes.md', 'user file');
  const neutral = doctorStatus(source, userMissingScope);
  assert.equal(neutral.code, 1);
  assert.equal(neutral.foreign, 0);
  assert.ok(neutral.missing > 0);
});

test('doctor reports a deleted engine while package.json stays', (t) => {
  const source = sentineledSource();
  const cwd = tempRoot(t, 'installer-doctor-engine-');
  const scope = scopeFor(cwd);
  install(source, scope);
  assert.equal(doctorStatus(source, scope).code, 0);
  const assets = join(skillsDir(scope), 'agent-new', 'assets');
  unlinkSync(join(assets, 'agent-tree.js'));
  assert.equal(doctorStatus(source, scope).code, 1);
  assert.ok(existsSync(join(assets, 'package.json')));
  const rows = inspectInstall(source, scope);
  assert.equal(rows.find((row) => row.name === 'agent-new/assets/agent-tree.js').state, 'missing');
});

test('doctor reports a deleted package.json while the engine stays', (t) => {
  const source = sentineledSource();
  const cwd = tempRoot(t, 'installer-doctor-pkg-');
  const scope = scopeFor(cwd);
  install(source, scope);
  assert.equal(doctorStatus(source, scope).code, 0);
  const assets = join(skillsDir(scope), 'agent-new', 'assets');
  unlinkSync(join(assets, 'package.json'));
  assert.equal(doctorStatus(source, scope).code, 1);
  assert.ok(existsSync(join(assets, 'agent-tree.js')));
  const rows = inspectInstall(source, scope);
  assert.equal(rows.find((row) => row.name === 'agent-new/assets/package.json').state, 'missing');
});
