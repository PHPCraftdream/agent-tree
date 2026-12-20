import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createScriptedGit, captureNotes, PUB } from '../../fixtures/task-commits-helpers.js';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-history-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'task-commits-history', 'status', '--agents-root', agents, '--cwd', proj];
const { initCellGit, commitCell, commitTaskCell, cellCommitsMode, bindTaskFiles, resetGitNotes, commitTaskSnapshot,
  buildTaskEntries, repositoryDeps } =
  await import('../../../../skills/agent-new/assets/lib/foundation/git.js');

test.after(() => { repositoryDeps.gitCell = realGitCell; rmSync(base, { recursive: true, force: true }); });
const realGitCell = repositoryDeps.gitCell;

const ADDR = 'addr';
const cellDir = join(agents, ADDR);
const run = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const owner = (cwd, args) => run(cwd, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false', ...args]);
const subjects = () => run(proj, ['log', '--reverse', '--format=%s']).stdout.trim().split('\n').filter(Boolean);
const showFiles = (cwd, rev = 'HEAD') => run(cwd, ['show', '--name-only', '--format=%s', rev]).stdout.split('\n').slice(1).filter(Boolean);
const allCommittedFiles = () => run(proj, ['log', '--name-only', '--format=']).stdout.split('\n').filter(Boolean);
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const trackingStore = () => JSON.parse(readFileSync(join(agents, '_meta', ADDR, 'task-tracking.json'), 'utf8'));
const pendingStore = () => JSON.parse(readFileSync(join(agents, '_meta', ADDR, 'pending-task-commits.json'), 'utf8'));

function setMode(mode) {
  mkdirSync(join(agents, '_meta'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: mode }) + '\n');
}

// A fresh project repository per mode: owner commit only.
function freshRepo() {
  rmSync(join(proj, '.git'), { recursive: true, force: true });
  assert.equal(run(proj, ['init', '-q']).status, 0);
  writeFileSync(join(proj, 'README.md'), 'owner\n');
  assert.equal(owner(proj, ['add', 'README.md']).status, 0);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'owner init']).status, 0);
}

function resetScenario(mode) {
  setMode(mode);
  resetGitNotes();
  rmSync(cellDir, { recursive: true, force: true });
  rmSync(join(agents, '_meta', ADDR), { recursive: true, force: true });
  freshRepo();
}

// Birth: charter, notes/ and tasks/ on disk; deferral note captured for assertion.
function birthCell({ expectBirthCommit, expectDeferralNote = false }) {
  mkdirSync(join(cellDir, 'notes'), { recursive: true });
  mkdirSync(join(cellDir, 'tasks'), { recursive: true });
  writeFileSync(join(cellDir, 'charter.md'), `# ${ADDR}\n`);
  const notes = [];
  const realError = console.error;
  console.error = (line) => notes.push(String(line));
  try { initCellGit(ADDR, { isBirth: true }); } finally { console.error = realError; }
  assert.equal(existsSync(join(cellDir, 'charter.md')), true, 'the charter stays on disk in every mode');
  assert.equal(existsSync(join(cellDir, '.gitignore')), true, 'gitignores are still ensured in every mode');
  if (expectBirthCommit) {
    assert.deepEqual(subjects(), ['owner init', 'birth: initial charter']);
  } else {
    assert.deepEqual(subjects(), ['owner init'], 'cell_commits=task: NO birth commit (deferred, R7)');
    if (expectDeferralNote) assert.match(notes.join('\n'), /no birth commit for "addr"/);
  }
}

// A REAL ref lock where git actually locks it: the only real-git way to fail the atomic update-ref.
function lockBranch() {
  const branch = run(proj, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  mkdirSync(join(proj, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(proj, '.git', 'refs', 'heads', `${branch}.lock`), 'held\n');
  return () => rmSync(join(proj, '.git', 'refs', 'heads', `${branch}.lock`));
}

// task open in process: notes are untracked (birth defers), so binds go through the owner's @sha256 pin (H5).
function openTask(name, tracks = []) {
  mkdirSync(join(cellDir, 'tasks'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', name), 'brief\n');
  if (tracks.length) {
    bindTaskFiles(ADDR, name, tracks.map((p) => `${p}@${shaOf(join(cellDir, ...p.split('/')))}`));
  }
}

// task done in process: report appended, brief moved, close commit; task mode routes through commitTaskCell({ brief }).
function closeTask(name, confirms = {}) {
  const brief = readFileSync(join(cellDir, 'tasks', name), 'utf8');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', name), `${brief}\n\n---\n\n## Report (now)\n\nok\n`);
  rmSync(join(cellDir, 'tasks', name));
  if (cellCommitsMode() === 'current') {
    commitCell(ADDR, `task done: ${name}`);
    return { result: 'skipped' };
  }
  return commitTaskCell(ADDR, `task done: ${name}`, { brief: name, confirms });
}

// Noise: an unbound user note, an owner-staged path outside .agents, and a child cell.
function plantNoise() {
  writeFileSync(join(cellDir, 'notes', 'user.md'), 'user\n');
  writeFileSync(join(proj, 'owner-staged.txt'), 'staged\n');
  assert.equal(owner(proj, ['add', 'owner-staged.txt']).status, 0);
  mkdirSync(join(cellDir, 'kid'), { recursive: true });
  mkdirSync(join(agents, '_meta', ADDR, 'kid'), { recursive: true });
  writeFileSync(join(agents, '_meta', ADDR, 'kid', 'passport.json'), '{}\n');
  writeFileSync(join(cellDir, 'kid', 'charter.md'), '# kid\n');
}

test('cell_commits=current: birth commit, task open commits, done is whole-cell', () => {
  resetScenario('current');
  birthCell({ expectBirthCommit: true });
  writeFileSync(join(cellDir, 'notes', 'turn.md'), 'turn\n');
  commitCell(ADDR, 'note change'); // per-turn path, unchanged in current mode
  writeFileSync(join(cellDir, 'tasks', 'alpha.md'), 'brief\n');
  commitCell(ADDR, 'task open: alpha.md'); // current mode: open still commits the cell
  plantNoise();
  writeFileSync(join(cellDir, 'tasks', 'beta.md'), 'beta\n');
  const outcome = closeTask('alpha.md');
  assert.equal(outcome.result, 'skipped', 'current mode does not route through the task commit');
  assert.deepEqual(subjects(),
    ['owner init', 'birth: initial charter', 'note change', 'task open: alpha.md', 'task done: alpha.md']);
  const done = showFiles(proj).join('\n');
  // Whole-cell semantics unchanged: other briefs and the user note ride along; the owner's staged file and the child cell do not.
  assert.match(done, /\.agents\/addr\/(tasks\/done\/alpha\.md|tasks\/beta\.md|notes\/user\.md)/);
  assert.equal(/owner-staged\.txt|addr\/kid\//.test(done), false);
  assert.match(run(proj, ['diff', '--cached', '--name-only']).stdout, /owner-staged\.txt/);
});

test('cell_commits=task: no birth commit, none at open; close commits exactly brief + tracked file', () => {
  resetScenario('task');
  birthCell({ expectBirthCommit: false, expectDeferralNote: true });
  writeFileSync(join(cellDir, 'notes', 'work-note.md'), 'original\n');
  openTask('alpha.md', ['notes/work-note.md']);
  assert.deepEqual(subjects(), ['owner init'], 'R1: task open commits NOTHING in task mode');
  const store = trackingStore();
  assert.equal(store.version, 1);
  assert.deepEqual(store.tasks['alpha.md'],
    [{ path: 'notes/work-note.md', sha256: shaOf(join(cellDir, 'notes', 'work-note.md')), pinned: true }]);

  // The agent's work: the bound file changes (CONFIRMED at close with
  // --confirm, H7); an unbound file and noise appear.
  writeFileSync(join(cellDir, 'notes', 'work-note.md'), 'worked\n');
  plantNoise();
  const outcome = closeTask('alpha.md', { 'notes/work-note.md': shaOf(join(cellDir, 'notes', 'work-note.md')) });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(subjects(), ['owner init', 'task done: alpha.md'], 'exactly ONE new commit');
  assert.deepEqual(showFiles(proj).sort(), ['.agents/addr/notes/work-note.md', '.agents/addr/tasks/done/alpha.md'],
    'the close commit is exactly the done brief and the tracked file');
  // The unbound note is reported, never committed; the child cell never appears.
  assert.ok(outcome.unboundDirty.includes('notes/user.md') && !outcome.unboundDirty.some((n) => n.startsWith('kid')));
  assert.equal(allCommittedFiles().some((f) => /notes\/user\.md|owner-staged\.txt|addr\/kid\//.test(f)), false);
  assert.match(run(proj, ['diff', '--cached', '--name-only']).stdout, /owner-staged\.txt/);
  assert.ok(!existsSync(join(proj, '.git', 'index.lock')), 'the publish+install left no index.lock');
  // The binding is consumed: the store no longer names this brief.
  assert.equal(trackingStore().tasks['alpha.md'], undefined);

  // Empty gate: a second close with nothing bound and nothing changed commits
  // nothing. The close commit is invoked DIRECTLY (the brief is already moved).
  const outcome2 = commitTaskCell(ADDR, 'task done: alpha.md', { brief: 'alpha.md' });
  assert.equal(outcome2.result, 'empty');
  assert.deepEqual(subjects(), ['owner init', 'task done: alpha.md'], 'no empty commits');
});

test('cell_commits=task: an index.lock failure records a pending commit that the next close lands', () => {
  resetScenario('task');
  birthCell({ expectBirthCommit: false });
  writeFileSync(join(cellDir, 'notes', 'm.md'), 'work\n');
  openTask('gamma.md', ['notes/m.md']);
  writeFileSync(join(cellDir, 'notes', 'm.md'), 'worked\n');
  const gammaSha = shaOf(join(cellDir, 'notes', 'm.md'));
  // Hold a real ref lock: the publisher fails at the atomic update-ref.
  const unlock = lockBranch();
  const failed = closeTask('gamma.md', { 'notes/m.md': gammaSha });
  assert.equal(failed.result, 'failed');
  assert.equal(failed.pendingRecorded, true);
  assert.deepEqual(pendingStore().commits.map((c) => [c.message, c.attempts, Object.keys(c.versions).sort()]),
    [['task done: gamma.md', 0, ['notes/m.md', 'tasks/done/gamma.md']]], 'the intent records the byte-identical versions of every spec path (H1)');
  assert.match(run(proj, ['status', '--porcelain', '--untracked-files=all']).stdout, /tasks\/done\/gamma\.md[\s\S]*notes\/m\.md/, 'nothing lost');
  unlock();

  // The next close of this cell retries the pending first, with its ORIGINAL message.
  openTask('delta.md');
  const retried = closeTask('delta.md');
  assert.equal(retried.result, 'committed');
  assert.equal(retried.retried, 1);
  assert.deepEqual(subjects(), ['owner init', 'task done: gamma.md', 'task done: delta.md']);
  assert.deepEqual(showFiles(proj, 'HEAD~1').sort(),
    ['.agents/addr/notes/m.md', '.agents/addr/tasks/done/gamma.md'],
    'the retried commit carries the original spec');
  assert.deepEqual(pendingStore().commits, [], 'the pending store is emptied');
});

test('cell_commits=task: a note edited after a failed close drops the pending retry (R1, H1)', () => {
  resetScenario('task');
  birthCell({ expectBirthCommit: false });
  writeFileSync(join(cellDir, 'notes', 'r1.md'), 'v0\n');
  openTask('r1a.md', ['notes/r1.md']);
  writeFileSync(join(cellDir, 'notes', 'r1.md'), 'work\n');
  const unlock = lockBranch();
  const failed = closeTask('r1a.md', { 'notes/r1.md': shaOf(join(cellDir, 'notes', 'r1.md')) });
  assert.equal(failed.result, 'failed');
  assert.equal(failed.pendingRecorded, true);
  // The owner edits the bound note AFTER the failed attempt: new bytes must never be committed under the OLD message.
  writeFileSync(join(cellDir, 'notes', 'r1.md'), 'owner edit after the failure\n');
  unlock();
  openTask('r1b.md');
  let outcome;
  const notes = captureNotes(() => { outcome = closeTask('r1b.md'); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.equal(outcome.expiredPending, 1);
  assert.match(notes.join('\n'), /content of notes\/r1\.md changed since the failed attempt/);
  assert.equal(subjects().includes('task done: r1a.md'), false, 'nothing committed under the old message');
  assert.deepEqual(showFiles(proj), ['.agents/addr/tasks/done/r1b.md']);
  assert.match(run(proj, ['status', '--porcelain', '--untracked-files=all']).stdout, /notes\/r1\.md/, 'the note stays uncommitted');
  assert.deepEqual(pendingStore().commits, [], 'the pending store is emptied');
});

test('cell_commits=task: an index-level change after a failed close drops the pending retry (R6, H1)', () => {
  resetScenario('task');
  birthCell({ expectBirthCommit: false });
  writeFileSync(join(cellDir, 'notes', 'r6.md'), 'v0\n');
  openTask('r6a.md', ['notes/r6.md']);
  writeFileSync(join(cellDir, 'notes', 'r6.md'), 'work\n');
  const unlock = lockBranch();
  assert.equal(closeTask('r6a.md', { 'notes/r6.md': shaOf(join(cellDir, 'notes', 'r6.md')) }).result, 'failed');
  unlock();
  // The owner stages the note while the retry waits: the index changed for a spec path, so the entry drops.
  assert.equal(owner(proj, ['add', '.agents/addr/notes/r6.md']).status, 0);
  openTask('r6b.md');
  let outcome;
  const notes = captureNotes(() => { outcome = closeTask('r6b.md'); });
  assert.equal(outcome.expiredPending, 1);
  assert.match(notes.join('\n'), /the index changed since the failed attempt \(notes\/r6\.md is staged\)/);
  assert.equal(subjects().includes('task done: r6a.md'), false);
  assert.deepEqual(showFiles(proj), ['.agents/addr/tasks/done/r6b.md']);
  assert.match(run(proj, ['diff', '--cached', '--name-only']).stdout, /notes\/r6\.md/, 'the staged version survives');
});

test('cell_commits=task: a staged brief is never overwritten by the close (R3, H3)', () => {
  resetScenario('task');
  birthCell({ expectBirthCommit: false });
  openTask('r3.md'); // brief only, no tracking
  // The owner stages their own version of the OPEN brief before the close.
  assert.equal(owner(proj, ['add', '.agents/addr/tasks/r3.md']).status, 0);
  const outcome = closeTask('r3.md');
  assert.equal(outcome.result, 'committed', 'the unstaged done record still commits');
  assert.deepEqual(outcome.ambiguous,
    [{ path: 'tasks/r3.md', kind: 'ambiguous', reason: 'the index holds staged changes for this brief — committing would discard them' }]);
  assert.deepEqual(showFiles(proj), ['.agents/addr/tasks/done/r3.md'], 'no commit contains the staged brief');
  assert.match(run(proj, ['diff', '--cached', '--name-only']).stdout, /tasks\/r3\.md/, 'the owner\'s staged version survives');
});

test('cell_commits=off: the engine never commits; open only writes the brief and the binding', () => {
  resetScenario('off');
  birthCell({ expectBirthCommit: false }); // off: initCellGit returns before any commit
  assert.match(run(proj, ['status', '--porcelain', '--untracked-files=all']).stdout, /charter\.md/);
  writeFileSync(join(cellDir, 'notes', 'n.md'), 'note\n');
  openTask('omicron.md', ['notes/n.md']);
  assert.deepEqual(subjects(), ['owner init']);
  assert.equal(existsSync(join(cellDir, 'tasks', 'omicron.md')), true, 'files stay on disk for the owner');
  assert.equal(trackingStore().tasks['omicron.md'][0].path, 'notes/n.md', 'the binding is recorded');
  let outcome = null;
  captureNotes(() => { outcome = closeTask('omicron.md'); });
  assert.deepEqual(outcome, { result: 'skipped', reason: 'cell_commits=task is not active' });
  assert.equal(existsSync(join(cellDir, 'tasks', 'done', 'omicron.md')), true);
});

// ---------- scripted branch coverage of the publisher ----------
let calls = []; // full argv (+ stdin) of every scripted git call of the current script
// Routing: the two `ls-files -s --full-name -z -- :/` calls of a prepare attempt
// are answered BY CALL ORDER (1st = capture, 2nd = prepared verification).
const scripted = createScriptedGit({
  repositoryDeps,
  realGitCell,
  proj,
  headDiffFallback: { status: 1 }, // default: the gate sees tracked changes
  onCall: (args, opts) => calls.push({ args, stdin: opts && opts.stdin }),
});

test('task-tree: the tree is built bottom-up, sorted in git tree order, with an mktree per level (stdin routing)', () => {
  resetScenario('task');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 't.md'), 'moved\n');
  calls = [];
  scripted({ ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/t.md\0` });
  resetGitNotes();
  const outcome = commitTaskCell(ADDR, 'm', { brief: 't.md' });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  // The cell lives at .agents/addr: the ROOT-RELATIVE path descends five levels.
  const mkCalls = calls.filter((c) => c.args[0] === 'mktree');
  assert.equal(mkCalls.length, 5, `one mktree per directory level (${mkCalls.length})`);
  assert.deepEqual(mkCalls[0].args, ['mktree', '-z'], 'mktree runs with -z (NUL-separated entries)');
  for (const c of mkCalls) {
    assert.equal(typeof c.stdin, 'string', 'mktree input travels through the supervisor stdin route');
    for (const line of c.stdin.split('\0')) {
      if (line) assert.match(line, /^\d{6} (blob|tree) [0-9a-f]{40}\t[^ \t]+$/, 'mktree entry shape');
    }
  }
  const ct = calls.find((c) => c.args[0] === 'commit-tree');
  assert.deepEqual(ct.args.slice(2), ['-p', 'HEAD', '-m', 'm']);
  assert.deepEqual(calls.find((c) => c.args[0] === 'update-ref').args,
    ['update-ref', 'HEAD', 'c'.repeat(40), '1'.repeat(40)], 'compare-and-swap update-ref HEAD <new> <born>');
});

test('task-tree: a level whose entries are all removed is PRUNED — dropped from its parent mktree input', () => {
  resetScenario('task');
  calls = [];
  scripted({
    // ROOT-RELATIVE walk (the cell is .agents/addr, so sub/x is
    // .agents/addr/sub/x): root > .agents > addr > sub > x — every level
    // prunes to empty; only the root ever assembles an (empty) tree.
    ...PUB,
    // The CAPTURE must hold the HEAD entry being removed, or the staged-deletion
    // check refuses the publication before any mktree runs (capture/HEAD consistent).
    capture: `100644 ${'b'.repeat(40)} 0\t.agents/addr/sub/x\0`, prepared: '',
    [`ls-tree -z --full-tree ${'a'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'d'.repeat(40)}\t.agents\0` },
    [`ls-tree -z --full-tree ${'d'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'e'.repeat(40)}\taddr\0` },
    [`ls-tree -z --full-tree ${'e'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'f'.repeat(40)}\tsub\0` },
    [`ls-tree -z --full-tree ${'f'.repeat(40)}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\tx\0` },
  });
  resetGitNotes();
  const snapshot = commitTaskSnapshot(ADDR, 'prune', [{ path: 'sub/x', remove: true }], { fnName: 'test' });
  assert.equal(snapshot.result, 'committed');
  const mkCalls = calls.filter((c) => c.args[0] === 'mktree');
  assert.equal(mkCalls.length, 1, 'a pruned NON-ROOT level returns "" WITHOUT an mktree; only the root assembles');
  assert.equal(mkCalls.at(-1).stdin, '', 'the root level has no surviving entries beyond the pruned chain');
});

test('task-tree: a mode-null entry reuses the existing tree entry mode; foreign siblings carry through unchanged', () => {
  resetScenario('task');
  calls = [];
  scripted({
    // The ROOT tree (tree-relative): .agents subtree, a gitlink and a symlink
    // the close must NEVER touch; the walk descends root > .agents > addr.
    ...PUB,
    // The capture holds keep.sh's HEAD entry (mode + blob) so the staged-conflict
    // check sees an unchanged owner entry; the prepared listing carries BOTH
    // published paths with the re-hashed (PUB) blob id.
    capture: `100755 ${'a'.repeat(40)} 0\t.agents/addr/keep.sh\0`,
    prepared: `100755 ${'b'.repeat(40)} 0\t.agents/addr/keep.sh\u{0}100644 ${'b'.repeat(40)} 0\t.agents/addr/new.md\0`,
    [`ls-tree -z --full-tree ${'a'.repeat(40)}`]: { status: 0, stdout: [`040000 tree ${'d'.repeat(40)}\t.agents`, `160000 commit 1234567890123456789012345678901234567890\tsubmod`, `120000 blob ${'9'.repeat(40)}\tlink`].join('\0') + '\0' },
    [`ls-tree -z --full-tree ${'d'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'e'.repeat(40)}\taddr\0` },
    [`ls-tree -z --full-tree ${'e'.repeat(40)}`]: { status: 0, stdout: `100755 blob ${'a'.repeat(40)}\tkeep.sh\0` },
  });
  resetGitNotes();
  const snapshot = commitTaskSnapshot(ADDR, 'm', [
    { path: 'new.md', blob: Buffer.from('new\n'), mode: null }, // mode null, no existing entry → 100644
    { path: 'keep.sh', blob: Buffer.from('#!/bin/sh\n'), mode: null }, // mode null, existing 100755 → reused
  ], { fnName: 'test' });
  assert.equal(snapshot.result, 'committed');
  const levels = calls.filter((c) => c.args[0] === 'mktree').map((c) => c.stdin.split('\0'));
  const addr = levels[0]; // deepest level assembles first: .agents/addr
  assert.match(addr.join('\0'), /100644 blob b{40}\tnew\.md/, 'a new file defaults to 100644 (re-hashed id)');
  assert.ok(addr.includes(`100755 blob ${'b'.repeat(40)}\tkeep.sh`), 'keep.sh keeps its 100755 mode with the NEW (re-hashed) id');
  const root = levels.at(-1); // the root assembles last
  assert.ok(root.includes(`160000 commit 1234567890123456789012345678901234567890\tsubmod`), 'the ROOT-level gitlink carries through UNCHANGED');
  assert.ok(root.includes(`120000 blob ${'9'.repeat(40)}\tlink`), 'the ROOT-level symlink carries through UNCHANGED');
});

test('task-tree: a missing subtree in HEAD is empty; an unreadable HEAD tree is honest', () => {
  resetScenario('task');
  calls = [];
  scripted({ headTree: { status: 128, stderr: 'fatal: not a tree' } });
  resetGitNotes();
  const badTree = commitTaskSnapshot(ADDR, 'm', [{ path: 'a.md', blob: Buffer.from('a\n') }], { fnName: 'test' });
  assert.equal(badTree.result, 'failed');
  assert.match(badTree.reason, /git could not read the HEAD tree/);
  assert.equal(calls.some((c) => c.args[0] === 'mktree'), false, 'no tree is built from an unreadable HEAD');
});

test('publisher: a real foreign index.lock is TEMPORARILY busy — pending recorded, the index and HEAD are untouched', () => {
  resetScenario('task');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'busy.md'), 'moved\n');
  const headBefore = run(proj, ['rev-parse', 'HEAD']).stdout;
  const idxBefore = readFileSync(join(proj, '.git', 'index'));
  // Per-test isolation: the previous test's scripted(headTree:128) must not leak
  // into this real-git close, so the whole cell runs on the REAL git runner.
  const saved = repositoryDeps.gitCell;
  repositoryDeps.gitCell = realGitCell;
  writeFileSync(join(proj, '.git', 'index.lock'), 'foreign\n');
  try {
    const outcome = closeTask('busy.md');
    assert.ok(outcome.result === 'failed' && outcome.refused === undefined
      && /the index is locked by another git process/.test(outcome.reason),
      'the exclusive wx create hits EEXIST: TEMPORARILY busy → PENDING (the next close retries)');
    assert.equal(run(proj, ['rev-parse', 'HEAD']).stdout, headBefore, 'HEAD untouched');
    assert.ok(readFileSync(join(proj, '.git', 'index')).equals(idxBefore), 'the real index is byte-identical');
    assert.equal(pendingStore().commits.length, 1, 'busy records a pending retry; the foreign lock is never deleted');
  } finally { rmSync(join(proj, '.git', 'index.lock')); repositoryDeps.gitCell = saved; }
});

test('publisher: an update-ref CAS failure removes OUR lock, leaves the real index byte-identical, pending keeps the reason', () => {
  resetScenario('task');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'cas.md'), 'moved\n');
  writeFileSync(join(cellDir, 'tasks', 'done', 'own.md'), 'moved\n'); // the own close's spec is non-empty too
  mkdirSync(join(agents, '_meta', ADDR), { recursive: true });
  writeFileSync(join(agents, '_meta', ADDR, 'pending-task-commits.json'), JSON.stringify({ version: 1,
    commits: [{ message: 'task done: cas.md', spec: ['tasks/done/cas.md'], attempts: 0,
      versions: { 'tasks/done/cas.md': shaOf(join(cellDir, 'tasks', 'done', 'cas.md')) } }] }) + '\n');
  const indexBefore = readFileSync(join(proj, '.git', 'index'));
  const unlock = lockBranch(); // a REAL ref lock: the only real-git CAS failure
  const saved = repositoryDeps.gitCell;
  repositoryDeps.gitCell = realGitCell; // per-test isolation: real git end to end
  let outcome; let notes;
  try {
    notes = captureNotes(() => { outcome = commitTaskCell(ADDR, 'task done: own.md', { brief: 'own.md' }); });
  } finally { unlock(); repositoryDeps.gitCell = saved; }
  assert.equal(outcome.result, 'failed');
  assert.match(notes.join('\n'), /pending retry failed: git update-ref failed/, 'the reason is verbatim');
  assert.ok(!existsSync(join(proj, '.git', 'index.lock')), 'OUR index.lock was removed on the failed publish');
  assert.ok(readFileSync(join(proj, '.git', 'index')).equals(indexBefore), 'the real index is byte-identical (NON-publication)');
  assert.ok(pendingStore().commits.some((c) => c.message === 'task done: cas.md' && c.attempts === 1), 'the intent stays pending with its attempt counted');
  assert.ok(pendingStore().commits.some((c) => c.message === 'task done: own.md'), 'the own close intent stays pending too');
});

test('taskCommitGate: an ls-files --others failure is infrastructure — failed close, pending recorded', () => {
  resetScenario('task');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'of.md'), 'moved\n');
  calls = [];
  scripted({ headDiff: { status: 0 }, others: { status: 128, stderr: 'fatal: boom' } });
  resetGitNotes();
  let outcome;
  const notes = captureNotes(() => { outcome = commitTaskCell(ADDR, 'task done: of.md', { brief: 'of.md' }); });
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.reason, 'git could not list untracked paths (ls-files exited 128)');
  assert.equal(outcome.pendingRecorded, true);
  assert.match(notes.join('\n'), /git ls-files failed \(status=128\)/);
});
test('task-tree: confirmed bytes are hashed with hash-object --stdin --path (attributes honored), publication stays atomic', () => {
  resetScenario('task');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'tmp.md'), 'moved\n');
  const argvs = [];
  repositoryDeps.gitCell = (address, args, opts) => {
    argvs.push(args);
    return realGitCell(address, args, opts);
  };
  let outcome;
  try {
    resetGitNotes();
    outcome = commitTaskCell(ADDR, 'm', { brief: 'tmp.md' });
  } finally { repositoryDeps.gitCell = realGitCell; }
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  const ho = argvs.find((a) => a[0] === 'hash-object');
  assert.deepEqual(ho, ['hash-object', '-w', '--stdin', '--path', 'tasks/done/tmp.md'],
    'the confirmed bytes travel stdin with the CELL-RELATIVE --path (git cwd is the cell), so attributes apply');
  assert.deepEqual(subjects(), ['owner init', 'm'], 'the atomic publication created exactly one commit');
  assert.equal(run(proj, ['show', 'HEAD:.agents/addr/tasks/done/tmp.md']).stdout, 'moved\n',
    'the published blob byte-equals the confirmed bytes');
  const staged = owner(proj, ['diff', '--cached', '--name-only']).stdout;
  assert.equal(staged.split('\n').filter((l) => l.includes('addr/')).length, 0, 'the atomic prepared-index install left no reverse staged diff');
});

test('task-tree: the git tree sort order — a directory sorts as if it carried a trailing "/"', () => {
  resetScenario('task');
  calls = [];
  scripted({ ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/sub.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/sub/x.md\0` });
  resetGitNotes();
  // '.'(0x2E) < '/'(0x2F), and git sorts a directory as 'sub/': the FILE sorts FIRST.
  const snapshot = commitTaskSnapshot(ADDR, 'm', [
    { path: 'sub.md', blob: Buffer.from('s\n') },
    { path: 'sub/x.md', blob: Buffer.from('x\n') },
  ], { fnName: 'test' });
  assert.equal(snapshot.result, 'committed');
  // Levels assemble DEEPEST-first: #0 is .agents/addr/sub (holding only x.md);
  // #1 is .agents/addr, holding sub.md and the sub directory.
  const levels = calls.filter((c) => c.args[0] === 'mktree').map((c) => c.stdin.split('\0').filter(Boolean));
  assert.match(levels[0][0], /\tx\.md$/, 'the deepest level (.agents/addr/sub) holds only x.md');
  assert.equal(levels[1].length, 2);
  assert.match(levels[1][0], /\tsub\.md$/, "the FILE sorts first ('.' < '/' of the directory's virtual trailing slash)");
  assert.match(levels[1][1], /\tsub$/, 'the DIRECTORY sorts second (base_name_compare, trailing slash)');
});

test('task-tree: hash-object / ls-tree / mktree failures are infrastructure failures with named steps', () => {
  for (const [script, pattern] of [
    [{ 'hash-object': { status: 128, stderr: 'fatal: boom' } }, /git hash-object failed .*a\.md \(status=128\)/],
    [{ [`ls-tree -z --full-tree ${'a'.repeat(40)}`]: { status: 128, stderr: 'fatal: bad tree' } }, /could not assemble the new tree/],
    [{ mktree: { status: 128, stderr: 'fatal: bad input' } }, /could not assemble the new tree/],
  ]) {
    resetScenario('task');
    calls = [];
    scripted({ ...PUB, ...script });
    resetGitNotes();
    const out = commitTaskSnapshot(ADDR, 'm', [{ path: 'a.md', blob: Buffer.from('a\n') }], { fnName: 'test' });
    assert.match(out.reason, pattern);
  }
});
