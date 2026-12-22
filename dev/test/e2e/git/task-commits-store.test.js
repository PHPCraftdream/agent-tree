// Tracking-store hardening + in-process current-mode coverage: valid-JSON stores without `tasks`, corrupt stores, malformed
// bindings, the no-retry stderr wording, current-mode paths, and the prepared-index failure diagnostic. Harness mirrors task-commits-cmd.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createScriptedGit, captureIo, PUB } from '../../fixtures/task-commits-helpers.js';
import { writeKtavTreeConfig } from '../../helpers/lifecycle/fixture.js';
import { closeFlags } from '../../helpers/lifecycle/task-close.js';
const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-store-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(join(agents, '_meta'), { recursive: true });
mkdirSync(join(proj, '.git'), { recursive: true });
assert.equal(spawnSync('git', ['init', '-q'], { cwd: proj, windowsHide: true }).status, 0); // a REAL repo: the prepared-index phase calls delegate to real git
writeFileSync(join(proj, '.git', 'index'), 'base\n'); // the prepare phase copies these base bytes (git init does not create the index)
process.argv = [process.execPath, 'agent-tree.js', 'task', 'open', '--agents-root', agents, '--cwd', proj];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const display = await import('../../../../skills/agent-new/assets/lib/views/display.js');
const { setTaskDisplayDepsForTests } = await import('../../../../skills/agent-new/assets/lib/views/display/tasks.js');
const git = await import('../../../../skills/agent-new/assets/lib/foundation/git.js');
const { repositoryDeps, commitTaskCell, bindTaskFiles, resetGitNotes, taskTrackProblem, clearCellGitOrphanSuspected } = git;
const realGitCell = repositoryDeps.gitCell;

const ADDR = 'store';
const cellDir = join(agents, ADDR);
let stdinBody = 'brief body';
const setDisplayRestore = setTaskDisplayDepsForTests({ readStdin: () => stdinBody });

test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  setDisplayRestore();
  rmSync(base, { recursive: true, force: true });
});

function passport(addr = ADDR) {
  mkdirSync(join(agents, '_meta', addr), { recursive: true });
  writeFileSync(join(agents, '_meta', addr, 'passport.json'), JSON.stringify({ address: addr, role: 'r', children: [],
    sessions: { main: { backend: 'stub', last_used: '2026-01-01T00:00:00.000Z', calls: 0, cost_usd: 0 } },
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, pending_requests: [], contacts: [] }) + '\n');
}
function setMode(mode) {
  writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
}
function setCmd(positional, flags = {}) {
  for (const key of Object.keys(state.args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete state.args[key];
  }
  state.args._ = positional;
  Object.assign(state.args, flags);
  const close = positional[0] === 'done' ? closeFlags(agents, positional[1]) : [];
  process.argv = [process.execPath, 'agent-tree.js', 'task', ...positional, ...close, '--agents-root', agents, '--cwd', proj];
}
function capture(fn) {
  return captureIo(fn);
}
// Routing: the two `ls-files -s --full-name -z -- :/` calls of a prepare attempt
// are answered BY CALL ORDER (1st = capture, 2nd = prepared verification).
const scripted = createScriptedGit({ repositoryDeps, realGitCell, proj });
const SAFE = { 'check-ignore': { status: 1 } };
const meta = (addr = ADDR) => join(agents, '_meta', addr);
const trackingStore = (addr = ADDR) => JSON.parse(readFileSync(join(meta(addr), 'task-tracking.json'), 'utf8'));
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const pendingStore = (addr = ADDR) => JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8'));
const briefPath = (addr, name) => join(agents, addr, 'tasks', name);
function openBrief(addr, name, body = 'brief\n') {
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  writeFileSync(join(briefPath(addr, name)), body);
}

passport();
setMode('task');


test('a valid-JSON store without `tasks` binds and closes without throwing', () => {
  const addr = 'notasks';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'r.md'), 'v0\n');
  writeFileSync(join(meta(addr), 'task-tracking.json'), '{"version":1}\n'); // no `tasks` key
  bindTaskFiles(addr, 'zz-nt.md', [`notes/r.md@${shaOf(join(dir, 'notes', 'r.md'))}`]); // pinned: must not throw
  assert.equal(trackingStore(addr).tasks['zz-nt.md'][0].path, 'notes/r.md');
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-nt.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-nt.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 128, stderr: 'fatal: boom' }, // nonzero -> unboundDirty is []
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-nt.md', { brief: 'zz-nt.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.deepEqual(outcome.unboundDirty, [], 'a nonzero ls-files -m -o -d yields an empty unbound-dirty list (nothing to claim)');
});

test('a pending store whose `commits` is not an array reads as no pendings and is rewritten clean', () => {
  const addr = 'pendjunk';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  passport(addr);
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), '{"version":1,"commits":"junk"}\n');
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-pj.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-pj.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-pj.md', { brief: 'zz-pj.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(outcome.expiredPending, 0, 'the junk commits value queues nothing');
  assert.deepEqual(JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8')).commits, [], 'the store is rewritten with a clean commits array');
});

test('a store whose `tasks` value is not an object, and a junk binding for ANOTHER task, close without crashing', () => {
  const addr = 'taskjunk';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(meta(addr), 'task-tracking.json'), JSON.stringify({ version: 1, tasks: 'junk' }) + '\n');
  writeFileSync(join(dir, 'tasks', 'done', 'zz-tj.md'), 'moved\n');
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-tj.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-tj.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-tj.md', { brief: 'zz-tj.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.deepEqual(trackingStore(addr).tasks, {}, 'the non-object tasks value is rewritten clean');

  const addr2 = 'bindingjunk';
  const dir2 = join(agents, addr2);
  mkdirSync(join(dir2, 'notes'), { recursive: true });
  mkdirSync(join(dir2, 'tasks', 'done'), { recursive: true });
  passport(addr2);
  writeFileSync(join(dir2, 'notes', 's.md'), 'v0\n');
  writeFileSync(join(dir2, 'notes', 's.md'), 'v1\n'); // changed since "open"
  writeFileSync(join(meta(addr2), 'task-tracking.json'), JSON.stringify({
    version: 1,
    tasks: {
      'zz-bj.md': [{ path: 'notes/s.md', sha256: 'deadbeef' }], // the closing task's valid binding
      'b.md': 'junk', // another task whose binding list is not an array
    }, }) + '\n');
  writeFileSync(join(dir2, 'tasks', 'done', 'zz-bj.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr2}/tasks/done/zz-bj.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr2}/notes/s.md\0`,
    'ls-files -- :(literal)tasks/zz-bj.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-bj.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)notes/s.md': { status: 0, stdout: 'notes/s.md\n' }, 'diff --quiet -- :(literal)notes/s.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/s.md': { status: 0 }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, });
  resetGitNotes();
  capture(() => { outcome = commitTaskCell(addr2, 'task done: zz-bj.md', { brief: 'zz-bj.md', confirms: { 'notes/s.md': shaOf(join(dir2, 'notes', 's.md')) } }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.ambiguous, [], 'the junk binding for b.md is not a co-tracker and does not crash');
  assert.equal(trackingStore(addr2).tasks['b.md'], 'junk', 'the non-array entry for another task is skipped, not rewritten');
});

// ---------- tasks.js stderr lines (unpublishable / no-retry) ----------

test('task done with a bound file absent from worktree AND index prints the unpublishable line', () => {
  const addr = 'unpub';
  passport(addr);
  openBrief(addr, 'zz-u.md');
  mkdirSync(join(agents, addr, 'notes'), { recursive: true });
  writeFileSync(join(agents, addr, 'notes', 'gone.md'), 'vanishing\n');
  bindTaskFiles(addr, 'zz-u.md', ['notes/gone.md']);
  rmSync(join(agents, addr, 'notes', 'gone.md')); // gone from the worktree; ls-files below says not in the index either
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-u.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-u.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)notes/gone.md': { status: 0, stdout: '' },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' }, });
  resetGitNotes();
  stdinBody = 'report u';
  setCmd(['done', addr, 'zz-u.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /unpublishable, left for the owner: notes\/gone\.md \(not in the worktree and not tracked by git\)/.test(l)), true);
});

test('a corrupt (non-JSON) or `null` tracking store reads as empty and is rewritten', () => {
  const addr = 'corrupt';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'tasks', 'done', 'zz-cr.md'), 'moved\n');
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-cr.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-cr.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  for (const raw of ['not json at all', 'null', '7']) {
    writeFileSync(join(meta(addr), 'task-tracking.json'), raw);
    resetGitNotes();
    let outcome;
    capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cr.md', { brief: 'zz-cr.md' }); });
    assert.equal(outcome.result, 'empty', `store body ${JSON.stringify(raw)} reads as absent`);
    assert.deepEqual(trackingStore(addr), { version: 1, tasks: {} }, 'the store is rewritten clean');
  }
});

// ---------- malformed binding entries (S2) ----------

test('malformed entries in a hand-written store are dropped with a diagnostic', () => {
  const addr = 'malformed';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'm.md'), 'v0\n');
  writeFileSync(join(meta(addr), 'task-tracking.json'), JSON.stringify({
    version: 1,
    tasks: {
      'zz-mm.md': [
        { path: 'notes/m.md' }, // no sha256
        { sha256: 'abc' }, // no path
        7, // not an object
        { path: 'notes/m.md', sha256: 'deadbeef' }, // the one valid entry
      ], },
  }) + '\n');
  openBrief(addr, 'zz-mm.md');
  writeFileSync(join(dir, 'notes', 'm.md'), 'v1\n'); // changed since open
  writeFileSync(join(dir, 'tasks', 'done', 'zz-mm.md'), 'moved\n');
  rmSync(briefPath(addr, 'zz-mm.md')); // the pre-move brief is removed, so the close is brief-only and the exact commit argv matches
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-mm.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/m.md\0`,
    'ls-files -- :(literal)tasks/zz-mm.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-mm.md': { status: 0, stdout: 'tasks/done/zz-mm.md\n' }, 'ls-files -- :(literal)notes/m.md': { status: 0, stdout: 'notes/m.md\n' }, 'diff --quiet -- :(literal)notes/m.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/m.md': { status: 0 }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, });
  resetGitNotes();
  let outcome;
  const { err: notes } = capture(() => { outcome = commitTaskCell(addr, 'task done: zz-mm.md', { brief: 'zz-mm.md', confirms: { 'notes/m.md': shaOf(join(dir, 'notes', 'm.md')) } }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.equal(outcome.trackedCommitted, 1, 'only the valid entry reaches the screener');
  assert.match(notes.join('\n'), /dropped 3 malformed tracking entries for "malformed": tasks\/zz-mm\.md/);
});

// ---------- H2: staged==worktree and diff errors are fail-closed ambiguous ----------

test('H2: staged==worktree (wt 0, ix 1) and diff errors are ambiguous with the new reasons', () => {
  const addr = 'ambnew';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'amb2.md'), 'v0\n');
  bindTaskFiles(addr, 'zz-an.md', ['notes/amb2.md']);
  writeFileSync(join(dir, 'notes', 'amb2.md'), 'v1\n');
  writeFileSync(join(dir, 'tasks', 'zz-an.md'), 'open\n'); // the open brief exists, then moves
  writeFileSync(join(dir, 'tasks', 'done', 'zz-an.md'), 'moved\n');
  rmSync(join(dir, 'tasks', 'zz-an.md'));
  const base = { ...SAFE, 'ls-files -- :(literal)tasks/zz-an.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-an.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/amb2.md': { status: 0, stdout: 'notes/amb2.md\n' }, 'diff --quiet -- :(literal)notes/amb2.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/amb2.md': { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, };
  scripted(base);
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-an.md', { brief: 'zz-an.md' }); });
  assert.deepEqual(outcome.ambiguous, [{ path: 'notes/amb2.md', kind: 'ambiguous', reason: 'the index holds changes for this file that are not proven to belong to this task' }], 'staged==worktree is ambiguous: the staged version is not proven to belong to the task');
  // git errors on either comparison fail closed.
  scripted({ ...base, 'diff --quiet -- :(literal)notes/amb2.md': { status: 128, stderr: 'fatal: boom' } });
  resetGitNotes();
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-an.md', { brief: 'zz-an.md' }); });
  assert.equal(outcome.ambiguous[0].reason, 'git could not compare versions (diff exited 128)');
  scripted({ ...base, 'diff --cached --quiet -- :(literal)notes/amb2.md': { status: 128 } });
  resetGitNotes();
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-an.md', { brief: 'zz-an.md' }); });
  assert.equal(outcome.ambiguous[0].reason, 'git could not compare versions (diff exited 128)');
});

// ---------- H4: contested bindings are retained, never pruned, still block ----------

test('H4: a refused close retains its contested binding; contested entries are never pruned and still block', () => {
  const addr = 'contested';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'shared-c.md'), 'v1\n');
  const sha = shaOf(join(dir, 'notes', 'shared-c.md'));
  writeFileSync(join(meta(addr), 'task-tracking.json'), JSON.stringify({
    version: 1,
    tasks: {
      'zz-ca.md': [{ path: 'notes/shared-c.md', sha256: sha }], 'zz-cb.md': [{ path: 'notes/shared-c.md', sha256: sha, contested: true }],
    }, }) + '\n');
  writeFileSync(join(dir, 'tasks', 'zz-ca.md'), 'a\n');
  writeFileSync(join(dir, 'tasks', 'done', 'zz-ca.md'), 'moved\n');
  rmSync(join(dir, 'tasks', 'zz-ca.md'));
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-ca.md\0`,
    'ls-files -- :(literal)tasks/zz-ca.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-ca.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)notes/shared-c.md': { status: 0, stdout: 'notes/shared-c.md\n' }, 'diff --quiet -- :(literal)notes/shared-c.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/shared-c.md': { status: 0 }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-ca.md', { brief: 'zz-ca.md' }); });
  assert.equal(outcome.result, 'committed', 'the brief still closes');
  assert.deepEqual(outcome.ambiguous, [{ path: 'notes/shared-c.md', kind: 'ambiguous', reason: 'also tracked by open task "zz-cb.md"' }]);
  assert.deepEqual(outcome.contested, ['notes/shared-c.md']);
  assert.deepEqual(trackingStore(addr).tasks['zz-ca.md'], [{ path: 'notes/shared-c.md', sha256: sha, contested: true }], 'only the contested entry is restored, under the brief key, flagged contested');
  // A second close: A's brief is gone, but the CONTESTED entry is not pruned.
  writeFileSync(join(dir, 'tasks', 'done', 'zz-cc.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-cc.md\0`,
    'ls-files -- :(literal)tasks/zz-cc.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-cc.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, });
  resetGitNotes();
  const { err: notes2 } = capture(() => { outcome = commitTaskCell(addr, 'task done: zz-cc.md', { brief: 'zz-cc.md' }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.doesNotMatch(notes2.join('\n'), /stale tracking binding for "contested": tasks\/zz-ca\.md/, 'a contested entry survives the stale prune');
  assert.equal(trackingStore(addr).tasks['zz-ca.md'][0].contested, true);
  assert.equal(trackingStore(addr).tasks['zz-cb.md'][0].contested, true);
});

// ---------- H5: @-syntax rules, pin and dirty binding rules ----------

test('H5: @-syntax is validated; a dirty file refuses plainly, pins bind, clean binds plainly', () => {
  const addr = 'pins';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'notes', 'p.md'), 'v0\n');
  assert.match(taskTrackProblem(addr, 'notes/p.md@nothex'), /hash after "@" must be .* 64-character lowercase hex/);
  assert.match(taskTrackProblem(addr, `notes/p.md@${'A'.repeat(64)}`), /hash after "@" must be/);
  assert.match(taskTrackProblem(addr, '@' + 'a'.repeat(64)), /needs the file path before "@"/);
  assert.equal(taskTrackProblem(addr, `notes/p.md@${'a'.repeat(64)}`), null, 'a well-formed pin passes the path rules');
  assert.equal(taskTrackProblem(addr, 'notes/p.md'), null, 'the plain form is unaffected');
  // Dirty at open (scripted porcelain reports the file): plain form refuses
  // with the pin guidance; a wrong pin refuses; the right pin binds.
  scripted({ ...SAFE, status: { status: 0, stdout: ' notes/p.md\n' } });
  assert.throws(() => bindTaskFiles(addr, 'zz-pin.md', ['notes/p.md']), /notes\/p\.md has uncommitted changes at open — the engine cannot attribute pre-existing changes to this task\. To bind it anyway, pin the exact baseline explicitly: --track notes\/p\.md@[0-9a-f]{64}/);
  assert.throws(() => bindTaskFiles(addr, 'zz-pin.md', [`notes/p.md@${'0'.repeat(64)}`]), /content does not match the pinned hash/);
  bindTaskFiles(addr, 'zz-pin.md', [`notes/p.md@${shaOf(join(dir, 'notes', 'p.md'))}`]);
  assert.equal(trackingStore(addr).tasks['zz-pin.md'][0].pinned, true);
  // Clean at open: the plain form binds without a pin.
  scripted({ ...SAFE, status: { status: 0, stdout: '' } });
  bindTaskFiles(addr, 'zz-clean.md', ['notes/p.md']);
  assert.equal(trackingStore(addr).tasks['zz-clean.md'][0].pinned, undefined);
});

// ---------- H1: pending retry version/index verification drop branches ----------

test('H1: pending retries drop on legacy entries, directory-at-path, vanished paths and an appeared path', () => {
  const addr = 'penddrop';
  mkdirSync(join(agents, addr, 'tasks', 'done', 'd.md'), { recursive: true }); // a DIRECTORY at the spec path
  writeFileSync(join(agents, addr, 'tasks', 'done', 'ap.md'), 'appeared\n'); // exists NOW, but the intent recorded absence
  passport(addr);
  const sha = 'b'.repeat(64);
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [
      { message: 'legacy', spec: ['tasks/done/l.md'], attempts: 0 },
      { message: 'dir now', spec: ['tasks/done/d.md'], attempts: 0, versions: { 'tasks/done/d.md': sha } },
      { message: 'gone but recorded', spec: ['tasks/done/g.md'], attempts: 0, versions: { 'tasks/done/g.md': sha } },
      { message: 'was absent', spec: ['tasks/done/ap.md'], attempts: 0, versions: { 'tasks/done/ap.md': null } }, ],
  }) + '\n');
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/done/d.md': { status: 0, stdout: 'tasks/done/d.md\n' }, 'ls-files -- :(literal)tasks/done/g.md': { status: 0, stdout: 'tasks/done/g.md\n' }, // indexed, but the file is gone
    'ls-files -- :(literal)tasks/done/ap.md': { status: 0, stdout: '' }, });
  resetGitNotes();
  let outcome;
  const { err: notes } = capture(() => { outcome = commitTaskCell(addr, 'task done: x.md', { brief: 'x.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(outcome.expiredPending, 4, 'the whole entry drops in every case');
  assert.deepEqual(pendingStore(addr).commits, []);
  const joined = notes.join('\n');
  assert.match(joined, /versions must record each spec path/);
  assert.match(joined, /the path is now a directory: tasks\/done\/d\.md/);
  assert.match(joined, /tasks\/done\/g\.md disappeared since the failed attempt/);
  assert.match(joined, /the intent recorded tasks\/done\/ap\.md as absent, but it exists now/);
});

// ---------- H6: the contested stderr line ----------

test('task done prints the contested line when the outcome retains contested bindings', () => {
  const addr = 'contestedline';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  passport(addr);
  openBrief(addr, 'zz-cx.md');
  writeFileSync(join(dir, 'notes', 'cx.md'), 'v0\n');
  bindTaskFiles(addr, 'zz-cx.md', ['notes/cx.md']);
  writeFileSync(join(dir, 'notes', 'cx.md'), 'v1\n');
  openBrief(addr, 'zz-cy.md'); // co-tracker on disk
  bindTaskFiles(addr, 'zz-cy.md', ['notes/cx.md']);
  scripted({ ...SAFE, 'ls-files -- :(literal)tasks/zz-cx.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-cx.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)notes/cx.md': { status: 0, stdout: 'notes/cx.md\n' }, 'diff --quiet -- :(literal)notes/cx.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/cx.md': { status: 0 }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, });
  resetGitNotes();
  stdinBody = 'report cx';
  setCmd(['done', addr, 'zz-cx.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /contested, kept uncommitted \(close another task or commit by hand\): notes\/cx\.md/.test(l)), true);
  assert.equal(trackingStore(addr).tasks['zz-cx.md'][0].contested, true);
});

// ---------- in-process current-mode open/done (S5) ----------

test('current mode: task open and task done both take the whole-cell commitCell path', () => {
  setMode('current');
  scripted({}); // defaults: every safety read clean, add 0, diff 0 (empty gate)
  resetGitNotes();
  stdinBody = 'current body';
  setCmd(['open', ADDR], { slug: 'cur' });
  const { out } = capture(() => display.cmdTask());
  const name = out.trim().split('\n')[0].replace(/^tasks\//, '');
  assert.equal(existsSync(briefPath(ADDR, name)), true, 'the brief was written in current mode');
  assert.equal(existsSync(join(meta(), 'task-tracking.json')), false, 'no binding outside task mode');
  stdinBody = 'current report';
  setCmd(['done', ADDR, name]);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /committed to the project repository/.test(l)), true, 'current mode keeps the historical whole-cell done wording');
  setMode('task');
});

test('task done surfaces a PREPARED-INDEX failure: the close is NOT committed, the intent stays pending, the reason is verbatim', () => {
  const addr = 'unaligned';
  passport(addr);
  openBrief(addr, 'zz-ua.md');
  mkdirSync(join(proj, '.git'), { recursive: true });
  writeFileSync(join(proj, '.git', 'index'), 'base\n'); // the real-index base bytes the prepare copies
  scripted({ ...SAFE, ...PUB, 'ls-files -- :(literal)tasks/zz-ua.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-ua.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    diff: { status: 1 }, // gate passes
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-ua.md\0`, // -z: NUL-shaped entries
    'update-index': { status: 128, stderr: "fatal: Unable to create 'x/.git/index.lock': File exists" }, // the PREPARE fails (never retried as busy)
  });
  resetGitNotes();
  stdinBody = 'report ua';
  setCmd(['done', addr, 'zz-ua.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief and report\)/.test(l)), false, 'a preparation failure is NOT a publication');
  assert.equal(err.some((l) => /NOT committed \(git update-index failed for \.agents\/unaligned\/tasks\/done\/zz-ua\.md under the prepared index/.test(l)), true, 'the UNDERLYING reason is surfaced verbatim in the NOT-committed diagnostic');
});

test('task done: a TEMPORARILY busy index (foreign index.lock) prints the RETRY wording and records the intent', () => {
  const addr = 'busylock';
  passport(addr); openBrief(addr, 'zz-bl.md');
  writeFileSync(join(proj, '.git', 'index'), 'base\n');
  scripted({ ...SAFE, ...PUB, diff: { status: 1 }, 'ls-files -- :(literal)tasks/zz-bl.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-bl.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-bl.md\0`, 'update-index': { status: 0 } });
  writeFileSync(join(proj, '.git', 'index.lock'), 'foreign\n'); // the wx create fails EEXIST
  try {
    resetGitNotes(); stdinBody = 'report bl'; setCmd(['done', addr, 'zz-bl.md']);
    const { err } = capture(() => display.cmdTask());
    assert.equal(err.some((l) => /NOT committed \(the index is locked by another git process.*\) — the change stays uncommitted on disk; the next task close of this cell retries it/.test(l)), true, 'busy is PENDING: the retry-promising wording, never the no-retry one');
    assert.equal(pendingStore(addr).commits.length, 1, 'the intent is recorded for the next close');
  } finally { rmSync(join(proj, '.git', 'index.lock')); }
});
test('task done: an UNCONFIRMED kill at update-ref is UNDETERMINED — no pending, the no-retry wording', () => {
  const addr = 'refkill';
  passport(addr); openBrief(addr, 'zz-rk.md');
  writeFileSync(join(proj, '.git', 'index'), 'base\n');
  scripted({ ...SAFE, ...PUB, diff: { status: 1 }, 'ls-files -- :(literal)tasks/zz-rk.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-rk.md': { status: 0, stdout: '' }, 'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-rk.md\0`, 'update-index': { status: 0 }, 'update-ref': { killConfirmed: false, stderr: 'taskkill refused' } }); // the publication outcome is UNKNOWN
  resetGitNotes(); stdinBody = 'report rk'; setCmd(['done', addr, 'zz-rk.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /publication unknown \(the update-ref outcome is unknown[\s\S]*\) — not recorded for retry; inspect HEAD/.test(l)), true, 'an UNDETERMINED publication never promises a retry ' + JSON.stringify(err));
  assert.deepEqual(pendingStore(addr).commits, [], 'no pending is kept for an unknown outcome');
  clearCellGitOrphanSuspected(addr);
});

test('pending retry: a committed publication with a failed index install is committed+unaligned, counted retried and never queued again', () => {
  const addr = 'pendunalign';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'tasks', 'done'), { recursive: true });
  passport(addr);
  writeFileSync(join(dir, 'tasks', 'done', 'zz-pu.md'), 'moved\n');
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [{ message: 'task done: zz-pu.md', spec: ['tasks/done/zz-pu.md'], attempts: 0,
      versions: { 'tasks/done/zz-pu.md': shaOf(join(dir, 'tasks', 'done', 'zz-pu.md')) } }],
  }) + '\n');
  writeFileSync(join(proj, '.git', 'index'), 'base\n');
  scripted({ ...SAFE, ...PUB, headDiff: { status: 1 },
    'ls-files -- :(literal)tasks/done/zz-pu.md': { status: 0, stdout: 'tasks/done/zz-pu.md\n' },
    'diff --cached --quiet -- :(literal)tasks/done/zz-pu.md': { status: 0 },
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-pu.md\0`,
  });
  resetGitNotes();
  const realRename = repositoryDeps.rename;
  const lock = join(proj, '.git', 'index.lock');
  try {
    repositoryDeps.rename = () => { throw Object.assign(new Error('install failed'), { code: 'EPERM' }); };
    let outcome;
    const { err } = capture(() => { outcome = commitTaskCell(addr, 'task done: own.md', { brief: 'own.md' }); });
    assert.equal(outcome.result, 'empty');
    assert.equal(outcome.retried, 1, 'the committed pending counts as retried even when the index is unaligned');
    assert.deepEqual(pendingStore(addr).commits, [], 'a committed pending (aligned or not) is never queued again');
    assert.equal(existsSync(lock), true, 'PUBLISHED-BUT-UNALIGNED leaves its index.lock for the owner');
    assert.match(err.join('\n'), /pending retry committed, but the index is not aligned for: \.agents\/pendunalign\/tasks\/done\/zz-pu\.md — see the diagnostics above/);
  } finally { repositoryDeps.rename = realRename; rmSync(lock, { force: true }); }
});
