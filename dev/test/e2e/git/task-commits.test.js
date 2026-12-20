// Task-scoped commits (cell_commits=task) in process: every git answer is scripted through
// repositoryDeps.gitCell (full argv recorded), so every branch of git/task-commit.js and
// git/task-tree.js is reached without a real repository (real-git history lives in the sibling files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createScriptedGit, captureNotes, PUB } from '../../fixtures/task-commits-helpers.js';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-commits-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents'); // fake harness: NO real git anywhere — .git/index is seeded as raw bytes below
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'task-commits', 'status', '--agents-root', agents, '--cwd', proj];
const git = await import('../../../../skills/agent-new/assets/lib/foundation/git.js');
const { repositoryDeps, commitCell, commitTaskCell, turnCommitCell, cellCommitsMode,
  resetGitNotes, clearCellGitOrphanSuspected, taskTrackProblem, bindTaskFiles,
  setTaskCommitDeps, TASK_TRACK_LIMITS } = git;

const realGitCell = repositoryDeps.gitCell;
const commands = []; // full argv of every scripted git call
test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  setTaskCommitDeps(); // restore real fs seams
  rmSync(base, { recursive: true, force: true });
});

function setMode(mode) {
  mkdirSync(join(agents, '_meta'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: mode }) + '\n');
}

// Task-path routing: gate keys `verifyHead`/`headTree` (40-hex defaults), `headDiff`,
// `others`; plumbing keys hash-object / ls-tree -z --full-tree <id> / mktree -z (increasing 40-hex ids) /
// commit-tree / update-ref, all defaulting to success. The two `ls-files -s
// --full-name -z -- :/` calls of a prepare attempt are routed BY CALL ORDER
// (1st = capture, 2nd = prepared verification) — both carry GIT_INDEX_FILE.
const scripted = createScriptedGit({
  repositoryDeps,
  realGitCell,
  proj,
  onCall: (args) => commands.push(args),
});

// A cell with a charter, notes/ and tasks/ (what birth leaves on disk).
function cell(address) {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'charter.md'), `# ${address}\n`);
  mkdirSync(join(proj, '.git'), { recursive: true });
  writeFileSync(join(proj, '.git', 'index'), 'base\n'); // the prepare phase reads the real index bytes, so seed them
  return dir;
}

function childCell(address, name) {
  mkdirSync(join(agents, ...address.split('/'), name), { recursive: true });
  mkdirSync(join(agents, '_meta', ...address.split('/'), name), { recursive: true });
  writeFileSync(join(agents, '_meta', ...address.split('/'), name, 'passport.json'), '{}\n');
}

const cellOf = (address) => join(agents, ...address.split('/'));
const meta = (address) => join(agents, '_meta', ...address.split('/'));
const trackingStore = (address) => JSON.parse(readFileSync(join(meta(address), 'task-tracking.json'), 'utf8'));
const pendingStore = (address) => JSON.parse(readFileSync(join(meta(address), 'pending-task-commits.json'), 'utf8'));
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

setMode('task');

// ---------- cellCommitsMode / deferral (repository.js behaviour, unchanged) ----------

test('cellCommitsMode: task reads as task, absent stays current, unknown is off with the new note', () => {
  setMode('task');
  assert.equal(cellCommitsMode(), 'task');
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({}) + '\n');
  assert.equal(cellCommitsMode(), 'current');
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: 'maybe' }) + '\n');
  resetGitNotes();
  const notes = captureNotes(() => assert.equal(cellCommitsMode(), 'off'));
  assert.match(notes[0], /cell_commits in .* is "maybe", not current, task or off/);
  setMode('task');
});

test('commitCell and turnCommitCell in task mode defer: no git call, one note each', () => {
  cell('defer');
  scripted({});
  resetGitNotes();
  commands.length = 0;
  const notes = captureNotes(() => { commitCell('defer', 't1'); commitCell('defer', 't2'); });
  assert.equal(commands.length, 0, 'task mode makes no git call at all on the turn path');
  assert.match(notes[0], /cell_commits=task/);
  assert.match(notes[0], /deferred/);
  assert.equal(notes.filter((n) => /deferred/.test(n)).length, 1, 'noteOnce: one line per process');
  resetGitNotes();
  const turnNotes = captureNotes(() => { turnCommitCell('defer', 'u1'); turnCommitCell('defer', 'u2'); });
  assert.equal(commands.length, 0);
  assert.match(turnNotes[0], /this turn's automatic cell commit/);
  assert.equal(turnNotes.filter((n) => /is skipped/.test(n)).length, 1);
});

// ---------- taskTrackProblem: every refusal rule ----------

test('taskTrackProblem refuses every malformed or unsafe path with its reason', () => {
  const addr = 'screen';
  cell(addr);
  childCell(addr, 'kid');
  assert.equal(taskTrackProblem(addr, ''), 'the path must be a non-empty string');
  assert.equal(taskTrackProblem(addr, null), 'the path must be a non-empty string');
  assert.equal(taskTrackProblem(addr, 'a'.repeat(201)), `the path is longer than ${TASK_TRACK_LIMITS.pathMax} characters`);
  assert.equal(taskTrackProblem(addr, 'a\\b.md'), 'backslashes are not allowed — use forward slashes');
  assert.equal(taskTrackProblem(addr, '/abs.md'), 'the path is cell-relative and must not start with "/"');
  assert.match(taskTrackProblem(addr, '../escape.md'), /segment "\.\." is not a safe name/);
  assert.match(taskTrackProblem(addr, 'tasks/x.md'), /"tasks\/" is engine-managed/);
  assert.match(taskTrackProblem(addr, '_meta/x.json'), /"_meta\/" is engine-managed/);
  assert.match(taskTrackProblem(addr, 'kid/notes/a.md'), /"kid\/" is a child cell/);
  assert.match(taskTrackProblem(addr, 'notes/missing.md'), /no such file in the cell/);
  // symlink and non-regular file via injected lstat (symlink creation is privilege-gated on Windows CI).
  const dir = cellOf(addr);
  setTaskCommitDeps({ lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false }) });
  assert.match(taskTrackProblem(addr, 'notes/a.md'), /is a symlink/);
  setTaskCommitDeps({ lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => false }) });
  assert.match(taskTrackProblem(addr, 'notes/a.md'), /is not a regular file/);
  setTaskCommitDeps(); // restore
  writeFileSync(join(dir, 'notes', 'a.md'), 'ok\n');
  assert.equal(taskTrackProblem(addr, 'notes/a.md'), null, 'a plain existing file binds');
});

// ---------- bindTaskFiles: limits, dedupe, store shape, refusals ----------
test('bindTaskFiles records the sha256 store, dedupes, enforces the cap, and deletes on empty', () => {
  const addr = 'bind';
  const dir = cell(addr);
  writeFileSync(join(dir, 'notes', 'one.md'), 'one\n');
  writeFileSync(join(dir, 'notes', 'two.md'), 'two\n');
  bindTaskFiles(addr, 'alpha.md', ['notes/one.md', 'notes/two.md', 'notes/one.md']);
  const store = trackingStore(addr);
  assert.equal(store.version, 1);
  assert.deepEqual(store.tasks['alpha.md'].map((e) => e.path), ['notes/one.md', 'notes/two.md'], 'deduped');
  assert.equal(store.tasks['alpha.md'][0].sha256, shaOf(join(dir, 'notes', 'one.md')));
  // Cap: at most TASK_TRACK_LIMITS.files entries.
  assert.throws(() => bindTaskFiles(addr, 'cap.md',
    Array.from({ length: TASK_TRACK_LIMITS.files + 1 }, (_, i) => `f${i}.md`)),
    /at most 8 files can be tracked per task/);
  // An invalid path throws with the refusal reason and nothing is written.
  assert.throws(() => bindTaskFiles(addr, 'bad.md', ['tasks/x.md']), /--track "tasks\/x\.md" refused: /);
  assert.equal(trackingStore(addr).tasks['bad.md'], undefined, 'refusal leaves the store untouched');
  // Empty list deletes the brief's entry.
  bindTaskFiles(addr, 'alpha.md', []);
  assert.equal(trackingStore(addr).tasks['alpha.md'], undefined);
});

// ---------- commitTaskCell: core() outcomes ----------
// SAFE: standard answers for commitShared's safety reads (nothing ignored/unmerged/gitlink).
const SAFE = { 'check-ignore': { status: 1 } };

test('core: a missing binding closes brief-only — spec is the done brief, pre-move left out when absent', () => {
  const addr = 'nobind';
  const dir = cell(addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'only.md'), 'moved\n'); // the post-move record exists in the worktree
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/nobind/tasks/done/only.md\0`,
    headDiff: { status: 0 }, // untracked-only change: nothing tracked differs from HEAD
    others: { status: 0, stdout: 'tasks/done/only.md\n' }, // the untracked brief is the gate
  });
  resetGitNotes();
  commands.length = 0;
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: only.md', { brief: 'only.md' }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  const done = commands.find((a) => a[0] === 'update-index' && a.join(' ').includes('.agents/nobind/tasks/done/only.md'));
  assert.ok(done, 'the publisher aligns the prepared index with a scoped update-index for the published path');
  assert.equal(commands.some((a) => a[0] === 'update-index' && !a.join(' ').includes('done/only.md') && a.join(' ').includes('tasks/only.md')), false, 'the send --task close: pre-move absent everywhere');
  const ct = commands.find((a) => a[0] === 'commit-tree');
  assert.deepEqual(ct.slice(2), ['-p', 'HEAD', '-m', 'task done: only.md'], 'commit-tree publishes the snapshot, parented on HEAD');
  assert.deepEqual(commands.find((a) => a[0] === 'update-ref'),
    ['update-ref', 'HEAD', 'c'.repeat(40), '1'.repeat(40)],
    'ONE atomic publication: compare-and-swap update-ref HEAD <new> <born>');
});

test('core: an unchanged tracked file is excluded, a changed one is included in the spec', () => {
  const addr = 'sha';
  const dir = cell(addr);
  writeFileSync(join(dir, 'notes', 'same.md'), 'same\n');
  writeFileSync(join(dir, 'notes', 'edit.md'), 'edit\n');
  bindTaskFiles(addr, 'b.md', ['notes/same.md', 'notes/edit.md']);
  writeFileSync(join(dir, 'notes', 'edit.md'), 'edited\n'); // changed since open
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true }); writeFileSync(join(dir, 'tasks', 'done', 'b.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/sha/tasks/done/b.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/sha/notes/edit.md\0`,
    'ls-files -- :(literal)tasks/b.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/b.md': { status: 0, stdout: 'tasks/done/b.md\n' },
    'ls-files -- :(literal)notes/same.md': { status: 0, stdout: 'notes/same.md\n' }, 'ls-files -- :(literal)notes/edit.md': { status: 0, stdout: 'notes/edit.md\n' },
    'diff --quiet -- :(literal)notes/same.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/same.md': { status: 0 },
    'diff --quiet -- :(literal)notes/edit.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/edit.md': { status: 0 },
    diff: { status: 1 }, // gate: tracked changes exist
  });
  resetGitNotes();
  commands.length = 0;
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: b.md',
    { brief: 'b.md', confirms: { 'notes/edit.md': shaOf(join(dir, 'notes', 'edit.md')) } }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.unchanged, ['notes/same.md'], 'the sha-equal skip is reported as unchanged');
  assert.ok(commands.some((a) => a[0] === 'hash-object' && a.includes('--stdin') && a.includes('--path'))
    && commands.some((a) => a[0] === 'update-index' && a.join(' ').includes('.agents/sha/notes/edit.md')),
    'hash-object --stdin --path for the bytes; the alignment is update-index scoped to the spec');
  const ct = commands.find((a) => a[0] === 'commit-tree');
  assert.deepEqual(ct.slice(2), ['-p', 'HEAD', '-m', 'task done: b.md'], 'commit-tree carries the message');
  assert.equal(commands.some((a) => a[0] === 'update-index' && commands.indexOf(a) < commands.indexOf(ct)), false, 'no index write before the atomic publication');
  assert.equal(existsSync(join(meta(addr), 'task-tracking.json')), true, 'other briefs may remain');
});

test('core: a tracked file absent from the worktree AND index is dropped as unpublished', () => {
  const addr = 'gone';
  const dir = cell(addr);
  writeFileSync(join(dir, 'notes', 'vanished.md'), 'gone soon\n');
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'g.md'), 'moved\n'); // the done brief exists, so the close still commits
  bindTaskFiles(addr, 'g.md', ['notes/vanished.md']);
  rmSync(join(dir, 'notes', 'vanished.md')); // gone from the worktree
  scripted({ ...SAFE, ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/gone/tasks/done/g.md\0`,
    'ls-files -- :(literal)tasks/g.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/g.md': { status: 0, stdout: 'tasks/done/g.md\n' },
    'ls-files -- :(literal)notes/vanished.md': { status: 0, stdout: '' }, // not in the index either
    diff: { status: 1 }, // gate: tracked changes exist
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: g.md', { brief: 'g.md' }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.unpublished, [{ path: 'notes/vanished.md', kind: 'unpublished', reason: 'not in the worktree and not tracked by git' }]);
  assert.equal(commands.some((a) => a[0] === 'commit-tree' && a.join(' ').includes('vanished.md')), false, 'the dead path is not in the published snapshot');
});

test('core ambiguity (a): another open brief tracking the same path drops it with the reason', () => {
  const addr = 'amba';
  const dir = cell(addr);
  // Both briefs must exist on disk, or the stale-prune drops the b.md binding before screening.
  writeFileSync(join(dir, 'tasks', 'a.md'), 'a\n');
  writeFileSync(join(dir, 'tasks', 'b.md'), 'b\n');
  writeFileSync(join(dir, 'notes', 'shared.md'), 'v1\n');
  bindTaskFiles(addr, 'a.md', ['notes/shared.md']);
  writeFileSync(join(dir, 'notes', 'shared.md'), 'v2\n');
  bindTaskFiles(addr, 'b.md', ['notes/shared.md']);
  writeFileSync(join(dir, 'notes', 'shared.md'), 'v3\n'); // changed under both bindings
  scripted({ ...SAFE, ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/amba/tasks/a.md\0`,
    'ls-files -- :(literal)tasks/a.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/a.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/shared.md': { status: 0, stdout: 'notes/shared.md\n' }, 'diff --quiet -- :(literal)notes/shared.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/shared.md': { status: 0 },
    diff: { status: 1 },
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: a.md', { brief: 'a.md' }); });
  assert.deepEqual(outcome.ambiguous,
    [{ path: 'notes/shared.md', kind: 'ambiguous', reason: 'also tracked by open task "b.md"' }]);
  assert.equal(commands.some((a) => a[0] === 'commit-tree' && a.join(' ').includes('notes/shared.md')), false, 'ambiguous path unpublished');
});

test('core ambiguity (b): owner-staged content differing from the worktree is never committed', () => {
  const addr = 'ambb';
  const dir = cell(addr);
  writeFileSync(join(dir, 'notes', 'x.md'), 'v\n');
  bindTaskFiles(addr, 'c.md', ['notes/x.md']);
  writeFileSync(join(dir, 'notes', 'x.md'), 'w\n'); // changed under the binding
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/c.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/c.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/x.md': { status: 0, stdout: 'notes/x.md\n' },
    'diff --quiet -- :(literal)notes/x.md': { status: 1 }, // worktree differs from index
    'diff --cached --quiet -- :(literal)notes/x.md': { status: 1 }, // index differs from HEAD
    diff: { status: 1 },
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: c.md', { brief: 'c.md' }); });
  assert.deepEqual(outcome.ambiguous.map((a) => a.reason), ['the index holds changes for this file that are not proven to belong to this task']);
});

test('core: the pre-move brief path joins only when indexed or present in the worktree', () => {
  const addr = 'premove';
  const dir = cell(addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'pre.md'), 'moved\n'); // the post-move record exists in the worktree
  scripted({ ...SAFE, ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/premove/tasks/done/pre.md\0`,
    'ls-files -- :(literal)tasks/pre.md': { status: 0, stdout: 'tasks/pre.md\n' }, // in the index
    'ls-files -- :(literal)tasks/done/pre.md': { status: 0, stdout: '' },
    diff: { status: 1 },
  });
  resetGitNotes(); commands.length = 0;
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: pre.md', { brief: 'pre.md' }); });
  assert.ok(commands.some((a) => a[0] === 'update-index' && a.join(' ').includes('.agents/premove/tasks/done/pre.md')), 'the alignment update-index is scoped to the spec');
  const ct = commands.find((a) => a[0] === 'commit-tree');
  assert.deepEqual(ct.slice(2), ['-p', 'HEAD', '-m', 'task done: pre.md'], 'commit-tree publishes the confirmed snapshot');

  // Not in the index but present on disk: still included (the ls-files answer changes, the real file exists).
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/premove/tasks/done/pre.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/premove/tasks/pre.md\0`,
    'ls-files -- :(literal)tasks/pre.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/pre.md': { status: 0, stdout: '' },
    headDiff: { status: 0 }, // both paths untracked-only: the gate reads ls-files --others
    others: { status: 0, stdout: 'tasks/done/pre.md\0tasks/pre.md\0' },
  });
  writeFileSync(join(dir, 'tasks', 'pre.md'), 'left over\n');
  commands.length = 0;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: pre.md', { brief: 'pre.md' }); });
  assert.deepEqual(commands.find((a) => a[0] === 'commit-tree').slice(2), ['-p', 'HEAD', '-m', 'task done: pre.md']);

  // Neither: left out entirely (asserted above via the missing-binding case).
  rmSync(join(dir, 'tasks', 'pre.md'));
});

test('core: pending retries — committed entries are removed, failed ones stay and count', () => {
  const addr = 'retry';
  const dir = cell(addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'now.md'), 'moved\n'); // the done brief exists in the worktree
  writeFileSync(join(dir, 'tasks', 'done', 'earlier.md'), 'moved\n'); // the retried pending's done record (its bytes are vouched by versions)
  mkdirSync(meta(addr), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'broken.md'), 'moved\n');
  // A provable removal: the intent records the pre-move path ABSENT (null) while
  // the index still tracks it (ls-files below) and the done record is byte-vouched —
  // a null version alone proves nothing (H1), so the fixture is a real move shape.
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [
      { message: 'task done: earlier.md', spec: ['tasks/earlier.md', 'tasks/done/earlier.md'], attempts: 0,
        versions: { 'tasks/earlier.md': null, 'tasks/done/earlier.md': shaOf(join(dir, 'tasks', 'done', 'earlier.md')) } },
      { message: 'task done: broken.md', spec: ['tasks/done/broken.md'], versions: { 'tasks/done/broken.md': shaOf(join(dir, 'tasks', 'done', 'broken.md')) } },
    ],
  }) + '\n');
  let preparedTurn = 0;
  scripted({ ...SAFE, ...PUB,
    capture: '',
    prepared: () => `100644 ${'b'.repeat(40)} 0\t.agents/retry/tasks/done/${preparedTurn++ === 0 ? 'earlier.md' : 'now.md'}\0`,
    'ls-files -- :(literal)tasks/done/now.md': { status: 0, stdout: 'tasks/done/now.md\n' },
    'ls-files -- :(literal)tasks/earlier.md': { status: 0, stdout: 'tasks/earlier.md\n' },
    'ls-files -- :(literal)tasks/done/earlier.md': { status: 0, stdout: 'tasks/done/earlier.md\n' },
    'ls-files -- :(literal)tasks/done/broken.md': { status: 0, stdout: 'tasks/done/broken.md\n' },
    diff: { status: 1 }, // gate: tracked changes exist
    'diff --cached --quiet -- :(literal)tasks/done/earlier.md': { status: 0 },
    'diff --cached --quiet -- :(literal)tasks/done/broken.md': { status: 0 },
    // Per-entry plumbing failure: broken.md's commit-tree refuses, the others publish.
    'commit-tree': (args) => args.includes('task done: broken.md') ? { status: 1, stderr: 'fatal: nope' } : { status: 0, stdout: 'c'.repeat(40) },
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: now.md', { brief: 'now.md' }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.equal(outcome.retried, 1, 'only the committed pending counts');
  assert.deepEqual(pendingStore(addr).commits.map((c) => c.message), ['task done: broken.md'], 'the failed pending stays');
});

test('core: a failed commit records {message, spec} in the pending store', () => {
  const addr = 'failed';
  const dir = cell(addr);
  writeFileSync(join(dir, 'notes', 'f.md'), 'f\n');
  bindTaskFiles(addr, 'f.md', ['notes/f.md']);
  writeFileSync(join(dir, 'notes', 'f.md'), 'f2\n'); // changed since open; the done brief below keeps the spec non-empty
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'f.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/failed/tasks/done/f.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/failed/notes/f.md\0`,
    'ls-files -- :(literal)tasks/f.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/f.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/f.md': { status: 0, stdout: 'notes/f.md\n' },
    'diff --quiet -- :(literal)notes/f.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/f.md': { status: 0 },
    headDiff: { status: 1 },
    'update-ref': { status: 1, stderr: 'fatal: ref lock held' }, // the publication step fails
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: f.md', { brief: 'f.md', confirms: { 'notes/f.md': shaOf(join(dir, 'notes', 'f.md')) } }); });
  assert.equal(outcome.result, 'failed');
  assert.match(outcome.reason, /git update-ref failed/);
  assert.equal(outcome.pendingRecorded, true);
  assert.deepEqual(pendingStore(addr).commits,
    [{ message: 'task done: f.md', spec: ['tasks/done/f.md', 'notes/f.md'], attempts: 0, versions: { 'tasks/done/f.md': shaOf(join(dir, 'tasks', 'done', 'f.md')), 'notes/f.md': shaOf(join(dir, 'notes', 'f.md')) } }], 'the intent is recorded');
  assert.equal(commands.some((a) => a[0] === 'add'), false,
    'the user index is NEVER written on the task path — nothing to back up or restore');
});

test('core: a skipped commit (legacy .git in the cell) records a pending entry too', () => {
  const addr = 'skipped';
  const dir = cell(addr);
  mkdirSync(join(dir, '.git')); // legacy layout: skipReason fires before any add
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 's.md'), 'moved\n'); // the done brief exists in the worktree
  scripted({
    'ls-files -- :(literal)tasks/s.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/s.md': { status: 0, stdout: '' },
  });
  resetGitNotes();
  commands.length = 0; // earlier tests scripted git calls through the same array
  let outcome;
  const notes = captureNotes(() => { outcome = commitTaskCell(addr, 'task done: s.md', { brief: 's.md' }); });
  assert.equal(outcome.result, 'skipped');
  assert.equal(outcome.pendingRecorded, true);
  assert.deepEqual(pendingStore(addr).commits, [{ message: 'task done: s.md', spec: ['tasks/done/s.md'], attempts: 0, versions: { 'tasks/done/s.md': shaOf(join(dir, 'tasks', 'done', 's.md')) } }]);
  assert.match(notes.join('\n'), /still has its own \.git/);
  assert.equal(commands.some((a) => a[0] === 'add'), false, 'the index is left alone on a skip');
  rmSync(join(dir, '.git'), { recursive: true });
});

test('core: nothing staged and no pendings yields the empty outcome, no commit', () => {
  const addr = 'empty';
  cell(addr);
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/done/quiet.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/quiet.md': { status: 0, stdout: '' },
    headDiff: { status: 0 }, others: { status: 0, stdout: '' }, // the read-only gate: nothing tracked changed, no untracked spec paths
  });
  resetGitNotes();
  commands.length = 0; // earlier tests scripted git calls through the same array
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: quiet.md', { brief: 'quiet.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(commands.some((a) => a[0] === 'commit-tree' || a[0] === 'update-ref'), false, 'an empty task diff never publishes');
  assert.equal(commands.some((a) => a[0] === 'add'), false, 'the read-only gate returns before ANY index write');
});

test('an unconfirmed tree kill inside commitTaskCell returns failed and reports', () => {
  cell('kill-task');
  scripted({ 'ls-files': { killConfirmed: false, stderr: 'taskkill refused' } });
  resetGitNotes();
  let outcome;
  const notes = captureNotes(() => { outcome = commitTaskCell('kill-task', 'k', { brief: 'k.md' }); });
  assert.equal(outcome.result, 'failed');
  assert.ok(outcome.reason.length > 0, 'the kill reason is carried, not thrown');
  assert.ok(notes.length >= 1, 'the unconfirmed kill is reported, not thrown');
  assert.match(notes.join('\n'), /kill-task/);
  clearCellGitOrphanSuspected('kill-task');
});

test('unboundDirty: whole-cell ls-files -z minus the spec minus child cells, sorted and capped at 8', () => {
  const addr = 'dirty';
  cell(addr);
  childCell(addr, 'kid');
  mkdirSync(join(cellOf(addr), 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellOf(addr), 'tasks', 'done', 'd.md'), 'moved\n'); // the done brief exists in the worktree
  writeFileSync(join(cellOf(addr), 'notes', 'd.md'), 'd\n');
  bindTaskFiles(addr, 'd.md', ['notes/d.md']);
  const rest = ['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/e.md', 'notes/f.md', 'notes/g.md', 'notes/h.md', 'notes/i.md', 'notes/j.md'];
  const dirty = [...rest, 'notes/d.md', 'kid/x.md', 'tasks/done/d.md', 'notes/a space.md'];
  scripted({ ...SAFE, ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/dirty/tasks/done/d.md\0`,
    'ls-files -- :(literal)tasks/d.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/d.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/d.md': { status: 0, stdout: 'notes/d.md\n' },
    'diff --quiet -- :(literal)notes/d.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/d.md': { status: 0 },
    diff: { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: dirty.join('\0') + '\0' },
  });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(addr, 'task done: d.md', { brief: 'd.md' }); });
  const kidEntries = outcome.unboundDirty.filter((n) => n.startsWith('kid'));
  assert.equal(kidEntries.length, 0, 'child-cell files are excluded');
  assert.equal(outcome.unboundDirty.includes('tasks/done/d.md'), false, 'spec paths are excluded');
  assert.equal(outcome.unboundDirty.includes('notes/d.md'), false, 'committed tracked files are excluded');
  assert.equal(outcome.unboundDirty.includes('notes/a space.md'), true, 'NUL-split keeps names with spaces (no porcelain quoting/.Dir collapse), and a spaced name within the cap survives');
  const names = outcome.unboundDirty.filter((n) => !n.startsWith('...'));
  assert.deepEqual(names, ['notes/a space.md', ...rest.slice(0, 7).sort()], 'capped at 8 real names, sorted');
  assert.equal(outcome.unboundDirty.filter((n) => n.startsWith('... and ')).length, 1, 'overflow marker present');
  assert.match(outcome.unboundDirty.find((n) => n.startsWith('...')), /and 2 more/);
});

test('commitTaskCell failure notes carry the commitTaskCell prefix for diff too', () => {
  const addr = 'difffail';
  const dir = cell(addr);
  // The brief must exist on disk, or the empty guard fires before the failing diff is reached.
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'done', 'difffail.md'), 'moved\n');
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/done/difffail.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/difffail.md': { status: 0, stdout: '' },
    headDiff: { status: 128, stderr: 'index is corrupt' }, // the read-only gate fails closed
  });
  resetGitNotes();
  commands.length = 0; // earlier tests scripted git calls through the same array
  let outcome;
  const notes = captureNotes(() => { outcome = commitTaskCell(addr, 'task done: difffail.md', { brief: 'difffail.md' }); });
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.reason, 'git could not compare against HEAD (diff exited 128)');
  assert.match(notes.join('\n'), /commitTaskCell\("difffail"\): git diff HEAD failed \(status=128\)/);
  assert.equal(commands.some((a) => a[0] === 'commit-tree'), false);
});
