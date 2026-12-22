// #70 (§12): `task done` with the memory check, in process over a real git repository.
// Required acceptance flags, checkpoint/knowledge pins, claim vs acceptance, CI absence,
// close documents under cell_commits=task/current/off, retries and json-v2.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureIo, ownerGit } from '../../../../../../../fixtures/task-commits-helpers.js';
import { writeKtavTreeConfig } from '../../../../../../../helpers/lifecycle/fixture.js';
import { closeArgs, markdownDoc, sha, writeCheckpoint } from '../../../../../../../helpers/lifecycle/task-close.js';

const UP = '../../../../../../../../../skills/agent-new/assets/';
const ADDR = 'closer';
const NOTE_ID = 'doc-11111111-1111-4111-8111-111111111111';
const HEX = 'a'.repeat(64);

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-close-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
const cell = join(agents, ADDR);
mkdirSync(join(agents, '_meta', ADDR), { recursive: true });
mkdirSync(join(cell, 'tasks', 'done'), { recursive: true });
mkdirSync(join(cell, 'notes'), { recursive: true });
writeFileSync(join(agents, '_meta', ADDR, 'passport.json'), JSON.stringify({
  address: ADDR, role: 'r', children: [], sessions: {}, ledger: {}, pending_requests: [], contacts: [],
}));
const git = (args) => ownerGit(proj, args);
assert.equal(git(['init', '-q']).status, 0);
writeFileSync(join(proj, 'README.md'), 'owner\n');
assert.equal(git(['add', 'README.md']).status, 0);
assert.equal(git(['commit', '-q', '-m', 'owner init']).status, 0);
const setMode = (mode) => writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
setMode('task');
delete process.env.AGENT_TREE_CALLER;
process.argv = [process.execPath, 'agent-tree.js', 'task', 'done', '--agents-root', agents, '--cwd', proj];

const state = await import(`${UP}lib/foundation/state.js`);
const { cmdTask, setTaskDisplayDepsForTests } = await import(`${UP}lib/views/display/tasks.js`);
const closure = await import(`${UP}lib/work/tasks/closure.js`);
const engineGit = await import(`${UP}lib/foundation/git.js`);
const { takeClaim } = await import(`${UP}lib/work/tasks/recovery/claim.js`);
const { projectTaskMemoryResult } = await import(`${UP}lib/work/tasks/projection.js`);
const { setOutcomeObserver } = await import(`${UP}lib/foundation/backend-call/outcome.js`);
const { dispatchOutputFormat } = await import(`${UP}lib/foundation/backend-call/json-v2.js`);
const { dispatchCommand, defaultDispatchDeps } = await import(`${UP}commands/dispatch.js`);
const { knowledgePublicationDeps: publication } = await import(`${UP}lib/coordination/meta/knowledge-write/service.js`);
const { relinkNavigation } = await import(`${UP}lib/coordination/meta/knowledge-write/navigation.js`);
const { checkPortableMemoryIntegrity } = await import(`${UP}lib/coordination/meta/portable-memory-integrity/service.js`);

let stdin = 'report';
const restore = setTaskDisplayDepsForTests({ readStdin: () => stdin });
test.after(() => { restore(); rmSync(base, { recursive: true, force: true }); });

const open = (name, body = 'brief\n') => writeFileSync(join(cell, 'tasks', name), body);
const opened = (name) => readFileSync(join(cell, 'tasks', name), 'utf8');
const closed = (name) => readFileSync(join(cell, 'tasks', 'done', name), 'utf8');
const count = () => Number(git(['rev-list', '--count', 'HEAD']).stdout.trim());
const headFiles = () => git(['show', '--name-only', '--format=', 'HEAD']).stdout.split('\n').filter(Boolean).sort();

function setArgv(name, flags) {
  const argv = [process.execPath, 'agent-tree.js', 'task', 'done', ADDR, name, ...flags, '--agents-root', agents, '--cwd', proj];
  process.argv = argv;
  const parsed = state.parseArgs(argv.slice(3));
  for (const key of Object.keys(state.args)) delete state.args[key];
  Object.assign(state.args, parsed);
  return { argv, parsed };
}
function done(name, flags, report = 'report') {
  setArgv(name, flags);
  stdin = report;
  let result;
  const { out, err } = captureIo(() => { result = cmdTask(); });
  return { out, err: err.join('\n'), result };
}
function refused(name, flags, pattern, report = 'report') {
  assert.throws(() => done(name, flags, report), (e) => e instanceof state.EngineDie && pattern.test(e.message), String(pattern));
}
const flags = (revision, { ci = 'absent', verification = 'reviewed the diff', knowledge = [], none = 'nothing new' } = {}) => [
  '--checkpoint', revision, '--verification', verification, '--ci', ci,
  ...(knowledge.length ? knowledge.flatMap((pin) => ['--knowledge', pin]) : ['--no-knowledge', none]),
];
function note(body = 'fact\n') {
  const content = markdownDoc('note', NOTE_ID, 'n', body);
  writeFileSync(join(cell, 'notes', 'n.md'), content);
  return sha(content);
}

test('a normal close without the acceptance statement is refused before any write', () => {
  open('req.md');
  const events = [];
  const stop = setOutcomeObserver((event) => events.push(event.document));
  refused('req.md', [], /report_required\): a normal close needs --checkpoint, --verification, --ci, --knowledge or --no-knowledge/);
  stop();
  assert.deepEqual([events[0].reason_code, events[0].safe_next_action, events[0].exit_code], ['task_done_report_required', 'correct_request', 1]);
  const good = flags(HEX);
  const without = (name) => good.filter((_, i) => good[i] !== name && good[i - 1] !== name);
  refused('req.md', ['--checkpoint'], /--checkpoint requires a value/);
  refused('req.md', [...good, '--ci', 'passed'], /--ci may be given once/);
  refused('req.md', flags('zz'), /--checkpoint must be the 64-hex revision/);
  refused('req.md', flags(HEX, { ci: 'green' }), /--ci must be passed, failed or absent/);
  refused('req.md', flags(HEX, { ci: 'failed' }), /ci_failed/);
  refused('req.md', without('--ci'), /report_required\): a normal close needs --ci\./);
  refused('req.md', flags(HEX, { verification: '  ' }), /--verification must be 1\.\.2000/);
  refused('req.md', [...good, '--knowledge', `${NOTE_ID}@${HEX}`], /mutually exclusive/);
  refused('req.md', flags(HEX, { knowledge: [NOTE_ID] }), /must be <doc-id>@<64-hex revision>/);
  refused('req.md', flags(HEX, { knowledge: [`${NOTE_ID}@${HEX}`, `${NOTE_ID}@${'b'.repeat(64)}`] }), /pinned twice/);
  refused('req.md', good, /empty report/, '   ');
  refused('req.md', good, /must not contain close markers/, 'x <!-- agent-tree-close:end -->');
  assert.equal(opened('req.md'), 'brief\n');
});

test('the checkpoint and knowledge pins must name current documents', () => {
  open('pin.md');
  const file = join(cell, 'checkpoint.md');
  refused('pin.md', flags(HEX), /checkpoint_missing/);
  writeFileSync(file, 'plain legacy text\n');
  refused('pin.md', flags(sha('plain legacy text\n')), /checkpoint_missing/);
  const other = markdownDoc('note', NOTE_ID, 'checkpoint', 'text\n');
  writeFileSync(file, other);
  refused('pin.md', flags(sha(other)), /checkpoint_missing/);
  const broken = markdownDoc('checkpoint', NOTE_ID, 'checkpoint', '<!-- agent-tree-checkpoint:start -->\nbogus: 1\n<!-- agent-tree-checkpoint:end -->\n');
  writeFileSync(file, broken);
  refused('pin.md', flags(sha(broken)), /invalid_markup/);
  const revision = writeCheckpoint(agents, ADDR);
  refused('pin.md', flags(HEX), new RegExp(`checkpoint_stale\\).*now ${revision}`));
  const current = note();
  refused('pin.md', flags(revision, { knowledge: [`doc-22222222-2222-4222-8222-222222222222@${current}`] }), /knowledge_unknown/);
  refused('pin.md', flags(revision, { knowledge: [`${NOTE_ID}@${HEX}`] }), new RegExp(`knowledge_stale\\).*${current}`));
  assert.equal(opened('pin.md'), 'brief\n');
  rmSync(join(cell, 'tasks', 'pin.md'));
});

test('cell_commits=task: the owner close commits brief, pinned documents and confirmed index only', () => {
  open('a.md');
  const revision = writeCheckpoint(agents, ADDR);
  const pin = `${NOTE_ID}@${note()}`;
  writeFileSync(join(cell, 'index.md'), 'nav\n');
  writeFileSync(join(proj, 'staged.txt'), 'staged\n');
  assert.equal(git(['add', 'staged.txt']).status, 0);
  const close = [...flags(revision, { knowledge: [pin] }), '--confirm', `index.md@${sha('nav\n')}`];
  const before = count();
  const { out, err, result } = done('a.md', close);
  assert.match(out, /^tasks\/done\/a\.md$/m);
  assert.match(err, /accepted by owner; ci=absent: not verified by CI/);
  assert.match(err, /committed \(cell_commits=task: brief, report and tracked files\)/);
  assert.deepEqual(result, { operation: 'task done', brief: 'a.md', resumed: false, ci: 'absent', checkpoint: revision, knowledge: 1, commit: 'committed',
    navigation: { status: 'updated', index: 'synced' } });
  assert.equal(count(), before + 1);
  assert.deepEqual(headFiles(), ['checkpoint.md', 'index.md', 'notes/n.md', 'tasks/done/a.md'].map((p) => `.agents/${ADDR}/${p}`));
  assert.deepEqual(git(['diff', '--cached', '--name-only']).stdout.trim().split('\n'), ['staged.txt'], 'foreign staged content is left alone');
  const record = closed('a.md');
  assert.match(record, /## Report \([^)]*\)\n\nreport\n\n## Executor claim\n\n~~~ktav\n[\s\S]*verification: work finished[\s\S]*## Acceptance\n\n~~~ktav\n[\s\S]*by: owner[\s\S]*verification: reviewed the diff[\s\S]*ci: absent/);
  assert.ok(record.includes(pin), 'the accepted knowledge revision is recorded');

  // The same request again finishes nothing twice; another request stays refused.
  writeCheckpoint(agents, ADDR, 'a later stage');
  const again = done('a.md', close);
  assert.equal(again.result.resumed, true);
  assert.equal(again.result.commit, 'empty');
  assert.match(again.err, /already closed by this same request/);
  assert.equal(count(), before + 1);
  assert.equal(closed('a.md'), record);
  refused('a.md', close, /already-closed brief/, 'another report');
});

test('tracked files and close documents join one commit; a tracked document is taken once', () => {
  open('t.md');
  writeFileSync(join(cell, 'data.txt'), 'before\n');
  const old = note('older fact\n');
  engineGit.bindTaskFiles(ADDR, 't.md', [`data.txt@${sha('before\n')}`, `notes/n.md@${old}`]);
  writeFileSync(join(cell, 'data.txt'), 'after\n');
  const pin = `${NOTE_ID}@${note('newer fact\n')}`;
  const revision = writeCheckpoint(agents, ADDR, 'stage t');
  const before = count();
  const { result } = done('t.md', [...flags(revision, { knowledge: [pin] }), '--confirm', `data.txt@${sha('after\n')}`]);
  assert.equal(result.commit, 'committed');
  assert.equal(count(), before + 1);
  // index.md: only the closed brief's link (#114).
  assert.deepEqual(headFiles(), ['checkpoint.md', 'data.txt', 'index.md', 'notes/n.md', 'tasks/done/t.md'].map((p) => `.agents/${ADDR}/${p}`));
  assert.equal(engineGit.readTrackingStore(ADDR)['t.md'], undefined, 'nothing is retained after a clean close');
});

test('a retry after a failed close commit publishes it once, without a second report', () => {
  open('b.md');
  const close = flags(writeCheckpoint(agents, ADDR, 'stage b'), { ci: 'passed' });
  const lock = join(proj, '.git', 'refs', 'heads', `${git(['symbolic-ref', '--short', 'HEAD']).stdout.trim()}.lock`);
  writeFileSync(lock, 'held\n');
  const before = count();
  const first = done('b.md', close);
  assert.match(first.err, /accepted by owner; ci=passed[\s\S]*NOT committed/);
  rmSync(lock);
  const retry = done('b.md', close);
  assert.match(retry.err, /retried pending commits: 1/);
  assert.equal(count(), before + 1);
  assert.equal(closed('b.md').match(/## Report \(/g).length, 1);
});

test('an agent close accepts with its trusted identity and leaves documents to the owner', () => {
  open('c.md');
  const close = flags(writeCheckpoint(agents, ADDR, 'stage c'));
  process.env.AGENT_TREE_CALLER = ADDR;
  try {
    assert.match(done('c.md', close).err, /accepted by closer;/);
  } finally { delete process.env.AGENT_TREE_CALLER; }
  assert.deepEqual(headFiles(), [`.agents/${ADDR}/index.md`, `.agents/${ADDR}/tasks/done/c.md`]);
  assert.match(closed('c.md'), /by: closer/);
});

test('a claimed task closes only with the current token; the former leader is refused', () => {
  open('h.md');
  const close = flags(writeCheckpoint(agents, ADDR, 'stage h'));
  const take = (extra) => takeClaim(agents, { address: ADDR, brief: 'h.md', agent: null, worktree: proj, ...extra }).token;
  const former = take();
  const current = take({ takeOver: 1 });
  const events = [];
  const stop = setOutcomeObserver((event) => events.push(event.document));
  refused('h.md', close, /claim_required\).*epoch 2/);
  refused('h.md', [...close, '--claim', former], /claim_superseded\).*epoch 2/);
  stop();
  assert.deepEqual(events.map((e) => [e.reason_code, e.safe_next_action]), [
    ['task_done_claim_required', 'correct_request'], ['task_done_claim_superseded', 'inspect_state_no_retry'],
  ]);
  refused('h.md', [...close, '--claim', 'zz'], /claim_mismatch/);
  refused('h.md', [...close, '--claim', current, '--claim', former], /--claim may be given once/);
  process.env.AGENT_TREE_CALLER = ADDR;
  try { refused('h.md', [...close, '--claim', current], /claim_mismatch/); }
  finally { delete process.env.AGENT_TREE_CALLER; }
  assert.equal(opened('h.md'), 'brief\n', 'a refusal leaves the brief open and untouched');

  const { out, err, result } = done('h.md', [...close, '--claim', current]);
  assert.equal(result.commit, 'committed');
  assert.ok(![out, err, closed('h.md'), JSON.stringify(result)].some((text) => text.includes(current)), 'the token is never published');
  refused('h.md', [...close, '--claim', former], /claim_superseded/);
  assert.equal(done('h.md', [...close, '--claim', current]).result.resumed, true);
});

test('cell_commits=off creates no commit; a current-mode retry commits the waiting brief once', () => {
  setMode('off');
  open('d.md');
  const close = flags(writeCheckpoint(agents, ADDR, 'stage d'));
  const before = count();
  const first = done('d.md', close);
  assert.match(first.err, /closed; cell_commits=off: nothing committed/);
  assert.equal(first.result.commit, 'off');
  assert.equal(done('d.md', close).result.resumed, true);
  assert.equal(count(), before);
  setMode('current');
  assert.equal(done('d.md', close).result.commit, 'current');
  assert.equal(count(), before + 1);
  writeFileSync(join(cell, 'notes', 'later.md'), 'later\n');
  done('d.md', close);
  assert.equal(count(), before + 1, 'a committed brief is not committed again');
  rmSync(join(cell, 'notes', 'later.md'));
  setMode('task');
});

test('a half-written close is replaced and a report-only trailer is not stacked', () => {
  const memory = { id: NOTE_ID, revision: HEX, fields: { done: ['work'] } };
  const input = (report) => ({ report, when: 'now', digest: HEX, by: 'owner', memory,
    flags: { verification: 'v', ci: 'passed', knowledge: [[NOTE_ID, HEX]], noKnowledge: null } });
  const first = closure.composeClosedBody('brief', input('one')).replace(/\s+$/, '');
  const second = closure.composeClosedBody(first, input('two'));
  assert.equal(second.match(/## Report \(/g).length, 1);
  assert.equal(second.match(/## Acceptance/g).length, 1);
  assert.ok(second.includes('two') && !second.includes('\n\none\n'));
  const legacy = closure.composeClosedBody('brief\n\n---\n\n## Report (then)\n\nold', input('new'));
  assert.equal(legacy.match(/## Report \(/g).length, 1);
  assert.match(legacy, /old\n\n<!-- agent-tree-close:start [a-f]{64} -->\n\n## Executor claim/);
});

test('findClosed matches only the recorded request', () => {
  const digest = closed('a.md').match(/close:start ([0-9a-f]{64})/)[1];
  assert.equal(closure.findClosed(ADDR, 'tasks/a.md', digest), 'a.md');
  assert.equal(closure.findClosed(ADDR, 'A', digest), 'a.md');
  assert.equal(closure.findClosed(ADDR, 'a', HEX), null);
  assert.equal(closure.findClosed(ADDR, 'tasks/', digest), null);
});

test('changedDocuments keeps only changed close documents and fails closed', () => {
  assert.deepEqual(engineGit.changedDocuments(ADDR, {}), {});
  writeFileSync(join(cell, 'fresh.md'), 'x\n');
  assert.deepEqual(engineGit.changedDocuments(ADDR, { 'fresh.md': HEX, 'tasks/done/a.md': HEX }), { 'fresh.md': HEX });
  const real = engineGit.repositoryDeps.gitCell;
  engineGit.repositoryDeps.gitCell = () => ({ status: 128, stdout: '', stderr: 'boom' });
  try { assert.deepEqual(engineGit.changedDocuments(ADDR, { 'a.md': HEX }), { 'a.md': HEX }); }
  finally { engineGit.repositoryDeps.gitCell = real; }
  rmSync(join(cell, 'fresh.md'));
});

test('json-v2 carries the close facts and the typed refusal, never prose', () => {
  const run = (name, extra) => {
    const { argv, parsed } = setArgv(name, [...extra, '--output-format', 'json-v2']);
    let failure = null;
    const { out } = captureIo(() => {
      try {
        dispatchOutputFormat({ format: 'json-v2', commandName: 'task', subName: 'done', parsedArgs: parsed, argv,
          deps: defaultDispatchDeps, dispatchCommand, checkTreeFormat: () => {}, refuseWakeOnOldTree: () => {} });
      } catch (error) { failure = error; }
    });
    return { doc: JSON.parse(out), failure };
  };
  open('j.md');
  stdin = 'secret-report';
  const revision = writeCheckpoint(agents, ADDR, 'stage j');
  const bad = run('j.md', []);
  assert.ok(bad.failure instanceof state.EngineDie);
  assert.deepEqual([bad.doc.command, bad.doc.outcome, bad.doc.reason_code], ['task done', 'pre_call_refusal', 'task_done_report_required']);
  const ok = run('j.md', closeArgs(revision));
  assert.equal(ok.failure, null);
  assert.deepEqual(ok.doc.result, {
    operation: 'task done', brief: 'j.md', resumed: false, ci: 'absent', verified_by_ci: false,
    checkpoint: revision, knowledge_updates: 0, commit: 'committed', navigation: { status: 'updated', index: 'synced' },
  });
  assert.ok(!JSON.stringify(ok.doc).includes('secret-report'));
  assert.ok(existsSync(join(cell, 'tasks', 'done', 'j.md')));
  assert.equal(projectTaskMemoryResult('task done', { operation: 'task done', brief: '../x.md' }), undefined);
  assert.deepEqual(projectTaskMemoryResult('task done', { operation: 'task done', brief: 'x.md', ci: 'passed', resumed: true }),
    { operation: 'task done', brief: 'x.md', resumed: true, ci: 'passed', verified_by_ci: true });
});

// #112: the close moves the brief, so the same commit moves its link in index.md.
const START = '<!-- agent-tree-navigation:start -->';
const END = '<!-- agent-tree-navigation:end -->';
const navFile = () => join(cell, 'index.md');
const nav = () => readFileSync(navFile(), 'utf8');
const atHead = () => git(['cat-file', 'blob', `HEAD:.agents/${ADDR}/index.md`]).stdout;
const linked = (name, done = false) => `](tasks/${done ? 'done/' : ''}${name})`;
// A brief listed in a committed index.md, as after an owner's commit.
function listedAndCommitted(name, mode) {
  setMode('off');
  open(name);
  writeFileSync(navFile(), `Author text.\n\n${START}\n- [tasks/${name}](tasks/${name}) (legacy)\n${END}\n`);
  assert.equal(git(['add', '-A', '--', '.agents']).status, 0);
  git(['commit', '-q', '-m', `list ${name}`]);
  setMode(mode);
}
const integrity = () => checkPortableMemoryIntegrity(agents).findings.filter((item) => item.severity === 'error');

test('current and off: index.md follows the brief, author text stays, integrity is clean at once', () => {
  for (const [mode, name] of [['current', 'k1.md'], ['off', 'k2.md']]) {
    listedAndCommitted(name, mode);
    const before = count();
    const { result } = done(name, flags(writeCheckpoint(agents, ADDR, `stage ${name}`)));
    assert.deepEqual(result.navigation, { status: 'updated', index: 'synced' });
    assert.ok(nav().startsWith('Author text.\n'), mode);
    assert.ok(nav().includes(linked(name, true)) && !nav().includes(linked(name)), nav());
    assert.deepEqual(integrity(), [], mode);
    assert.equal(count(), before + (mode === 'off' ? 0 : 1));
    if (mode === 'current') assert.equal(atHead(), nav());
  }
  setMode('task');
});

test('cell_commits=task: only the moved link of an unconfirmed index.md is committed', () => {
  listedAndCommitted('k3.md', 'task');
  writeFileSync(navFile(), `${nav()}\nUncommitted author note.\n`);
  const { result, err } = done('k3.md', flags(writeCheckpoint(agents, ADDR, 'stage k3')));
  assert.equal(result.commit, 'committed');
  assert.ok(headFiles().includes(`.agents/${ADDR}/index.md`));
  assert.ok(atHead().includes(linked('k3.md', true)) && !atHead().includes(linked('k3.md')), atHead());
  assert.ok(!atHead().includes('Uncommitted author note') && nav().includes('Uncommitted author note'), err);
  assert.equal(git(['diff', '--cached', '--name-only', '--', `.agents/${ADDR}/index.md`]).stdout, '', 'nothing is left staged');
});

test('cell_commits=task: a staged index.md is the owner\'s; a confirmed one is committed whole', () => {
  listedAndCommitted('k4.md', 'task');
  writeFileSync(navFile(), `${nav()}\nStaged by the owner.\n`);
  assert.equal(git(['add', `.agents/${ADDR}/index.md`]).status, 0);
  done('k4.md', flags(writeCheckpoint(agents, ADDR, 'stage k4')));
  assert.ok(!headFiles().includes(`.agents/${ADDR}/index.md`));
  assert.match(git(['diff', '--cached', '--name-only']).stdout, /index\.md/);
  git(['commit', '-q', '-m', 'owner takes it']);

  listedAndCommitted('k5.md', 'task');
  writeFileSync(navFile(), `${nav()}\nConfirmed by the owner.\n`);
  done('k5.md', [...flags(writeCheckpoint(agents, ADDR, 'stage k5')), '--confirm', `index.md@${sha(nav())}`]);
  assert.equal(atHead(), nav());
  assert.ok(atHead().includes('Confirmed by the owner.') && atHead().includes(linked('k5.md', true)));
});

test('a failed index update keeps the close, is reported, and the repeated request finishes it', () => {
  listedAndCommitted('k6.md', 'current');
  const good = nav();
  writeFileSync(navFile(), `${good}${START}\n`);
  const close = flags(writeCheckpoint(agents, ADDR, 'stage k6'));
  const first = done('k6.md', close);
  assert.deepEqual(first.result.navigation, { status: 'failed', index: 'synced', error: 'ambiguous_navigation_markup' });
  assert.match(first.err, /index\.md or the local index NOT updated \(ambiguous_navigation_markup\)/);
  assert.ok(existsSync(join(cell, 'tasks', 'done', 'k6.md')));
  writeFileSync(navFile(), good);
  const before = count();
  const again = done('k6.md', close);
  assert.deepEqual([again.result.resumed, again.result.navigation.status], [true, 'updated']);
  assert.equal(count(), before + 1);
  assert.ok(atHead().includes(linked('k6.md', true)));

  const saved = { ...publication };
  const broken = (override) => {
    Object.assign(publication, override);
    try { return done('k6.md', close).result.navigation; } finally { Object.assign(publication, saved); }
  };
  assert.deepEqual(broken({ syncMarkdownMemory: () => { throw new Error('no code'); } }),
    { status: 'unchanged', index: 'failed', error: 'publication_failed' });
  assert.deepEqual(broken({ withMutexAt: () => { throw new state.MutexTimeoutError('publication'); } }),
    { status: 'failed', index: 'failed', error: 'publication_locked' });
  assert.deepEqual(projectTaskMemoryResult('task done', {
    operation: 'task done', brief: 'x.md', navigation: { status: 'odd', index: 'odd', error: 'PRIVATE /path' },
  }).navigation, { status: 'failed', index: 'failed' });
  assert.deepEqual(projectTaskMemoryResult('task done', {
    operation: 'task done', brief: 'x.md', navigation: { status: 'failed', index: 'synced', error: 'stale_write' },
  }).navigation, { status: 'failed', index: 'synced', error: 'stale_write' });
  setMode('task');
});

test('relinkNavigation moves one link inside the managed region and keeps the rendered order', () => {
  const region = (lines) => `by hand: [a](tasks/a.md)\n${START}\n${lines.join('\n')}\n${END}\n`;
  assert.equal(
    relinkNavigation(region(['- [tasks/a\\_b.md](tasks/a_b.md) (legacy)', '- [n](notes/n.md) — note']), 'tasks/a_b.md', 'tasks/done/a_b.md'),
    region(['- [n](notes/n.md) — note', '- [tasks/done/a\\_b.md](tasks/done/a_b.md) (legacy)']),
  );
  assert.equal(relinkNavigation(region(['- [a](tasks/a.md) — task']), 'tasks/a.md', 'tasks/done/a.md'),
    region(['- [a](tasks/done/a.md) — task']));
  for (const none of ['no region, [a](tasks/a.md)\n', `${START}\n`, region(['- [n](notes/n.md) — note'])]) {
    assert.equal(relinkNavigation(none, 'tasks/a.md', 'tasks/done/a.md'), null, none);
  }
});

test('an area without index.md gets one from the close, like from any knowledge write', () => {
  setMode('off');
  rmSync(navFile());
  open('k7.md');
  const { result } = done('k7.md', flags(writeCheckpoint(agents, ADDR, 'stage k7')));
  assert.equal(result.navigation.status, 'updated');
  assert.ok(nav().includes(linked('k7.md', true)), nav());
  assert.deepEqual(integrity(), []);
  setMode('task');
});
