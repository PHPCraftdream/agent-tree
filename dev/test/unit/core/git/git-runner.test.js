import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-git-'));
process.argv = ['node', 'git-runner', 'status', '--agents-root', root];
const { gitCell, gitCellDeps, readGitSupervisorResult, repositoryDeps, gitCellChecked, initCellGit, commitCell, ensureProjectGitignore, clearCellGitOrphanSuspected } = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

test('gitCell translates a supervisor report and pins automatic commits', () => {
  const calls = [];
  const oldSpawn = gitCellDeps.spawnSync;
  gitCellDeps.spawnSync = (_exe, args, options) => {
    const cfg = JSON.parse(options.env.AT_GIT_SUPERVISOR_CFG);
    calls.push(cfg.args);
    writeFileSync(cfg.outPath, JSON.stringify({ pid: 42, status: 0, signal: null, stdout: 'ok', stderr: '', error: null, killConfirmed: true }));
    return { status: 0, signal: null, stderr: '' };
  };
  try {
    const result = gitCell('a', ['commit', '-m', 'message']);
    assert.equal(result.status, 0);
    assert.equal(result.killConfirmed, true);
    assert.deepEqual(calls[0].slice(0, 4), ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=']);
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

test('repository facade delegates git bookkeeping through deterministic seams', () => {
  const cell = 'repo-cell';
  const cellDir = join(root, cell);
  mkdirSync(join(cellDir, '.git'), { recursive: true });
  writeFileSync(join(cellDir, '.gitignore'), 'custom\n');
  const old = { ...repositoryDeps };
  const calls = [];
  repositoryDeps.withCellMutex = (_address, _what, fn) => fn();
  repositoryDeps.gitCell = (_address, args) => {
    calls.push(args);
    if (args[0] === 'add') return { status: 0, stderr: '', stdout: '' };
    if (args[0] === 'diff') return { status: 1, stderr: '', stdout: '' };
    return { status: 0, stderr: '', stdout: '' };
  };
  try {
    repositoryDeps.projectDir = join(root, 'project');
    mkdirSync(repositoryDeps.projectDir, { recursive: true });
    ensureProjectGitignore();
    assert.match(readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8'), /agent-tree: cell bookkeeping/);
    ensureProjectGitignore();
    writeFileSync(join(repositoryDeps.projectDir, '.gitignore'), '# keep custom rules\n# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)\n');
    ensureProjectGitignore();
    const upgraded = readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8');
    assert.ok(upgraded.startsWith('# keep custom rules\n'));
    assert.match(upgraded, /\.rush\//);
    assert.equal(upgraded.match(/# agent-tree: cell bookkeeping/g).length, 1);
    ensureProjectGitignore();
    assert.equal(readFileSync(join(repositoryDeps.projectDir, '.gitignore'), 'utf8'), upgraded);
    repositoryDeps.gitCell = (_address, args) => {
      calls.push(args);
      if (args[0] === 'init') mkdirSync(join(root, 'fresh', '.git'), { recursive: true });
      return { status: 0, stderr: '', stdout: '' };
    };
    initCellGit('fresh', { isBirth: true });
    repositoryDeps.gitCell = () => ({ status: null, killConfirmed: false, stderr: 'uncertain', stdout: '' });
    initCellGit('init-orphan', { isBirth: true });
    calls.length = 0;
    repositoryDeps.gitCell = (_address, args) => {
      calls.push(args);
      if (args[0] === 'add') return { status: 0, stderr: '', stdout: '' };
      if (args[0] === 'diff') return { status: 1, stderr: '', stdout: '' };
      return { status: 0, stderr: '', stdout: '' };
    };
    commitCell(cell, 'unit commit');
    assert.deepEqual(calls.map((args) => args[0]), ['add', 'diff', 'commit']);
    assert.match(readFileSync(join(cellDir, '.gitignore'), 'utf8'), /\*\.tmp-\*/);
    repositoryDeps.gitCell = (_address, args) => args[0] === 'add'
      ? { status: 1, stderr: 'add failed', stdout: '' }
      : { status: 0, stderr: '', stdout: '' };
    commitCell(cell, 'add failure');
    repositoryDeps.gitCell = (_address, args) => args[0] === 'commit'
      ? { status: 1, stderr: 'commit failed', stdout: '' }
      : (args[0] === 'diff' ? { status: 1, stderr: '', stdout: '' } : { status: 0, stderr: '', stdout: '' });
    commitCell(cell, 'commit failure');
    repositoryDeps.gitCell = (_address, args) => args[0] === 'commit'
      ? { status: null, killConfirmed: false, stderr: 'orphan', stdout: '' }
      : (args[0] === 'diff' ? { status: 1, stderr: '', stdout: '' } : { status: 0, stderr: '', stdout: '' });
    commitCell(cell, 'orphan commit');
    clearCellGitOrphanSuspected(cell);
    repositoryDeps.gitCell = () => ({ status: 1, stderr: 'failed', stdout: '' });
    const failed = gitCellChecked(cell, ['status'], 'checking');
    assert.equal(failed.status, 1);
  } finally {
    Object.assign(repositoryDeps, old);
  }
});
