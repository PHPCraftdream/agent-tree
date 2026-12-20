// Shared-repository commit paths, in process: every git answer is scripted through
// repositoryDeps.gitCell, so each skip, failure and note is reached without a real repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-repo-paths-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'repository-commit-paths', 'status', '--agents-root', agents, '--cwd', proj];
const git = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');
const { repositoryDeps, commitCell, initCellGit, cellCommitsMode, resetGitNotes, clearCellGitOrphanSuspected } = git;
const { samePath } = await import('../../../../../skills/agent-new/assets/lib/foundation/git/repository.js');

test('samePath: separators and trailing slash normalize on any host; case folds only for win32', () => {
  assert.equal(samePath('\\Dir\\A\\', '/dir/a', 'win32'), true);
  assert.equal(samePath('/Dir/A', '/dir/a', 'linux'), false);
  assert.equal(samePath('/x/a/', '/x/a', 'linux'), true);
  assert.equal(samePath('/x/a', '/x/b', 'win32'), false);
});

const realGitCell = repositoryDeps.gitCell;
const realRealpath = repositoryDeps.realpath;
const realCommands = [];
test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  repositoryDeps.realpath = realRealpath;
  rmSync(base, { recursive: true, force: true });
});

// `script[subcommand]`: a result object, or a function of the argv returning one; it overrides the
// default answer. Every subcommand is recorded in realCommands.
function scripted(script, { topLevel = proj } = {}) {
  repositoryDeps.gitCell = (address, args) => {
    realCommands.push(args[0]);
    const hit = script[args[0]];
    const defaults = args[0] !== 'rev-parse' ? {}
      : args.includes('--show-toplevel') ? { stdout: `${topLevel}
` } : { stdout: `${proj}/.git
` };
    return { status: 0, stdout: '', stderr: '', ...defaults, ...(typeof hit === 'function' ? hit(args) : hit) };
  };
}

function captureNotes(fn) {
  const notes = [];
  const realError = console.error;
  console.error = (line) => notes.push(String(line));
  try { fn(); } finally { console.error = realError; }
  return notes;
}

// A cell with a charter and the project repository folder, ready for a commit attempt.
function cell(address) {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'charter.md'), `# ${address}\n`);
  mkdirSync(join(proj, '.git'), { recursive: true });
  return dir;
}

test('an unreadable config counts as cell_commits off, with one note', () => {
  mkdirSync(join(agents, '_meta'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'config.json'), '{not json');
  resetGitNotes();
  let mode = null;
  const notes = captureNotes(() => { mode = cellCommitsMode(); });
  assert.equal(mode, 'off');
  assert.match(notes[0], /cannot be read: cell commits are skipped/);
});

test('an unknown cell_commits value counts as off, with one note', () => {
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'maybe' }));
  resetGitNotes();
  let mode = null;
  const notes = captureNotes(() => { mode = cellCommitsMode(); });
  assert.equal(mode, 'off');
  assert.match(notes[0], /cell_commits in .* is "maybe", not current, task or off/);
});

test('cell_commits off or current, and an absent value, read as themselves', () => {
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'off' }));
  assert.equal(cellCommitsMode(), 'off');
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'current' }));
  assert.equal(cellCommitsMode(), 'current');
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({}));
  assert.equal(cellCommitsMode(), 'current');
});

test('a project repository git resolves elsewhere is refused with one note, and nothing is staged', () => {
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'current' }));
  cell('elsewhere');
  repositoryDeps.realpath = () => { throw new Error('ENOENT'); };
  scripted({}, { topLevel: join(base, 'other-repo') });
  resetGitNotes();
  realCommands.length = 0;
  const notes = captureNotes(() => commitCell('elsewhere', 'turn 1'));
  assert.match(notes.join('\n'), /git finds the repository .*other-repo from "elsewhere", not the project folder/);
  assert.equal(realCommands.includes('add'), false, 'no add ran');
});

test('a project repository reached through a symlinked path is accepted', () => {
  cell('alias');
  const real = join(base, 'real-project');
  repositoryDeps.realpath = () => real;
  scripted({ diff: { status: 0 } }, { topLevel: real });
  resetGitNotes();
  const notes = captureNotes(() => commitCell('alias', 'turn 2'));
  assert.equal(notes.filter((n) => n.includes('not the project folder')).length, 0);
});

test('a failed diff after the add is reported, and no commit runs', () => {
  cell('diff-err');
  scripted({ diff: { status: 128, stderr: 'index is corrupt' } });
  resetGitNotes();
  realCommands.length = 0;
  const notes = captureNotes(() => commitCell('diff-err', 'turn 3'));
  assert.match(notes.join('\n'), /git diff failed \(status=128\): index is corrupt/);
  assert.equal(realCommands.includes('commit'), false);
});

test('a commit that still fails after its retries is reported loudly, not thrown', () => {
  cell('commit-err');
  scripted({ diff: { status: 1 }, commit: { status: 1, stderr: 'fatal: nope' } });
  resetGitNotes();
  const notes = captureNotes(() => commitCell('commit-err', 'turn 4'));
  assert.match(notes.join('\n'), /git commit FAILED after retries; git says: fatal: nope/);
});

test('a birth whose git kill cannot be confirmed is reported and the marker halts that cell', () => {
  cell('kill-birth');
  scripted({ 'rev-parse': { killConfirmed: false, stderr: 'taskkill refused' } });
  resetGitNotes();
  const notes = captureNotes(() => initCellGit('kill-birth', { isBirth: true }));
  assert.ok(notes.length >= 1, 'the unconfirmed kill is reported');
  assert.match(notes.join('\n'), /kill-birth/);
  clearCellGitOrphanSuspected('kill-birth');
});

test('the default realpath seam resolves the project folder itself when git names another repository', () => {
  cell('real-path');
  repositoryDeps.realpath = realRealpath;
  scripted({}, { topLevel: join(base, 'not-the-project') });
  resetGitNotes();
  const notes = captureNotes(() => commitCell('real-path', 'turn 5'));
  assert.match(notes.join('\n'), /git finds the repository .*not-the-project from "real-path", not the project folder/);
});
