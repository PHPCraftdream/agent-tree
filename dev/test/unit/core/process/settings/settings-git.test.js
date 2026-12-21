// Unit tests for the settings migration's DEFAULT git seams (gitTracked /
// gitIgnored / isProjectGitRepo / gitQuery via spawnSync) against a real git
// repository inside the sandbox.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const project = sandbox('agent-tree-ktav-git-');
const A = join(project, '.agents');
// projectDir = project, AGENTS_ROOT = project/.agents — both BEFORE dynamic imports.
process.argv = [process.execPath, 'unit', 'status', '--cwd', project, '--agents-root', A];

let migrate, privacy;
before(async () => {
  migrate = await import('../../../../../../skills/agent-new/assets/settings/migrate.js');
  privacy = await import('../../../../../../skills/agent-new/assets/settings/privacy.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const git = (argv) => spawnSync('git', argv, { cwd: project, windowsHide: true });
const CK = join(A, 'config.ktav');
const FENCE = join(A, '_meta', 'config.json');
const resetTree = () => { rmSync(A, { recursive: true, force: true }); };
const seedLegacy = () => {
  resetTree();
  mkdirSync(join(A, '_meta'), { recursive: true });
  writeFileSync(FENCE, JSON.stringify({ depth_max: 2, prompt_retention: 'off' }, null, 2) + '\n');
};
const apply = () => migrate.applySettingsMigration();
const restoreDeps = (saved) => { for (const [k, v] of Object.entries(saved)) migrate.settingsMigrationDeps[k] = v; };

test('default git seams refuse rollback while config.ktav is tracked', () => {
  assert.equal(git(['init', '-q']).status, 0);
  seedLegacy();
  apply();
  assert.equal(git(['add', '-A', '--', '.agents']).status, 0); // config.ktav + fence tracked
  assert.ok(readFileSync(join(project, '.gitignore'), 'utf8').includes('.agents/_meta/*'));
  const tracked = git(['ls-files', '--', '.agents']).stdout.toString().split('\n').filter(Boolean);
  assert.ok(tracked.includes('.agents/config.ktav'));
  assert.ok(tracked.includes('.agents/_meta/config.json'));
  assert.ok(!tracked.some((p) => p.endsWith('local.ktav')));
  assert.ok(!tracked.some((p) => p.includes('settings-migration'))); // private paths never staged
  die1(() => migrate.rollbackSettingsMigration(), /config\.ktav is tracked in Git/);
  assert.equal(existsSync(CK), true); // nothing changed
});

test('default git seams refuse rollback while the fence is tracked', () => {
  assert.equal(git(['rm', '--cached', '-q', '--', '.agents/config.ktav']).status, 0);
  die1(() => migrate.rollbackSettingsMigration(), /format fence is tracked in Git/);
});

test('default git seams refuse rollback when the fence is not ignored', () => {
  assert.equal(git(['rm', '--cached', '-q', '--', '.agents/_meta/config.json']).status, 0);
  die1(() => migrate.rollbackSettingsMigration(), /is not ignored by the project git/);
});

test('default git seams allow rollback once the fence is ignored and portable files are untracked', () => {
  writeFileSync(join(project, '.gitignore'), '.agents/_meta/\n');
  const out = migrate.rollbackSettingsMigration();
  assert.equal(out.rolled_back, true);
  assert.equal(out.switched, true);
  assert.equal(readFileSync(FENCE, 'utf8'), JSON.stringify({ depth_max: 2, prompt_retention: 'off' }, null, 2) + '\n');
  assert.equal(existsSync(CK), false);
  // re-migrate for the error-branch test below
  seedLegacy();
  apply();
  const saved = { spawnSync: migrate.settingsMigrationDeps.spawnSync };
  migrate.settingsMigrationDeps.spawnSync = () => ({ error: new Error('no git binary'), status: null });
  try {
    die1(() => migrate.rollbackSettingsMigration(), /git could not answer/);
  } finally { restoreDeps(saved); }
  // and the default isProjectGitRepo still refuses nothing when .git disappears
  rmSync(join(project, '.git'), { recursive: true, force: true });
  assert.equal(migrate.rollbackSettingsMigration().rolled_back, true);
});

test('git status 128 fails closed and a parent repository is not treated as absent', () => {
  assert.equal(git(['init', '-q']).status, 0);
  seedLegacy();
  apply();
  const deps = migrate.settingsMigrationDeps;
  const saved = { isProjectGitRepo: deps.isProjectGitRepo, gitTracked: deps.gitTracked, gitIgnored: deps.gitIgnored, spawnSync: deps.spawnSync };
  try {
    deps.isProjectGitRepo = () => true;
    deps.gitTracked = saved.gitTracked;
    deps.gitIgnored = () => true;
    deps.spawnSync = (cmd, argv) => ({ status: argv[0] === 'ls-files' ? 128 : 1, stderr: 'fatal: not a git repository' });
    die1(() => migrate.rollbackSettingsMigration(), /ls-files failed with exit 128/);
    deps.gitIgnored = saved.gitIgnored;
    deps.spawnSync = (cmd, argv) => ({ status: argv[0] === 'ls-files' ? 1 : 128, stderr: 'fatal: not a git repository' });
    die1(() => migrate.rollbackSettingsMigration(), /check-ignore failed with exit 128/);
  } finally {
    restoreDeps(saved);
  }
  // a parent directory repository is detected, so privacy still applies
  const outer = sandbox('agent-tree-ktav-parent-');
  mkdirSync(join(outer, '.git'), { recursive: true });
  mkdirSync(join(outer, 'nested'), { recursive: true });
  assert.equal(privacy.projectHasGitRepository(join(outer, 'nested')), true);
  const none = sandbox('agent-tree-ktav-norepo-');
  mkdirSync(join(none, 'nested'), { recursive: true });
  assert.equal(privacy.projectHasGitRepository(join(none, 'nested')), false);
});

test('direct migration refuses when private paths are not ignored and writes nothing', () => {
  seedLegacy();
  writeFileSync(join(project, '.gitignore'), [
    '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)',
    '.agents/_meta/*',
    '!.agents/_meta/config.json',
    '!.agents/_meta/settings-migration/',
  ].join('\n') + '\n');
  die1(() => apply(), /private settings path .*record\.json.*not ignored/);
  assert.equal(existsSync(join(A, '_meta', 'settings-migration', 'record.json')), false);
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(join(A, '_meta', 'local.ktav')), false);
});

test('direct migration refuses a tracked private path before writing', () => {
  seedLegacy();
  const deps = migrate.settingsMigrationDeps;
  const saved = { isProjectGitRepo: deps.isProjectGitRepo, gitTracked: deps.gitTracked, gitIgnored: deps.gitIgnored };
  try {
    deps.isProjectGitRepo = () => true;
    deps.gitTracked = (rel) => rel.endsWith('record.json');
    deps.gitIgnored = () => true;
    die1(() => apply(), /private settings path .*record\.json is tracked in Git/);
    assert.equal(existsSync(join(A, '_meta', 'settings-migration', 'record.json')), false);
    assert.equal(existsSync(CK), false);
  } finally {
    restoreDeps(saved);
  }
});
