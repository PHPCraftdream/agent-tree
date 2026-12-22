import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeAgent, runCli, withTempProject, writeCostJournal, writeDialog, writeJson, writeText,
  writeLock, writeRuns,
} from '../../helpers/interface/cli.js';
import { writeCheckpoint } from '../../helpers/lifecycle/task-close.js';

const now = '2026-01-01T00:00:00.000Z';

test('display commands render configured agents, logs, runs, contacts, tasks, and costs', () => withTempProject((project) => {
  makeAgent(project, 'root', {
    role: 'coordinator',
    children: ['child'],
    contacts: [{ name: 'specialist', address: 'child' }],
    pending_requests: [{ field: 'fanout_max', value: 8, reason: 'load', from: 'root', at: now }],
    sessions: {
      main: { id: 'main-id', title: 'Main', created: now, last_used: now, calls: 2, cost_usd: 0.5, state: 'open', history: [] },
      review: { id: 'review-id', title: 'Review', created: now, last_used: now, calls: 1, cost_usd: 0.25, state: 'closed', history: [], forked_from: 'main' },
    },
    ledger: { cost_usd: 0.75, calls: 3, unknown_cost_calls: 0, failed_calls: 0 },
  });
  makeAgent(project, 'child', { parent: 'root' });
  writeDialog(project, 'root', 'first\n---\nsecond\n---\nthird\n');
  writeRuns(project, 'root', [
    { run: 'one', ev: 'start', t: now, call: 'send', session: 'main', brief: null, pid: 1 },
    { run: 'one', ev: 'end', t: now, outcome: 'ok', cost_usd: 0.5 },
    { run: 'two', ev: 'start', t: '2026-01-01T00:01:00.000Z', call: 'send', session: 'review', brief: 'brief', pid: 1 },
  ]);
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'known', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null },
    { j: 'known', ev: 'settle', t: now, outcome: 'ok', call: 'send', address: 'root', session: 'main', parent: null, cost: 0.5, unknown: false },
    { j: 'birth-cost', ev: 'intent', t: now, call: 'birth', address: 'missing-child', session: 'main', parent: null },
    { j: 'birth-cost', ev: 'settle', t: now, outcome: 'ok', call: 'birth', address: 'missing-child', session: 'main', parent: null, cost: 0.2, unknown: false },
    { j: 'birth-child', ev: 'intent', t: now, call: 'birth', address: 'root/missing-child', session: 'main', parent: 'root' },
    { j: 'birth-child', ev: 'settle', t: now, outcome: 'ok', call: 'birth', address: 'root/missing-child', session: 'main', parent: 'root', cost: 0.1, unknown: false },
    { j: 'node-orphan', ev: 'intent', t: now, call: 'orphan-import', address: 'root', session: null, parent: 'root', count: 1 },
    { j: 'root-orphan', ev: 'intent', t: now, call: 'orphan-import', address: null, session: null, parent: null, count: 1 },
  ]);

  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0); assert.match(tree.stdout, /root/); assert.match(tree.stdout, /child/); assert.match(tree.stdout, /priced in the journal/);
  const status = runCli(project, 'status root');
  assert.equal(status.status, 0); assert.match(status.stdout, /coordinator/); assert.match(status.stdout, /tail of dialog/);
  assert.match(runCli(project, 'log root --n 1').stdout, /third/);
  assert.match(runCli(project, 'log root --n 0').stdout, /first/);
  assert.match(runCli(project, 'runs --json').stdout, /known|two/);
  assert.match(runCli(project, 'runs --n 1').stdout, /outcome|UNKNOWN/);
  assert.match(runCli(project, 'cost').stdout, /total: \$0\.8000/);
  assert.match(runCli(project, 'session list').stdout, /review/);
  assert.match(runCli(project, 'session list --json').stdout, /forked_from/);
  assert.match(runCli(project, 'contacts list').stdout, /specialist/);
  assert.match(runCli(project, 'contacts list --json').stdout, /child/);
  assert.match(runCli(project, 'task list').stdout, /no task briefs/);
}));

test('tree reports root-level failed births even without a passport', () => withTempProject((project) => {
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'root-failed', ev: 'intent', t: now, call: 'birth', address: 'never-born', session: 'main', parent: null },
    { j: 'root-priced', ev: 'intent', t: now, call: 'birth', address: 'priced-never-born', session: 'main', parent: null },
    { j: 'root-priced', ev: 'settle', t: now, outcome: 'ok', call: 'birth', address: 'priced-never-born', session: 'main', parent: null, cost: 0.1, unknown: false },
  ]);
  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0); assert.match(tree.stdout, /root-level failed birth/); assert.match(tree.stdout, /priced in the journal/);
}));

test('display command validation and text modes report actionable errors', () => withTempProject((project) => {
  makeAgent(project, 'root'); makeAgent(project, 'peer');
  const config = runCli(project, 'config set');
  assert.equal(config.status, 1); assert.match(config.stderr, /requires at least one/);
  const badConfig = runCli(project, 'config set --budget nope');
  assert.equal(badConfig.status, 1); assert.match(badConfig.stderr, /not a number/);
  assert.equal(runCli(project, 'config bogus').status, 1);
  assert.equal(runCli(project, 'request-limit').status, 1);
  const request = runCli(project, 'request-limit root --field nope --value 2');
  assert.equal(request.status, 1); assert.match(request.stderr, /Unknown field/);
  const approve = runCli(project, 'limits approve root --field nope --value 2');
  assert.equal(approve.status, 1); assert.match(approve.stderr, /Unknown field/);
  assert.equal(runCli(project, 'contacts bogus').status, 1);
  assert.equal(runCli(project, 'contacts add root --name x --peer missing').status, 3);
  assert.equal(runCli(project, 'contacts add root --name x').status, 1);
  assert.equal(runCli(project, 'contacts add root --name x --peer root').status, 1);
  assert.equal(runCli(project, 'contacts add root --name x --peer peer').status, 0);
  assert.equal(runCli(project, 'contacts add peer --name root-alias --peer root').status, 0);
  const duplicate = runCli(project, 'contacts add root --name x --peer peer');
  assert.equal(duplicate.status, 1); assert.match(duplicate.stderr, /already exists/);
  const clash = runCli(project, 'contacts add root --name X --peer peer');
  assert.equal(clash.status, 1); assert.match(clash.stderr, /collides/);
  assert.match(runCli(project, 'contacts list').stdout, /x/);
  assert.equal(runCli(project, 'contacts remove root --name missing').status, 3);
  assert.equal(runCli(project, 'contacts remove root --name x').status, 0);
  assert.equal(runCli(project, 'contacts remove peer --name root-alias').status, 0);
  assert.match(runCli(project, 'contacts list').stdout, /no contacts/);
  assert.equal(runCli(project, 'task resolve root missing').status, 2);
  assert.equal(runCli(project, 'session bogus').status, 1);
}));

test('config, limits, contacts, and task lifecycle persist their changes', () => withTempProject((project) => {
  makeAgent(project, 'root'); makeAgent(project, 'peer');
  const config = runCli(project, 'config set --depth-max 7 --fanout-max 8 --budget off --hand-worker helper');
  assert.equal(config.status, 0); assert.match(config.stdout, /"depth_max": 7/); assert.match(config.stdout, /"hand_worker": "helper"/);
  const request = runCli(project, 'request-limit root --field fanout_max --value 9 --reason load');
  assert.equal(request.status, 5); assert.match(request.stdout, /Request recorded/);
  const approve = runCli(project, 'limits approve root --field fanout_max --value 9');
  assert.equal(approve.status, 0); assert.match(approve.stdout, /Approved/);
  assert.equal(runCli(project, 'contacts add root --name peer-alias --peer peer').status, 0);
  assert.equal(runCli(project, 'contacts remove root --name peer-alias').status, 0);
  const opened = runCli(project, 'task open root --slug review', 'Please review this change');
  assert.equal(opened.status, 0, opened.stderr); assert.match(opened.stdout, /tasks\/.*review/);
  assert.match(runCli(project, 'task list root').stdout, /review/);
  const duplicateOpen = runCli(project, 'task open root --slug review', 'Duplicate brief');
  assert.equal(duplicateOpen.status, 2); assert.match(duplicateOpen.stderr, /already contains|slug/);
  const collisionOpen = runCli(project, 'task open root --slug collision', 'Collision brief');
  const collisionRel = collisionOpen.stdout.trim();
  writeText(join(project, '.agents', 'root', 'tasks', 'done', collisionRel.slice('tasks/'.length)), 'already closed');
  const revision = writeCheckpoint(join(project, '.agents'), 'root');
  const close = `--checkpoint ${revision} --verification reviewed --ci absent --no-knowledge unchanged`;
  const collisionDone = runCli(project, `task done root collision ${close}`, 'Collision report');
  assert.equal(collisionDone.status, 2); assert.match(collisionDone.stderr, /already exists/);
  unlinkSync(join(project, '.agents', 'root', 'tasks', 'done', collisionRel.slice('tasks/'.length)));
  assert.match(runCli(project, 'task list root --json').stdout, /review/);
  assert.match(runCli(project, 'task resolve root review').stdout, /tasks\/.*review/);
  const bare = runCli(project, 'task done root review', 'Review complete');
  assert.equal(bare.status, 1); assert.match(bare.stderr, /report_required/);
  const done = runCli(project, `task done root review ${close}`, 'Review complete');
  assert.equal(done.status, 0, done.stderr); assert.match(done.stdout, /tasks\/done/);
  const duplicateDone = runCli(project, `task done root review ${close}`, 'Duplicate report');
  assert.equal(duplicateDone.status, 2);
}));

test('cost unresolved and acknowledge resolve an unknown journal entry', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'unknown-1', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null, count: 1 },
    { j: 'orphan-1', ev: 'intent', t: now, call: 'orphan-import', address: null, session: null, parent: null, count: 1 },
  ]);
  const unresolved = runCli(project, 'cost unresolved --json');
  assert.equal(unresolved.status, 0); assert.match(unresolved.stdout, /unknown-1/);
  assert.match(runCli(project, 'cost').stdout, /unreported/);
  assert.match(runCli(project, 'cost unresolved').stdout, /unknown-1/);
  const acknowledged = runCli(project, 'cost acknowledge unknown-1 --unknown-accepted');
  assert.equal(acknowledged.status, 0); assert.match(acknowledged.stdout, /Acknowledged/);
  assert.match(runCli(project, 'cost unresolved').stdout, /orphan-1/);
  const orphanAcknowledged = runCli(project, 'cost acknowledge orphan-1 --cost 0.1');
  assert.equal(orphanAcknowledged.status, 0); assert.match(orphanAcknowledged.stderr, /no agent cell/);
  assert.match(runCli(project, 'cost unresolved').stdout, /no unresolved cost entries/);
}));

test('locks list and force release expose and clean lock residue', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLock(project, 'root', 'main', { call: 'send', started_at: now, token: null });
  writeLock(project, 'root', 'main', { target: 'main.json' }, '.json.reclaim');
  writeLock(project, 'root', 'broken', null);
  writeLock(project, 'root', 'orphan', { token: null }, '.json.orphan-suspected');
  writeLock(project, 'root', '_cell.mutex', { target: '_cell.mutex' }, '.reclaim');
  writeJson(join(project, '.agents', '_meta', 'locks', '_root.mutex.reclaim'), { target: '_root.mutex' });
  const listed = runCli(project, 'locks list --json');
  assert.equal(listed.status, 0); assert.match(listed.stdout, /reclaim-guard/); assert.match(listed.stdout, /reclaimable/); assert.match(listed.stdout, /suspected-orphan/); assert.match(listed.stdout, /\(root\)/);
  const missingList = runCli(project, 'locks list missing');
  assert.equal(missingList.status, 3); assert.match(missingList.stderr, /not found/);
  const refused = runCli(project, 'locks release root main');
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /--force/);
  const released = runCli(project, 'locks release root main --force');
  assert.equal(released.status, 0); assert.match(released.stdout, /Released lock/);
  assert.equal(runCli(project, 'locks release root orphan --force').status, 0);
  const mutex = runCli(project, 'locks release root _cell.mutex --force');
  assert.equal(mutex.status, 0); assert.match(mutex.stdout, /Removed reclaim guard/);
  assert.equal(runCli(project, 'locks release root unknown --force').status, 1);
  assert.equal(runCli(project, 'locks release root _none.mutex --force').status, 1);
  writeJson(join(project, '.agents', '_meta', 'root', 'locks', '_other.mutex'), {});
  const liveMutex = runCli(project, 'locks release root _other.mutex --force');
  assert.equal(liveMutex.status, 0); assert.match(liveMutex.stdout, /left in place/);
  assert.doesNotMatch(runCli(project, 'locks list').stdout, /main/);
}));

test('clear-git-orphan requires force and removes the active marker', () => withTempProject((project) => {
  makeAgent(project, 'root');
  const marker = join(project, '.agents', '_meta', 'root', '.git-suspected-orphan');
  writeJson(marker, { agentsRoot: join(project, '.agents'), address: 'root' });
  const listed = runCli(project, 'locks list --json');
  assert.equal(listed.status, 0); assert.match(listed.stdout, /gitOrphanSuspected|git-suspected-orphan/); assert.match(listed.stdout, /paths/);
  const refused = runCli(project, 'locks clear-git-orphan root');
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /--force/);
  const cleared = runCli(project, 'locks clear-git-orphan root --force');
  assert.equal(cleared.status, 0); assert.match(cleared.stdout, /Cleared git-suspected-orphan/);
  assert.equal(runCli(project, 'locks clear-git-orphan root --force').status, 1);
}));

test('orphan runs are visible and malformed read arguments fail clearly', () => withTempProject((project) => {
  writeRuns(project, 'ghost', [{ run: 'orphan', ev: 'start', t: now, call: 'birth', session: 'main', pid: 2 }]);
  writeDialog(project, 'ghost', 'entry');
  const runs = runCli(project, 'runs --json');
  assert.equal(runs.status, 0); assert.match(runs.stdout, /"orphan": true/);
  const invalid = runCli(project, 'log ghost --n nope');
  assert.notEqual(invalid.status, 0); assert.match(invalid.stderr, /must be a non-negative/);
  const missing = runCli(project, 'status missing');
  assert.equal(missing.status, 3); assert.match(missing.stderr, /not found/);
}));
