// In-process coverage of cmdTask (`task open` / `task done`) end to end and of
// the scripted git-commit branches — the spawned-engine CLI tests do not count
// for coverage. gitCell is scripted per argv (plumbing keys included).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createScriptedGit, captureIo, PUB } from '../../fixtures/task-commits-helpers.js';
import { writeKtavTreeConfig } from '../../helpers/lifecycle/fixture.js';
import { closeFlags } from '../../helpers/lifecycle/task-close.js';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-cmd-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(join(agents, '_meta'), { recursive: true });
mkdirSync(join(proj, '.git'), { recursive: true }); // skipReason needs a project repository folder
assert.equal(spawnSync('git', ['init', '-q'], { cwd: proj, windowsHide: true }).status, 0); // a REAL repo: the prepared-index phase calls delegate to real git
writeFileSync(join(proj, '.git', 'index'), 'base\n'); // the prepare phase reads the real index bytes, so seed them (git init does not create the index)
process.argv = [process.execPath, 'agent-tree.js', 'task', 'open', '--agents-root', agents, '--cwd', proj];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const display = await import('../../../../skills/agent-new/assets/lib/views/display.js');
// The test seam lives beside the code it swaps — views/display.js does not re-export it.
const { setTaskDisplayDepsForTests } = await import('../../../../skills/agent-new/assets/lib/views/display/tasks.js');
const git = await import('../../../../skills/agent-new/assets/lib/foundation/git.js');
const { EngineDie } = state;
const { repositoryDeps, commitTaskCell, bindTaskFiles, resetGitNotes, clearCellGitOrphanSuspected, taskCommitDeps,
  setTaskCommitDeps, TASK_TRACK_LIMITS } = git;

const ADDR = 'cmd';
const cellDir = join(agents, ADDR);
let stdinBody = 'brief body';
const setDisplayRestore = setTaskDisplayDepsForTests({ readStdin: () => stdinBody });
const realGitCell = repositoryDeps.gitCell;
const realReadFile = taskCommitDeps.readFileSync;
const realLstat = taskCommitDeps.lstatSync;
const commands = [];
// Routing: the two `ls-files -s --full-name -z -- :/` calls of a prepare attempt
// are answered BY CALL ORDER (1st = capture, 2nd = prepared verification).
const scripted = createScriptedGit({
  repositoryDeps,
  realGitCell,
  proj,
  onCall: (args) => commands.push(args),
});

test.after(() => {
  repositoryDeps.gitCell = realGitCell;
  setTaskCommitDeps(); // restore real fs seams
  setDisplayRestore();
  rmSync(base, { recursive: true, force: true });
});

function passport(addr = ADDR) {
  mkdirSync(join(agents, '_meta', addr), { recursive: true });
  writeFileSync(join(agents, '_meta', addr, 'passport.json'), JSON.stringify({
    address: addr, role: 'r', children: [],
    sessions: { main: { backend: 'stub', last_used: '2026-01-01T00:00:00.000Z', calls: 0, cost_usd: 0 } },
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 },
    pending_requests: [], contacts: [],
  }) + '\n');
}
function setMode(mode) {
  writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
}
function setCmd(positional, flags = {}, argvExtra = []) {
  for (const key of Object.keys(state.args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete state.args[key];
  }
  state.args._ = positional;
  Object.assign(state.args, flags);
  process.argv = [process.execPath, 'agent-tree.js', 'task', positional[0], ...positional.slice(1),
    ...argvExtra, ...(positional[0] === 'done' ? closeFlags(agents, positional[1]) : []), '--agents-root', agents, '--cwd', proj];
}
function capture(fn) {
  return captureIo(fn);
}
function dies(fn, pattern, code = 1) {
  return assert.throws(fn, (e) => e instanceof EngineDie && e.code === code && pattern.test(e.message));
}
const SAFE = { 'check-ignore': { status: 1 } };
const meta = (addr = ADDR) => join(agents, '_meta', addr);
const trackingStore = (addr = ADDR) => JSON.parse(readFileSync(join(meta(addr), 'task-tracking.json'), 'utf8'));
const pendingStore = (addr = ADDR) => JSON.parse(readFileSync(join(meta(addr), 'pending-task-commits.json'), 'utf8'));
const briefNames = (re) => (existsSync(join(cellDir, 'tasks')) ? readdirSync(join(cellDir, 'tasks')) : []).filter((f) => re.test(f));
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
function openBrief(addr, name, body = 'brief\n') {
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  writeFileSync(join(agents, addr, 'tasks', name), body);
}

passport();
setMode('task'); // the owner-refusal/agent tests below must run in task mode
test('TASK_USAGE names --track (dying with usage exposes it)', () => {
  setCmd([]);
  dies(() => display.cmdTask(), /--track <cell-relative-file>/);
  dies(() => display.cmdTask(), /--confirm <cell-relative-file>@<sha256>/);
});

test('task open task mode: no --track prints the nothing-commits note, records no binding', () => {
  mkdirSync(join(cellDir, 'notes'), { recursive: true });
  writeFileSync(join(cellDir, 'notes', 'a.md'), 'a\n');
  setCmd(['open', ADDR], { slug: 'plain' });
  const { out, err } = capture(() => display.cmdTask());
  assert.match(out, /-plain\.md$/m);
  assert.equal(err.some((l) => /cell_commits=task: nothing commits now — changes land at task done \(tracked files need --confirm at the close\)/.test(l)), true);
  assert.equal(err.some((l) => /tracking /.test(l)), false, 'no tracking line without --track');
  assert.equal(existsSync(join(meta(), 'task-tracking.json')), false, 'no binding was recorded');
});

test('task open: --track binds one and several files, prints the tracking line', () => {
  writeFileSync(join(cellDir, 'notes', 'b.md'), 'b\n');
  scripted({ status: { status: 0, stdout: '' } }); // plain binds need a clean `git status` answer
  setCmd(['open', ADDR], { slug: 'one' }, ['--track', 'notes/a.md']);
  let { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /tracking notes\/a\.md/.test(l)), true);
  const one = Object.entries(trackingStore().tasks).find(([k]) => /-one\.md$/.test(k));
  assert.equal(one[1][0].path, 'notes/a.md');
  setCmd(['open', ADDR], { slug: 'two' }, ['--track', 'notes/a.md', '--track', 'notes/b.md']);
  capture(() => display.cmdTask());
  const entry = Object.entries(trackingStore().tasks).find(([k]) => /-two\.md$/.test(k));
  assert.deepEqual(entry[1].map((e) => e.path), ['notes/a.md', 'notes/b.md'], 'both --track values bound');
});

test('--track fail closed: a git status that does not answer refuses the plain bind', () => {
  writeFileSync(join(cellDir, 'notes', 'fc.md'), 'fc\n');
  scripted({ status: { status: 128, stderr: 'fatal: not a git repository' } });
  setCmd(['open', ADDR], { slug: 'fc' }, ['--track', 'notes/fc.md']);
  dies(() => display.cmdTask(), /file tracking was NOT recorded \(--track .* refused: could not check for uncommitted changes \(notes\/fc\.md\) — git status exited 128/);
  assert.equal(briefNames(/-fc\.md$/).length, 1, 'the brief itself WAS written');
  assert.equal(Object.keys(trackingStore().tasks).some((k) => /-fc\.md$/.test(k)), false, 'no binding was recorded');
});

test('--track without a value dies with the usage error', () => {
  setCmd(['open', ADDR], { slug: 'nov' }, ['--track']);
  dies(() => display.cmdTask(), /--track requires a value/);
});

test('more than the per-task cap dies (counted after dedupe, so paths must be distinct)', () => {
  const argvExtra = Array.from({ length: TASK_TRACK_LIMITS.files + 1 }, (_, i) => ['--track', `notes/f${i}.md`]).flat();
  setCmd(['open', ADDR], { slug: 'cap' }, argvExtra);
  dies(() => display.cmdTask(), /at most 8 files can be tracked per task/);
});

test('a per-path refusal dies BEFORE the brief write', () => {
  setCmd(['open', ADDR], { slug: 'bad' }, ['--track', 'tasks/secret.md']);
  dies(() => display.cmdTask(), /--track "tasks\/secret\.md" refused/);
  assert.deepEqual(briefNames(/-bad\.md$/), [], 'no brief was written');
  assert.equal(Object.keys(trackingStore().tasks).some((k) => /-bad\.md$/.test(k)), false);
});

test('--track under cell_commits=current dies before any write (bindings are task-mode only)', () => {
  setMode('current');
  setCmd(['open', ADDR], { slug: 'wrongmode' }, ['--track', 'notes/a.md']);
  dies(() => display.cmdTask(), /--track applies only under cell_commits=task/);
  assert.deepEqual(briefNames(/-wrongmode\.md$/), [], 'no brief was written outside task mode');
  assert.equal(Object.keys(trackingStore().tasks).some((k) => /-wrongmode\.md$/.test(k)), false);
  setMode('task');
});

test('the bindTaskFiles failure path dies loudly AFTER the brief was written', () => {
  setTaskCommitDeps({ readFileSync: (p, ...rest) => {
    if (String(p).includes(join(cellDir, 'notes'))) throw new Error('disk gone');
    return realReadFile(p, ...rest);
  } });
  setCmd(['open', ADDR], { slug: 'bindfail' }, ['--track', 'notes/a.md']);
  dies(() => display.cmdTask(), /the brief .* was written, but file tracking was NOT recorded \(disk gone\)/);
  setTaskCommitDeps(); // restore
  assert.equal(briefNames(/-bindfail\.md$/).length, 1, 'the brief itself WAS written');
  assert.equal(Object.keys(trackingStore().tasks).some((k) => /-bindfail\.md$/.test(k)), false, 'no binding was recorded');
});
// ---------- done: outcome mapping ----------
test('task done committed: extras print; ambiguous drops the tracked file so the wording says brief and report', () => {
  openBrief(ADDR, 'zz-a.md');
  writeFileSync(join(cellDir, 'notes', 'ed.md'), 'v0\n');
  scripted({ ...SAFE, status: { status: 0, stdout: '' } }); // a clean status BEFORE the plain binds: the previous test's status-128 script leaks
  bindTaskFiles(ADDR, 'zz-a.md', ['notes/ed.md']);
  writeFileSync(join(cellDir, 'notes', 'ed.md'), 'v1\n');
  openBrief(ADDR, 'zz-p.md');
  bindTaskFiles(ADDR, 'zz-p.md', ['notes/ed.md']); // co-tracker -> ambiguous at close
  mkdirSync(meta(), { recursive: true });
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'earlier.md'), 'moved\n');
  // A provable move shape: the intent records the pre-move path ABSENT (null) —
  // a null version alone proves nothing (H1), so the done record is byte-vouched.
  writeFileSync(join(meta(), 'pending-task-commits.json'), JSON.stringify({
    version: 1, commits: [{ message: 'task done: earlier.md', spec: ['tasks/earlier.md', 'tasks/done/earlier.md'], attempts: 0,
      versions: { 'tasks/earlier.md': null, 'tasks/done/earlier.md': shaOf(join(cellDir, 'tasks', 'done', 'earlier.md')) } }],
  }) + '\n');
  let preparedTurn = 0;
  scripted({ ...SAFE, ...PUB,
    capture: '',
    prepared: () => `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/${preparedTurn++ === 0 ? 'earlier.md' : 'zz-a.md'}\0`,
    'ls-files -- :(literal)tasks/done/zz-a.md': { status: 0, stdout: 'tasks/done/zz-a.md\n' }, 'ls-files -- :(literal)tasks/zz-a.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)tasks/earlier.md': { status: 0, stdout: 'tasks/earlier.md\n' }, 'ls-files -- :(literal)tasks/done/earlier.md': { status: 0, stdout: 'tasks/done/earlier.md\n' },
    'ls-files -- :(literal)notes/ed.md': { status: 0, stdout: 'notes/ed.md\n' },
    'diff --cached --quiet -- :(literal)tasks/done/earlier.md': { status: 0 },
    'diff --quiet -- :(literal)notes/ed.md': { status: 0 }, 'diff --cached --quiet -- :(literal)notes/ed.md': { status: 0 },
    diff: { status: 1 }, // gate: tracked changes exist
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: 'notes/other user note.md\0' },
  });
  resetGitNotes();
  commands.length = 0;
  stdinBody = 'report body';
  setCmd(['done', ADDR, 'zz-a.md']);
  const { out, err } = capture(() => display.cmdTask());
  assert.match(out, /^tasks\/done\/zz-a\.md$/m);
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief and report\)/.test(l)), true,
    'the tracked file was dropped as ambiguous, so the wording names only brief and report');
  assert.equal(err.some((l) => /uncommitted, not bound to this task: .*notes\/other user note\.md/.test(l)), true,
    'genuinely unbound names (incl. a space in the name) are listed');
  assert.equal(err.some((l) => /ambiguous, left for the owner: notes\/ed\.md \(also tracked by open task "zz-p\.md"\)/.test(l)), true);
  assert.equal(err.some((l) => /retried pending commits: 1/.test(l)), true);
  assert.ok(commands.some((a) => a[0] === 'update-index' && a.join(' ').includes('.agents/cmd/tasks/done/earlier.md')),
    'PHASE-PROOF: the retried pending genuinely published (its done record was prepared into the index)');
  // cleanup: the co-tracker brief and binding must not leak into later tests
  rmSync(join(cellDir, 'tasks', 'zz-p.md'));
  const store = trackingStore();
  delete store.tasks['zz-p.md'];
  writeFileSync(join(meta(), 'task-tracking.json'), JSON.stringify(store, null, 2) + '\n');
});

test('task done: an unchanged tracked file prints bound-but-unchanged and no committed-tracked wording', () => {
  openBrief(ADDR, 'zz-b.md');
  writeFileSync(join(cellDir, 'notes', 'same.md'), 'same\n');
  bindTaskFiles(ADDR, 'zz-b.md', ['notes/same.md']);
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/zz-b.md\0`,
    'ls-files -- :(literal)tasks/done/zz-b.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/zz-b.md': { status: 0, stdout: '' },
    'ls-files -- :(literal)notes/same.md': { status: 0, stdout: 'notes/same.md\n' }, 'diff --quiet -- :(literal)notes/same.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/same.md': { status: 0 },
    diff: { status: 1 }, // gate: the moved brief is the change
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  stdinBody = 'report b';
  setCmd(['done', ADDR, 'zz-b.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /committed \(cell_commits=task: brief and report\)/.test(l)), true,
    'no tracked file changed -> the wording names brief and report only');
  assert.equal(err.some((l) => /bound but unchanged since open: notes\/same\.md/.test(l)), true);
  assert.equal(err.some((l) => /uncommitted, not bound to this task/.test(l)), false,
    'unchanged tracked files are NOT listed as unbound dirt');
});

test('task done: nothing to commit prints the empty line', () => {
  openBrief(ADDR, 'zz-c.md');
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/done/zz-c.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/zz-c.md': { status: 0, stdout: '' },
    diff: { status: 0 }, // gate: nothing tracked changed
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  stdinBody = 'report c';
  setCmd(['done', ADDR, 'zz-c.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /closed; nothing to commit/.test(l)), true);
});

test('task done: a failed commit prints NOT committed with the retry promise', () => {
  openBrief(ADDR, 'zz-d.md');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/zz-d.md\0`,
    'ls-files -- :(literal)tasks/done/zz-d.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/zz-d.md': { status: 0, stdout: '' },
    headDiff: { status: 1 }, // the read-only gate passes, the publication itself fails
    'update-ref': { status: 1, stderr: 'fatal: ref lock held' },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  stdinBody = 'report d';
  setCmd(['done', ADDR, 'zz-d.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /NOT committed \([\s\S]*\) — the change stays uncommitted on disk; the next task close of this cell retries it/.test(l)), true);
  assert.equal(pendingStore().commits[0].message, 'task done: zz-d.md');
  assert.ok(commands.some((a) => a[0] === 'update-index') && commands.some((a) => a[0] === 'commit-tree')
    && commands.some((a) => a[0] === 'update-ref'),
    'PHASE-PROOF: the failure is genuinely the CAS publication step (prepare+publish ran first)');
  assert.equal(commands.some((a) => a[0] === 'add'), false,
    'the user index is never written before the atomic publication — nothing to restore');
});
// ---------- scripted commitTaskCell branches (coverage of the new core lines) ----------

test('core: a brief-only close whose paths exist nowhere yields the LIVE empty guard — no add, no commit', () => {
  const addr = 'empty-live';
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  passport(addr);
  scripted({ ...SAFE }); // every ls-files answers empty; no brief files on disk
  resetGitNotes();
  commands.length = 0;
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: x.md', { brief: 'x.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(commands.some((a) => a[0] === 'add' || a[0] === 'update-ref'), false, 'the empty guard fires before any index write');
  assert.deepEqual(pendingStore(addr).commits, []);
});

test('core: hashing failure at close is fail-closed ambiguous; a symlinked bound path is dropped too', () => {
  const addr = 'failclosed';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'amb.md'), 'v\n');
  bindTaskFiles(addr, 'zz-h.md', ['notes/amb.md']);
  writeFileSync(join(dir, 'notes', 'amb.md'), 'changed\n');
  setTaskCommitDeps({ readFileSync: (p, ...rest) => {
    if (String(p).endsWith('amb.md') && String(p).includes(dir)) throw new Error('locked');
    return realReadFile(p, ...rest);
  } });
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/zz-h.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-h.md': { status: 0, stdout: 'tasks/done/zz-h.md\n' },
    'ls-files -- :(literal)notes/amb.md': { status: 0, stdout: 'notes/amb.md\n' }, 'diff --quiet -- :(literal)notes/amb.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/amb.md': { status: 0 },
    diff: { status: 1 }, // gate passes; only hashing fails later
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-h.md', { brief: 'zz-h.md' }); });
  setTaskCommitDeps(); // restore
  assert.deepEqual(outcome.ambiguous,
    [{ path: 'notes/amb.md', kind: 'ambiguous', reason: 'content could not be hashed at close' }]);

  // Symlink swap at close (seam-driven: symlink creation is privilege-gated on Windows CI).
  writeFileSync(join(dir, 'notes', 'sym.md'), 'v\n');
  bindTaskFiles(addr, 'zz-i.md', ['notes/sym.md']);
  setTaskCommitDeps({ lstatSync: (p) => {
    if (String(p).endsWith('sym.md')) return { isSymbolicLink: () => true, isFile: () => false };
    return realLstat(p);
  } });
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/zz-i.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-i.md': { status: 0, stdout: 'tasks/done/zz-i.md\n' },
    'ls-files -- :(literal)notes/sym.md': { status: 0, stdout: 'notes/sym.md\n' },
    diff: { status: 1 }, // gate passes; the symlink swap drops the path
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-i.md', { brief: 'zz-i.md' }); });
  setTaskCommitDeps();
  assert.deepEqual(outcome.ambiguous,
    [{ path: 'notes/sym.md', kind: 'ambiguous', reason: 'replaced by a symlink/non-regular file at close' }]);
  assert.equal(commands.some((a) => a[0] === 'commit-tree' && a.join(' ').includes('notes/sym.md')), false);
});

test('core: pending hardening — malformed entries and dead paths drop as expired, attempts cap at 3', () => {
  const addr = 'pendhard';
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  passport(addr); // create _meta/<addr>/ before the pending store is written
  writeFileSync(join(meta(addr), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [
      'junk', // not an object
      { spec: ['tasks/done/no-message.md'] }, // no message
      { message: 'bad shape', spec: '../evil.md' },
      { message: 'unsafe path', spec: ['../escape.md'], versions: {} },
      { message: 'dead path', spec: ['notes/vanished-long-ago.md'], versions: {} },
      { message: 'too many tries', spec: ['tasks/done/capped.md'], attempts: 3, versions: {} },
    ],
  }) + '\n');
  scripted({ ...SAFE,
    'ls-files -- :(literal)tasks/done/capped.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)notes/vanished-long-ago.md': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  const { err: notes } = capture(() => { outcome = commitTaskCell(addr, 'task done: x.md', { brief: 'x.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(outcome.expiredPending, 6, 'all six entries dropped as expired');
  assert.deepEqual(pendingStore(addr).commits, []);
  assert.match(notes.join('\n'), /pending task commit dropped for "pendhard"/);
  assert.match(notes.join('\n'), /exceeded 3 attempts/);
  assert.match(notes.join('\n'), /none of its paths exist/);
});

test('core: a stale binding for a since-deleted brief is pruned and is no ambiguity blocker', () => {
  const addr = 'stale';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  passport(addr); // create _meta/<addr>/ before the tracking store is written
  writeFileSync(join(dir, 'notes', 'shared-s.md'), 'v0\n');
  writeFileSync(join(meta(addr), 'task-tracking.json'), JSON.stringify({
    version: 1,
    tasks: {
      'gone.md': [{ path: 'notes/shared-s.md', sha256: 'deadbeef' }],
      'zz-live.md': [{ path: 'notes/shared-s.md', sha256: 'deadbeef' }],
    },
  }) + '\n');
  // tasks/gone.md does NOT exist (so its stale binding is pruned); the closing
  // brief zz-live.md is removed before commitTaskCell so the pre-move path is
  // absent from worktree and index and the exact commit argv matches.
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'zz-live.md'), 'brief\n'); // the brief existed at open, as always
  rmSync(join(dir, 'tasks', 'zz-live.md')); // removed before the close: the pre-move path is absent from worktree and index
  writeFileSync(join(dir, 'notes', 'shared-s.md'), 'v1\n');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-live.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/shared-s.md\0`,
    'ls-files -- :(literal)tasks/zz-live.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-live.md': { status: 0, stdout: 'tasks/done/zz-live.md\n' },
    'ls-files -- :(literal)notes/shared-s.md': { status: 0, stdout: 'notes/shared-s.md\n' }, 'diff --quiet -- :(literal)notes/shared-s.md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/shared-s.md': { status: 0 },
    diff: { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  const { err: notes } = capture(() => { outcome = commitTaskCell(addr, 'task done: zz-live.md', { brief: 'zz-live.md', confirms: { 'notes/shared-s.md': shaOf(join(dir, 'notes', 'shared-s.md')) } }); });
  assert.deepEqual(outcome.ambiguous, [], 'the pruned stale entry is not a co-tracker');
  assert.equal(outcome.trackedCommitted, 1, 'the live binding took the changed file');
  assert.equal(trackingStore(addr).tasks['gone.md'], undefined, 'the stale entry was pruned');
  assert.match(notes.join('\n'), /dropped a stale tracking binding for "stale": tasks\/gone\.md/);
});

test('core: a bracket-named tracked path reaches git with :(literal) magic, raw in the store', () => {
  const addr = 'brackets';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'a[1].md'), 'v0\n');
  bindTaskFiles(addr, 'zz-br.md', ['notes/a[1].md']); // RAW path in the store
  assert.equal(trackingStore(addr).tasks['zz-br.md'][0].path, 'notes/a[1].md');
  writeFileSync(join(dir, 'notes', 'a[1].md'), 'v1\n'); mkdirSync(join(dir, 'tasks', 'done'), { recursive: true }); writeFileSync(join(dir, 'tasks', 'done', 'zz-br.md'), 'moved\n');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-br.md\u{0}100644 ${'b'.repeat(40)} 0\t.agents/${addr}/notes/a[1].md\0`,
    'ls-files -- :(literal)tasks/zz-br.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-br.md': { status: 0, stdout: 'tasks/done/zz-br.md\n' },
    'ls-files -- :(literal)notes/a[1].md': { status: 0, stdout: 'notes/a[1].md\n' }, 'diff --quiet -- :(literal)notes/a[1].md': { status: 0 },
    'diff --cached --quiet -- :(literal)notes/a[1].md': { status: 0 },
    diff: { status: 1 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  commands.length = 0; // earlier tests scripted git calls through the same array
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-br.md', { brief: 'zz-br.md', confirms: { 'notes/a[1].md': shaOf(join(dir, 'notes', 'a[1].md')) } }); });
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.ok(commands.some((a) => a[0] === 'hash-object'), 'the bracket-named bytes are hashed');
  assert.deepEqual(commands.find((a) => a[0] === 'commit-tree').slice(2),
    ['-p', 'HEAD', '-m', 'task done: zz-br.md'],
    'the bracket path publishes through plumbing (the raw path never becomes a glob)');
  assert.ok(commands.some((a) => a[0] === 'update-index' && a.join(' ').includes('.agents/brackets/notes/a[1].md')),
    'the alignment carries the literal bracket path (root-relative index path)');
});

test('core: a spec path hidden by .gitignore is dropped, reported as unpublished, and never pended', () => {
  const addr = 'ignored';
  const dir = join(agents, addr);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'hid.md'), 'v0\n');
  bindTaskFiles(addr, 'zz-ig.md', ['notes/hid.md']);
  writeFileSync(join(dir, 'notes', 'hid.md'), 'v1\n');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-ig.md\0`,
    'ls-files -- :(literal)tasks/zz-ig.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-ig.md': { status: 0, stdout: 'tasks/done/zz-ig.md\n' },
    'ls-files -- :(literal)notes/hid.md': { status: 0, stdout: 'notes/hid.md\n' },
    'check-ignore -z -- tasks/done/zz-ig.md notes/hid.md': { status: 0, stdout: 'notes/hid.md\0' }, // the spec's paths, not the whole-cell ignoredCellFiles call
    'check-ignore -- notes': { status: 1 }, // the whole-cell read: nothing ignored
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' },
  });
  resetGitNotes();
  let outcome;
  capture(() => { outcome = commitTaskCell(addr, 'task done: zz-ig.md', { brief: 'zz-ig.md', confirms: { 'notes/hid.md': shaOf(join(dir, 'notes', 'hid.md')) } }); });
  assert.deepEqual(outcome.unpublished, [{ path: 'notes/hid.md', kind: 'unpublished', reason: 'hidden by .gitignore' }]);
  assert.equal(commands.some((a) => a[0] === 'commit-tree' && a.join(' ').includes('notes/hid.md')), false);
  assert.equal(pendingStore(addr).commits.some((c) => c.spec.includes('notes/hid.md')), false,
    'the ignored path is not recorded as pending');
});

test('task done: an unconfirmed kill AFTER the pending intent write keeps the entry and prints the retry promise', () => {
  const addr = 'postkill';
  mkdirSync(join(agents, addr, 'tasks'), { recursive: true });
  passport(addr);
  openBrief(addr, 'zz-pk.md');
  scripted({ ...SAFE, ...PUB,
    capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${addr}/tasks/done/zz-pk.md\0`,
    'ls-files -- :(literal)tasks/zz-pk.md': { status: 0, stdout: '' }, 'ls-files -- :(literal)tasks/done/zz-pk.md': { status: 0, stdout: '' },
    headDiff: { status: 1 },
    // The kill lands on the publisher's commit-tree — strictly AFTER core()
    // wrote the intent, so the entry is on disk when the throw unwinds.
    'commit-tree': { killConfirmed: false, stderr: 'taskkill refused' },
  });
  resetGitNotes();
  stdinBody = 'report pk';
  setCmd(['done', addr, 'zz-pk.md']);
  const { err } = capture(() => display.cmdTask());
  assert.equal(err.some((l) => /NOT committed \([\s\S]*\) — the change stays uncommitted on disk; the next task close of this cell retries it/.test(l)), true,
    'the intent was already written, so the retry clause prints (not the no-intent wording) ' + JSON.stringify(err));
  assert.equal(err.some((l) => /no retry intent could be recorded/.test(l)), false);
  assert.deepEqual(pendingStore(addr).commits, [{ message: 'task done: zz-pk.md', spec: ['tasks/done/zz-pk.md'], attempts: 0,
    versions: { 'tasks/done/zz-pk.md': shaOf(join(agents, addr, 'tasks', 'done', 'zz-pk.md')) } }],
    'the intent stays across the unconfirmed-kill throw');
  clearCellGitOrphanSuspected(addr);
});
