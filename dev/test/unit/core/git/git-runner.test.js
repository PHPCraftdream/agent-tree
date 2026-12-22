import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-git-'));
process.argv = ['node', 'git-runner', 'status', '--agents-root', root];
const {
  gitCell, gitCellDeps, readGitSupervisorResult, repositoryDeps, gitCellChecked, initCellGit, commitCell,
  ensureProjectGitignore, clearCellGitOrphanSuspected, cellGitOrphanSuspectedPath, resetGitNotes,
} = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

test('gitCell translates a supervisor report and pins automatic commits', () => {
  const calls = [];
  const oldSpawn = gitCellDeps.spawnSync;
  gitCellDeps.spawnSync = (_exe, args, options) => {
    const cfg = JSON.parse(options.env.AT_GIT_SUPERVISOR_CFG);
    calls.push(cfg);
    writeFileSync(cfg.outPath, JSON.stringify({ pid: 42, status: 0, signal: null, stdout: 'ok', stderr: '', error: null, killConfirmed: true }));
    return { status: 0, signal: null, stderr: '' };
  };
  try {
    const result = gitCell('a', ['commit', '-m', 'message']);
    assert.equal(result.status, 0);
    assert.equal(result.killConfirmed, true);
    assert.deepEqual(calls[0].args.slice(0, 4), ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=']);
    // The author is the node, passed per invocation: the owner's repo config is never written.
    assert.deepEqual(calls[0].args.slice(4, 8), ['-c', 'user.name=a', '-c', 'user.email=a@agent-tree.local']);
  } finally {
    gitCellDeps.spawnSync = oldSpawn;
  }
});

test('gitCell routes opts.stdin through cfg.stdin and pins commit-tree with the identity only', () => {
  const cfgs = [];
  const oldSpawn = gitCellDeps.spawnSync;
  gitCellDeps.spawnSync = (_exe, _args, options) => {
    const cfg = JSON.parse(options.env.AT_GIT_SUPERVISOR_CFG);
    cfgs.push(cfg);
    writeFileSync(cfg.outPath, JSON.stringify({ pid: 1, status: 0, signal: null, stdout: '', stderr: '', error: null }));
    return { status: 0, signal: null, stderr: '' };
  };
  try {
    // mktree's tree lines reach the child verbatim through the supervisor config.
    gitCell('a', ['mktree', '-z'], { stdin: 'x' });
    assert.equal(cfgs[0].stdin, 'x', 'opts.stdin travels as cfg.stdin');
    // commit-tree carries ONLY the identity pin: it runs no hooks and never
    // signs, so no gpgsign/hooksPath pins apply (mirrors runner.js exactly).
    gitCell('a', ['commit-tree', 'tree-id', '-p', 'HEAD', '-m', 'm']);
    assert.deepEqual(cfgs[1].args.slice(0, 4), ['-c', 'user.name=a', '-c', 'user.email=a@agent-tree.local']);
    assert.equal(cfgs[1].args.includes('commit.gpgsign=false'), false);
    assert.equal(cfgs[1].args.includes('core.hooksPath='), false);
    // Any other command carries no pin at all and no stdin.
    gitCell('a', ['status']);
    assert.deepEqual(cfgs[2].args, ['status']);
    assert.equal(cfgs[2].stdin, undefined);
  } finally {
    gitCellDeps.spawnSync = oldSpawn;
  }
});

test('gitCell reports lost supervision conservatively', () => {
  const oldSpawn = gitCellDeps.spawnSync;
  gitCellDeps.spawnSync = () => ({ status: null, signal: 'SIGTERM', stderr: '', error: { code: 'ETIMEDOUT' } });
  try {
    const result = gitCell('a', ['status']);
    assert.equal(result.killConfirmed, false);
    assert.equal(result.error.code, 'EGITSUPLOST');
    assert.match(result.stderr, /supervision lost/);
  } finally {
    gitCellDeps.spawnSync = oldSpawn;
  }
});

test('readGitSupervisorResult accepts errors and handles malformed reports', () => {
  const report = join(root, 'report.json');
  const oldRead = gitCellDeps.readFileSync;
  gitCellDeps.readFileSync = () => JSON.stringify({ status: 2, signal: null, stdout: 'x', stderr: 'bad', error: { code: 'EFAIL', message: 'failed' }, killConfirmed: false });
  try {
    const result = readGitSupervisorResult({ status: 2, signal: null }, { outPath: report, args: ['status'], timeout: 10, });
    assert.equal(result.status, 2);
    assert.equal(result.error.code, 'EFAIL');
    assert.equal(result.killConfirmed, false);
  } finally {
    gitCellDeps.readFileSync = oldRead;
  }
  const lost = readGitSupervisorResult({ status: 3, signal: 'SIGTERM', stderr: 'supervisor stderr' }, { outPath: report, args: ['status'], timeout: 10 });
  assert.equal(lost.error.code, 'EGITSUPLOST');
  assert.match(lost.stderr, /supervisor stderr/);
});

test('ensureProjectGitignore writes the engine block once and upgrades it without touching owner rules', () => {
  const old = { ...repositoryDeps };
  try {
    repositoryDeps.projectDir = join(root, 'project');
    mkdirSync(repositoryDeps.projectDir, { recursive: true });
    ensureProjectGitignore();
    const block = readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8');
    assert.match(block, /agent-tree: cell bookkeeping/);
    assert.match(block, /_meta\/\*\*\/legacy-cell\.git\//);
    assert.equal(block.split('\n').filter((line) => line === '.agents/_meta/').length, 1, 'service data is ignored once');
    ensureProjectGitignore();
    assert.equal(readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8'), block);
    writeFileSync(join(repositoryDeps.projectDir, '.gitignore'), '# keep custom rules\n# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)\n');
    ensureProjectGitignore();
    const upgraded = readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8');
    assert.ok(upgraded.startsWith('# keep custom rules\n'));
    assert.match(upgraded, /\.rush\//);
    assert.equal(upgraded.match(/# agent-tree: cell bookkeeping/g).length, 1);
    assert.equal(upgraded.split('\n').filter((line) => line === '.agents/_meta/').length, 1);
  } finally {
    Object.assign(repositoryDeps, old);
  }
});

test('ensureProjectGitignore ignores service data once: the block line is added to a block with only the narrower _meta line', () => {
  const old = { ...repositoryDeps };
  try {
    repositoryDeps.projectDir = join(root, 'project-old');
    mkdirSync(repositoryDeps.projectDir, { recursive: true });
    const path = join(repositoryDeps.projectDir, '.gitignore');
    writeFileSync(path, '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)\n.agents/_meta/**/locks/\n');
    ensureProjectGitignore();
    const once = readFileSync(path, 'utf8');
    assert.equal(once.split('\n').filter((line) => line === '.agents/_meta/').length, 1);
    assert.ok(once.includes('.agents/_meta/**/locks/\n'), 'the narrower line stays');
    ensureProjectGitignore();
    assert.equal(readFileSync(path, 'utf8'), once, 'a second start appends nothing');
  } finally {
    Object.assign(repositoryDeps, old);
  }
});

// --- Shared project repository seams ----------------------------------------
// Every git call goes through repositoryDeps.gitCell, so each trap is driven by a
// fake answer per subcommand. Real git behaviour is checked in shared-git.test.js.

const proj = join(root, 'project');

function baseAnswers() {
  return {
    'rev-parse --show-toplevel': () => ({ status: 0, stdout: `${proj}\n`, stderr: '' }),
    'rev-parse --absolute-git-dir': () => ({ status: 0, stdout: `${proj}/.git\n`, stderr: '' }),
    'check-ignore': () => ({ status: 1, stdout: '', stderr: '' }),
    'diff --cached': () => ({ status: 1, stdout: '', stderr: '' }),
  };
}

// Records every git argv; `answers` maps a subcommand prefix to a result function.
function fakeGit(answers = {}) {
  const calls = [];
  const table = { ...baseAnswers(), ...answers };
  repositoryDeps.gitCell = (_address, args) => {
    calls.push(args);
    const key = Object.keys(table).find((k) => args.join(' ').startsWith(k));
    return key ? table[key](args) : { status: 0, stdout: '', stderr: '', killConfirmed: true };
  };
  return calls;
}

// Runs fn with a fresh note set, the mutexes as plain calls, and the seams restored after.
function withSeams(fn) {
  const old = { ...repositoryDeps };
  repositoryDeps.withCellMutex = (_address, _what, body) => body();
  repositoryDeps.withGitMutex = (body) => body();
  resetGitNotes();
  try { fn(); } finally { Object.assign(repositoryDeps, old); }
}

function captureErr(fn) {
  const lines = [];
  const oldError = console.error;
  console.error = (...parts) => lines.push(parts.join(' '));
  try { fn(); } finally { console.error = oldError; }
  return lines;
}

function setupRepo(cell) {
  mkdirSync(join(proj, '.git'), { recursive: true });
  repositoryDeps.projectDir = proj;
  mkdirSync(join(root, cell), { recursive: true });
}

test('birth without a project repository: no git call, no cell .git, one warning per process', () => withSeams(() => {
  repositoryDeps.projectDir = join(root, 'plain');
  mkdirSync(join(root, 'plain'), { recursive: true });
  mkdirSync(join(root, 'plain-birth'), { recursive: true });
  const calls = fakeGit();
  const lines = captureErr(() => {
    initCellGit('plain-birth', { isBirth: true });
    commitCell('plain-birth', 'later');
  });
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(root, 'plain-birth', '.git')), false);
  assert.equal(existsSync(join(root, 'plain', '.git')), false, 'the engine never creates a repository in the project');
  assert.equal(lines.filter((l) => /not a git repository/.test(l)).length, 1);
}));

test('birth in a repository: the cell path is added and committed, and no git init runs', () => withSeams(() => {
  setupRepo('born');
  const calls = fakeGit();
  initCellGit('born', { isBirth: true });
  assert.equal(calls.some((a) => a[0] === 'init'), false);
  assert.deepEqual(calls.find((a) => a[0] === 'add'), ['add', '-A', '--', '.']);
  assert.deepEqual(calls.find((a) => a[0] === 'commit'), ['commit', '--only', '-q', '-m', 'birth: initial charter', '--', '.']);
  assert.equal(existsSync(join(root, 'born', '.git')), false);
}));

test('commitCell scopes add and commit to the cell and leaves a child cell to its own history', () => withSeams(() => {
  setupRepo('scoped');
  mkdirSync(join(root, 'scoped', 'kid'), { recursive: true });
  mkdirSync(join(root, '_meta', 'scoped', 'kid'), { recursive: true });
  writeFileSync(join(root, '_meta', 'scoped', 'kid', 'passport.json'), '{}\n');
  const calls = fakeGit();
  commitCell('scoped', 'scoped msg');
  assert.deepEqual(calls.find((a) => a[0] === 'add'), ['add', '-A', '--', '.', ':(exclude)kid']);
  assert.deepEqual(calls.find((a) => a[0] === 'commit'), ['commit', '--only', '-q', '-m', 'scoped msg', '--', '.', ':(exclude)kid']);
}));

test('index.lock held by the owner git: retried with the backoff, then the commit is skipped softly', () => withSeams(() => {
  setupRepo('locked');
  const calls = fakeGit({
    add: () => ({ status: 128, stdout: '', stderr: "fatal: Unable to create '/p/.git/index.lock': File exists." }),
  });
  const lines = captureErr(() => commitCell('locked', 'lock msg'));
  assert.equal(calls.filter((a) => a[0] === 'add').length, 3);
  assert.equal(calls.some((a) => a[0] === 'commit'), false);
  assert.match(lines.join('\n'), /git add -A failed/);
}));

test('a merge in progress, unmerged cell paths and a gitlink each skip the commit before the index is touched', () => withSeams(() => {
  setupRepo('busy');
  const gitDir = join(root, 'fake-git-dir');
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, 'MERGE_HEAD'), 'x\n');
  let calls = fakeGit({ 'rev-parse --absolute-git-dir': () => ({ status: 0, stdout: `${gitDir}\n`, stderr: '' }) });
  let lines = captureErr(() => { commitCell('busy', 'm'); commitCell('busy', 'm'); });
  assert.equal(calls.some((a) => ['add', 'diff', 'commit'].includes(a[0])), false);
  assert.equal(lines.filter((l) => /middle of a merge/.test(l)).length, 1, 'printed once per process');

  calls = fakeGit({ 'ls-files -u': () => ({ status: 0, stdout: 'conflict.md\n', stderr: '' }) });
  lines = captureErr(() => commitCell('busy', 'm'));
  assert.equal(calls.some((a) => ['add', 'commit'].includes(a[0])), false);
  assert.match(lines.join('\n'), /unmerged paths/);

  calls = fakeGit({ 'ls-files -s': () => ({ status: 0, stdout: '160000 0123456789abcdef0123456789abcdef01234567 0\tsub\n', stderr: '' }) });
  lines = captureErr(() => commitCell('busy', 'm'));
  assert.equal(calls.some((a) => a[0] === 'add'), false);
  assert.match(lines.join('\n'), /git rm --cached/);
}));

test('detached HEAD: the commit goes ahead and the note is printed once', () => withSeams(() => {
  setupRepo('detached');
  const calls = fakeGit({ 'symbolic-ref': () => ({ status: 1, stdout: '', stderr: '' }) });
  const lines = captureErr(() => { commitCell('detached', 'd1'); commitCell('detached', 'd2'); });
  assert.equal(calls.filter((a) => a[0] === 'commit').length, 2);
  assert.equal(lines.filter((l) => /detached HEAD/.test(l)).length, 1);
}));

test('an owner .gitignore hiding a cell file is reported once and never force-added', () => withSeams(() => {
  setupRepo('hidden');
  writeFileSync(join(root, 'hidden', 'charter.md'), '# hidden\n');
  const calls = fakeGit({ 'check-ignore': () => ({ status: 0, stdout: 'charter.md\n', stderr: '' }) });
  const lines = captureErr(() => { commitCell('hidden', 'h1'); commitCell('hidden', 'h2'); });
  assert.ok(calls.filter((a) => a[0] === 'add').every((a) => !a.includes('-f') && !a.includes('--force')));
  assert.equal(lines.filter((l) => /hides charter\.md/.test(l)).length, 1);
}));

test('cell_commits off: the engine makes no git call at all', () => withSeams(() => {
  setupRepo('off-cell');
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(join(root, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'off' }) + '\n');
  try {
    const calls = fakeGit();
    initCellGit('off-cell', { isBirth: true });
    commitCell('off-cell', 'off');
    assert.deepEqual(calls, []);
  } finally {
    rmSync(join(root, '_meta', 'config.json'), { force: true });
  }
}));

test('a cell that still has its own .git is never committed to', () => withSeams(() => {
  setupRepo('nested-old');
  mkdirSync(join(root, 'nested-old', '.git'), { recursive: true });
  const calls = fakeGit();
  const lines = captureErr(() => commitCell('nested-old', 'n'));
  assert.deepEqual(calls, []);
  assert.match(lines.join('\n'), /still has its own \.git/);
}));

test('a killed git child flags the cell, and no further git runs on it', () => withSeams(() => {
  setupRepo('killed');
  const calls = fakeGit({ add: () => ({ status: null, killConfirmed: false, stderr: 'orphan', stdout: '' }) });
  try {
    captureErr(() => commitCell('killed', 'k1'));
    assert.ok(existsSync(cellGitOrphanSuspectedPath('killed')), 'the cell is flagged git-suspected-orphan');
    const before = calls.length;
    captureErr(() => commitCell('killed', 'k2'));
    assert.equal(calls.length, before, 'the flagged cell runs no git at all');
  } finally {
    clearCellGitOrphanSuspected('killed');
  }
}));

test('the cell mutex is taken first and the project git mutex inside it', () => withSeams(() => {
  setupRepo('order');
  const order = [];
  repositoryDeps.withCellMutex = (_address, _what, body) => { order.push('cell'); return body(); };
  repositoryDeps.withGitMutex = (body) => { order.push('git'); return body(); };
  fakeGit();
  commitCell('order', 'o');
  assert.deepEqual(order, ['cell', 'git']);
}));

test('gitCellChecked reports a failing step and returns its result', () => withSeams(() => {
  repositoryDeps.gitCell = () => ({ status: 1, stderr: 'failed', stdout: '' });
  const failed = captureErr(() => {
    assert.equal(gitCellChecked('checked', ['status'], 'checking').status, 1);
  });
  assert.match(failed.join('\n'), /git status failed while checking/);
}));

// #105: a supervisor that was never created cannot have left a process behind.
const notCreated = (code) => ({
  pid: 0, status: null, signal: null, error: Object.assign(new Error('spawnSync node'), { code }),
});

test('a supervisor that never started is "git was not run", not lost supervision', () => {
  const cfg = { outPath: join(root, 'absent.json'), args: ['status'] };
  for (const [code, shown] of [['EPERM', 'EPERM'], [undefined, 'no error code']]) {
    const result = readGitSupervisorResult(notCreated(code), cfg);
    assert.equal(result.error.code, 'EGITNOTSTARTED');
    assert.equal(result.stderr, `[agent-tree] git was not run: the process that runs git could not be started (${shown})`);
    assert.ok(!('killConfirmed' in result));
  }
  // Any sign that the process existed keeps the conservative answer.
  for (const sup of [
    { ...notCreated('EPERM'), pid: 7 }, { ...notCreated('EPERM'), status: 1 },
    { ...notCreated('EPERM'), signal: 'SIGTERM' }, notCreated('ETIMEDOUT'), { ...notCreated('EPERM'), error: undefined },
  ]) {
    const result = readGitSupervisorResult(sup, cfg);
    assert.equal(result.error.code, 'EGITSUPLOST', JSON.stringify(sup));
    assert.equal(result.killConfirmed, false);
  }
});

test('commitCell skips with the reason and leaves no orphan marker when git cannot be started', () => {
  const saved = { spawn: gitCellDeps.spawnSync, project: repositoryDeps.projectDir, error: console.error };
  const notes = [];
  try {
    repositoryDeps.projectDir = join(root, 'sandboxed');
    mkdirSync(join(repositoryDeps.projectDir, '.git'), { recursive: true });
    mkdirSync(join(root, 'boxed'), { recursive: true });
    gitCellDeps.spawnSync = () => notCreated('EPERM');
    console.error = (line) => notes.push(line);
    resetGitNotes();
    const outcome = commitCell('boxed', 'm');
    assert.deepEqual([outcome.result, outcome.notStarted], ['skipped', true]);
    assert.match(outcome.reason, /^git was not run: .*\(EPERM\): cell commits are skipped/);
    assert.equal(existsSync(cellGitOrphanSuspectedPath('boxed')), false);
    assert.match(notes.join('\n'), /git was not run/);
  } finally {
    gitCellDeps.spawnSync = saved.spawn;
    repositoryDeps.projectDir = saved.project;
    console.error = saved.error;
    resetGitNotes();
  }
});
