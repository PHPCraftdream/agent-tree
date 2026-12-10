import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-state-'));
process.argv = ['node', 'state-more', 'status', '--agents-root', root, '--session', 'Main'];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');

function code(fn, expected = 1) {
  assert.throws(fn, (e) => e && e.code === expected);
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test('backend registry can be imported independently of CLI arguments', () => {
  const url = new URL('../../../../skills/agent-new/assets/lib/foundation/state/registry.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('state paths and names cover valid and invalid boundaries', () => {
  assert.equal(state.requireFlagValue('session', 'usage'), 'Main');
  assert.equal(state.requireFlagValue('missing', 'usage'), undefined);
  assert.equal(state.resolveSessionFlag(), 'Main');
  assert.equal(state.shortName('a/b'), 'b');
  assert.equal(state.shortName('a'), 'a');
  assert.equal(state.toGlobPath('a\\b'), 'a/b');
  assert.equal(state.caseInsensitiveNameClash(['Main', 'worker'], 'main'), 'Main');
  assert.equal(state.caseInsensitiveNameClash(['Main'], 'other'), null);
  assert.equal(state.unsafeSegmentReason('ok'), null);
  for (const value of ['__proto__', 'parent', 'x(y', 'NUL', 'x.', 'x ', 'x:y']) {
    assert.notEqual(state.unsafeSegmentReason(value), null);
  }
  code(() => state.assertValidName('x/y'));
  assert.doesNotThrow(() => state.assertValidName('valid'));
  code(() => state.assertValidAddress('a//b'));
  code(() => state.assertValidAddress('config.json'));
  assert.equal(state.isSafeShortName('safe'), true);
  assert.equal(state.isSafeShortName('../bad'), false);
  assert.equal(state.cellDir('a/b'), join(root, 'a', 'b'));
  assert.equal(state.charterPath('a'), join(root, 'a', 'charter.md'));
  assert.equal(state.notesDir('a'), join(root, 'a', 'notes'));
  assert.equal(state.tasksDoneDir('a'), join(root, 'a', 'tasks', 'done'));
  assert.equal(state.passportPath('a'), join(root, '_meta', 'a', 'passport.json'));
  assert.equal(state.dialogPath('a'), join(root, '_meta', 'a', 'dialog.md'));
  assert.equal(state.lockPath('a', 'Main'), join(root, '_meta', 'a', 'locks', 'Main.json'));
});

test('state persistence and malformed flags are atomic', () => {
  const target = join(root, 'nested', 'value.json');
  mkdirSync(join(root, 'nested'), { recursive: true });
  state.writeJsonAtomic(target, '{"ok":true}');
  assert.equal(readFileSync(target, 'utf8'), '{"ok":true}');
  assert.equal(existsSync(`${target}.tmp-${process.pid}`), false);
  state.clearBackendMalformed();
  state.setBackendMalformed('raw');
  assert.equal(state.backendReturnedMalformed, true);
  assert.equal(state.backendMalformedRaw, 'raw');
  state.restoreBackendMalformedFlag(true);
  assert.equal(state.backendMalformedRaw, null);
  state.clearBackendMalformed();
});

test('typed state errors retain codes and causes', () => {
  const mutex = new state.MutexTimeoutError('unit');
  assert.equal(mutex.code, 7);
  const cause = new Error('bookkeeping');
  const post = new state.PostCallBookkeepingError(cause);
  assert.equal(post.postCall, true);
  assert.equal(post.cause, cause);
  const orphan = new state.OrphanSuspectWakeError('orphan', { orphanPossible: true });
  assert.equal(orphan.code, 4);
  assert.deepEqual(orphan.out, { orphanPossible: true });
});

test('backend registry helpers apply optional backend contracts', () => {
  assert.equal(state.resolveBackendModule('claude').name, 'claude');
  assert.equal(state.backendTimeoutMs('claude', {}), 20 * 60 * 1000);
  assert.doesNotThrow(() => state.validateBackendOpts('claude', {}));
  const fake = state.backendRegistry.fake = {
    timeoutMs: () => 0,
    validateOpts: () => { throw new Error('bad option'); },
  };
  try {
    assert.equal(state.backendTimeoutMs('fake', {}), null);
    code(() => state.validateBackendOpts('fake', {}));
    fake.timeoutMs = () => { throw new Error('invalid'); };
    assert.equal(state.backendTimeoutMs('fake', {}), null);
  } finally {
    delete state.backendRegistry.fake;
  }
  code(() => state.resolveBackendModule('does-not-exist'));
});

test('backend discovery validates every optional module and skips cold commands', async () => {
  const registry = await import('../../../../skills/agent-new/assets/lib/foundation/state/registry.js');
  const loaded = await registry.registryDeps.importModule(registry.registryDeps.pathToFileURL(join(process.cwd(), 'skills/agent-new/assets/backends/claude.js')).href);
  assert.equal(loaded.name, 'claude');
  let loads = 0;
  const modules = {
    'good.js': { name: 'good', permissionModel: 'sandbox', call() {} },
    'no-call.js': { name: 'no-call', permissionModel: 'sandbox' },
    'no-name.js': { permissionModel: 'sandbox', call() {} },
    'mismatch.js': { name: 'other', permissionModel: 'sandbox', call() {} },
    'no-permission.js': { name: 'no-permission', call() {} },
    'bad-permission.js': { name: 'bad-permission', permissionModel: 'unknown', call() {} },
    'throws.js': null,
  };
  const deps = {
    existsSync: () => true,
    readdirSync: () => Object.keys(modules),
    pathToFileURL: (file) => ({ href: file }),
    importModule: async (url) => { loads++; if (url.endsWith('throws.js')) throw new Error('broken'); return modules[url.split(/[\\/]/).pop()]; },
  };
  await registry.discoverBackends('status', '', deps);
  assert.equal(loads, 0);
  await registry.discoverBackends('send', '', deps);
  assert.equal(loads, 7);
  assert.equal(registry.resolveBackendModule('good').name, 'good');
  for (const name of ['no-call', 'no-name', 'mismatch', 'no-permission', 'bad-permission', 'throws']) {
    assert.throws(() => registry.resolveBackendModule(name), (e) => e.code === 1 && e.message.includes('backends/'));
  }
});

// Run descriptors (_meta/runs/<run-id>.json) and the pid liveness they are judged by.
const runs = await import('../../../../skills/agent-new/assets/lib/foundation/state/runs.js');

test('run descriptors: write, read, update and remove; a malformed or foreign file reads as null', () => {
  const id = '123-456';
  runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
  assert.equal(runs.readRunDescriptor(id).state, 'starting');
  runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'done' }));
  assert.equal(runs.readRunDescriptor(id).state, 'done');
  writeFileSync(runs.runDescriptorPath('123-457'), JSON.stringify({ run_id: 'other' }));
  assert.equal(runs.readRunDescriptor('123-457'), null, 'a file naming another run is not this run');
  writeFileSync(runs.runDescriptorPath('123-458'), '{not json');
  assert.equal(runs.readRunDescriptor('123-458'), null, 'unparsable JSON reads as null');
  assert.equal(runs.readRunDescriptor('123-459'), null, 'a missing file reads as null');
  assert.equal(runs.readRunDescriptor('not-an-id'), null, 'an invalid id is never read');
  runs.removeRunDescriptor(id);
  assert.equal(existsSync(runs.runDescriptorPath(id)), false);
  runs.removeRunDescriptor(id);
});

test('processAlive: this process is alive; a non-positive, non-integer or gone pid is not; EPERM means alive', () => {
  assert.equal(runs.processAlive(process.pid), true);
  for (const bad of [0, -1, 1.5, 'x']) assert.equal(runs.processAlive(bad), false, String(bad));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(runs.processAlive(dead), false, 'a child that has exited');
  const realKill = runs.runsDeps.kill;
  try {
    runs.runsDeps.kill = () => { throw Object.assign(new Error('not ours'), { code: 'EPERM' }); };
    assert.equal(runs.processAlive(4242), true, 'EPERM: the process exists');
    runs.runsDeps.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
    assert.equal(runs.processAlive(4242), false, 'ESRCH: no such process');
  } finally {
    runs.runsDeps.kill = realKill;
  }
});

test('effectiveRunState: a terminal record wins; a live pid is running; a gone pid with no record is lost', () => {
  for (const state of ['done', 'failed', 'refused']) assert.equal(runs.effectiveRunState({ state, pid: 1 }), state);
  assert.equal(runs.effectiveRunState({ state: 'starting', pid: process.pid }), 'running');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(runs.effectiveRunState({ state: 'starting', pid: dead }), 'lost');
});

// `runs wait|result` (lifecycle/wake/runs-wait.js): exit codes and the wait loop, with an injected clock.
const runsWait = await import('../../../../skills/agent-new/assets/lib/lifecycle/wake/runs-wait.js');

const RUN = '111-222';
function writeRun(state, extra = {}) {
  runs.writeRunDescriptor(RUN, {
    schema: 1, run_id: RUN, address: 'a', session: 'main', caller: null, state,
    pid: process.pid, exit: null, result: null, document: null, warnings: [], error: null, ...extra,
  });
}
const exitOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('runs wait/result: an unknown id is exit 3; an invalid id or a bad --timeout is a usage error', () => {
  assert.equal(exitOf(() => runsWait.cmdRunsResult({ runId: '999-999' })).code, 3);
  assert.equal(exitOf(() => runsWait.cmdRunsResult({ runId: 'x' })).code, 1);
  assert.equal(exitOf(() => runsWait.cmdRunsWait({ runId: 'x' })).code, 1);
  assert.equal(runsWait.timeoutFromFlag(undefined), runsWait.RUN_WAIT_DEFAULT_S);
  assert.equal(runsWait.timeoutFromFlag('30'), 30);
  for (const bad of ['0', '601', 'soon', true]) assert.equal(exitOf(() => runsWait.timeoutFromFlag(bad)).code, 1, String(bad));
});

test('runs result: a finished run prints its result and warnings; a failed run exits with its code', () => {
  writeRun('done', { result: 'the answer', warnings: ['[agent-tree] a warning'] });
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (line) => out.push(String(line)); console.error = (line) => err.push(String(line));
  try { runsWait.cmdRunsResult({ runId: RUN }); } finally { console.log = log; console.error = error; }
  assert.deepEqual(out, ['the answer']);
  assert.deepEqual(err, ['[agent-tree] a warning']);

  writeRun('failed', { exit: 7, error: 'busy session' });
  const failed = exitOf(() => runsWait.cmdRunsResult({ runId: RUN }));
  assert.equal(failed.code, 7);
  assert.equal(failed.message, 'busy session');
});

test('runs result: a run still running exits 10 and nothing is stopped; a lost run exits 4', () => {
  writeRun('starting');
  assert.equal(exitOf(() => runsWait.cmdRunsResult({ runId: RUN })).code, 10);
  writeRun('starting', { pid: deadPid() });
  const lost = exitOf(() => runsWait.cmdRunsResult({ runId: RUN }));
  assert.equal(lost.code, 4);
  assert.match(lost.message, /Lost: run 111-222/);
});

test('runs result: an agent that is not the starter is refused out of reach', () => {
  writeRun('done', { result: 'x', caller: 'other' });
  const e = exitOf(() => runsWait.cmdRunsResult({ runId: RUN, caller: { agent: 'mine' } }));
  assert.equal(e.code, 1);
});

test('runs wait: polls with the injected clock until the run ends, then prints it', () => {
  writeRun('starting');
  let t = 0;
  let polls = 0;
  const out = [];
  const log = console.log;
  console.log = (line) => out.push(String(line));
  try {
    runsWait.cmdRunsWait({
      runId: RUN, timeoutS: 10, now: () => t, sleep: (ms) => { t += ms; polls++; if (polls === 2) writeRun('done', { result: 'late answer' }); },
    });
  } finally { console.log = log; }
  assert.equal(polls, 2);
  assert.deepEqual(out, ['late answer']);
});

test('runs wait: a run still running at the deadline exits 10 and is not stopped', () => {
  writeRun('starting');
  let t = 0;
  const e = exitOf(() => runsWait.cmdRunsWait({ runId: RUN, timeoutS: 2, now: () => t, sleep: (ms) => { t += ms; } }));
  assert.equal(e.code, 10);
  assert.match(e.message, /Still running: run 111-222 .* has been running for 2s/);
  assert.equal(runs.readRunDescriptor(RUN).state, 'starting', 'the descriptor is untouched');
});

test('runs wait: a lost run exits 4 at once, without waiting', () => {
  writeRun('starting', { pid: deadPid() });
  let slept = 0;
  const e = exitOf(() => runsWait.cmdRunsWait({ runId: RUN, timeoutS: 5, now: () => 0, sleep: () => { slept++; } }));
  assert.equal(e.code, 4);
  assert.equal(slept, 0);
});

test('runs result --json: a finished run prints its stored call document', () => {
  writeRun('done', { document: { schema: 1, answer: 'json answer' } });
  const out = [];
  const log = console.log;
  console.log = (line) => out.push(String(line));
  try { runsWait.cmdRunsResult({ runId: RUN, json: true }); } finally { console.log = log; }
  assert.deepEqual(JSON.parse(out.join('\n')), { schema: 1, answer: 'json answer' });
});
