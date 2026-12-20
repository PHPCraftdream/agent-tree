import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createScriptedGit, captureNotes, makeTreeChain, PUB } from '../../fixtures/task-commits-helpers.js';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-track-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
mkdirSync(agents, { recursive: true });
process.argv = ['node', 'task-commits-track', 'status', '--agents-root', agents, '--cwd', proj];
const { initCellGit, bindTaskFiles, commitTaskCell, commitTaskSnapshot, repositoryDeps, resetGitNotes, clearCellGitOrphanSuspected } =
  await import('../../../../skills/agent-new/assets/lib/foundation/git.js');

test.after(() => rmSync(base, { recursive: true, force: true }));

const ADDR = 'addr';
const cellDir = join(agents, ADDR);
const run = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const owner = (cwd, args) => run(cwd, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false', ...args]);
const subjects = () => run(proj, ['log', '--reverse', '--format=%s']).stdout.trim().split('\n').filter(Boolean);
const showFiles = (rev = 'HEAD') => run(proj, ['show', '--name-only', '--format=%s', rev]).stdout.split('\n').slice(1).filter(Boolean);
const allCommittedFiles = () => run(proj, ['log', '--name-only', '--format=']).stdout.split('\n').filter(Boolean);
const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const trackingStore = () => JSON.parse(readFileSync(join(agents, '_meta', ADDR, 'task-tracking.json'), 'utf8'));

function freshScenario() {
  resetGitNotes();
  rmSync(cellDir, { recursive: true, force: true });
  rmSync(join(agents, '_meta', ADDR), { recursive: true, force: true });
  rmSync(join(proj, '.git'), { recursive: true, force: true });
  assert.equal(run(proj, ['init', '-q']).status, 0);
  writeFileSync(join(proj, 'README.md'), 'owner\n');
  assert.equal(owner(proj, ['add', 'README.md']).status, 0);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'owner init']).status, 0);
  // Birth (task mode): no commit, files only.
  setMode('task');
  mkdirSync(join(cellDir, 'notes'), { recursive: true });
  mkdirSync(join(cellDir, 'tasks'), { recursive: true });
  writeFileSync(join(cellDir, 'charter.md'), `# ${ADDR}\n`);
  initCellGit(ADDR, { isBirth: true });
  assert.deepEqual(subjects(), ['owner init']);
}

function setMode(mode) {
  mkdirSync(join(agents, '_meta'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ cell_commits: mode }) + '\n');
}

function openTask(name, tracks = []) {
  writeFileSync(join(cellDir, 'tasks', name), 'brief\n');
  if (tracks.length) {
    bindTaskFiles(ADDR, name, tracks.map((p) => `${p}@${shaOf(join(cellDir, ...p.split('/')))}`));
  }
}

function closeTask(name, confirms = {}) {
  const brief = readFileSync(join(cellDir, 'tasks', name), 'utf8');
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', name), `${brief}\n---\nReport\n`);
  rmSync(join(cellDir, 'tasks', name));
  return commitTaskCell(ADDR, `task done: ${name}`, { brief: name, confirms });
}

test('open --track records the binding (with sha256) without any commit', () => {
  freshScenario();
  writeFileSync(join(cellDir, 'notes', 'real.md'), 'v0\n');
  openTask('bind.md', ['notes/real.md']);
  assert.deepEqual(subjects(), ['owner init'], 'binding alone never commits');
  const store = trackingStore();
  assert.deepEqual(store.tasks['bind.md'],
    [{ path: 'notes/real.md', sha256: shaOf(join(cellDir, 'notes', 'real.md')), pinned: true }]);
  const outcome = closeTask('bind.md');
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.unchanged, ['notes/real.md']);
  assert.equal(outcome.unboundDirty.includes('notes/real.md'), false,
    'unchanged tracked files are reported as unchanged, not as unbound dirt');
  assert.deepEqual(showFiles(), ['.agents/addr/tasks/done/bind.md']);
  assert.equal(subjects().length, 2);
});

test('ambiguity (b) with real git: owner-staged edit is preserved, the brief still commits', () => {
  freshScenario();
  writeFileSync(join(cellDir, 'notes', 'x.md'), 'v0\n');
  openTask('own.md', ['notes/x.md']);
  writeFileSync(join(cellDir, 'notes', 'x.md'), 'v1\n');
  const rel = '.agents/addr/notes/x.md';
  assert.equal(owner(proj, ['add', rel]).status, 0, 'the owner stages their own version');
  writeFileSync(join(cellDir, 'notes', 'x.md'), 'v2\n'); // the agent edits the worktree again
  const outcome = closeTask('own.md');
  assert.equal(outcome.result, 'committed', 'the brief still commits');
  assert.deepEqual(outcome.ambiguous, [{
    path: 'notes/x.md',
    kind: 'ambiguous',
    reason: 'the index holds changes for this file that are not proven to belong to this task',
  }]);
  assert.deepEqual(showFiles(), ['.agents/addr/tasks/done/own.md'], 'only the brief enters the commit');
  // The owner's staged version survived, byte for byte.
  const staged = run(proj, ['diff', '--cached', '--', rel]).stdout;
  assert.match(staged, /\+v1/, `${staged}|${run(proj, ['ls-files', '-s', '--', rel]).stdout}|${run(proj, ['cat-file', '-p', `:${rel}`]).stdout}`);
  assert.doesNotMatch(staged, /\+v2/);
  assert.equal(run(proj, ['diff', '--cached', '--quiet', '--', rel]).status, 1, 'still staged, waiting for the owner');
});

test('R2 with real git: both overlapping closes are refused; the shared note commits nowhere', () => {
  freshScenario();
  writeFileSync(join(cellDir, 'notes', 'shared.md'), 'v0\n');
  const shaV0 = shaOf(join(cellDir, 'notes', 'shared.md'));
  openTask('ta.md', ['notes/shared.md']); // binds v0 (pinned)
  writeFileSync(join(cellDir, 'notes', 'shared.md'), 'v1\n');
  const shaV1 = shaOf(join(cellDir, 'notes', 'shared.md'));
  openTask('tb.md', ['notes/shared.md']); // binds v1 (pinned)
  writeFileSync(join(cellDir, 'notes', 'shared.md'), 'v2\n'); // changed under both bindings
  const a = closeTask('ta.md');
  assert.equal(a.result, 'committed', 'A still closes: its own brief commits');
  assert.deepEqual(a.ambiguous, [{ path: 'notes/shared.md', kind: 'ambiguous', reason: 'also tracked by open task "tb.md"' }]);
  assert.deepEqual(a.contested, ['notes/shared.md']);
  assert.deepEqual(trackingStore().tasks['ta.md'],
    [{ path: 'notes/shared.md', sha256: shaV0, pinned: true, contested: true }],
    'A\'s contested binding is retained with its open-time sha256');
  // B's close is refused the SAME way: A's retained binding still blocks it —
  // the shared note is never silently committed under B.
  const b = closeTask('tb.md');
  assert.equal(b.result, 'committed');
  assert.deepEqual(b.ambiguous, [{ path: 'notes/shared.md', kind: 'ambiguous', reason: 'also tracked by open task "ta.md"' }]);
  assert.deepEqual(b.contested, ['notes/shared.md']);
  assert.deepEqual(trackingStore().tasks['tb.md'],
    [{ path: 'notes/shared.md', sha256: shaV1, pinned: true, contested: true }]);
  // History: the shared note committed nowhere; each close took only its brief.
  assert.equal(allCommittedFiles().some((f) => f.endsWith('shared.md')), false);
  assert.deepEqual(showFiles('HEAD~1'), ['.agents/addr/tasks/done/ta.md']);
  assert.deepEqual(showFiles(), ['.agents/addr/tasks/done/tb.md']);
  assert.deepEqual(subjects(), ['owner init', 'task done: ta.md', 'task done: tb.md']);
  assert.match(run(proj, ['status', '--porcelain', '--untracked-files=all']).stdout, /shared\.md/, 'still uncommitted for the owner');
});

test('R4 with real git: staged==worktree on the tracked note is ambiguous; the brief commits', () => {
  freshScenario();
  writeFileSync(join(cellDir, 'notes', 's4.md'), 'v0\n');
  openTask('r4.md', ['notes/s4.md']);
  writeFileSync(join(cellDir, 'notes', 's4.md'), 'v1\n');
  assert.equal(owner(proj, ['add', '.agents/addr/notes/s4.md']).status, 0, 'the owner stages; worktree == index');
  const outcome = closeTask('r4.md');
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome));
  assert.deepEqual(outcome.ambiguous, [{
    path: 'notes/s4.md',
    kind: 'ambiguous',
    reason: 'the index holds changes for this file that are not proven to belong to this task',
  }]);
  assert.deepEqual(outcome.contested, ['notes/s4.md']);
  assert.deepEqual(showFiles(), ['.agents/addr/tasks/done/r4.md'], 'the note is NOT committed');
  assert.equal(run(proj, ['diff', '--cached', '--quiet', '--', '.agents/addr/notes/s4.md']).status, 1, 'the staged version survives');
});

test('R5 with real git: dirty-at-open refuses, the @sha pin binds and commits, clean binds plainly', () => {
  freshScenario();
  writeFileSync(join(cellDir, 'notes', 'dirty.md'), 'd0\n');
  // Plain form on a dirty (untracked) file: refused with the pin guidance.
  assert.throws(() => bindTaskFiles(ADDR, 'r5a.md', ['notes/dirty.md']),
    /notes\/dirty\.md has uncommitted changes at open — the engine cannot attribute pre-existing changes to this task\. To bind it anyway, pin the exact baseline explicitly: --track notes\/dirty\.md@[0-9a-f]{64}/);
  // Pin mismatch refused.
  assert.throws(() => bindTaskFiles(ADDR, 'r5b.md', [`notes/dirty.md@${'0'.repeat(64)}`]),
    /content does not match the pinned hash/);
  // Pin success on the dirty file.
  bindTaskFiles(ADDR, 'r5c.md', [`notes/dirty.md@${shaOf(join(cellDir, 'notes', 'dirty.md'))}`]);
  assert.equal(trackingStore().tasks['r5c.md'][0].pinned, true);
  // Owner commits a note, then pins it: pinning a clean file is allowed.
  writeFileSync(join(cellDir, 'notes', 'clean.md'), 'c0\n');
  assert.equal(owner(proj, ['add', '.agents/addr/notes/clean.md']).status, 0);
  assert.equal(owner(proj, ['commit', '-q', '-m', 'owner note']).status, 0);
  bindTaskFiles(ADDR, 'r5d.md', [`notes/clean.md@${shaOf(join(cellDir, 'notes', 'clean.md'))}`]);
  assert.equal(trackingStore().tasks['r5d.md'][0].pinned, true);
  bindTaskFiles(ADDR, 'r5e.md', ['notes/clean.md']); writeFileSync(join(cellDir, 'tasks', 'r5e.md'), 'brief\n');
  assert.equal(trackingStore().tasks['r5e.md'][0].pinned, undefined);
  const boundSha = shaOf(join(cellDir, 'notes', 'clean.md')); // the open-time hash (of 'c0')
  writeFileSync(join(cellDir, 'notes', 'clean.md'), 'owner edit\n');
  const refused = closeTask('r5e.md');
  assert.equal(refused.result, 'committed', 'the brief itself still commits');
  assert.deepEqual(refused.unconfirmed, ['notes/clean.md']);
  assert.deepEqual(refused.unconfirmedDetail, [{ path: 'notes/clean.md',
    kind: 'unconfirmed',
    reason: `the final content is not confirmed by the close — pass --confirm notes/clean.md@${shaOf(join(cellDir, 'notes', 'clean.md'))} to commit it` }]);
  assert.deepEqual(showFiles(), ['.agents/addr/tasks/done/r5e.md'], 'the unconfirmed edit never commits');
  assert.deepEqual(trackingStore().tasks['r5e.md'],
    [{ path: 'notes/clean.md', sha256: boundSha, contested: true, unconfirmed: true }],
    'the unconfirmed binding is retained flagged contested');
  assert.equal(refused.unboundDirty.includes('notes/clean.md'), false,
    'the unconfirmed note is reported, not listed as unbound dirt');
  openTask('r5f.md', ['notes/clean.md']);
  writeFileSync(join(cellDir, 'notes', 'clean.md'), 'agent edit\n');
  const confirmed = closeTask('r5f.md', { 'notes/clean.md': shaOf(join(cellDir, 'notes', 'clean.md')) });
  assert.equal(confirmed.result, 'committed');
  assert.deepEqual(confirmed.unconfirmed, [], 'a matching --confirm commits the final bytes');
  assert.deepEqual(confirmed.ambiguous, [], 'the retained unconfirmed entry is not a blocker');
  assert.deepEqual(showFiles().sort(), ['.agents/addr/notes/clean.md', '.agents/addr/tasks/done/r5f.md']);
  assert.match(run(proj, ['log', '-1', '--format=%an|%ae']).stdout.trim(), /^addr\|addr@agent-tree\.local$/);
  assert.equal(run(proj, ['show', 'HEAD:.agents/addr/notes/clean.md']).stdout, 'agent edit\n');
  assert.equal(run(proj, ['diff', '--cached', '--name-only']).stdout.includes('.agents/addr/'), false);
  assert.equal(refused.unboundDirty.includes('notes/dirty.md'), true, 'the pinned dirty file stays uncommitted dirt');
});

// ---------- scripted branch coverage (fake git; real-git scenarios above) ----------
const realGitCell = repositoryDeps.gitCell;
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
// ls-tree fixtures so HEAD holds `.agents/addr/<rel>` as blob 'b'.repeat(40) (the capture entry must equal it).
const chain = makeTreeChain({ rootId: 'a'.repeat(40), blobId: 'b'.repeat(40), prefix: ['.agents', ADDR] });
const SAFE = { 'check-ignore': { status: 1 } };
const metaOf = (addr = ADDR) => join(agents, '_meta', addr);
const pendingStoreOf = (addr = ADDR) => JSON.parse(readFileSync(join(metaOf(addr), 'pending-task-commits.json'), 'utf8'));

test('task-tree: unborn HEAD (rev-parse status 1) refuses with NO pending; any other rev-parse failure is infrastructure', () => {
  freshScenario();
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'ub.md'), 'moved\n');
  scripted({ ...SAFE, 'rev-parse --verify -q HEAD': { status: 1 } });
  resetGitNotes();
  let out = commitTaskCell(ADDR, 'm', { brief: 'ub.md' });
  assert.equal(out.result, 'failed');
  assert.equal(out.refused, true, 'status 1 exactly = unborn: the clean refusal');
  assert.equal(out.pendingRecorded, undefined, 'a refusal never records a pending');
  calls = [];
  scripted({ ...SAFE, 'rev-parse --verify -q HEAD': { status: 128, stderr: 'fatal: boom' } });
  resetGitNotes();
  out = commitTaskCell(ADDR, 'm', { brief: 'ub.md' });
  assert.equal(out.result, 'failed');
  assert.equal(out.refused, undefined, 'a broken repository is infrastructure, not a refusal');
  assert.equal(out.pendingRecorded, true);
  assert.match(out.reason, /git could not verify HEAD \(rev-parse exited 128\)/);
});

test('task-tree: non-40-hex answers from rev-parse / hash-object / mktree / commit-tree are infrastructure failures', () => {
  freshScenario();
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'hex.md'), 'moved\n'); // non-empty spec so the publisher runs
  for (const [script, inReason, pattern] of [
    [{ 'hash-object': { status: 0, stdout: 'zz' } }, true, /hash-object did not answer a 40\/64-hex blob id for \.agents\/addr\/tasks\/done\/hex\.md/],
    [{ mktree: { status: 0, stdout: 'zz' } }, false, /mktree did not answer a 40\/64-hex tree id/],
    [{ headTree: { status: 0, stdout: 'zz' } }, true, /HEAD\^\{tree\} did not answer a 40\/64-hex tree id/],
    [{ 'commit-tree': { status: 0, stdout: 'zz' } }, true, /commit-tree did not answer a 40\/64-hex commit id/],
    [{ 'rev-parse --verify -q HEAD': { status: 0, stdout: 'zz\n' } }, true, /rev-parse --verify HEAD did not answer a 40\/64-hex/],
  ]) {
    calls = [];
    scripted({ ...SAFE, ...PUB, ...script });
    resetGitNotes();
    let outcome, notes;
    notes = captureNotes(() => { outcome = commitTaskCell(ADDR, 'm', { brief: 'hex.md' }); });
    assert.equal(outcome.result, 'failed');
    assert.equal(outcome.pendingRecorded, true);
    assert.match(inReason ? outcome.reason : notes.join('\n'), pattern);
  }
});

test('task-tree: an oversized blob (>12KB) takes the unique temp-file route (argv + unlink); a temp-file fs failure is infrastructure', () => {
  freshScenario();
  const realWrite = repositoryDeps.writeFile;
  const realUnlink = repositoryDeps.unlink;
  const unlinked = [];
  repositoryDeps.unlink = (p) => { unlinked.push(p); return realUnlink(p); };
  repositoryDeps.writeFile = () => { throw new Error('disk full'); };
  try {
    calls = [];
    scripted({ ...SAFE });
    resetGitNotes();
    const out = commitTaskSnapshot(ADDR, 'm', [{ path: 'zz.md', blob: Buffer.alloc(12_001, 97) }], { fnName: 'test' });
    assert.equal(out.result, 'failed');
    assert.match(out.reason, /could not stage \.agents\/addr\/zz\.md for hashing \(disk full\)/);
    assert.equal(out.pendingRecorded, undefined, 'a direct commitTaskSnapshot failure reports; the caller decides pending');
    repositoryDeps.writeFile = realWrite;
    calls = [];
    scripted({ ...SAFE, ...PUB, capture: '', prepared: `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/zz.md\0` });
    resetGitNotes();
    const ok = commitTaskSnapshot(ADDR, 'm', [{ path: 'zz.md', blob: Buffer.alloc(12_001, 97) }], { fnName: 'test' });
    assert.equal(ok.result, 'committed');
    const ho = calls.find((c) => c.args[0] === 'hash-object').args;
    assert.deepEqual(ho.slice(0, 5), ['hash-object', '-w', '--path', 'zz.md', '--']);
    assert.match(ho[5], /agent-tree-blob-/, 'the temp file lives in the OS tmpdir, outside the repository');
    assert.ok(unlinked.includes(ho[5]), 'the temp file is deleted at once');
  } finally { repositoryDeps.writeFile = realWrite; repositoryDeps.unlink = realUnlink; }
});

test('task-commit: a buildTaskEntries fs failure is an infrastructure failure with the intent kept', () => {
  freshScenario();
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'rd.md'), 'moved\n');
  const realRead = repositoryDeps.readFile;
  repositoryDeps.readFile = () => { throw new Error('EIO'); };
  try {
    scripted({ ...SAFE });
    resetGitNotes();
    const out = commitTaskCell(ADDR, 'm', { brief: 'rd.md' });
    assert.equal(out.result, 'failed');
    assert.match(out.reason, /could not read the confirmed bytes for publication \(EIO\)/);
    assert.equal(out.pendingRecorded, true);
  } finally { repositoryDeps.readFile = realRead; }
});

test('task-tree: an oversized mktree stdin refuses BEFORE spawning, with the named reason', () => {
  freshScenario();
  calls = [];
  scripted({ ...SAFE, ...PUB });
  resetGitNotes();
  const out = commitTaskSnapshot(ADDR, 'm', [{ path: 'x'.repeat(100_001), blob: Buffer.from('a\n') }], { fnName: 'test' });
  assert.equal(out.result, 'failed');
  assert.match(out.reason, /the tree entry list is too large to hand to git mktree \(\d+ bytes\)/);
  assert.equal(calls.some((c) => c.args[0] === 'mktree'), false, 'mktree never spawned');
});

test('task-tree: a malformed ls-tree line (no TAB) and a NESTED ls-tree failure are infrastructure', () => {
  freshScenario();
  calls = [];
  scripted({ ...SAFE, ...PUB, ['ls-tree -z --full-tree ' + 'a'.repeat(40)]: { status: 0, stdout: 'garbage-without-tab\0' } });
  resetGitNotes();
  let out = commitTaskSnapshot(ADDR, 'm', [{ path: 'a.md', blob: Buffer.from('a\n') }], { fnName: 'test' });
  assert.equal(out.result, 'failed');
  assert.match(out.reason, /could not assemble the new tree/);
  assert.equal(calls.some((c) => c.args[0] === 'mktree'), false, 'nothing is built from an unparseable level');
  const subId = 'd'.repeat(40); // MUST differ from the root id, or the ls-tree keys collapse
  calls = [];
  scripted({ ...SAFE, ...PUB,
    ['ls-tree -z --full-tree ' + 'a'.repeat(40)]: { status: 0, stdout: `040000 tree ${subId}\t.agents\0` },
    ['ls-tree -z --full-tree ' + subId]: { status: 128, stderr: 'fatal: bad subtree' },
  });
  resetGitNotes();
  out = commitTaskSnapshot(ADDR, 'm', [{ path: 'a.md', blob: Buffer.from('a\n') }], { fnName: 'test' });
  assert.equal(out.result, 'failed');
  assert.match(out.reason, /could not assemble the new tree/);
});

test('pending retry: a gate failure keeps the entry (attempts counted); a guard skip keeps it uncounted', () => {
  freshScenario();
  mkdirSync(metaOf(), { recursive: true });
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'gf.md'), 'moved\n');
  writeFileSync(join(metaOf(), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [{ message: 'task done: gf.md', spec: ['tasks/done/gf.md'], attempts: 0,
      versions: { 'tasks/done/gf.md': shaOf(join(cellDir, 'tasks', 'done', 'gf.md')) } }],
  }) + '\n');
  writeFileSync(join(cellDir, 'tasks', 'done', 'zz.md'), 'moved\n'); // the own close's spec is non-empty too
  calls = [];
  scripted({ ...SAFE, headDiff: { status: 128, stderr: 'fatal: index corrupt' } });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(ADDR, 'task done: own.md', { brief: 'zz.md' }); });
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.pendingRecorded, true);
  assert.equal(pendingStoreOf().commits[0].attempts, 1, 'the gate-failed retry stays pending with its attempt counted');
  // Guard skip (a legacy .git in the cell) fires BEFORE the gate: skipped, entry kept, attempt counted.
  mkdirSync(join(cellDir, '.git'));
  calls = [];
  scripted({ ...SAFE });
  resetGitNotes();
  outcome = captureNotes(() => commitTaskCell(ADDR, 'task done: own2.md', { brief: 'zz2.md' }));
  rmSync(join(cellDir, '.git'), { recursive: true });
  assert.equal(pendingStoreOf().commits[0].attempts, 2, 'a guard-skipped retry counts toward the retry cap');
});

test('pending retry: an EMPTY gate consumes the entry (nothing of the spec is dirty anymore)', () => {
  freshScenario();
  mkdirSync(metaOf(), { recursive: true });
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'eg.md'), 'moved\n');
  writeFileSync(join(metaOf(), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [{ message: 'task done: eg.md', spec: ['tasks/done/eg.md'], attempts: 0,
      versions: { 'tasks/done/eg.md': shaOf(join(cellDir, 'tasks', 'done', 'eg.md')) } }],
  }) + '\n');
  calls = [];
  scripted({ ...SAFE, headDiff: { status: 0 }, others: { status: 0, stdout: '' } }); // gate: empty
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(ADDR, 'task done: own.md', { brief: 'zz.md' }); });
  assert.equal(outcome.result, 'empty');
  assert.equal(outcome.retried, 1, 'the empty-gate retry counts as retried');
  assert.deepEqual(pendingStoreOf().commits, [], 'the entry is consumed: nothing of its spec is dirty anymore');
});

test('a kill-unconfirmed prepared-index update-index is infrastructure: the close fails, the entry stays pending', () => {
  freshScenario();
  mkdirSync(metaOf(), { recursive: true });
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'kr.md'), 'moved\n');
  writeFileSync(join(cellDir, 'tasks', 'done', 'zz.md'), 'moved\n'); // the own close commits too
  const sha = shaOf(join(cellDir, 'tasks', 'done', 'kr.md'));
  writeFileSync(join(metaOf(), 'pending-task-commits.json'), JSON.stringify({
    version: 1,
    commits: [{ message: 'task done: kr.md', spec: ['tasks/done/kr.md'], attempts: 0,
      versions: { 'tasks/done/kr.md': sha } }],
  }) + '\n');
  calls = [];
  let pt = 0;
  scripted({ ...SAFE, ...PUB, capture: '',
    // Two publications happen (the kr retry, then the own close): the prepared
    // listing is a per-answer FUNCTION fixture so each prepare pair sees its own paths.
    prepared: () => `100644 ${'b'.repeat(40)} 0\t.agents/${ADDR}/tasks/done/${pt++ === 0 ? 'kr.md' : 'zz.md'}\0`,
    'update-index': { status: 1, stderr: 'taskkill refused', killConfirmed: false } });
  resetGitNotes();
  let outcome;
  const notes = captureNotes(() => { outcome = commitTaskCell(ADDR, 'task done: own.md', { brief: 'zz.md' }); });
  assert.equal(outcome.result, 'failed', 'a preparation kill is infrastructure: nothing was published');
  assert.equal(outcome.pendingRecorded, true);
  assert.match(notes.join('\n'), /kill UNCONFIRMED|agent-tree.*kill/);
  assert.equal(pendingStoreOf().commits.filter((c) => c.message === 'task done: kr.md' && c.attempts === 1).length, 1,
    'the retry entry stays pending with its attempt counted (non-publication is retried)');
  clearCellGitOrphanSuspected(ADDR); // the unconfirmed kill flagged the cell: clear it or every later close refuses
});

// ---------- new-publisher regressions (scripted; real-git cases live in the CLI file) ----------

test('task-tree: a non-UTF-8 tree name REFUSES the publication — nothing is built or referenced', () => {
  freshScenario();
  calls = [];
  scripted({ ...SAFE,
    [`ls-tree -z --full-tree ${'a'.repeat(40)}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\tbad\uFFFDname\0` },
  });
  resetGitNotes();
  const out = commitTaskSnapshot(ADDR, 'm', [{ path: 'a.md', blob: Buffer.from('a\n') }], { fnName: 'test' });
  assert.equal(out.result, 'failed');
  assert.equal(out.refused, true, 'a corrupted name is a refusal, not an infrastructure retry');
  assert.match(out.reason, /not valid UTF-8 .* refusing to rebuild the tree rather than corrupt it/);
  assert.equal(calls.some((c) => c.args[0] === 'mktree' || c.args[0] === 'commit-tree' || c.args[0] === 'update-ref'),
    false, 'nothing was published');
});

test('task-tree: a staged change on a published path refuses BEFORE publication (no commit, no pending)', () => {
  freshScenario();
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'sc.md'), 'moved\n');
  calls = [];
  scripted({ ...SAFE, diff: { status: 1 }, ...PUB,
    ...chain('tasks/done/sc.md'),
    capture: `100644 ${'f'.repeat(40)} 0\t.agents/addr/tasks/done/sc.md\0`,
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/addr/tasks/done/sc.md\0` });
  resetGitNotes();
  let outcome;
  captureNotes(() => { outcome = commitTaskCell(ADDR, 'm', { brief: 'sc.md' }); });
  assert.ok(outcome.result === 'failed' && outcome.refused === true, 'a refusal, not infrastructure');
  assert.match(outcome.reason, /the index holds a staged change for \.agents\/addr\/tasks\/done\/sc\.md that is not part of this commit/);
  assert.equal(outcome.pendingRecorded, undefined, 'a refusal never records a pending');
  assert.ok(calls.some((c) => c.args[0] === 'update-ref') === false, 'the refusal fires before the ref update (the commit object alone may be odb-written first)');
  assert.deepEqual(pendingStoreOf().commits, []);

  // ---- staged DELETION and CHMOD arms (the capture is compared to the HEAD pair component-wise) ----
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'sd.md'), 'moved\n'); // spec = the done brief alone
  const ours = `100644 ${'b'.repeat(40)} 0\t.agents/addr/tasks/done/sd.md\0`;
  calls = [];
  scripted({ ...SAFE, diff: { status: 1 }, ...PUB, ...chain('tasks/done/sd.md'), capture: ours, prepared: ours }); resetGitNotes();
  let out = commitTaskSnapshot(ADDR, 'm', [{ path: 'tasks/done/sd.md', blob: Buffer.from('moved\n') }], { fnName: 'test' });
  assert.equal(out.result, 'committed', 'a capture entry matching HEAD in BOTH components is clean');
  calls = [];
  scripted({ ...SAFE, diff: { status: 1 }, ...PUB, ...chain('tasks/done/sd.md'), capture: '', prepared: ours }); resetGitNotes();
  out = commitTaskSnapshot(ADDR, 'm', [{ path: 'tasks/done/sd.md', blob: Buffer.from('moved\n') }], { fnName: 'test' });
  assert.ok(out.refused === true && /the index holds a staged change for \.agents\/addr\/tasks\/done\/sd\.md that is not part of this commit/.test(out.reason)
    && calls.some((c) => c.args[0] === 'update-ref') === false, 'staged DELETION (absent from the capture while present in HEAD) refuses');
  calls = [];
  scripted({ ...SAFE, diff: { status: 1 }, ...PUB, ...chain('tasks/done/sd.md'), capture: `100755 ${'b'.repeat(40)} 0\t.agents/addr/tasks/done/sd.md\0`, prepared: ours });
  resetGitNotes();
  out = commitTaskSnapshot(ADDR, 'm', [{ path: 'tasks/done/sd.md', blob: Buffer.from('moved\n') }], { fnName: 'test' });
  assert.ok(out.refused === true && /the index holds a staged change for \.agents\/addr\/tasks\/done\/sd\.md/.test(out.reason),
    'staged CHMOD (same blob, different mode) refuses: mode is compared too');
});

test('task-tree: a rename failure AFTER publication keeps the commit published (committed + unaligned + manual command)', () => {
  freshScenario();
  mkdirSync(join(cellDir, 'tasks', 'done'), { recursive: true });
  writeFileSync(join(cellDir, 'tasks', 'done', 'lk.md'), 'moved\n');
  calls = [];
  scripted({ ...SAFE, diff: { status: 1 }, ...PUB, capture: '',
    prepared: `100644 ${'b'.repeat(40)} 0\t.agents/addr/tasks/done/lk.md\0` });
  resetGitNotes();
  const realRename = repositoryDeps.rename;
  let outcome;
  const notes = captureNotes(() => {
    repositoryDeps.rename = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    try { outcome = commitTaskCell(ADDR, 'm', { brief: 'lk.md' }); }
    finally { repositoryDeps.rename = realRename; }
  });
  assert.equal(outcome.result, 'committed', 'published is published: the install failure is never a retry');
  assert.ok(calls.some((c) => c.args[0] === 'update-index') && calls.some((c) => c.args[0] === 'update-ref'),
    'PHASE-PROOF: prepare and publish both ran before the rename throw');
  assert.deepEqual(outcome.unaligned, ['.agents/addr/tasks/done/lk.md']);
  assert.match(notes.join('\n'), /the commit is published; the prepared index could not be installed/);
  assert.match(notes.join('\n'),
    /git update-index --add --cacheinfo 100644,[0-9a-f]{40},'\.agents\/addr\/tasks\/done\/lk\.md'/,
    'the diagnostic names the exact manual fix command');
});
