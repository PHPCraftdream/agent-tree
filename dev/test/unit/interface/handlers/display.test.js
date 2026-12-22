import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  makeAgent, runDirect, withTempProject, writeCostJournal, writeDialog,
  writeJson, writeLock, writeRuns, writeText,
} from '../../../helpers/interface/cli.js';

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
  const close = `--checkpoint ${'a'.repeat(64)} --verification reviewed --ci absent --no-knowledge unchanged`;
  const task = runDirect(project, `${root}display/tasks.js`, 'cmdTask', `task done root review ${close}`, 'report', taskSetup);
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
