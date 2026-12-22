// Shared project repository, with real git: cells are plain folders of the
// project's own repo, commits are scoped to the cell, and each trap leaves the
// index alone. Seams-level behaviour lives in git-runner.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-shared-git-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'shared-git', 'status', '--agents-root', agents, '--cwd', proj];
const engineEntry = fileURLToPath(new URL('../../../../../skills/agent-new/assets/agent-tree.js', import.meta.url));
const { repositoryDeps, initCellGit, commitCell, resetGitNotes } = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');

test.after(() => rmSync(base, { recursive: true, force: true }));

const run = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const owner = (cwd, args) => run(cwd, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false', ...args]);
const head = (cwd) => run(cwd, ['rev-parse', 'HEAD']).stdout.trim();
const showFiles = (cwd, rev = 'HEAD') => run(cwd, ['show', '--name-only', '--format=%s', rev]).stdout;

function captureErr(fn) {
  const lines = [];
  const oldError = console.error;
  console.error = (...parts) => lines.push(parts.join(' '));
  try { fn(); } finally { console.error = oldError; }
  return lines.join('\n');
}

// A git add, as GIT_TRACE prints it (git's own -c options may precede the subcommand).
const GIT_ADD_TRACE = /built-in: git (?:-c \S+ )*add\b/;
function restoreTrace(old) {
  if (old === undefined) delete process.env.GIT_TRACE;
  else process.env.GIT_TRACE = old;
}

function initProject() {
  assert.equal(run(proj, ['init', '-q']).status, 0);
  writeFileSync(join(proj, 'README.md'), 'owner\n');
  assert.equal(owner(proj, ['add', 'README.md']).status, 0);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'owner init']).status, 0);
}

function birth(address) {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'charter.md'), `# ${address}\n`);
  initCellGit(address, { isBirth: true });
  return dir;
}

test('birth: the cell is a plain folder of the project repository, with no .git of its own', () => {
  resetGitNotes();
  initProject();
  const dir = birth('alpha');
  assert.equal(existsSync(join(dir, '.git')), false);
  assert.equal(run(proj, ['log', '-1', '--format=%an|%s']).stdout.trim(), 'alpha|birth: initial charter');
  assert.match(showFiles(proj), /\.agents\/alpha\/charter\.md/);
});

test('commit scoped to the cell: a path the owner staged elsewhere stays staged', () => {
  resetGitNotes();
  writeFileSync(join(proj, 'owner-staged.txt'), 'staged\n');
  assert.equal(owner(proj, ['add', 'owner-staged.txt']).status, 0);
  writeFileSync(join(agents, 'alpha', 'notes', 'n1.md'), 'note\n');
  commitCell('alpha', 'alpha: note');
  assert.match(showFiles(proj), /\.agents\/alpha\/notes\/n1\.md/);
  assert.doesNotMatch(showFiles(proj), /owner-staged\.txt/);
  assert.match(run(proj, ['diff', '--cached', '--name-only']).stdout, /owner-staged\.txt/);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'owner: staged file']).status, 0);
});

test('a child cell keeps its own history: the parent commit leaves the child folder out', () => {
  resetGitNotes();
  mkdirSync(join(agents, 'alpha', 'kid', 'notes'), { recursive: true });
  mkdirSync(join(agents, '_meta', 'alpha', 'kid'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'alpha', 'kid', 'passport.json'), '{}\n');
  writeFileSync(join(agents, 'alpha', 'kid', 'charter.md'), '# kid\n');
  writeFileSync(join(agents, 'alpha', 'parent-note.md'), 'p\n');
  commitCell('alpha', 'alpha: parent');
  assert.match(showFiles(proj), /\.agents\/alpha\/parent-note\.md/);
  assert.doesNotMatch(showFiles(proj), /\.agents\/alpha\/kid\//);
  commitCell('alpha/kid', 'kid: own');
  assert.equal(run(proj, ['log', '-1', '--format=%s']).stdout.trim(), 'kid: own');
  assert.match(showFiles(proj), /\.agents\/alpha\/kid\/charter\.md/);
});

test('index.lock held by the owner git: no commit while it is held, the next turn commits again', () => {
  resetGitNotes();
  writeFileSync(join(agents, 'alpha', 'notes', 'n2.md'), 'x\n');
  const lock = join(proj, '.git', 'index.lock');
  writeFileSync(lock, '');
  const before = head(proj);
  let lines;
  try {
    lines = captureErr(() => commitCell('alpha', 'alpha: locked'));
  } finally {
    rmSync(lock, { force: true });
  }
  assert.equal(head(proj), before);
  assert.match(lines, /git add -A failed/);
  commitCell('alpha', 'alpha: after lock');
  assert.equal(run(proj, ['log', '-1', '--format=%s']).stdout.trim(), 'alpha: after lock');
});

test('a merge in progress skips the engine commit, says so once, and leaves the index alone', () => {
  resetGitNotes();
  writeFileSync(join(agents, 'alpha', 'notes', 'n3.md'), 'm\n');
  const mergeHead = join(proj, '.git', 'MERGE_HEAD');
  writeFileSync(mergeHead, `${head(proj)}\n`);
  const before = head(proj);
  const indexBefore = run(proj, ['ls-files', '-s']).stdout;
  // GIT_TRACE makes every git child that inherits this env log its argv, so the
  // skipped commits' git calls are visible: a git add would appear as a trace line.
  const trace = join(base, 'merge-skip-git-trace.log');
  const oldTrace = process.env.GIT_TRACE;
  let lines;
  process.env.GIT_TRACE = trace;
  try {
    lines = captureErr(() => { commitCell('alpha', 'alpha: during merge'); commitCell('alpha', 'alpha: again'); });
  } finally {
    restoreTrace(oldTrace);
    rmSync(mergeHead, { force: true });
  }
  assert.equal(head(proj), before);
  assert.equal(run(proj, ['ls-files', '-s']).stdout, indexBefore, 'the index is not touched');
  assert.equal(lines.split('\n').filter((l) => /middle of a merge/.test(l)).length, 1);
  const skippedGit = existsSync(trace) ? readFileSync(trace, 'utf8') : '';
  assert.doesNotMatch(skippedGit, GIT_ADD_TRACE, 'no git add ran during the skipped commits');

  // Control: the same trace does show a real add, so the absence above is not a blind spot.
  const controlTrace = join(base, 'merge-skip-control-trace.log');
  writeFileSync(join(agents, 'alpha', 'notes', 'n3-control.md'), 'control\n');
  process.env.GIT_TRACE = controlTrace;
  try {
    commitCell('alpha', 'alpha: trace control');
  } finally {
    restoreTrace(oldTrace);
  }
  assert.match(readFileSync(controlTrace, 'utf8'), GIT_ADD_TRACE, 'the trace records a real git add');
});

test('unmerged cell paths from a real conflict skip the commit', () => {
  resetGitNotes();
  const branch = run(proj, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const file = join(agents, 'alpha', 'conflict.md');
  writeFileSync(file, 'base\n');
  assert.equal(owner(proj, ['add', '.agents/alpha/conflict.md']).status, 0);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'base']).status, 0);
  assert.equal(owner(proj, ['checkout', '-q', '-b', 'side']).status, 0);
  writeFileSync(file, 'side\n');
  assert.equal(owner(proj, ['commit', '-q', '-am', 'side']).status, 0);
  assert.equal(owner(proj, ['checkout', '-q', branch]).status, 0);
  writeFileSync(file, 'main\n');
  assert.equal(owner(proj, ['commit', '-q', '-am', 'main']).status, 0);
  assert.notEqual(owner(proj, ['merge', '-q', 'side']).status, 0, 'the merge must conflict');
  const before = head(proj);
  writeFileSync(join(agents, 'alpha', 'notes', 'n4.md'), 'after conflict\n');
  const indexBefore = run(proj, ['ls-files', '-s']).stdout;
  let indexAfter;
  try {
    commitCell('alpha', 'alpha: conflict');
    // Read before the abort: `merge --abort` itself collapses the conflict stages.
    indexAfter = run(proj, ['ls-files', '-s']).stdout;
  } finally {
    owner(proj, ['merge', '--abort']);
  }
  assert.equal(head(proj), before);
  assert.equal(indexAfter, indexBefore);
  owner(proj, ['branch', '-q', '-D', 'side']);
});

test('detached HEAD: the commit goes ahead and the note is printed once', () => {
  resetGitNotes();
  assert.equal(owner(proj, ['checkout', '-q', '--detach']).status, 0);
  writeFileSync(join(agents, 'alpha', 'notes', 'd1.md'), 'd\n');
  const lines = captureErr(() => { commitCell('alpha', 'alpha: detached'); });
  assert.equal(run(proj, ['log', '-1', '--format=%s']).stdout.trim(), 'alpha: detached');
  writeFileSync(join(agents, 'alpha', 'notes', 'd2.md'), 'd2\n');
  const again = captureErr(() => { commitCell('alpha', 'alpha: detached again'); });
  assert.match(lines, /detached HEAD/);
  assert.doesNotMatch(again, /detached HEAD/);
  assert.equal(owner(proj, ['checkout', '-q', '-']).status, 0);
});

test('an owner .gitignore hiding a cell folder is reported and not force-added', () => {
  resetGitNotes();
  writeFileSync(join(proj, '.gitignore'), readFileSync(join(proj, '.gitignore'), 'utf8') + '.agents/alpha/tasks/\n');
  writeFileSync(join(agents, 'alpha', 'tasks', 't1.md'), 't\n');
  const lines = captureErr(() => { commitCell('alpha', 'alpha: hidden'); commitCell('alpha', 'alpha: hidden again'); });
  assert.doesNotMatch(showFiles(proj), /tasks\/t1\.md/);
  assert.equal(run(proj, ['ls-files', '--', '.agents/alpha/tasks/t1.md']).stdout, '');
  assert.equal(lines.split('\n').filter((l) => /hides .*tasks/.test(l)).length, 1);
});

test('no project repository: nothing is created, one warning, and the enclosing repo is left alone', () => {
  resetGitNotes();
  const plain = join(base, 'plain');
  mkdirSync(plain, { recursive: true });
  const old = repositoryDeps.projectDir;
  const before = head(proj);
  repositoryDeps.projectDir = plain;
  try {
    writeFileSync(join(agents, 'alpha', 'notes', 'p1.md'), 'p\n');
    const lines = captureErr(() => { commitCell('alpha', 'alpha: plain'); commitCell('alpha', 'alpha: plain 2'); });
    assert.equal(existsSync(join(plain, '.git')), false);
    assert.equal(head(proj), before, 'the repository above the project is not committed to');
    assert.equal(lines.split('\n').filter((l) => /not a git repository/.test(l)).length, 1);
  } finally {
    repositoryDeps.projectDir = old;
  }
});

test('cell_commits off: nothing is committed and the files stay for the owner', () => {
  resetGitNotes();
  mkdirSync(join(agents, '_meta'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'off' }) + '\n');
  const before = head(proj);
  try {
    writeFileSync(join(agents, 'alpha', 'notes', 'off.md'), 'off\n');
    commitCell('alpha', 'alpha: off');
    assert.equal(head(proj), before);
  } finally {
    rmSync(join(agents, '_meta', 'config.json'), { force: true });
  }
});

test('a cell that still has its own .git is never committed to', () => {
  resetGitNotes();
  const legacy = join(agents, 'legacy');
  mkdirSync(legacy, { recursive: true });
  assert.equal(run(legacy, ['init', '-q']).status, 0);
  writeFileSync(join(legacy, 'charter.md'), '# legacy\n');
  const before = head(proj);
  const lines = captureErr(() => commitCell('legacy', 'legacy: turn'));
  assert.equal(run(legacy, ['rev-parse', '--verify', '-q', 'HEAD']).status !== 0, true, 'the nested repo stays unborn');
  assert.equal(head(proj), before);
  assert.match(lines, /still has its own \.git/);
});

test('config set --cell-commits: a bad value is refused and off/current round-trip through config get', () => {
  const env = { ...process.env };
  delete env.AGENT_TREE_CALLER; // an owner's shell, even when this test runs inside an agent
  const engine = (args) => spawnSync(process.execPath, [engineEntry, ...args, '--agents-root', agents, '--cwd', proj], { encoding: 'utf8', windowsHide: true, env });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  // A current-format Ktav settings tree: config set edits it in place.
  writeFileSync(join(agents, 'config.ktav'), 'format_version: 7\n');
  writeFileSync(join(agents, '_meta', 'local.ktav'), 'prompt_retention: local\n');
  writeFileSync(join(agents, '_meta', 'config.json'), '{\n  "format_version": 7\n}\n');
  const bad = engine(['config', 'set', '--cell-commits', 'sometimes']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--cell-commits takes current, task or off/);
  assert.equal(engine(['config', 'set', '--cell-commits', 'off']).status, 0);
  assert.equal(JSON.parse(engine(['config', 'get']).stdout).cell_commits, 'off');
  assert.equal(engine(['config', 'set', '--cell-commits', 'current']).status, 0);
  assert.equal(JSON.parse(engine(['config', 'get']).stdout).cell_commits, 'current');
  rmSync(join(agents, '_meta', 'config.json'), { force: true });
  rmSync(join(agents, '_meta', 'local.ktav'), { force: true });
  rmSync(join(agents, 'config.ktav'), { force: true });
});
