import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process'; import { createHash } from 'node:crypto';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { createScriptedGit, captureIo, PUB } from '../../fixtures/task-commits-helpers.js';
import { writeKtavTreeConfig } from '../../helpers/lifecycle/fixture.js';
import { closeFlags } from '../../helpers/lifecycle/task-close.js';
const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-confirm-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(join(agents, '_meta'), { recursive: true });
mkdirSync(join(proj, '.git'), { recursive: true });
assert.equal(spawnSync('git', ['init', '-q'], { cwd: proj, windowsHide: true }).status, 0); // a REAL repo: the prepared-index phase calls delegate to real git
writeFileSync(join(proj, '.git', 'index'), 'base\n'); // the prepare phase reads the real index bytes, so seed them (git init does not create the index)
process.argv = [process.execPath, 'agent-tree.js', 'task', 'done', '--agents-root', agents, '--cwd', proj];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const display = await import('../../../../skills/agent-new/assets/lib/views/display.js');
const { setTaskDisplayDepsForTests } = await import('../../../../skills/agent-new/assets/lib/views/display/tasks.js');
const git = await import('../../../../skills/agent-new/assets/lib/foundation/git.js');
const { EngineDie } = state;
const { repositoryDeps, commitTaskCell, bindTaskFiles, resetGitNotes, splitTrackRef, readTrackingStore,
  clearCellGitOrphanSuspected } = git;
const realGitCell = repositoryDeps.gitCell;

const ADDR = 'confirm';
let stdinBody = 'report';
const setDisplayRestore = setTaskDisplayDepsForTests({ readStdin: () => stdinBody });

test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  setDisplayRestore();
  rmSync(base, { recursive: true, force: true });
});

function passport(addr = ADDR) {
  mkdirSync(join(agents, '_meta', addr), { recursive: true });
  writeFileSync(join(agents, '_meta', addr, 'passport.json'), '{}\n');
}
function setMode(mode) {
  writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
}
function setCmd(positional, argvExtra = []) {
  for (const key of Object.keys(state.args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete state.args[key];
  }
  state.args._ = positional;
  process.argv = [process.execPath, 'agent-tree.js', 'task', positional[0], ...positional.slice(1),
    ...argvExtra, ...(positional[0] === 'done' ? closeFlags(agents, positional[1]) : []), '--agents-root', agents, '--cwd', proj];
}
const capture = (fn) => captureIo(fn).err;
function dies(fn, pattern, code = 1) {
  return assert.throws(fn, (e) => e instanceof EngineDie && e.code === code && pattern.test(e.message));
}
// Routing: the prepare attempt's two listing calls answer BY CALL ORDER (1st capture, 2nd prepared).
const scripted = createScriptedGit({ repositoryDeps, realGitCell, proj });
const SAFE = { 'check-ignore': { status: 1 } };
const meta = (addr = ADDR) => join(agents, '_meta', addr);
const trackingStore = (addr = ADDR) => JSON.parse(readFileSync(join(meta(addr), 'task-tracking.json'), 'utf8'));
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
function brief(addr, name, body = 'brief\n') {
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  writeFileSync(join(agents, addr, 'tasks', name), body);
}

passport();
setMode('task');

// ---------- splitTrackRef ----------

test('splitTrackRef: plain form, well-formed pin, and every malformed shape', () => {
  assert.deepEqual(splitTrackRef('notes/a.md'), { path: 'notes/a.md', hash: null, problem: null });
  assert.deepEqual(splitTrackRef(`notes/a.md@${'a'.repeat(64)}`), { path: 'notes/a.md', hash: 'a'.repeat(64), problem: null });
  assert.match(splitTrackRef('notes/a.md@nothex').problem, /hash after "@" must be/);
  assert.match(splitTrackRef(`notes/a.md@${'A'.repeat(64)}`).problem, /hash after "@" must be/);
  assert.match(splitTrackRef(`@${'a'.repeat(64)}`).problem, /needs the file path before "@"/);
  assert.deepEqual(splitTrackRef(undefined), { path: undefined, hash: null, problem: null });
});

// ---------- screenTracked confirm branches (scripted) ----------

function confirmScenario(addr, fileBody) {
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'c.md'), 'v0\n');
  const boundSha = shaOf(join(dir, 'notes', 'c.md'));
  bindTaskFiles(addr, 'zz-cf.md', [`notes/c.md@${boundSha}`]); // pinned: untracked files are dirty at open
  writeFileSync(join(dir, 'notes', 'c.md'), fileBody); // changed since open
  writeFileSync(join(dir, 'tasks', 'zz-cf.md'), 'open\n'); // the open brief exists, then moves
  writeFileSync(join(dir, 'tasks', 'done', 'zz-cf.md'), 'moved\n');
  rmSync(join(dir, 'tasks', 'zz-cf.md'));
  const sha = shaOf(join(dir, 'notes', 'c.md'));
  const script = { ...SAFE,
    'ls-files -- :(literal)tasks/zz-cf.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-cf.md': { status: 0, stdout: 'tasks/done/zz-cf.md\n' },
    'ls-files -- :(literal)notes/c.md': { status: 0, stdout: 'notes/c.md\n' }, 'diff --quiet -- :(literal)notes/c.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/c.md': { status: 0 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  };
  return { dir, sha, boundSha, script };
}

test('H7: no --confirm on a changed tracked file refuses it with the exact guidance', () => {
  const addr = 'noconf';
  const { sha, boundSha, script } = confirmScenario(addr, 'v1\n');
  scripted({ ...script, diff: { status: 1 }, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-cf.md\0` });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md' }); });
  assert.equal(outcome.result, 'committed', 'the brief itself still commits');
  assert.deepEqual(outcome.unconfirmed, ['notes/c.md']);
  assert.deepEqual(outcome.unconfirmedDetail, [{ path: 'notes/c.md', kind: 'unconfirmed',
    reason: `the final content is not confirmed by the close — pass --confirm notes/c.md@${sha} to commit it` }]);
  assert.deepEqual(trackingStore(addr).tasks['zz-cf.md'],
    [{ path: 'notes/c.md', sha256: boundSha, pinned: true, contested: true, unconfirmed: true }]);
});
test('H7: a mismatched --confirm refuses; a matching one commits the final bytes', () => {
  const addr = 'mismatch';
  const { sha, script } = confirmScenario(addr, 'v2\n');
  scripted({ ...script, diff: { status: 1 } });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': '0'.repeat(64) } }); });
  assert.deepEqual(outcome.unconfirmedDetail, [{ path: 'notes/c.md', kind: 'unconfirmed',
    reason: `the confirmed hash does not match the current content of notes/c.md (it hashes to ${sha})` }]);
  assert.deepEqual(trackingStore(addr).tasks['zz-cf.md'][0].unconfirmed, true);

  scripted({ ...script, diff: { status: 1 }, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-cf.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/c.md\0` });
  resetGitNotes();
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': sha } }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.unconfirmed, [], 'a matching --confirm commits the final bytes');
  assert.equal(trackingStore(addr).tasks['zz-cf.md'], undefined, 'a clean screen consumes the binding');
});

test('H7: a deleted tracked file is not confirmable by hash — refused with the deletion reason', () => {
  const addr = 'deleted';
  const dir = join(agents, addr);
  const { script } = confirmScenario(addr, 'v1\n');
  rmSync(join(dir, 'notes', 'c.md')); // absent from the worktree, in the index
  scripted({ ...script,
    'ls-files -- :(literal)notes/c.md': { status: 0, stdout: 'notes/c.md\n' },
    'diff --quiet -- :(literal)notes/c.md': { status: 1 }, // worktree differs (deleted)
    diff: { status: 1 },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': 'a'.repeat(64) } }); });
  assert.deepEqual(outcome.unconfirmedDetail, [{ path: 'notes/c.md', kind: 'unconfirmed',
    reason: 'deleted files cannot be confirmed with --confirm — commit the deletion by hand' }]);
  assert.equal(trackingStore(addr).tasks['zz-cf.md'][0].unconfirmed, true);
});

test('H7: a retained UNCONFIRMED entry never prunes and never blocks another task', () => {
  const addr = 'noblock';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  const sha = 'c'.repeat(64);
  // zz-w.md is long closed and refused unconfirmed; zz-nb.md tracks the same file.
  writeFileSync(join(meta(addr), 'task-tracking.json'), JSON.stringify({
    version: 1,
    tasks: {
      'zz-w.md': [{ path: 'notes/nb.md', sha256: sha, contested: true, unconfirmed: true }],
      'zz-nb.md': [{ path: 'notes/nb.md', sha256: sha }],
    },
  }) + '\n');
  writeFileSync(join(dir, 'notes', 'nb.md'), 'v1\n');
  writeFileSync(join(dir, 'tasks', 'zz-nb.md'), 'open\n'); // the open brief exists, then moves
  writeFileSync(join(dir, 'tasks', 'done', 'zz-nb.md'), 'moved\n');
  rmSync(join(dir, 'tasks', 'zz-nb.md'));
  scripted({ ...SAFE,
    ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-nb.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/nb.md\0`,
    'ls-files -- :(literal)tasks/zz-nb.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-nb.md': { status: 0, stdout: 'tasks/done/zz-nb.md\n' },
    'ls-files -- :(literal)notes/nb.md': { status: 0, stdout: 'notes/nb.md\n' }, 'diff --quiet -- :(literal)notes/nb.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/nb.md': { status: 0 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 },
  });
  resetGitNotes();
  let outcome;
  const notes = capture(() => { outcome = commitTaskCell(addr, 'task done: zz-nb.md', { brief: 'zz-nb.md', confirms: { 'notes/nb.md': shaOf(join(dir, 'notes', 'nb.md')) } }); });
  assert.deepEqual(outcome.ambiguous, [], 'the retained unconfirmed entry is NOT a co-tracker');
  assert.equal(outcome.trackedCommitted, 1);
  assert.doesNotMatch(notes.join('\n'), /stale tracking binding for "noblock": tasks\/zz-w\.md/, 'never pruned');
  assert.equal(trackingStore(addr).tasks['zz-w.md'][0].unconfirmed, true);
});

test('readTrackingStore: the tasks map read-only; an absent store reads as empty', () => {
  const addr = 'reader';
  passport(addr);
  assert.deepEqual(readTrackingStore(addr), {}, 'no store yet');
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'r.md'), 'r\n'); // pinned: untracked = dirty at open
  bindTaskFiles(addr, 'zz-rd.md', [`notes/r.md@${shaOf(join(dir, 'notes', 'r.md'))}`]);
  assert.deepEqual(readTrackingStore(addr)['zz-rd.md'][0].path, 'notes/r.md');
  assert.deepEqual(readTrackingStore('reader-missing'), {});
});

test('task done with a kill-unconfirmed failure prints the no-retry wording', () => {
  const addr = 'killmsg';
  passport(addr);
  brief(addr, 'zz-k.md');
  scripted({ 'ls-files': { killConfirmed: false, stderr: 'taskkill refused' } });
  resetGitNotes();
  stdinBody = 'report k';
  setCmd(['done', addr, 'zz-k.md']);
  const err = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /NOT committed \([\s\S]*\) — not recorded for retry; the data stays uncommitted — commit by hand/.test(l)), true, JSON.stringify(err));
  assert.equal(err.some((l) => /the next task close of this cell retries it/.test(l)), false,
    'without a pending entry the retry promise is never printed');
  clearCellGitOrphanSuspected(addr);
});

test('H7: bytes changed between screening and intent are dropped — the intent never carries them', () => {
  const addr = 'drift';
  const dir = join(agents, addr);
  const { sha, script } = confirmScenario(addr, 'v1\n');
  const { taskCommitDeps, setTaskCommitDeps } = git;
  const realReadFile = taskCommitDeps.readFileSync;
  let reads = 0;
  setTaskCommitDeps({ readFileSync: (p, ...rest) => {
    if (String(p) === join(dir, 'notes', 'c.md') && ++reads > 1) return Buffer.from('tampered\n'); // drifts AFTER screening hashed it
    return realReadFile(p, ...rest);
  } });
  scripted({ ...script, ...PUB, diff: { status: 1 }, stagedBrief: { status: 0 },
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-cf.md\0` });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': sha } }); });
  setTaskCommitDeps(); // restore
  assert.equal(outcome.result, 'committed', 'the brief itself still commits');
  assert.deepEqual(outcome.unconfirmed, ['notes/c.md']);
  assert.match(outcome.unconfirmedDetail[0].reason, /changed after its --confirm was screened/);
  assert.equal(trackingStore(addr).tasks['zz-cf.md'][0].unconfirmed, true, 'retained contested, never committed');
});

test('staged-brief pre-check: a staged OPEN brief is excluded as ambiguous (scripted R3)', () => {
  const addr = 'stagedbrief';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'tasks', 'zz-sb.md'), 'open\n');
  writeFileSync(join(dir, 'tasks', 'done', 'zz-sb.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-sb.md\0`,
    'ls-files -- :(literal)tasks/zz-sb.md': { status: 0, stdout: 'tasks/zz-sb.md\n' }, 'ls-files -- :(literal)tasks/done/zz-sb.md': { status: 0, stdout: 'tasks/done/zz-sb.md\n' },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    stagedBrief: (args) => args.includes(':(literal)tasks/zz-sb.md') ? { status: 1 } : { status: 0 }, // only the intended brief is "staged"
    diff: { status: 1 },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-sb.md', { brief: 'zz-sb.md' }); });
  assert.equal(outcome.result, 'committed', 'the unstaged done record still commits');
  assert.deepEqual(outcome.ambiguous, [{ path: 'tasks/zz-sb.md', kind: 'ambiguous',
    reason: 'the index holds staged changes for this brief — committing would discard them' }]);
});

test('COMMAND_FLAGS names --confirm on task done', () => {
  assert.deepEqual(state.COMMAND_FLAGS.task.done, ['confirm', 'checkpoint', 'verification', 'ci', 'knowledge', 'no-knowledge', 'claim']);
});

test('--confirm parsing: missing value, bad syntax, and differing duplicates die', () => {
  setCmd(['done', ADDR, 'zz-x.md'], ['--confirm']);
  dies(() => display.cmdTask(), /--confirm requires a value/);
  setCmd(['done', ADDR, 'zz-x.md'], ['--confirm', 'notes/c.md@nothex']);
  dies(() => display.cmdTask(), /--confirm "notes\/c\.md@nothex" refused: .*64-character/);
  setCmd(['done', ADDR, 'zz-x.md'], ['--confirm', `notes/c.md@${'a'.repeat(64)}`, '--confirm', `notes/c.md@${'b'.repeat(64)}`]);
  dies(() => display.cmdTask(), /confirmed twice with different hashes/);
});

// Owner-identity scrub (same pattern as dev/test/unit/entry/caller-identity.test.js): an ambient AGENT_TREE_CALLER would make these OWNER-only paths die.
const withOwnerEnv = (fn) => { const previous = process.env.AGENT_TREE_CALLER; delete process.env.AGENT_TREE_CALLER;
  try { return fn(); } finally { if (previous === undefined) delete process.env.AGENT_TREE_CALLER; else process.env.AGENT_TREE_CALLER = previous; } };

test('--confirm under current/off dies before any write', () => {
  setMode('current');
  setCmd(['done', ADDR, 'zz-x.md'], ['--confirm', `notes/c.md@${'a'.repeat(64)}`]);
  dies(() => withOwnerEnv(() => display.cmdTask()), /--confirm applies only under cell_commits=task/);
  setMode('task');
});

test('--confirm for a path the closing brief does not track dies before the brief move', () => {
  brief(ADDR, 'zz-x.md'); // resolveTaskFile must name an open brief first
  setCmd(['done', ADDR, 'zz-x.md'], ['--confirm', `notes/untracked.md@${'a'.repeat(64)}`]);
  dies(() => withOwnerEnv(() => display.cmdTask()), /--confirm "notes\/untracked\.md" refused: no open task of this cell tracks "notes\/untracked\.md"/);
});

test('task done end to end: the unconfirmed lines print; a confirmed close commits tracked files', () => {
  const dir = join(agents, ADDR);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'e2e.md'), 'v0\n');
  bindTaskFiles(ADDR, 'zz-e2.md', [`notes/e2e.md@${shaOf(join(dir, 'notes', 'e2e.md'))}`]); // pinned (untracked = dirty at open)
  writeFileSync(join(dir, 'notes', 'e2e.md'), 'v1\n'); // changed, NOT confirmed
  brief(ADDR, 'zz-e2.md');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/zz-e2.md\0`,
    'ls-files -- :(literal)tasks/zz-e2.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-e2.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/e2e.md': { status: 0, stdout: 'notes/e2e.md\n' }, 'diff --quiet -- :(literal)notes/e2e.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/e2e.md': { status: 0 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 },
  });
  resetGitNotes();
  stdinBody = 'report e2';
  setCmd(['done', ADDR, 'zz-e2.md']);
  let err = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /unconfirmed, left for the owner: notes\/e2e\.md \(the final content is not confirmed by the close — pass --confirm notes\/e2e\.md@[0-9a-f]{64} to commit it\)/.test(l)), true);
  assert.equal(err.some((l) => /unconfirmed by the close, kept uncommitted \(commit by hand or re-bind in a new task\): notes\/e2e\.md/.test(l)), true);
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief and report\)/.test(l)), true);
  assert.equal(trackingStore(ADDR).tasks['zz-e2.md'][0].unconfirmed, true);

  // The confirmed positive scenario through the CLI surface: a fresh task,
  // a fresh edit, --confirm with the sha256 of the CURRENT bytes.
  brief(ADDR, 'zz-e3.md');
  bindTaskFiles(ADDR, 'zz-e3.md', [`notes/e2e.md@${shaOf(join(dir, 'notes', 'e2e.md'))}`]);
  writeFileSync(join(dir, 'notes', 'e2e.md'), 'v2\n');
  const shaV2 = shaOf(join(dir, 'notes', 'e2e.md'));
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/zz-e3.md\0` +
      `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/notes/e2e.md\0`,
    'ls-files -- :(literal)tasks/zz-e3.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-e3.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/e2e.md': { status: 0, stdout: 'notes/e2e.md\n' }, 'diff --quiet -- :(literal)notes/e2e.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/e2e.md': { status: 0 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 },
  });
  resetGitNotes();
  setCmd(['done', ADDR, 'zz-e3.md'], ['--confirm', `notes/e2e.md@${shaV2}`]);
  err = withOwnerEnv(() => capture(() => display.cmdTask()));
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief, report and tracked files\)/.test(l)), true,
    'the CONFIRMED note commits with the task');
  assert.equal(err.some((l) => /unconfirmed/.test(l)), false);
  assert.equal(trackingStore(ADDR).tasks['zz-e3.md'], undefined, 'the confirmed binding is consumed');
});

const withAgentCaller = (fn) => {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = ADDR;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
};

test('--confirm is owner-only: an agent caller dies before the tracking pre-check and any mutex', () => {
  brief(ADDR, 'zz-ag0.md');
  setCmd(['done', ADDR, 'zz-ag0.md'], ['--confirm', `notes/c.md@${'a'.repeat(64)}`]);
  dies(() => withAgentCaller(() => display.cmdTask()),
    /--confirm is owner-only — "confirm" is an agent \(identified by AGENT_TREE_CALLER\) and cannot confirm file contents/);
});

test('an agent confirm-less task done still closes and commits exactly as before', () => {
  const addr = 'agclose';
  passport(addr);
  brief(addr, 'zz-ag.md');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-ag.md\0`,
    'ls-files -- :(literal)tasks/zz-ag.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-ag.md': { status: 0, stdout: '' },
    headDiff: { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  stdinBody = 'agent report';
  setCmd(['done', addr, 'zz-ag.md']);
  const err = withAgentCaller(() => capture(() => display.cmdTask()));
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief and report\)/.test(l)), true,
    'plain closes keep working for agents');
});

test('gate: an UNBORN HEAD is not gated — the publisher refuses it cleanly, with no pending', () => {
  const addr = 'unborn';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'tasks', 'done', 'zz-un.md'), 'moved\n');
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/zz-un.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-un.md': { status: 0, stdout: '' },
    verifyHead: { status: 1 }, // rev-parse --verify -q HEAD fails: no commits yet
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-un.md', { brief: 'zz-un.md' }); });
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.refused, true);
  assert.match(outcome.reason, /the repository has no commits yet — the first commit belongs to the owner/);
  assert.equal(outcome.pendingRecorded, undefined, 'a refusal never records a pending intent');
  assert.deepEqual(JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8')).commits, [],
    'the intent written before the attempt is removed on the refusal');
  // Through the CLI surface: the unborn refusal prints the unborn-specific NOT
  // committed line (the data stays uncommitted until the owner's first commit).
  rmSync(join(dir, 'tasks', 'done', 'zz-un.md')); writeFileSync(join(dir, 'tasks', 'zz-un.md'), 'open again\n');
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/zz-un.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-un.md': { status: 0, stdout: '' },
    verifyHead: { status: 1 },
  });
  resetGitNotes();
  stdinBody = 'report ub';
  setCmd(['done', addr, 'zz-un.md']);
  const lines = capture(() => display.cmdTask());
  assert.equal(lines.some((l) => /NOT committed \(the repository has no commits yet.*— no retry intent could be recorded; the data stays uncommitted until the owner makes the repository's first commit\]/.test(l)), true,
    'the unborn refusal names the unborn-specific stderr line, not the generic retry wording');
});

test('drift: bytes changed between screening and PUBLICATION refuse the close — unconfirmed bytes are never published, no pending', () => {
  const addr = 'postdrift';
  const dir = join(agents, addr);
  const { sha, script } = confirmScenario(addr, 'v1\n');
  // The publication entry builder reads via repositoryDeps.readFile: tamper it
  // so the bytes read at build time differ from everything the screening and
  // the intent re-check verified.
  const realRead = repositoryDeps.readFile;
  repositoryDeps.readFile = (p) => String(p) === join(dir, 'notes', 'c.md') ? Buffer.from('tampered\n') : realRead(p);
  scripted({ ...script, diff: { status: 1 } });
  resetGitNotes();
  let outcome;
  const notes = capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': sha } }); });
  repositoryDeps.readFile = realRead; // restore
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.refused, true);
  assert.equal(outcome.reason, 'the confirmed content changed — refusing to publish unconfirmed bytes (notes/c.md)');
  assert.match(notes.join('\n'), /the data stays with the user; the owner commits by hand or closes the next task with a fresh --confirm/);
  assert.equal(outcome.pendingRecorded, undefined, 'no pending: a retry would publish the NEWER bytes');
  assert.equal(existsSync(join(meta(addr), 'pending-task-commits.json')), false,
    'the pending store stays EMPTY: the refusal fires before any intent is written');
});

test('drift: a later close with an infra failure records the CONFIRMED sha in the pending intent, not drifted bytes', () => {
  const addr = 'driftintent';
  const dir = join(agents, addr);
  const { sha, script } = confirmScenario(addr, 'v1\n');
  // The drift is observed exactly at the specVersions read (taskCommitDeps.readFileSync),
  // AFTER the two confirm-path checks (screening + intent re-check) hashed v1 successfully;
  // the publication builder (repositoryDeps.readFile) still reads the CONFIRMED bytes, so
  // the close fails specifically at the scripted update-ref, never on a drift refusal.
  const { taskCommitDeps, setTaskCommitDeps } = git;
  const realReadFile = taskCommitDeps.readFileSync;
  let reads = 0;
  setTaskCommitDeps({ readFileSync: (p, ...rest) => {
    if (String(p) === join(dir, 'notes', 'c.md') && ++reads > 2) return Buffer.from('tampered\n'); // drifts at the specVersions read
    return realReadFile(p, ...rest);
  } });
  scripted({ ...script, diff: { status: 1 }, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-cf.md\0` +
      `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/c.md\0`,
    'update-ref': { status: 1, stderr: 'fatal: ref lock held' } });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cf.md', { brief: 'zz-cf.md', confirms: { 'notes/c.md': sha } }); });
  setTaskCommitDeps(); // restore
  assert.equal(outcome.result, 'failed');
  assert.match(outcome.reason, /git update-ref failed/, 'the failure is the CAS publication step, not a drift refusal');
  assert.equal(outcome.pendingRecorded, true);
  const entry = JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8')).commits[0];
  assert.equal(entry.message, 'task done: zz-cf.md');
  assert.equal(entry.versions['notes/c.md'], sha,
    'the recorded pending version is the CONFIRMED sha, never a later-read hash');
  assert.notEqual(entry.versions['notes/c.md'], createHash('sha256').update('tampered\n').digest('hex'),
    'the drifted bytes are nowhere in the intent');
});

test('drift: a retried pending whose publication bytes no longer match the intent versions is dropped, never retried', () => {
  const addr = 'penddrift';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'tasks', 'done', 'pd.md'), 'verified\n');
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [{ message: 'task done: pd.md', spec: ['tasks/done/pd.md'], attempts: 0,
      versions: { 'tasks/done/pd.md': shaOf(join(dir, 'tasks', 'done', 'pd.md')) } }],
  }) + '\n');
  // The publication entry builder reads via repositoryDeps.readFile: tamper it
  // after the H1 check (which reads via taskCommitDeps) passed.
  const realRead = repositoryDeps.readFile;
  repositoryDeps.readFile = (p) => String(p) === join(dir, 'tasks', 'done', 'pd.md') ? Buffer.from('tampered\n') : realRead(p);
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/done/pd.md': { status: 0, stdout: 'tasks/done/pd.md\n' }, 'diff --cached --quiet -- :(literal)tasks/done/pd.md': { status: 0 },
    headDiff: { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  const notes = capture(() => { outcome = commitTaskCell(addr, 'task done: x.md', { brief: 'x.md' }); });
  repositoryDeps.readFile = realRead; // restore
  assert.equal(outcome.retried, 0, 'the drifted entry is dropped, not published');
  assert.equal(outcome.expiredPending, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8')).commits, []);
  assert.match(notes.join('\n'), /changed between verification and publication — a retry commits only the byte-identical version/);
});
