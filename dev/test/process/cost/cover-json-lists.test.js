// In-process tests for the --json documents of the six list commands (views/display/*): locks list,
// contacts list, task list, session list, runs [address], cost unresolved. Each runs the real handler on a
// temporary tree; the spawned-engine tests of the same commands do not count for coverage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '../../helpers/lifecycle/fixture.js';

// The sub-command word is read from argv at import: `locks list` gives sub === 'list' for every list handler.
const root = sandbox('agent-tree-json-lists-');
process.argv = [process.execPath, 'agent-tree.js', 'locks', 'list', '--agents-root', root];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const display = await import('../../../../skills/agent-new/assets/lib/views/display.js');

const NOW = '2026-01-01T00:00:00.000Z';

function setArgs(positional, flags = {}) {
  for (const key of Object.keys(state.args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete state.args[key];
  }
  state.args._ = positional;
  Object.assign(state.args, flags);
}

function capture(fn) {
  const out = [];
  const err = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...parts) => out.push(parts.join(' '));
  console.error = (...parts) => err.push(parts.join(' '));
  try {
    fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  return { out: out.join('\n'), err };
}

// The one-document contract: stdout is exactly one JSON document, nothing else, with schema 1.
function document(fn) {
  const { out, err } = capture(fn);
  assert.deepEqual(err, []);
  const doc = JSON.parse(out);
  assert.equal(doc.schema, 1);
  return doc;
}

function writeJsonFile(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

function writeText(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function writeLines(path, rows) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function node(address, extra = {}) {
  const parts = address.split('/');
  const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : null;
  mkdirSync(join(root, ...parts), { recursive: true });
  writeJsonFile(join(root, '_meta', ...parts, 'passport.json'), {
    address, parent, role: `role ${address}`, children: [], sessions: {
      main: { backend: 'claude', last_used: NOW, calls: 0, cost_usd: 0 },
    },
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 },
    pending_requests: [], contacts: [], ...extra,
  });
}

function lockFile(address, session, value, suffix = '.json') {
  writeJsonFile(join(root, '_meta', ...address.split('/'), 'locks', `${session}${suffix}`), value);
}

test('locks list --json: one document with the lock rows; an address with no locks gives an empty document', () => {
  node('lk-root');
  node('lk-root/leaf');
  node('lk-empty');
  lockFile('lk-root', 'main', { call: 'send', started_at: NOW, token: null });
  lockFile('lk-root/leaf', 'side', { call: 'up', started_at: NOW, token: null });
  setArgs(['list'], { json: true });
  const doc = document(() => display.cmdLocks());
  assert.equal(doc.scope, null);
  const row = doc.locks.find((r) => r.agent === 'lk-root' && r.session === 'main');
  assert.deepEqual(Object.keys(row).sort(), ['age_min', 'agent', 'call', 'paths', 'pid', 'session', 'status']);
  assert.equal(row.call, 'send');
  assert.equal(row.paths, null);
  assert.equal(row.pid, null);
  assert.equal(typeof row.age_min, 'number');
  assert.equal(typeof row.status, 'string');
  assert.ok(doc.locks.some((r) => r.agent === 'lk-root/leaf'));

  setArgs(['list', 'lk-empty'], { json: true });
  assert.deepEqual(document(() => display.cmdLocks()), { schema: 1, scope: 'lk-empty', locks: [] });
});

test('locks list --json under an agent scope lists only that subtree and no root-level guards', () => {
  node('ls-root');
  node('ls-root/mine');
  node('ls-other');
  lockFile('ls-root/mine', 'main', { call: 'send', started_at: NOW, token: null });
  lockFile('ls-other', 'main', { call: 'send', started_at: NOW, token: null });
  writeJsonFile(join(root, '_meta', 'locks', '_root.mutex.reclaim'), { target: '_root.mutex' });
  setArgs(['list'], { json: true });
  const doc = document(() => display.cmdLocks({ scope: 'ls-root' }));
  assert.equal(doc.scope, 'ls-root');
  assert.deepEqual(doc.locks.map((r) => r.agent), ['ls-root/mine']);
  const owner = document(() => display.cmdLocks());
  assert.ok(owner.locks.some((r) => r.agent === '(root)'), 'the owner still sees the root-level guard');
});

test('contacts list --json: the contact rows and the scope; a node without contacts gives an empty document', () => {
  node('cn-root', { contacts: [{ name: 'peer', address: 'cn-peer' }] });
  node('cn-peer');
  setArgs(['list'], { json: true });
  const doc = document(() => display.cmdContacts());
  assert.equal(doc.scope, null);
  assert.deepEqual(doc.contacts.filter((r) => r.agent === 'cn-root'), [{ agent: 'cn-root', alias: 'peer', peer: 'cn-peer' }]);

  setArgs(['list'], { json: true });
  const scoped = document(() => display.cmdContacts({ scope: 'cn-root' }));
  assert.equal(scoped.scope, 'cn-root');
  assert.deepEqual(scoped.contacts, [{ agent: 'cn-root', alias: 'peer', peer: 'cn-peer' }]);

  setArgs(['list', 'cn-peer'], { json: true });
  assert.deepEqual(document(() => display.cmdContacts()), { schema: 1, scope: 'cn-peer', contacts: [] });
});

test('task list --json: the brief rows with state and follow-ups; a node without briefs gives an empty document', () => {
  node('tk-root');
  writeText(join(root, 'tk-root', 'tasks', 'review.md'), 'brief');
  writeText(join(root, 'tk-root', 'tasks', 'done', 'old.md'), 'closed\n## Follow-up 1\n');
  setArgs(['list', 'tk-root'], { json: true });
  const doc = document(() => display.cmdTask());
  assert.equal(doc.scope, 'tk-root');
  assert.deepEqual(doc.briefs, [
    { agent: 'tk-root', brief: 'review.md', state: 'open', followups: 0 },
    { agent: 'tk-root', brief: 'old.md', state: 'done', followups: 1 },
  ]);

  node('tk-empty');
  setArgs(['list', 'tk-empty'], { json: true });
  assert.deepEqual(document(() => display.cmdTask()), { schema: 1, scope: 'tk-empty', briefs: [] });
});

test('session list --json: the session rows with the scope; an empty tree gives an empty document', () => {
  node('ss-root');
  setArgs(['list', 'ss-root'], { json: true });
  const doc = document(() => display.cmdSession('list'));
  assert.equal(doc.scope, 'ss-root');
  assert.equal(doc.sessions.length, 1);
  assert.equal(doc.sessions[0].agent, 'ss-root');
  assert.equal(doc.sessions[0].session, 'main');
  assert.equal(doc.sessions[0].lock, null);
  assert.equal(doc.sessions[0].forked_from, undefined, 'an absent fork stays omitted');
});

test('runs --json: call rows with orphan marked, the scope, the subtree reach and the empty case', () => {
  node('rn-root');
  node('rn-root/child');
  writeLines(join(root, '_meta', 'rn-root', 'runs.jsonl'), [
    { run: 'r1', ev: 'start', t: NOW, call: 'send', session: 'main', pid: 1 },
    { run: 'r1', ev: 'end', t: NOW, outcome: 'ok', cost_usd: 0.1 },
  ]);
  writeLines(join(root, '_meta', 'rn-root', 'child', 'runs.jsonl'), [
    { run: 'r2', ev: 'start', t: NOW, call: 'send', session: 'main', pid: 2 },
  ]);
  writeLines(join(root, '_meta', 'rn-ghost', 'runs.jsonl'), [
    { run: 'g1', ev: 'start', t: NOW, call: 'birth', session: 'main', pid: 3 },
  ]);
  setArgs([], { json: true });
  const all = document(() => display.cmdRuns());
  assert.equal(all.scope, null);
  assert.deepEqual(all.runs.map((r) => r.run).sort(), ['g1', 'r1', 'r2']);
  const first = all.runs.find((r) => r.run === 'r1');
  assert.equal(first.agent, 'rn-root');
  assert.equal(first.outcome, 'ok');
  assert.equal(first.orphan, undefined, 'a call of a node that exists is not an orphan');
  assert.equal(all.runs.find((r) => r.run === 'g1').orphan, true);

  const scoped = document(() => display.cmdRuns({ scope: 'rn-root/child' }));
  assert.equal(scoped.scope, 'rn-root/child');
  assert.deepEqual(scoped.runs.map((r) => r.run), ['r2']);

  setArgs(['rn-root/child'], { json: true });
  assert.deepEqual(document(() => display.cmdRuns()).runs.map((r) => r.run), ['r2']);

  setArgs([], { json: true });
  assert.deepEqual(document(() => display.cmdRuns({ scope: 'rn-nothing' })), { schema: 1, scope: 'rn-nothing', runs: [] });
});

test('cost unresolved --json: entry rows with every key present, the scope, the subtree reach and the empty case', () => {
  node('cu-root');
  node('cu-other');
  writeLines(join(root, '_meta', 'cost-journal.jsonl'), [
    { j: '__migration__', ev: 'meta', imports: 0, t: NOW },
    { j: 'u-root', ev: 'intent', t: NOW, call: 'send', address: 'cu-root', session: 'main', parent: null, count: 1 },
    { j: 'u-other', ev: 'intent', t: NOW, call: 'send', address: 'cu-other', session: 'main', parent: null, count: 1 },
  ]);
  setArgs(['unresolved'], { json: true });
  const doc = document(() => display.cmdCostUnresolved());
  assert.equal(doc.scope, null);
  const entry = doc.entries.find((e) => e.id === 'u-root');
  assert.deepEqual(Object.keys(entry).sort(), [
    'ack', 'address', 'call', 'cost', 'count', 'est', 'id', 'outcome', 'parent', 'pending', 'session', 'settled', 't', 'unknown',
  ]);
  assert.equal(entry.address, 'cu-root');
  assert.equal(entry.session, 'main');
  assert.equal(entry.outcome, null);
  assert.equal(entry.unknown, true);

  const scoped = document(() => display.cmdCostUnresolved({ scope: 'cu-root' }));
  assert.equal(scoped.scope, 'cu-root');
  assert.deepEqual(scoped.entries.map((e) => e.id), ['u-root']);

  setArgs(['unresolved', 'cu-other'], { json: true });
  assert.deepEqual(document(() => display.cmdCostUnresolved()).entries.map((e) => e.id), ['u-other']);

  writeLines(join(root, '_meta', 'cost-journal.jsonl'), [{ j: '__migration__', ev: 'meta', imports: 0, t: NOW }]);
  setArgs(['unresolved'], { json: true });
  assert.deepEqual(document(() => display.cmdCostUnresolved()), { schema: 1, scope: null, entries: [] });
});
