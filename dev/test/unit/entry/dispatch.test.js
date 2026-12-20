import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { EngineDie, MutexTimeoutError } from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { TaskBriefCollision, TaskMutexBusy } from '../../../../skills/agent-new/assets/lib/work/tasks.js';
import {
  defaultDispatchDeps, dispatch, dispatchAskReplies, dispatchCommand, handleCliError, validateCommandFlags,
} from '../../../../skills/agent-new/assets/commands/dispatch.js';

const agent = { children: ['child'], contacts: [{ name: 'contact' }] };

test('default stdin adapter reads and trims the complete input', () => {
  const url = new URL('../../../../skills/agent-new/assets/commands/dispatch.js', import.meta.url).href;
  const source = `const { defaultDispatchDeps } = await import(${JSON.stringify(url)}); process.stdout.write(defaultDispatchDeps.readStdin());`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    input: '  first\nsecond  \n', encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'first\nsecond');
});

function fakeDeps(overrides = {}) {
  const calls = [];
  const deps = {
    ...defaultDispatchDeps,
    readMeta: (address) => address === 'root' || address === 'root/child' ? agent : null,
    readStdin: () => 'message',
    resolveSessionFlag: () => 'main',
    assertValidName: () => {},
    requireFlagValue: (name) => overrides.flagValues?.[name],
    parseTaskVars: () => ({}),
    preflightSend: (...args) => calls.push(['preflight', ...args]),
    assertNoOpenSlugClash: (...args) => calls.push(['clash', ...args]),
    composeBrief: (...args) => `brief:${args[1]}`,
    writeTaskBrief: (...args) => { calls.push(['write', ...args]); return 'tasks/slug.md'; },
    appendTaskFollowup: (...args) => { calls.push(['append', ...args]); return { rel: 'tasks/slug.md', round: 2 }; },
    resolveTaskFile: (...args) => { calls.push(['resolve', ...args]); return 'slug.md'; },
    withTaskMutex: (_address, fn) => fn(),
    tasksDir: (address) => join(address === 'root' ? overrides.taskRoot || tmpdir() : tmpdir(), 'tasks'),
    tasksDoneDir: () => join(tmpdir(), 'done'),
    setDispatchedBrief: (brief) => calls.push(['brief', brief]),
    cmdSend: (address, payload) => {
      const received = typeof payload === 'function' ? payload() : payload;
      calls.push(['send', address, received]);
      return { result: 'done', sessionId: 's', costUsd: 0, costAvailable: true };
    },
    appendDialog: (...args) => calls.push(['dialog', ...args]),
    printSendResult: (...args) => calls.push(['print', ...args]),
    ...overrides,
  };
  return { deps, calls };
}

test('dispatch routes every command and nested display command', () => {
  const names = ['new', 'up', 'relay', 'tree', 'status', 'log', 'config', 'contacts', 'request-limit', 'limits', 'locks', 'retire', 'compact', 'session', 'task', 'runs', 'events', 'specialist'];
  for (const name of names) {
    let called = 0;
    // Explicit mapping keeps this assertion tied to the public command names.
    const key = { 'request-limit': 'cmdRequestLimit', limits: 'cmdLimits', locks: 'cmdLocks', compact: 'cmdCompact', session: 'cmdSession', task: 'cmdTask', events: 'cmdEvents', specialist: 'cmdSpecialist' }[name]
      || `cmd${name[0].toUpperCase()}${name.slice(1)}`;
    const routed = fakeDeps({ [key]: (...args) => { called++; if (name === 'events') assert.deepEqual(args, []); if (name === 'specialist') assert.deepEqual(args, [{ caller: null }]); } });
    const nested = name === 'config' ? 'get' : name === 'contacts' ? 'list' : name === 'limits' ? 'approve' : name === 'locks' ? 'list' : name === 'session' ? 'list' : name === 'task' ? 'list' : name === 'specialist' ? 'search' : undefined;
    dispatchCommand(name, nested, { _: name === 'task' ? ['list'] : name === 'specialist' ? ['search'] : [] }, { deps: routed.deps, caller: null });
    assert.equal(called, 1, name);
    assert.equal(routed.calls.filter(([kind]) => kind === 'send').length, 0);
  }
  for (const [subName, key] of [['acknowledge', 'cmdCostAcknowledge'], ['unresolved', 'cmdCostUnresolved']]) {
    let called = 0;
    const { deps } = fakeDeps({ [key]: () => { called++; } });
    dispatchCommand('cost', subName, { _: [] }, { deps });
    assert.equal(called, 1);
  }
});

test('flag validation accepts bare cost addresses and rejects malformed routes', () => {
  assert.deepEqual(validateCommandFlags('cost', undefined, { _: [] }), { scope: 'cost', ownFlags: ['json'] });
  assert.throws(() => validateCommandFlags('config', 'bogus', { _: [] }), (error) => error.code === 1 && /Unknown subcommand/.test(error.message));
  assert.throws(() => validateCommandFlags('tree', undefined, { _: [], typo: true }), (error) => error.code === 1 && /Unknown flag/.test(error.message));
  assert.throws(() => dispatchCommand('missing', undefined, { _: [] }), (error) => error.code === 1 && /Commands:/.test(error.message));
  const validate = () => {};
  for (const [command, flag] of [['send', 'apply'], ['tree', 'confirm-root']]) {
    assert.throws(() => dispatchCommand(command, undefined, { _: [], [flag]: true }, { validate }),
      (error) => error.code === 1 && error.message === `--${flag} is only valid for profile export or restore.`);
  }
  for (const [subName, args] of [
    ['configure', { _: ['configure'], apply: true }],
    ['update', { _: ['update', 'a'], apply: true }],
    ['configure', { _: ['configure'], 'confirm-root': resolve(tmpdir()) }],
    ['update', { _: ['update', 'a'], 'confirm-root': resolve(tmpdir()) }],
  ]) {
    assert.throws(() => dispatchCommand('profile', subName, args, { validate }), (error) => error.code === 1
      && /only valid for profile export or restore/.test(error.message));
  }
  const profileExport = fakeDeps({ cmdProfile: () => 'export' });
  assert.equal(dispatchCommand('profile', 'export', { _: ['export'], apply: true }, { validate, deps: profileExport.deps, caller: null }), 'export');
  const restoreRoot = mkdtempSync(join(tmpdir(), 'dispatch-profile-restore-'));
  try {
    const restored = dispatchCommand('profile', 'restore', {
      _: ['restore'], 'agents-root': restoreRoot, apply: true, 'confirm-root': resolve(restoreRoot),
    }, { validate, caller: null });
    assert.equal(restored.dry_run, true);
  } finally { rmSync(restoreRoot, { recursive: true, force: true }); }
});

test('send routes plain messages and all durable task modes', () => {
  const plain = fakeDeps();
  dispatchCommand('send', undefined, { _: ['root'] }, { deps: plain.deps });
  assert.deepEqual(plain.calls.find(([kind]) => kind === 'send'), ['send', 'root', 'message']);

  const created = fakeDeps({ flagValues: { task: 'new-slug' } });
  dispatchCommand('send', undefined, { _: ['root'], task: 'new-slug' }, { deps: created.deps, argv: ['node', 'agent-tree.js', 'send', 'root', '--task', 'new-slug'] });
  assert.equal(created.calls.some(([kind]) => kind === 'write'), true);

  const resumed = fakeDeps({ flagValues: { 'task-resume': 'slug', reason: 'because' } });
  dispatchCommand('send', undefined, { _: ['root'], 'task-resume': 'slug', reason: 'because' }, { deps: resumed.deps, argv: ['node', 'agent-tree.js'] });
  assert.equal(resumed.calls.some(([kind]) => kind === 'append'), true);

  const root = mkdtempSync(join(tmpdir(), 'dispatch-entry-'));
  mkdirSync(join(root, 'tasks'), { recursive: true });
  writeFileSync(join(root, 'tasks', 'slug.md'), 'durable brief');
  const fromFile = fakeDeps({ flagValues: { 'task-file': 'slug.md' }, readStdin: () => '', taskRoot: root, tasksDir: () => join(root, 'tasks') });
  dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'slug.md' }, { deps: fromFile.deps, argv: ['node', 'agent-tree.js'] });
  assert.match(fromFile.calls.find(([kind]) => kind === 'send')[2], /durable brief/);
  rmSync(root, { recursive: true, force: true });
});

test('send rejects invalid task combinations, empty messages, and write faults', () => {
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], task: 'a', 'task-resume': 'b' }, { deps: fakeDeps({ flagValues: { task: 'a', 'task-resume': 'b' } }).deps }), (error) => error.code === 1 && /mutually exclusive/.test(error.message));
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], task: 'a' }, { deps: fakeDeps({ flagValues: { task: 'a' }, readStdin: () => '' }).deps }), (error) => error.code === 1 && /stdin/.test(error.message));
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => 'extra' }).deps }), (error) => error.code === 1 && /do not also/.test(error.message));
  const collision = fakeDeps({ flagValues: { task: 'a' }, writeTaskBrief: () => { throw new TaskBriefCollision('collision'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], task: 'a' }, { deps: collision.deps }), (error) => error.code === 2);
  const busy = fakeDeps({ flagValues: { task: 'a' }, writeTaskBrief: () => { throw new TaskMutexBusy('busy'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], task: 'a' }, { deps: busy.deps }), (error) => error.code === 7);
  const bug = fakeDeps({ flagValues: { task: 'a' }, writeTaskBrief: () => { throw new Error('write bug'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], task: 'a' }, { deps: bug.deps }), /write bug/);
  const fileVars = fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => '', parseTaskVars: () => ({ x: 'y' }) });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: fileVars.deps }), (error) => error.code === 1 && /task-var/.test(error.message));
  const resumeVars = fakeDeps({ flagValues: { 'task-resume': 'a' }, parseTaskVars: () => ({ x: 'y' }) });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-resume': 'a' }, { deps: resumeVars.deps }), (error) => error.code === 1 && /task-var/.test(error.message));
  const appendCollision = fakeDeps({ flagValues: { 'task-resume': 'a' }, appendTaskFollowup: () => { throw new TaskBriefCollision('closed'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-resume': 'a' }, { deps: appendCollision.deps }), (error) => error.code === 2);
  const appendBusy = fakeDeps({ flagValues: { 'task-resume': 'a' }, appendTaskFollowup: () => { throw new TaskMutexBusy('busy'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-resume': 'a' }, { deps: appendBusy.deps }), (error) => error.code === 7);
  const appendBug = fakeDeps({ flagValues: { 'task-resume': 'a' }, appendTaskFollowup: () => { throw new Error('append bug'); } });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-resume': 'a' }, { deps: appendBug.deps }), /append bug/);
});

test('task-file dispatch fails safely when the brief vanishes or is closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-missing-'));
  mkdirSync(join(root, 'tasks'), { recursive: true });
  const missing = fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => '', tasksDir: () => join(root, 'tasks'), tasksDoneDir: () => join(root, 'done') });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: missing.deps }), (error) => error.code === 2 && /no longer exists/.test(error.message));
  mkdirSync(join(root, 'done'), { recursive: true });
  writeFileSync(join(root, 'done', 'slug.md'), 'closed');
  const closed = fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => '', tasksDir: () => join(root, 'tasks'), tasksDoneDir: () => join(root, 'done') });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: closed.deps }), (error) => error.code === 2 && /already closed/.test(error.message));
  const mutex = fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => '', withTaskMutex: () => { throw new TaskMutexBusy('locked'); }, tasksDir: () => join(root, 'tasks'), tasksDoneDir: () => join(root, 'done') });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: mutex.deps }), (error) => error.code === 7);
  const bug = fakeDeps({ flagValues: { 'task-file': 'a' }, readStdin: () => '', withTaskMutex: () => { throw new Error('read bug'); }, tasksDir: () => join(root, 'tasks'), tasksDoneDir: () => join(root, 'done') });
  assert.throws(() => dispatchCommand('send', undefined, { _: ['root'], 'task-file': 'a' }, { deps: bug.deps }), /read bug/);
  rmSync(root, { recursive: true, force: true });
});

test('ASK routing reports parent, child, contact, invalid, and unknown targets', () => {
  const lines = [];
  const { deps } = fakeDeps({ writeError: (line) => lines.push(line) });
  dispatchAskReplies('ASK(parent): p\nASK_SIBLING(child): c\nASK(contact): k\nASK(nope): u\nASK(bad/name): x', 'root', agent, { ...deps, writeError: (line) => lines.push(line) });
  assert.equal(lines.length, 5);
  assert.match(lines[0], /parent/); assert.match(lines[1], /child/); assert.match(lines[2], /contact/);
  assert.match(lines[3], /neither/); assert.match(lines[4], /valid/);
});

test('CLI error handler exits only deliberate EngineDie failures', () => {
  const errors = []; let exitCode;
  handleCliError(new EngineDie('failure', 4), { errorWriter: (message) => errors.push(message), exit: (code) => { exitCode = code; } });
  assert.deepEqual(errors, ['failure']); assert.equal(exitCode, 4);
  assert.throws(() => handleCliError(new TypeError('bug'), { exit: () => {} }), /bug/);
  assert.equal(MutexTimeoutError.prototype instanceof Error, true);
});

test('dispatch wrapper accepts explicit command context for embedders', () => {
  let called = 0;
  dispatch({ commandName: 'tree', parsedArgs: { _: [] }, deps: { ...fakeDeps({ cmdTree: () => { called++; } }).deps, checkTreeFormat: () => {} } });
  assert.equal(called, 1);
});

test('area return routes to cmdAreaReturn with the resolved caller', () => {
  let seen = null;
  const caller = { agent: null, via: 'owner' };
  const { deps } = fakeDeps({ cmdAreaReturn: (args) => { seen = args; return 'routed'; } });
  const out = dispatchCommand('area', 'return', { _: ['return', 'status', '00000000-0000-4000-8000-000000000001'] }, { deps, caller });
  assert.equal(out, 'routed');
  assert.deepEqual(seen, { caller });
  assert.equal(typeof defaultDispatchDeps.cmdAreaReturn, 'function');
});
