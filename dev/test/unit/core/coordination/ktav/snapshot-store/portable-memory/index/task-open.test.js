// #114: index.md and the local index follow a brief that is opened, dispatched or extended.
// In process over a real git repository; only the backend call is replaced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureIo, ownerGit } from '../../../../../../../fixtures/task-commits-helpers.js';
import { writeKtavTreeConfig } from '../../../../../../../helpers/lifecycle/fixture.js';
import { closeArgs, writeCheckpoint } from '../../../../../../../helpers/lifecycle/task-close.js';

const UP = '../../../../../../../../../skills/agent-new/assets/';
const ADDR = 'opener';
const START = '<!-- agent-tree-navigation:start -->';
const END = '<!-- agent-tree-navigation:end -->';

const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-open-'));
const proj = join(base, 'project');
const agents = join(proj, '.agents');
const cell = join(agents, ADDR);
mkdirSync(join(agents, '_meta', ADDR), { recursive: true });
mkdirSync(cell, { recursive: true });
writeFileSync(join(agents, '_meta', ADDR, 'passport.json'), JSON.stringify({
  address: ADDR, role: 'r', children: [], sessions: {}, ledger: {}, pending_requests: [], contacts: [],
}));
const git = (args) => ownerGit(proj, args);
assert.equal(git(['init', '-q']).status, 0);
writeFileSync(join(proj, 'README.md'), 'owner\n');
assert.equal(git(['add', 'README.md']).status, 0);
assert.equal(git(['commit', '-q', '-m', 'owner init']).status, 0);
const setMode = (mode) => writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
setMode('current');
delete process.env.AGENT_TREE_CALLER;
process.argv = [process.execPath, 'agent-tree.js', 'task', 'open', '--agents-root', agents, '--cwd', proj];

const state = await import(`${UP}lib/foundation/state.js`);
const { cmdTask, setTaskDisplayDepsForTests } = await import(`${UP}lib/views/display/tasks.js`);
const { dispatchCommand } = await import(`${UP}commands/dispatch.js`);
const engineGit = await import(`${UP}lib/foundation/git.js`);
const { detachDeps } = await import(`${UP}lib/lifecycle/wake/detach.js`);
const runs = await import(`${UP}lib/foundation/state/runs.js`);
const { linkNavigation } = await import(`${UP}lib/coordination/meta/knowledge-write/navigation.js`);
const { knowledgePublicationDeps: publication } = await import(`${UP}lib/coordination/meta/knowledge-write/service.js`);
const { checkPortableMemoryIntegrity } = await import(`${UP}lib/coordination/meta/portable-memory-integrity/service.js`);

let stdin = 'brief';
const restore = setTaskDisplayDepsForTests({ readStdin: () => stdin });
test.after(() => { restore(); rmSync(base, { recursive: true, force: true }); });

const navFile = () => join(cell, 'index.md');
const nav = () => readFileSync(navFile(), 'utf8');
const atHead = () => git(['cat-file', 'blob', `HEAD:.agents/${ADDR}/index.md`]).stdout;
const count = () => Number(git(['rev-list', '--count', 'HEAD']).stdout.trim());
const headFiles = () => git(['show', '--name-only', '--format=', 'HEAD']).stdout.split('\n').filter(Boolean).sort();
const inCell = (...names) => names.map((name) => `.agents/${ADDR}/${name}`);
const integrity = () => checkPortableMemoryIntegrity(agents).findings.filter((item) => item.severity === 'error');
const linked = (rel) => `](${rel})`;

function setArgs(command, parsed) {
  process.argv = [process.execPath, 'agent-tree.js', ...command, '--agents-root', agents, '--cwd', proj];
  for (const key of Object.keys(state.args)) delete state.args[key];
  Object.assign(state.args, parsed);
}

function openTask(slug, body = 'brief') {
  setArgs(['task', 'open', ADDR, '--slug', slug], { _: ['open', ADDR], slug });
  stdin = body;
  const { out, err } = captureIo(() => cmdTask());
  return { rel: out.match(/tasks\/\S+\.md/)[0], err: err.join('\n') };
}

// `send` / `delegate task` with the real brief writers; `onCall` stands for the backend call.
function send(flags, { command = 'send', onCall = () => {}, message = 'do it' } = {}) {
  const positional = command === 'delegate' ? ['task', ADDR] : [ADDR];
  const parsedArgs = { _: positional, ...flags };
  setArgs([command, ...positional], parsedArgs);
  let prompt = null;
  let result;
  const { err } = captureIo(() => {
    result = dispatchCommand(command, command === 'delegate' ? 'task' : undefined, parsedArgs, {
      caller: null,
      deps: {
        readStdin: () => message,
        preflightSend: () => {},
        setDispatchedBrief: () => {},
        appendDialog: () => {},
        printSendResult: () => {},
        cmdSend: (address, payload) => {
          prompt = typeof payload === 'function' ? payload() : payload;
          onCall();
          return { result: 'ok', sessionId: 's', costUsd: 0, costAvailable: true };
        },
      },
    });
  });
  const rel = prompt?.match(/tasks\/[\w.-]+\.md/)?.[0];
  return { rel, result, err: err.join('\n') };
}

const noLocks = () => {
  assert.ok(!existsSync(join(agents, '_meta', 'locks', '_knowledge-publication.mutex')));
  assert.ok(!existsSync(join(agents, '_meta', ADDR, 'locks', '_cell.mutex')));
};

test('task open: index.md and the brief join one commit under current; off changes only files', () => {
  const current = openTask('first');
  assert.ok(nav().includes(linked(current.rel)), nav());
  assert.deepEqual(integrity(), []);
  assert.ok(headFiles().includes(`.agents/${ADDR}/index.md`) && headFiles().includes(`.agents/${ADDR}/${current.rel}`));
  assert.equal(atHead(), nav());

  setMode('off');
  const before = count();
  const off = openTask('second');
  assert.ok(nav().includes(linked(off.rel)));
  assert.deepEqual(integrity(), []);
  assert.equal(count(), before);
  setMode('current');
});

test('send --task, --task-resume and delegate task update before the call, without a lock over it', () => {
  for (const [command, slug] of [['send', 'sent'], ['delegate', 'delegated']]) {
    let atCall;
    const { rel, result } = send({ task: slug }, { command, onCall: () => {
      noLocks();
      atCall = { errors: integrity(), nav: nav() };
      engineGit.turnCommitCell(ADDR, `turn ${slug}`);
    } });
    assert.equal(result.result, 'ok');
    assert.deepEqual(atCall.errors, [], command);
    assert.ok(atCall.nav.includes(linked(rel)), atCall.nav);
    assert.ok(headFiles().includes(`.agents/${ADDR}/index.md`) && headFiles().includes(`.agents/${ADDR}/${rel}`), command);
  }
  let atCall;
  send({ 'task-resume': 'sent' }, { onCall: () => { noLocks(); atCall = integrity(); } });
  assert.deepEqual(atCall, []);
});

test('--detach: the starter updates the index before it lets the child go', () => {
  const real = { spawn: detachDeps.spawn };
  let runId;
  detachDeps.spawn = (exe, argv) => {
    runId = argv[argv.length - 1];
    runs.updateRunDescriptor(runId, (d) => ({ ...d, state: 'admitted' }));
    return { pid: 4321, unref() {} };
  };
  try { send({ task: 'detached', detach: true }); } finally { detachDeps.spawn = real.spawn; }
  const descriptor = runs.readRunDescriptor(runId);
  assert.equal(descriptor.state, 'go');
  assert.ok(nav().includes(linked(`tasks/${descriptor.brief}`)), nav());
  assert.deepEqual(integrity(), []);
  noLocks();
});

test('a failed update is reported and fails neither the brief nor the paid call', () => {
  const good = nav();
  writeFileSync(navFile(), `${good}${START}\n`);
  const opened = openTask('broken-open');
  assert.match(opened.err, /task open: opener \| tasks\/\S+ \| index\.md or the local index NOT updated \(ambiguous_navigation_markup\)/);
  assert.ok(existsSync(join(cell, opened.rel)));

  for (const flags of [{ task: 'broken-send' }, { 'task-resume': 'broken-send' }]) {
    let called = false;
    const { result, err } = send(flags, { onCall: () => { called = true; } });
    assert.ok(called);
    assert.equal(result.result, 'ok');
    assert.match(err, /task (brief|follow-up): opener \| .*NOT updated \(ambiguous_navigation_markup\)/);
  }
  writeFileSync(navFile(), good);

  const saved = publication.withMutexAt;
  publication.withMutexAt = () => { throw new state.MutexTimeoutError('publication'); };
  try { assert.match(openTask('locked').err, /NOT updated \(publication_locked\)/); }
  finally { publication.withMutexAt = saved; }
  openTask('recovered');
  assert.deepEqual(integrity(), []);
});

test('cell_commits=task: the close adds only the brief\'s link to the committed index.md', () => {
  setMode('off');
  const committed = `Author text.\r\n\r\n${START}\r\n- [zzz](zzz.md) (legacy)\r\n${END}\r\n`;
  writeFileSync(navFile(), committed);
  git(['add', '-A', '--', '.agents']);
  git(['commit', '-q', '-m', 'owner keeps the index']);
  setMode('task');

  const before = count();
  const { rel } = openTask('task-mode');
  assert.equal(count(), before, 'task open commits nothing');
  assert.ok(nav().includes(linked(rel)));
  writeFileSync(navFile(), `${nav()}Uncommitted author note.\r\n`);

  const revision = writeCheckpoint(agents, ADDR);
  const name = rel.slice('tasks/'.length);
  setArgs(['task', 'done', ADDR, name, ...closeArgs(revision)], {});
  stdin = 'report';
  captureIo(() => cmdTask({ parsedArgs: { _: ['done', ADDR, name] } }));
  const done = `tasks/done/${name}`;
  assert.deepEqual(headFiles(), inCell('checkpoint.md', 'index.md', done));
  const lf = (text) => text.replace(/\r\n/g, '\n'); // the owner's core.autocrlf decides what HEAD holds
  assert.equal(lf(atHead()), lf(committed).replace('- [zzz]', `- [${done}](${done}) (legacy)\n- [zzz]`));
  assert.ok(nav().includes('Uncommitted author note') && nav().includes(linked(done)));
  assert.deepEqual(integrity(), []);
});

test('linkNavigation adds one link, creates the region and refuses what it cannot read', () => {
  const to = 'tasks/done/a.md';
  const line = `- [${to}](${to}) (legacy)\n`;
  assert.equal(linkNavigation('text', to, 'brief'), `text\n${START}\n${line}${END}\n`);
  assert.equal(linkNavigation(`${START}\n${END}\n`, to, 'brief'), `${START}\n${line}${END}\n`);
  assert.equal(linkNavigation(`${START}\n${line}${END}\n`, to, 'brief'), null);
  assert.equal(linkNavigation(`${START}\n`, to, 'brief'), null);
});
