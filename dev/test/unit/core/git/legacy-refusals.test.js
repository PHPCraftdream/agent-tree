// Format 2 -> 3 refusals, in process: every git answer is scripted through repositoryDeps.gitCell,
// so each refusal names its step and moves nothing. The real move is covered by legacy-migrate.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-legacy-refusals-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'legacy-refusals', 'status', '--agents-root', agents, '--cwd', proj];
const { migrateNestedCellRepos, repositoryDeps, legacyMigrationDeps } = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');
const { EngineDie } = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');

const realGitCell = repositoryDeps.gitCell;
const realRename = legacyMigrationDeps.renameSync;
test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  legacyMigrationDeps.renameSync = realRename;
  rmSync(base, { recursive: true, force: true });
});

// `script[subcommand]`: a result object, or a function of the argv returning one.
function scripted(script) {
  repositoryDeps.gitCell = (address, args) => {
    const hit = script[args[0]];
    return { status: 0, stdout: '', stderr: '', ...(typeof hit === 'function' ? hit(args) : hit) };
  };
}
const refusal = (pattern) => (e) => e instanceof EngineDie && e.code === 1 && pattern.test(e.message);
const cellWithDirGit = (address) => {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
};

test('a cell whose .git is a file (a linked worktree or submodule) is refused before anything moves', () => {
  scripted({});
  const dir = join(agents, 'file-git');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), 'gitdir: elsewhere\n');
  assert.throws(() => migrateNestedCellRepos(['file-git']), refusal(/the \.git of "file-git" is a file/));
  assert.ok(existsSync(join(dir, '.git')), 'the file is still in place');
});

test('a failed stage of pending work refuses the move and names git\'s reason', () => {
  scripted({ add: { status: 1, stderr: 'fatal: boom\n' } });
  cellWithDirGit('stage-fail');
  assert.throws(() => migrateNestedCellRepos(['stage-fail']), refusal(/could not stage the pending changes of "stage-fail".*fatal: boom/));
  assert.ok(existsSync(join(agents, 'stage-fail', '.git')), 'nothing was moved');
});

test('a failed pending-changes check refuses the move', () => {
  scripted({ diff: { status: 128, stderr: 'bad index' } });
  cellWithDirGit('diff-fail');
  assert.throws(() => migrateNestedCellRepos(['diff-fail']), refusal(/could not check the pending changes of "diff-fail" \(status 128\): bad index/));
  assert.ok(existsSync(join(agents, 'diff-fail', '.git')));
});

test('a failed commit of pending work refuses the move', () => {
  scripted({ diff: { status: 1 }, commit: { status: 1, stderr: 'hook refused' } });
  cellWithDirGit('commit-fail');
  assert.throws(() => migrateNestedCellRepos(['commit-fail']), refusal(/could not commit the pending changes of "commit-fail" in its own repo \(status 1\): hook refused/));
  assert.ok(existsSync(join(agents, 'commit-fail', '.git')));
});

test('a project index that still records the cell as a gitlink is reported after the move', () => {
  mkdirSync(join(proj, '.git'), { recursive: true });
  scripted({
    diff: { status: 0 },
    'ls-files': (args) => (args.includes('-s') ? { stdout: '160000 0123456789abcdef 0\tgit-link\n' } : { stdout: '' }),
  });
  cellWithDirGit('git-link');
  const notes = [];
  const realError = console.error;
  console.error = (line) => notes.push(String(line));
  try {
    migrateNestedCellRepos(['git-link']);
  } finally {
    console.error = realError;
  }
  assert.ok(existsSync(join(agents, '_meta', 'git-link', 'legacy-cell.git')), 'the history moved aside');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /still records "git-link" as a nested repository \(gitlink\)/);
  assert.match(notes[0], /git rm --cached -r --ignore-unmatch \.agents\/git-link/);
});

test('archived history already at the target refuses the move and overwrites nothing', () => {
  scripted({});
  cellWithDirGit('archived');
  mkdirSync(join(agents, '_meta', 'archived', 'legacy-cell.git'), { recursive: true });
  assert.throws(() => migrateNestedCellRepos(['archived']), refusal(/archived history already exists/));
  assert.ok(existsSync(join(agents, 'archived', '.git')), 'the nested repo stays');
});

test('a cell repo with unmerged paths is refused with its state named', () => {
  scripted({ 'ls-files': { stdout: '100644 abc 1\tnotes/x.md\n' } });
  cellWithDirGit('unmerged');
  assert.throws(() => migrateNestedCellRepos(['unmerged']), refusal(/the repo of "unmerged" is not clean \("unmerged" has unmerged paths/));
  assert.ok(existsSync(join(agents, 'unmerged', '.git')));
});

test('a failed move is refused with the cause, and nothing is deleted', () => {
  scripted({});
  cellWithDirGit('move-fail');
  legacyMigrationDeps.renameSync = () => { throw new Error('EBUSY: resource busy'); };
  try {
    assert.throws(() => migrateNestedCellRepos(['move-fail']), refusal(/could not move the nested repo of "move-fail".*EBUSY/));
  } finally {
    legacyMigrationDeps.renameSync = realRename;
  }
  assert.ok(existsSync(join(agents, 'move-fail', '.git')), 'the nested repo stays in place');
});
