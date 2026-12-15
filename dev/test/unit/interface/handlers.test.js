import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  makeAgent, runDirect, withTempProject, writeCostJournal, writeDialog,
  writeJson, writeLock, writeRuns, writeText,
} from '../../helpers/interface/cli.js';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, linkSync, lstatSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { profileFor, writeNodeProfile, removeNodeProfile, captureNodeProfile, rollbackNodeProfile, NODE_PROFILE_SCHEMA_VERSION, cmdProfile } from '../../../../skills/agent-new/assets/lib/work/profile-export.js';
import { EngineDie } from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const root = './skills/agent-new/assets/lib/views/';
const now = '2026-01-01T00:00:00.000Z';

test('read handlers execute directly with isolated state', () => withTempProject((project) => {
  makeAgent(project, 'root', { role: 'direct-test' });
  writeDialog(project, 'root', 'direct log entry');
  writeRuns(project, 'root', [{ run: 'r', ev: 'start', t: now, call: 'send', session: 'main', pid: 1 }]);
  const tree = runDirect(project, `${root}display/read.js`, 'cmdTree', 'tree');
  assert.equal(tree.status, 0); assert.match(tree.stdout, /root/);
  const status = runDirect(project, `${root}display/read.js`, 'cmdStatus', 'status root');
  assert.equal(status.status, 0); assert.match(status.stdout, /direct-test/);
  assert.match(runDirect(project, `${root}display/read.js`, 'cmdLog', 'log root').stdout, /direct log entry/);
  assert.match(runDirect(project, `${root}display/read.js`, 'cmdRuns', 'runs').stdout, /UNKNOWN/);
}));

test('cost handlers directly render and acknowledge journal entries', () => withTempProject((project) => {
  makeAgent(project, 'root'); writeDialog(project, 'root', 'dialog');
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'direct-unknown', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null },
  ]);
  const unresolved = runDirect(project, `${root}display/cost.js`, 'cmdCostUnresolved', 'cost unresolved --json');
  assert.equal(unresolved.status, 0); assert.match(unresolved.stdout, /direct-unknown/);
  const cost = runDirect(project, `${root}display/cost.js`, 'cmdCost', 'cost');
  assert.equal(cost.status, 0); assert.match(cost.stdout, /unreported/);
  const ack = runDirect(project, `${root}display/cost.js`, 'cmdCostAcknowledge', 'cost acknowledge direct-unknown --cost 0.2');
  assert.equal(ack.status, 0); assert.match(ack.stdout, /Acknowledged/);
}));

test('config handlers directly persist, request, and approve limits', () => withTempProject((project) => {
  makeAgent(project, 'root', { pending_requests: [{ field: 'depth_max', value: 5 }] });
  const config = runDirect(project, `${root}display/config.js`, 'cmdConfig', 'config set --depth-max 8 --budget off');
  assert.equal(config.status, 0); assert.match(config.stdout, /"depth_max": 8/);
  const request = runDirect(project, `${root}display/config.js`, 'cmdRequestLimit', 'request-limit root --field fanout_max --value 7 --reason test');
  assert.equal(request.status, 5); assert.match(request.stdout, /Request recorded/);
  const approve = runDirect(project, `${root}display/config.js`, 'cmdLimits', 'limits approve root --field fanout_max --value 7');
  assert.equal(approve.status, 0); assert.match(approve.stdout, /Approved/);
}));

test('locks, sessions, contacts, and tasks handlers directly render data', () => withTempProject((project) => {
  makeAgent(project, 'root', { contacts: [{ name: 'peer', address: 'peer' }] });
  makeAgent(project, 'peer');
  writeLock(project, 'root', 'main', { call: 'send', started_at: now, token: null });
  const locks = runDirect(project, `${root}display/locks.js`, 'cmdLocks', 'locks list --json');
  assert.equal(locks.status, 0); assert.match(locks.stdout, /send/);
  const sessions = runDirect(project, `${root}display/session.js`, 'cmdSession', 'session list --json');
  assert.equal(sessions.status, 0); assert.match(sessions.stdout, /main/);
  const contacts = runDirect(project, `${root}display/contacts.js`, 'cmdContacts', 'contacts list --json');
  assert.equal(contacts.status, 0); assert.match(contacts.stdout, /peer/);
  const tasks = runDirect(project, `${root}display/tasks.js`, 'cmdTask', 'task list --json');
  assert.equal(tasks.status, 0); assert.deepEqual(JSON.parse(tasks.stdout), { schema: 1, scope: null, briefs: [] });
  assert.equal(runDirect(project, `${root}display/config.js`, 'cmdConfig', 'config bogus').status, 1);
  assert.equal(runDirect(project, `${root}display/locks.js`, 'cmdLocks', 'locks bogus').status, 1);
  assert.equal(runDirect(project, `${root}display/session.js`, 'cmdSession', 'session bogus').status, 1);
  assert.equal(runDirect(project, `${root}display/contacts.js`, 'cmdContacts', 'contacts bogus').status, 1);
  assert.equal(runDirect(project, `${root}display/tasks.js`, 'cmdTask', 'task bogus').status, 1);
}));

test('read and cost handlers fail closed when the journal mutex times out', () => withTempProject((project) => {
  makeAgent(project, 'root');
  const timeout = "import { MutexTimeoutError } from './skills/agent-new/assets/lib/foundation/state.js'; mod.setReadDisplayDepsForTests({ journalEntries: () => { throw new MutexTimeoutError('test'); } });";
  const tree = runDirect(project, `${root}display/read.js`, 'cmdTree', 'tree', '', timeout);
  assert.equal(tree.status, 0); assert.match(tree.stdout, /root/); assert.match(tree.stderr, /journal mutex/);
  const costTimeout = "import { MutexTimeoutError } from './skills/agent-new/assets/lib/foundation/state.js'; mod.setCostDisplayDepsForTests({ journalEntries: () => { throw new MutexTimeoutError('test'); } });";
  const cost = runDirect(project, `${root}display/cost.js`, 'cmdCost', 'cost', '', costTimeout);
  assert.equal(cost.status, 0); assert.match(cost.stdout, /total: \$0\.0000/); assert.match(cost.stderr, /journal mutex/);
}));

test('locks and task handlers report deterministic fault-injection outcomes', () => withTempProject((project) => {
  makeAgent(project, 'root');
  const marker = join(project, '.agents', '_meta', 'root', '.git-suspected-orphan');
  writeJson(marker, { agentsRoot: join(project, '.agents'), address: 'root' });
  const clear = runDirect(project, `${root}display/locks.js`, 'cmdLocks', 'locks clear-git-orphan root --force', '', "mod.setLocksDisplayDepsForTests({ clearCellGitOrphanSuspected: () => {} });");
  assert.equal(clear.status, 1); assert.match(clear.stderr, /still flagged/);
  writeLock(project, 'root', 'race', { call: 'send', started_at: now, token: null });
  writeLock(project, 'root', 'race', {}, '.json.reclaim');
  const raceSetup = "import { unlinkSync as realUnlink } from 'node:fs'; mod.setLocksDisplayDepsForTests({ unlinkSync: p => { if (p.endsWith('race.json') || p.endsWith('race.json.reclaim')) { const e = new Error('gone'); e.code = 'ENOENT'; throw e; } return realUnlink(p); } });";
  const race = runDirect(project, `${root}display/locks.js`, 'cmdLocks', 'locks release root race --force', '', raceSetup);
  assert.equal(race.status, 0); assert.match(race.stderr, /already gone/);
  writeText(join(project, '.agents', 'root', 'tasks', 'review.md'), 'brief');
  writeText(join(project, '.agents', 'root', 'tasks', 'done', 'review.md'), 'closed');
  const taskSetup = "mod.setTaskDisplayDepsForTests({ existsSync: p => !p.endsWith('review.md') || p.includes('done') });";
  const task = runDirect(project, `${root}display/tasks.js`, 'cmdTask', 'task done root review', 'report', taskSetup);
  assert.equal(task.status, 2); assert.match(task.stderr, /already closed|already exists/);
}));

test('contacts handler rejects a duplicate discovered inside its write mutex', () => withTempProject((project) => {
  makeAgent(project, 'root'); makeAgent(project, 'peer');
  const duplicate = "mod.setContactsDisplayDepsForTests({ updateMeta: (address, mutate) => mutate({ contacts: [{ name: 'x', address: 'peer' }] }) });";
  const result = runDirect(project, `${root}display/contacts.js`, 'cmdContacts', 'contacts add root --name x --peer peer', '', duplicate);
  assert.equal(result.status, 1); assert.match(result.stderr, /already exists/);
  const caseDuplicate = "mod.setContactsDisplayDepsForTests({ updateMeta: (address, mutate) => mutate({ contacts: [{ name: 'X', address: 'peer' }] }) });";
  const caseResult = runDirect(project, `${root}display/contacts.js`, 'cmdContacts', 'contacts add root --name x --peer peer', '', caseDuplicate);
  assert.equal(caseResult.status, 1); assert.match(caseResult.stderr, /already exists/);
}));

test('an empty tree degrades only on a journal mutex timeout', () => withTempProject((project) => {
  writeCostJournal(project, [{ ev: 'migration', t: now }]);
  const timeout = "import { MutexTimeoutError } from './skills/agent-new/assets/lib/foundation/state.js'; mod.setReadDisplayDepsForTests({ journalEntries: () => { throw new MutexTimeoutError('test'); } });";
  const result = runDirect(project, `${root}display/read.js`, 'cmdTree', 'tree', '', timeout);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no agents yet/);
  const fatal = "mod.setReadDisplayDepsForTests({ journalEntries: () => { throw new Error('storage broken'); } });";
  const failed = runDirect(project, `${root}display/read.js`, 'cmdTree', 'tree', '', fatal);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /storage broken/);
}));

test('mutex guard cleanup tolerates disappearance but reports other I/O failures', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLock(project, 'root', '_cell', {}, '.mutex.reclaim');
  for (const code of ['ENOENT', 'EACCES']) {
    const setup = `mod.setLocksDisplayDepsForTests({ unlinkSync: () => { throw Object.assign(new Error('guard deletion ${code}'), { code: '${code}' }); } });`;
    const result = runDirect(project, `${root}display/locks.js`, 'cmdLocks', 'locks release root _cell.mutex --force', '', setup);
    if (code === 'ENOENT') {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Removed reclaim guard/);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /guard deletion EACCES/);
    }
  }
}));

// Profile-export coverage lives here to respect the interface-directory file-count limit.
function fixture(format = 6) {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-'));
  mkdirSync(join(tree, '_meta'), { recursive: true });
  writeFileSync(join(tree, '_meta', 'config.json'), JSON.stringify({ format_version: format }) + '\n');
  return tree;
}
function node(tree, address, passport) {
  const meta = join(tree, '_meta', ...address.split('/'));
  const cell = join(tree, ...address.split('/'));
  mkdirSync(meta, { recursive: true }); mkdirSync(cell, { recursive: true });
  writeFileSync(join(meta, 'passport.json'), JSON.stringify(passport) + '\n');
  writeFileSync(join(cell, 'charter.md'), '# Node\n');
  return cell;
}
function invoke(tree, extra = []) {
  const output = [];
  const parsedArgs = { _: ['export'], 'agents-root': tree, ...Object.fromEntries(extra.map((item) => [item[0], item[1]])) };
  cmdProfile({ parsedArgs, output: (value) => output.push(value) });
  return output.length ? JSON.parse(output[0]) : null;
}
const dies = (fn) => assert.throws(fn, (error) => error instanceof EngineDie);

test('portable profile has only stable identity, role and lifecycle state', () => {
  const profile = profileFor('unit', { role: 'researcher', state: 'live', session_id: 'private' });
  assert.equal(profile.schema_version, NODE_PROFILE_SCHEMA_VERSION);
  assert.match(profile.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(profile), ['schema_version', 'id', 'role', 'state']);
  assert.equal(profile.state, 'active');
  assert.equal(profileFor('unit', { role: 'researcher', state: 'retired' }, profile).id, profile.id);
  assert.equal(profileFor('unit', { role: 'researcher' }), null);
});

test('formats 5 and 6 dry-run without writes, then explicit apply is repeatable', () => {
  for (const format of [5, 6]) {
    const tree = fixture(format);
    try {
      const cell = node(tree, 'unit', { role: 'researcher', state: 'live', sessions: { main: { id: 'private' } } });
      const dry = invoke(tree);
      assert.equal(dry.source_format, format);
      assert.equal(dry.dry_run, true);
      assert.equal(existsSync(join(cell, 'node.json')), false);
      const applied = invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]);
      assert.equal(applied.dry_run, false);
      const saved = JSON.parse(readFileSync(join(cell, 'node.json'), 'utf8'));
      assert.deepEqual(Object.keys(saved), ['schema_version', 'id', 'role', 'state']);
      assert.equal(invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]).nodes[0].status, 'unchanged');
      assert.equal(existsSync(join(tree, '_meta', 'unit', 'prompt-journal')), false);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  }
});

test('apply requires exact absolute owner confirmation and known passport fields', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    dies(() => invoke(tree, [['apply', true]]));
    assert.equal(existsSync(join(cell, 'node.json')), false);
    const unknown = fixture(7);
    try { dies(() => invoke(unknown)); } finally { rmSync(unknown, { recursive: true, force: true }); }
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), '{"role":"researcher"}');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(existsSync(join(cell, 'node.json')), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('unknown profiles, path collisions and symlinks refuse before writes', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    writeFileSync(join(cell, 'node.json'), '{"schema_version":999}');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), '{"schema_version":999}');
  } finally { rmSync(tree, { recursive: true, force: true }); }
  const linked = fixture();
  try {
    const outside = mkdtempSync(join(tmpdir(), 'node-profile-link-'));
    try {
      mkdirSync(join(linked, '_meta', 'unit'), { recursive: true });
      writeFileSync(join(linked, '_meta', 'unit', 'passport.json'), '{"role":"researcher","state":"live"}');
      symlinkSync(outside, join(linked, 'unit'), 'junction');
      dies(() => invoke(linked));
      assert.equal(existsSync(join(outside, 'node.json')), false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  } finally { rmSync(linked, { recursive: true, force: true }); }
});

test('direct writer validates addresses and rejects linked explicit-root ancestors', () => {
  const tree = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-outside-'));
  const linkedParent = join(tree, 'linked-root');
  try {
    dies(() => writeNodeProfile('../escape', { role: 'x', state: 'live' }, { root: tree }));
    assert.equal(existsSync(join(tree, 'escape', 'node.json')), false);
    symlinkSync(outside, linkedParent, 'junction');
    dies(() => writeNodeProfile('unit', { role: 'x', state: 'live' }, { root: join(linkedParent, 'tree') }));
    assert.equal(existsSync(join(outside, 'tree', 'unit', 'node.json')), false);
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('rejects duplicate IDs across passport cells and existing untracked cells before apply', () => {
  const tree = fixture();
  try {
    const first = node(tree, 'one', { role: 'researcher', state: 'live' });
    const second = node(tree, 'two', { role: 'researcher', state: 'live' });
    const id = '12345678-1234-4234-8234-123456789abc';
    const profile = { schema_version: NODE_PROFILE_SCHEMA_VERSION, id, role: 'researcher', state: 'active' };
    writeFileSync(join(first, 'node.json'), JSON.stringify(profile));
    writeFileSync(join(second, 'node.json'), JSON.stringify(profile));
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(existsSync(join(first, 'node.json')), true);
    assert.equal(existsSync(join(second, 'node.json')), true);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('rejects linked root ancestors, linked cell entries, and blank node roles', () => {
  const outer = mkdtempSync(join(tmpdir(), 'node-profile-parent-'));
  const linked = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-target-'));
  try {
    symlinkSync(linked, join(outer, 'root-link'), 'junction');
    dies(() => invoke(join(outer, 'root-link')));
    const cell = node(linked, 'unit', { role: 'researcher', state: 'live' });
    writeFileSync(join(cell, 'node.json'), JSON.stringify({ schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: ' ', state: 'active' }));
    dies(() => invoke(linked));
    rmSync(join(cell, 'node.json'));
    symlinkSync(outside, join(linked, 'linked-cell'), 'junction');
    dies(() => invoke(linked));
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(linked, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('refuses dangling root and cell symlinks before profile writes or export inspection', () => {
  const outer = mkdtempSync(join(tmpdir(), 'node-profile-dangling-'));
  const absentRootTarget = join(outer, 'missing-root-target');
  const danglingRoot = join(outer, 'root-link');
  const rootCell = join(outer, 'tree');
  mkdirSync(rootCell);
  const danglingCell = join(rootCell, 'unit');
  try {
    symlinkSync(absentRootTarget, danglingRoot, 'file');
    assert.equal(lstatSync(danglingRoot).isSymbolicLink(), true);
    dies(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: danglingRoot }));
    assert.equal(existsSync(join(absentRootTarget, 'unit', 'node.json')), false);

    mkdirSync(join(rootCell, '_meta', 'unit'), { recursive: true });
    writeFileSync(join(rootCell, '_meta', 'config.json'), JSON.stringify({ format_version: 5 }));
    writeFileSync(join(rootCell, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher', state: 'live' }));
    symlinkSync(join(outer, 'missing-cell-target'), danglingCell, 'file');
    assert.equal(lstatSync(danglingCell).isSymbolicLink(), true);
    dies(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: rootCell }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': rootCell } }));
    assert.equal(existsSync(join(outer, 'missing-cell-target', 'node.json')), false);
  } finally { rmSync(outer, { recursive: true, force: true }); }
});

test('profile identity validation rejects coercible non-string UUID values', () => {
  const arrayId = ['12345678-1234-4234-8234-123456789abc'];
  assert.throws(() => profileFor('unit', { role: 'r', state: 'live' }, { id: arrayId }));
});

test('clone recognizes legal root notes, tasks, and prompts nodes but excludes nested memory directories', () => {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-root-memory-'));
  try {
    for (const address of ['notes', 'tasks', 'prompts']) {
      const meta = join(tree, '_meta', address);
      const cell = join(tree, address);
      mkdirSync(meta, { recursive: true }); mkdirSync(cell, { recursive: true });
      writeFileSync(join(meta, 'passport.json'), JSON.stringify({ role: address, state: 'live' }));
      writeFileSync(join(cell, 'charter.md'), '# Root node');
    }
    mkdirSync(join(tree, 'backend', 'notes'), { recursive: true });
    mkdirSync(join(tree, 'backend', 'tasks'), { recursive: true });
    mkdirSync(join(tree, 'backend', 'prompts'), { recursive: true });
    writeFileSync(join(tree, 'backend', 'notes', 'charter.md'), '# Memory');
    writeFileSync(join(tree, 'backend', 'tasks', 'charter.md'), '# Memory');
    writeFileSync(join(tree, 'backend', 'prompts', 'charter.md'), '# Memory');
    const output = invoke(tree);
    assert.deepEqual(output.nodes.map((row) => row.address), ['notes', 'prompts', 'tasks']);
    assert.ok(output.nodes.every((row) => row.status === 'owner-confirmation-required'));
    const clone = mkdtempSync(join(tmpdir(), 'node-profile-no-meta-root-'));
    try {
      mkdirSync(join(clone, 'notes'), { recursive: true });
      writeFileSync(join(clone, 'notes', 'charter.md'), '# Legacy root node');
      const cloneOutput = invoke(clone);
      assert.equal(cloneOutput.source_format, null);
      assert.deepEqual(cloneOutput.nodes, [{ address: 'notes', status: 'owner-confirmation-required' }]);
    } finally { rmSync(clone, { recursive: true, force: true }); }
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('passport address collisions are rejected before any export writes', () => {
  for (const collision of ['backend/notes', 'backend/tasks', 'backend/prompts', 'legacy/notes/worker']) {
    const tree = fixture();
    try {
      node(tree, 'alpha', { role: 'researcher', state: 'live' });
      node(tree, collision, { role: 'legacy', state: 'live' });
      dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
      assert.equal(existsSync(join(tree, 'alpha', 'node.json')), false, `${collision} must be diagnosed before creating alpha`);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  }
});

test('missing legacy config requests owner confirmation and nested notes are not cells', () => {
  const tree = fixture(5);
  try {
    node(tree, 'unit', { role: 'researcher', state: 'live' });
    rmSync(join(tree, '_meta', 'config.json'));
    mkdirSync(join(tree, 'unit', 'notes', 'charter.md'), { recursive: true });
    mkdirSync(join(tree, 'unit', 'tasks', 'node.json'), { recursive: true });
    mkdirSync(join(tree, 'unit', 'prompts', 'charter.md'), { recursive: true });
    writeFileSync(join(tree, 'unit', 'notes', 'node.json'), '{"unrelated":true}');
    writeFileSync(join(tree, 'unit', 'tasks', 'node.json'), '{"unrelated":true}');
    writeFileSync(join(tree, 'unit', 'prompts', 'charter.md'), '# not a node');
    const output = invoke(tree);
    assert.equal(output.source_format, null);
    const rows = output.nodes;
    assert.equal(rows.find((row) => row.address === 'unit').status, 'owner-confirmation-required');
    assert.equal(rows.some((row) => ['notes', 'tasks', 'prompts'].some((directory) => row.address.startsWith(`unit/${directory}`))), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('clone with cells but no _meta directory previews owner confirmation instead of failing', () => {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-old-clone-'));
  try {
    const cell = join(tree, 'legacy');
    mkdirSync(cell, { recursive: true });
    writeFileSync(join(cell, 'charter.md'), '# Legacy');
    const output = invoke(tree);
    assert.equal(output.source_format, null);
    assert.deepEqual(output.nodes, [{ address: 'legacy', status: 'owner-confirmation-required' }]);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('birth rollback retains recoverable prior bytes when restore link fails', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const path = join(cell, 'node.json');
    const priorBytes = Buffer.from('{\n  "schema_version": 1,\n  "id": "12345678-1234-4234-8234-123456789abc",\n  "role": "researcher",\n  "state": "active"\n}\n');
    writeFileSync(path, priorBytes);
    const prior = captureNodeProfile('unit', { root: tree });
    const expected = { schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: 'researcher', state: 'active' };
    writeFileSync(path, `${JSON.stringify(expected, null, 2)}\n`);
    const published = captureNodeProfile('unit', { root: tree });
    assert.throws(() => rollbackNodeProfile('unit', expected, prior, published, {
      root: tree,
      publishLink: () => { throw new Error('injected restore link failure'); },
    }), /injected restore link failure/);
    assert.equal(existsSync(path), false);
    const backupPath = join(cell, readdirSync(cell).find((name) => name.startsWith('node.json.prior-')));
    assert.deepEqual(readFileSync(backupPath), priorBytes);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('birth rollback helper removes only matching identity and preserves changed profiles', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const profile = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const priorBytes = Buffer.from(`${JSON.stringify(profile, null, 2)}\n\n`);
    writeFileSync(join(cell, 'node.json'), priorBytes);
    const prior = captureNodeProfile('unit', { root: tree });
    writeFileSync(join(cell, 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
    const published = captureNodeProfile('unit', { root: tree });
    assert.equal(rollbackNodeProfile('unit', profile, prior, published, { root: tree }), true);
    assert.deepEqual(readFileSync(join(cell, 'node.json')), priorBytes);
    writeFileSync(join(cell, 'node.json'), 'foreign bytes');
    assert.equal(removeNodeProfile('unit', profile, { root: tree }), false);
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), 'foreign bytes');
    const absent = { exists: false };
    writeFileSync(join(cell, 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
    const newPublished = captureNodeProfile('unit', { root: tree });
    assert.equal(rollbackNodeProfile('unit', profile, absent, newPublished, { root: tree }), true);
    assert.equal(existsSync(join(cell, 'node.json')), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('export guards no-op, conflicts, malformed inputs, path safety, owner rows and apply rollback', () => {
  const tree = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-extra-'));
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const profile = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const original = readFileSync(join(cell, 'node.json'));
    assert.deepEqual(writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree }), profile);
    for (const passport of [{ role: 'other', state: 'live' }, { role: 'researcher', state: 'retired' }]) {
      dies(() => writeNodeProfile('unit', passport, { root: tree }));
      assert.deepEqual(readFileSync(join(cell, 'node.json')), original);
    }
    dies(() => cmdProfile({ parsedArgs: { _: ['nope'], 'agents-root': tree } }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'] } }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': tree, apply: true, 'confirm-root': resolve(tree), 'dry-run': true } }));
    const malformed = fixture();
    try {
      writeFileSync(join(malformed, '_meta', 'config.json'), '{bad');
      dies(() => invoke(malformed));
      writeFileSync(join(malformed, '_meta', 'config.json'), JSON.stringify({ format_version: 9 }));
      dies(() => invoke(malformed));
    } finally { rmSync(malformed, { recursive: true, force: true }); }
    mkdirSync(join(cell, 'node.json'));
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'), { recursive: true });
    writeFileSync(join(cell, 'node.json'), '{bad');
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'));
    symlinkSync(join(outside, 'absent'), join(cell, 'node.json'));
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), '{bad');
    dies(() => invoke(tree));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher' }));
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher', state: 'live' }));
    const missing = join(tree, '_meta', 'missing');
    mkdirSync(missing);
    dies(() => invoke(tree));
    rmSync(missing, { recursive: true });
    rmSync(join(tree, '_meta', 'unit'), { recursive: true });
    const orphan = join(tree, 'orphan');
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'charter.md'), '# orphan');
    assert.equal(invoke(tree).nodes[0].status, 'owner-confirmation-required');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    const rollback = fixture();
    try {
      node(rollback, 'first', { role: 'r', state: 'live' });
      node(rollback, 'second', { role: 'r', state: 'live' });
      let calls = 0;
      const parsedArgs = { _: ['export'], 'agents-root': rollback, apply: true, 'confirm-root': resolve(rollback) };
      assert.throws(() => cmdProfile({ parsedArgs, output: () => {}, publishLink: (...args) => {
        if (++calls === 2) throw new Error('injected publication failure');
        return linkSync(...args);
      } }), /injected publication failure/);
      assert.equal(existsSync(join(rollback, 'first', 'node.json')), false);
      assert.equal(existsSync(join(rollback, 'second', 'node.json')), false);
    } finally { rmSync(rollback, { recursive: true, force: true }); }
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('lifecycle writer preserves identity and refuses foreign profile replacement', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const initial = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const retired = writeNodeProfile('unit', { role: 'researcher', state: 'retired' }, { root: tree, lifecycle: true });
    assert.equal(retired.id, initial.id);
    assert.equal(retired.state, 'retired');
    assert.equal(JSON.parse(readFileSync(join(cell, 'node.json'), 'utf8')).state, 'retired');
    writeFileSync(join(cell, 'node.json'), 'foreign concurrent data');
    assert.throws(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree, lifecycle: true }));
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), 'foreign concurrent data');
  } finally { rmSync(tree, { recursive: true, force: true }); }
});
