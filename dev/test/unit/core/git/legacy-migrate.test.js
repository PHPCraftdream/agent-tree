// Format 2 -> 3 with real git: each cell's own .git moves aside to
// _meta/<address>/legacy-cell.git; history is kept, pending work is committed
// in the nested repo first, and the wake gate refuses below format 3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-legacy-migrate-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'legacy-migrate', 'status', '--agents-root', agents, '--cwd', proj];
const { migrateNestedCellRepos, legacyMigrationDeps, legacyHistoryPath } = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');
const { refuseWakeOnOldTree, MIGRATION_STEPS, ENGINE_FORMAT_VERSION } = await import('../../../../../skills/agent-new/assets/lib/coordination/format.js');

test.after(() => rmSync(base, { recursive: true, force: true }));

const run = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const author = ['-c', 'user.name=old', '-c', 'user.email=old@example.test', '-c', 'commit.gpgsign=false'];
const gitDirOf = (address) => join(agents, '_meta', ...address.split('/'), 'legacy-cell.git');

function passport(address) {
  const dir = join(agents, '_meta', ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'passport.json'), `${JSON.stringify({ address })}\n`);
}

// A cell with its own repo, one committed charter, and optional pending files.
function nestedCell(address, pending = {}) {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  assert.equal(run(dir, ['init', '-q']).status, 0);
  writeFileSync(join(dir, 'charter.md'), `# ${address}\n`);
  assert.equal(run(dir, ['add', 'charter.md']).status, 0);
  assert.equal(run(dir, [...author, 'commit', '-q', '-m', 'old birth']).status, 0);
  for (const [rel, text] of Object.entries(pending)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  passport(address);
  return dir;
}

const subjects = (gitDir) => run(proj, ['--git-dir', gitDir, 'log', '--format=%s']).stdout.trim().split('\n');
const shownFiles = (gitDir) => run(proj, ['--git-dir', gitDir, 'show', '--name-only', '--format=', 'HEAD']).stdout;

function initProject() {
  assert.equal(run(proj, ['init', '-q']).status, 0);
  writeFileSync(join(proj, 'README.md'), 'owner\n');
  assert.equal(run(proj, ['add', 'README.md']).status, 0);
  assert.equal(run(proj, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'owner init']).status, 0);
}

test('migration moves every nested cell repo aside, commits pending work first, and keeps the parent-child pair apart', () => {
  initProject();
  nestedCell('m1', { 'notes/pending.md': 'pending\n' });
  nestedCell('m2');
  nestedCell('p', { 'p-pending.md': 'p\n' });
  nestedCell('p/k', { 'k-pending.md': 'k\n' });

  migrateNestedCellRepos(['m1', 'm2', 'p', 'p/k']);

  for (const address of ['m1', 'm2', 'p', 'p/k']) {
    assert.equal(existsSync(join(agents, ...address.split('/'), '.git')), false, `${address} is a plain folder now`);
    assert.equal(existsSync(join(gitDirOf(address), 'HEAD')), true, `${address} history is archived`);
  }
  assert.equal(legacyHistoryPath('m1'), gitDirOf('m1'));
  assert.equal(subjects(gitDirOf('m1'))[0], 'migrate: pending changes before the shared git');
  assert.match(shownFiles(gitDirOf('m1')), /notes\/pending\.md/);
  assert.equal(subjects(gitDirOf('m2'))[0], 'old birth', 'no pending work, so no migrate commit');

  // The parent's pending commit leaves the child's folder to the child.
  assert.match(shownFiles(gitDirOf('p')), /p-pending\.md/);
  assert.doesNotMatch(shownFiles(gitDirOf('p')), /(^|\/)k\//);
  assert.match(shownFiles(gitDirOf('p/k')), /k-pending\.md/);
  assert.equal(subjects(gitDirOf('p/k'))[0], 'migrate: pending changes before the shared git');

  assert.match(readFileSync(join(proj, '.gitignore'), 'utf8'), /_meta\/\*\*\/legacy-cell\.git\//);
});

test('migration is idempotent: a second run changes no archived history', () => {
  const before = ['m1', 'm2', 'p', 'p/k'].map((a) => run(proj, ['--git-dir', gitDirOf(a), 'rev-parse', 'HEAD']).stdout);
  migrateNestedCellRepos(['m1', 'm2', 'p', 'p/k']);
  const after = ['m1', 'm2', 'p', 'p/k'].map((a) => run(proj, ['--git-dir', gitDirOf(a), 'rev-parse', 'HEAD']).stdout);
  assert.deepEqual(after, before);
});

test('a cell whose archive path is already taken is refused, and nothing is overwritten', () => {
  nestedCell('r1');
  mkdirSync(gitDirOf('r1'), { recursive: true });
  writeFileSync(join(gitDirOf('r1'), 'keep.txt'), 'keep\n');
  assert.throws(() => migrateNestedCellRepos(['r1']), (error) => error.code === 1 && /archived history already exists/.test(error.message));
  assert.equal(existsSync(join(agents, 'r1', '.git')), true, 'the nested repo stays where it was');
  assert.equal(readFileSync(join(gitDirOf('r1'), 'keep.txt'), 'utf8'), 'keep\n');
});

test('a nested repo that cannot be moved is refused with the cause, and the cell keeps its .git', () => {
  nestedCell('r2');
  const old = legacyMigrationDeps.renameSync;
  legacyMigrationDeps.renameSync = () => { throw new Error('EPERM: test lock'); };
  try {
    assert.throws(() => migrateNestedCellRepos(['r2']), (error) => error.code === 1 && /could not move the nested repo of "r2"/.test(error.message));
  } finally {
    legacyMigrationDeps.renameSync = old;
  }
  assert.equal(existsSync(join(agents, 'r2', '.git')), true);
  assert.equal(existsSync(gitDirOf('r2')), false);
});

test('the format 2 -> 3 through 6 -> 7 steps are registered; ENGINE_FORMAT_VERSION is 7', () => {
  assert.equal(ENGINE_FORMAT_VERSION, 7);
  for (let from = 2; from < ENGINE_FORMAT_VERSION; from++) {
    assert.ok(MIGRATION_STEPS.some((step) => step.from === from && step.to === from + 1));
  }
});

test('a tree below the engine format refuses every command that wakes a node, and only those', () => {
  const old2 = { readFormat: () => 2, hasNodes: () => true };
  for (const [command, sub] of [['send', undefined], ['up', undefined], ['relay', undefined], ['new', undefined], ['compact', undefined], ['session', 'new'], ['area', 'approve']]) {
    assert.throws(() => refuseWakeOnOldTree(command, sub, old2),
      (error) => error.code === 1 && /"migrate --check", then "migrate"/.test(error.message), `${command} ${sub ?? ''}`);
  }
  for (const [command, sub] of [['tree', undefined], ['status', undefined], ['session', 'list'], ['retire', undefined], ['locks', 'list']]) {
    assert.doesNotThrow(() => refuseWakeOnOldTree(command, sub, old2), `${command} ${sub ?? ''} stays open`);
  }
  assert.doesNotThrow(() => refuseWakeOnOldTree('send', undefined, { readFormat: () => ENGINE_FORMAT_VERSION, hasNodes: () => true }));
  assert.doesNotThrow(() => refuseWakeOnOldTree('new', undefined, { readFormat: () => 0, hasNodes: () => false }), 'a tree with no node is exempt, even with a config only');
});

test('a nested repo in the middle of a merge is refused before anything is committed or moved', () => {
  const dir = nestedCell('mm', { 'notes/mid.md': 'mid\n' });
  writeFileSync(join(dir, '.git', 'MERGE_HEAD'), `${run(dir, ['rev-parse', 'HEAD']).stdout.trim()}\n`);
  const before = run(dir, ['rev-parse', 'HEAD']).stdout;
  assert.throws(() => migrateNestedCellRepos(['mm']), (error) => error.code === 1 && /is not clean.*middle of a merge/.test(error.message));
  assert.equal(existsSync(join(dir, '.git')), true, 'the nested repo stays where it was');
  assert.equal(existsSync(gitDirOf('mm')), false, 'nothing is archived');
  assert.equal(run(dir, ['rev-parse', 'HEAD']).stdout, before, 'nothing is committed');
  rmSync(join(dir, '.git', 'MERGE_HEAD'), { force: true });
});
