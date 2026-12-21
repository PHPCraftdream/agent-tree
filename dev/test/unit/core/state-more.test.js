import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, readdirSync, symlinkSync, linkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { makeAgent, runCli, withTempProject } from '../../helpers/interface/cli.js';
const root = mkdtempSync(join(tmpdir(), 'agent-tree-state-'));
process.argv = ['node', 'state-more', 'status', '--agents-root', root, '--session', 'Main'];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const configure = await import('../../../../skills/agent-new/assets/lib/work/profile-configure.js');
const { cmdProfileRestore } = await import('../../../../skills/agent-new/assets/lib/work/profile-restore.js');
const { readLocalSection } = await import('../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js');
function code(fn, expected = 1) {
  assert.throws(fn, (e) => e && e.code === expected);
}
test.after(() => rmSync(root, { recursive: true, force: true }));
test('profile restore refuses retired portable identity matching an active local passport before writes', () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const cell = join(root, 'retired-profile');
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), JSON.stringify({ schema_version: 1, id, role: 'worker', state: 'retired' }));
  const passportPath = join(root, '_meta', 'retired-profile', 'passport.json');
  mkdirSync(join(root, '_meta', 'retired-profile'), { recursive: true }); writeFileSync(join(root, '_meta', 'config.json'), '{"format_version":6}\n');
  const passport = { address: 'retired-profile', role: 'worker', node_id: id, state: 'active', marker: 'preserve' };
  writeFileSync(passportPath, JSON.stringify(passport));
  const before = readFileSync(passportPath);
  assert.throws(() => cmdProfileRestore({ _: ['restore'], 'agents-root': root, apply: true, 'confirm-root': root }, () => {}), /Conflicting local passport/);
  assert.deepEqual(readFileSync(passportPath), before);
  assert.deepEqual(JSON.parse(readFileSync(passportPath, 'utf8')), passport);
});
test('profile configure activates restored profiles locally and refuses retired, invalid, and malformed requests', () => {
  const address = 'configure-active';
  const passport = {
    address, role: 'worker', state: 'live', restored_from_profile: true, restored_portable_state: 'active',
    sessions: {}, limits: { existing: true }, local_activation: { prior: true }, marker: 'preserve',
  };
  meta.writeMeta(address, passport);
  const oldArgs = { ...state.args };
  const setArgs = (next) => { for (const key of Object.keys(state.args)) delete state.args[key]; Object.assign(state.args, next); };
  const oldLog = console.log;
  const lines = [];
  try {
    setArgs({ _: ['configure', 'configure-active'], backend: 'claude', model: 'claude-sonnet-4-5', 'depth-max': '2', 'fanout-max': '3', budget: '5' });
    console.log = (line) => lines.push(line);
    configure.cmdProfileConfigure();
    const stored = meta.readMeta(address);
    assert.deepEqual(stored.local_activation, { backend: 'claude', model: 'claude-sonnet-4-5', depth_max: 2, fanout_max: 3, budget_usd: 5 });
    assert.equal(stored.model, 'claude-sonnet-4-5');
    assert.equal(stored.effort, 'low');
    assert.deepEqual(stored.limits, { existing: true, depth_max: 2, fanout_max: 3, budget_usd: 5 });
    assert.deepEqual({ ...stored.sessions }, {});
    assert.equal(stored.marker, 'preserve');
    assert.match(lines[0], /Configured restored profile configure-active locally/);
    meta.writeMeta('configure-retired', { ...passport, address: 'configure-retired', state: 'retired', restored_portable_state: 'retired' });
    setArgs({ _: ['configure', 'configure-retired'], backend: 'claude', model: 'claude-sonnet-4-5', 'depth-max': '2', 'fanout-max': '3', budget: '5' });
    assert.throws(() => configure.cmdProfileConfigure(), (error) => error.code === 6 && /retired/.test(error.message));
    assert.deepEqual(meta.readMeta('configure-retired').local_activation, passport.local_activation);
    setArgs({ _: ['configure', 'configure-active/../bad'], backend: 'claude', model: 'claude-sonnet-4-5', 'depth-max': '2', 'fanout-max': '3', budget: '5' });
    assert.throws(() => configure.cmdProfileConfigure(), /address|invalid/i);
    setArgs({ _: ['configure', 'configure-active', 'extra'], backend: 'claude', model: 'claude-sonnet-4-5', 'depth-max': '2', 'fanout-max': '3', budget: '5' });
    assert.throws(() => configure.cmdProfileConfigure(), /Usage: profile configure/);
  } finally {
    setArgs(oldArgs);
    console.log = oldLog;
  }
});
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

// Restore integration matrix relocated from the subtree interface suite.
function asCaller(value, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  if (value === undefined) delete process.env.AGENT_TREE_CALLER; else process.env.AGENT_TREE_CALLER = value;
  try { return fn(); } finally { if (previous === undefined) delete process.env.AGENT_TREE_CALLER; else process.env.AGENT_TREE_CALLER = previous; }
}
function restoreProfile(agents, address, profile = {}) {
  const cell = join(agents, ...address.split('/')); mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), JSON.stringify({ schema_version: 1, id: profile.id ?? '12345678-1234-4234-8234-123456789abc', role: profile.role ?? 'worker', state: profile.state ?? 'active', ...profile.extra })); return cell;
}
function restorePassport(agents, address, meta) {
  const file = join(agents, '_meta', ...address.split('/'), 'passport.json'); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(meta)); writeFileSync(join(agents, '_meta', 'config.json'), '{"format_version":6}\n'); return file;
}
function restore(agents, extra = {}, publishLink) {
  let output; cmdProfileRestore({ _: ['restore'], 'agents-root': agents, ...extra }, (value) => { output = value; }, publishLink ? { publishLink } : undefined); return output;
}
function snapshot(dir) {
  const files = {}; const walk = (current) => { for (const entry of readdirSync(current, { withFileTypes: true })) { const path = join(current, entry.name); if (entry.isDirectory()) walk(path); else files[relative(dir, path)] = readFileSync(path, 'utf8'); } }; walk(dir); return files;
}
test('restore publishes valid parent and child profiles, skipping nested memory paths', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'lead', { id: '12345678-1234-4234-8234-123456789abc' });
  restoreProfile(root, 'lead/child', { id: '22345678-1234-4234-8234-123456789abc' });
  for (const name of ['notes', 'tasks', 'prompts']) {
    mkdirSync(join(root, 'lead', name), { recursive: true });
    writeFileSync(join(root, 'lead', name, 'node.json'), '{invalid unrelated memory file');
  }
  restoreProfile(root, 'notes', { id: '32345678-1234-4234-8234-123456789abc' });
  restoreProfile(root, 'tasks', { id: '42345678-1234-4234-8234-123456789abc' });
  restoreProfile(root, 'prompts', { id: '52345678-1234-4234-8234-123456789abc' });
  restore(root, { apply: true, 'confirm-root': root });
  for (const address of ['lead', 'lead/child', 'notes', 'tasks', 'prompts']) {
    const data = JSON.parse(readFileSync(join(root, '_meta', ...address.split('/'), 'passport.json'), 'utf8'));
    assert.equal(data.state, 'live');
    assert.deepEqual({ ...data.sessions }, {});
  }
  assert.equal(existsSync(join(root, '_meta', 'lead', 'notes', 'passport.json')), false);
}));
test('restore rejects missing parent and private profile fields before writes', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'lead/child');
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Missing valid local parent passport/);
  assert.equal(existsSync(join(root, '_meta', 'lead', 'child', 'passport.json')), false);
  restorePassport(root, 'lead', { address: 'lead', role: 'worker' });
  for (const extra of [
    { sessions: { main: { id: 'private' } } },
    { executor: { command: 'private' } },
    { limits: { budget_usd: 10 } },
    { private_data: true },
  ]) {
    writeFileSync(join(root, 'lead', 'child', 'node.json'), JSON.stringify({ schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: 'worker', state: 'active', ...extra }));
    assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Unknown node.json schema/);
    assert.equal(existsSync(join(root, '_meta', 'lead', 'child', 'passport.json')), false);
  }
}));
test('restore preserves same-path conflicts and rejects duplicate local identities before writes', () => withTempProject((project) => {
  const root = join(project, '.agents');
  const child = restoreProfile(root, 'node');
  const conflict = restorePassport(root, 'node', { address: 'node', role: 'worker', node_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const bytes = readFileSync(conflict);
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Conflicting local passport/);
  assert.deepEqual(readFileSync(conflict), bytes);
  writeFileSync(conflict, JSON.stringify({ address: 'node', role: 'worker', node_id: '12345678-1234-4234-8234-123456789abc' }));
  restorePassport(root, 'other', { address: 'other', role: 'legacy', node_id: '12345678-1234-4234-8234-123456789ABC' });
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Duplicate local passport identity/);
  assert.equal(existsSync(join(root, '_meta', 'other', 'passport.json')), true);
  void child;
}));
test('restore check validates read-only and case-folds portable duplicate IDs before writes', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'one', { id: '12345678-1234-4234-8234-123456789abc' });
  const before = snapshot(root);
  const report = restore(root, { check: true });
  assert.deepEqual(JSON.parse(report).nodes.map((node) => node.status), ['would-restore-active']);
  assert.deepEqual(snapshot(root), before);
  restoreProfile(root, 'two', { id: '12345678-1234-4234-8234-123456789ABC' });
  const duplicated = snapshot(root);
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Duplicate profile ID/);
  assert.deepEqual(snapshot(root), duplicated);
}));
test('restore refuses static candidate symlinks without following them', () => withTempProject((project) => {
  const root = join(project, '.agents');
  const elsewhere = join(project, 'outside');
  restoreProfile(root, 'node');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'node.json'), '{not followed');
  symlinkSync(elsewhere, join(root, 'linked'), 'junction');
  const original = readFileSync(join(elsewhere, 'node.json'));
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /linked candidate path/);
  assert.equal(readFileSync(join(elsewhere, 'node.json')).equals(original), true);
  assert.equal(existsSync(join(root, '_meta', 'node', 'passport.json')), false);
}));
test('restore preserves local format 6 and refuses malformed or non-format-6 config', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'node');
  const config = join(root, '_meta', 'config.json');
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(config, JSON.stringify({ format_version: 6, marker: 'unchanged' }));
  const before = readFileSync(config);
  restore(root, { apply: true, 'confirm-root': root });
  assert.deepEqual(readFileSync(config), before);
  writeFileSync(config, 'not-json');
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Invalid local tree configuration/);
  writeFileSync(config, '[]');
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Invalid local tree configuration/);
  writeFileSync(config, JSON.stringify({ format_version: 5 }));
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /migrate/);
  assert.equal(existsSync(join(root, '_meta', 'node', 'passport.json')), true);
}));
test('restore apply dispatch is owner-only', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'node');
  makeAgent(project, 'caller', { role: 'reviewer' });
  const out = asCaller('caller', () => runCli(project, `profile restore --apply --agents-root ${root} --confirm-root ${root}`));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /owner-only/);
  assert.equal(existsSync(join(root, '_meta', 'node', 'passport.json')), false);
}));
test('restore retry after interrupted publication never overwrites prior passports', () => withTempProject((project) => {
  const root = join(project, '.agents'); mkdirSync(join(root, '_meta'), { recursive: true }); writeFileSync(join(root, '_meta', 'config.json'), '{"format_version":6,"prompt_retention":"local"}\n');
  restoreProfile(root, 'first', { id: '12345678-1234-4234-8234-123456789abc' });
  restoreProfile(root, 'second', { id: '22345678-1234-4234-8234-123456789abc' });
  let publications = 0;
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }, (temp, dest) => {
    if (++publications === 2) throw new Error('interrupted');
    linkSync(temp, dest);
  }), /interrupted/);
  const prior = readFileSync(join(root, '_meta', 'first', 'passport.json'));
  restore(root, { apply: true, 'confirm-root': root });
  assert.deepEqual(readFileSync(join(root, '_meta', 'first', 'passport.json')), prior);
  assert.equal(existsSync(join(root, '_meta', 'second', 'passport.json')), true);
}));
test('restore rejects malformed, invalid, reserved, and service-storage profiles before writes', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'node');
  const profilePath = join(root, 'node', 'node.json');
  const original = readFileSync(profilePath);
  writeFileSync(profilePath, '{broken');
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Invalid node.json/);
  writeFileSync(profilePath, original);
  for (const address of ['config.json', '_META']) {
    restoreProfile(root, address);
    assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /Invalid\/reserved profile path|is reserved/);
    rmSync(join(root, ...address.split('/')), { recursive: true, force: true });
  }
  rmSync(profilePath);
  mkdirSync(join(root, 'node', 'node.json'), { recursive: true });
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /non-file node.json/);
  rmSync(join(root, 'node', 'node.json'), { recursive: true, force: true });
  restoreProfile(root, '_meta/stray');
  const before = snapshot(root);
  assert.throws(() => restore(root, { apply: true, 'confirm-root': root }), /service storage/);
  assert.deepEqual(snapshot(root), before);
}));
test('restore with no profiles leaves a legacy clone untouched', () => withTempProject((project) => {
  const root = join(project, '.agents');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'legacy.txt'), 'legacy');
  const before = snapshot(root);
  restore(root, { apply: true, 'confirm-root': root });
  assert.deepEqual(snapshot(root), before);
}));
test('restored active profiles appear in subtree without sessions', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'active-node', { state: 'active' });
  restore(root, { apply: true, 'confirm-root': root });
  const doc = JSON.parse(asCaller(undefined, () => runCli(project, 'subtree active-node --json')).stdout);
  assert.equal(doc.nodes[0].state, 'active');
  assert.equal(doc.nodes[0].sessions, 0);
  assert.equal(doc.nodes[0].calls, 0);
}));
test('profile configure is local-only and cannot configure retired portable state', () => withTempProject((project) => {
  const root = join(project, '.agents');
  restoreProfile(root, 'active-node', { state: 'active' });
  restoreProfile(root, 'retired-node', { id: '22345678-1234-4234-8234-123456789abc', state: 'retired' });
  restore(root, { apply: true, 'confirm-root': root });
  const configured = asCaller(undefined, () => runCli(project, 'profile configure active-node --backend claude --model claude-sonnet-4-5 --depth-max 2 --fanout-max 3 --budget 5')); assert.equal(configured.status, 0, configured.stderr);
  const effective = readLocalSection('active-node', { root });
  assert.equal(effective.local_activation.backend, 'claude'); assert.equal(effective.model, 'claude-sonnet-4-5');
  const passport = JSON.parse(readFileSync(join(root, '_meta', 'active-node', 'passport.json'), 'utf8'));
  assert.equal(passport.local_activation, undefined, 'local activation moved to the private local layer'); assert.equal(passport.model, undefined); assert.deepEqual(passport.sessions, {});
  const localText = readFileSync(join(root, '_meta', 'local.ktav'), 'utf8'); assert.match(localText, /active-node/); assert.match(localText, /claude-sonnet-4-5/);
  const refused = asCaller(undefined, () => runCli(project, 'profile configure retired-node --backend claude --model claude-sonnet-4-5 --depth-max 2 --fanout-max 3 --budget 5'));
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /retired/); assert.equal(JSON.parse(readFileSync(join(root, '_meta', 'retired-node', 'passport.json'), 'utf8')).state, 'retired');
}));
