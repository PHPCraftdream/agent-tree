// Unit coverage of the `events` command view and the journal/key edge paths no
// installed-copy e2e run counts: paging through a signed cursor, limit/cursor
// refusals, service-directory creation, the exclusive key publication primitive
// and the fail-closed probes. Everything lives in its own temp directories.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-'));
process.argv = [process.execPath, 'unit', 'events', '--agents-root', root];
const { args, EngineDie, MutexTimeoutError } = await import('../../../../../../skills/agent-new/assets/lib/foundation/state.js');
const capture = await import('../../../../../../skills/agent-new/assets/lib/events/capture.js');
const keyMod = await import('../../../../../../skills/agent-new/assets/lib/events/key.js');
const { readEventsPage } = await import('../../../../../../skills/agent-new/assets/lib/events/read.js');
const { cmdEvents } = await import('../../../../../../skills/agent-new/assets/lib/events/view.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

function setArgs(values = {}) {
  for (const key of Object.keys(args)) if (key !== 'agents-root') delete args[key];
  Object.assign(args, { _: [] }, values);
}
function capturing(fn) {
  const log = console.log;
  const err = console.error;
  const out = { stdout: [], stderr: [] };
  console.log = (line) => out.stdout.push(line);
  console.error = (line) => out.stderr.push(line);
  try { out.value = fn(); } finally { console.log = log; console.error = err; }
  return out;
}
function refusal(fn) {
  try { fn(); } catch (error) { assert.ok(error instanceof EngineDie, String(error)); return error; }
  return assert.fail('expected a refusal');
}
function withJournal(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-j-'));
  const restoreJournal = capture.setEventsJournalPathForTests(join(dir, 'events.jsonl'));
  const restoreKey = keyMod.setEventsKeyDepsForTests({ keyPath: join(dir, 'events-key.json') });
  try { return fn(dir); } finally { restoreJournal(); restoreKey(); rmSync(dir, { recursive: true, force: true }); }
}
const seed = () => {
  assert.equal(capture.appendEvent('run_started', { agent: 'lead', run: '1-2', call: 'send', status: 'started' }), true);
  assert.equal(capture.appendEvent('area_request', { requester: 'lead', address: 'lead/a', status: 'pending' }), true);
  assert.equal(capture.appendEvent('task_assigned', { from: 'lead', to: 'lead/a', brief: 'tasks/t.md', status: 'assigned' }), true);
  assert.equal(capture.appendEvent('run_started', { agent: 'lead/a', run: '3-4', call: 'send', status: 'started' }), true);
  assert.equal(capture.appendEvent('run_ended', { agent: 'lead/a', run: '3-4', outcome: 'ok', cost_usd: 0 }), true);
};

test('cmdEvents prints bounded pages with a signed next-page hint', () => withJournal(() => {
  seed();
  setArgs({ limit: '3' });
  const first = capturing(() => cmdEvents());
  assert.equal(first.value.count, 3);
  assert.equal(first.value.has_more, true);
  assert.equal(first.stdout.length, 3);
  assert.match(first.stdout[0], /run_started .*lead$/);
  assert.match(first.stderr[0], /^\[events: scope=\(whole tree\) count=3 has_more=true — next page: events --cursor \S+\]$/);
  setArgs({ limit: 3, cursor: first.value.next_cursor });
  const second = capturing(() => cmdEvents());
  assert.equal(second.value.count, 2);
  assert.equal(second.value.has_more, false);
  assert.match(second.stderr[0], /count=2 has_more=false/);
  assert.match(second.stdout[0], /run_started .*lead\/a$/);
}));

test('cmdEvents narrows to an address and keeps it in the next-page hint', () => withJournal(() => {
  seed();
  setArgs({ _: ['lead/a'], limit: '1' });
  const page = capturing(() => cmdEvents());
  assert.equal(page.value.scope, 'lead/a');
  assert.equal(page.value.count, 1);
  assert.match(page.stderr[0], /scope=lead\/a count=1 has_more=true — next page: events lead\/a --cursor /);
  setArgs();
  const all = capturing(() => cmdEvents({ scope: 'lead' }));
  assert.equal(all.value.scope, 'lead');
  assert.equal(all.value.count, 5);
}));

test('cmdEvents on an absent journal is an empty page', () => withJournal(() => {
  setArgs();
  const page = capturing(() => cmdEvents());
  assert.deepEqual([page.value.count, page.value.has_more, page.value.next_cursor], [0, false, null]);
  assert.deepEqual(page.stdout, []);
}));

test('cmdEvents refuses a bad --limit, a bad --cursor and an address outside the caller scope', () => withJournal(() => {
  for (const limit of [true, '', '  ', '0', '101', '2.5', 'x']) {
    setArgs({ limit });
    const error = refusal(() => cmdEvents());
    assert.equal(error.code, 1);
    assert.match(error.message, /--limit/);
  }
  setArgs({ cursor: true });
  assert.match(refusal(() => cmdEvents()).message, /--cursor requires/);
  setArgs({ _: ['lead/b'] });
  assert.match(refusal(() => cmdEvents({ scope: 'lead/a' })).message, /outside your subtree/);
  setArgs({ cursor: 'garbage' });
  assert.equal(refusal(() => cmdEvents()).code, 2);
}));

test('a cursor reads on from its offset and refuses a page limit it was not issued for', () => withJournal(() => {
  seed();
  const first = readEventsPage({ scope: null, limit: 1 });
  const next = readEventsPage({ scope: null, limit: 1, cursor: first.next_cursor });
  assert.equal(next.events[0].kind, 'area_request');
  assert.match(refusal(() => readEventsPage({ scope: null, limit: 2, cursor: first.next_cursor })).message, /different query/);
}));

test('journal appends drop silently when the producing fields throw', () => withJournal(() => {
  const hostile = { get agent() { throw new Error('boom'); } };
  assert.equal(capture.appendEvent('run_started', hostile), false);
  assert.equal(capture.appendEvent('no_such_kind', {}), false);
  assert.equal(capture.appendEvent('run_started', {}), false);
}));

test('the default events mutex can be restored after a seam and still serializes appends', () => withJournal(() => {
  const restore = capture.setEventsMutexDepsForTests();
  try {
    assert.equal(capture.appendEvent('run_started', { agent: 'lead', run: '1-2', call: 'send', status: 'started' }), true);
    assert.equal(readEventsPage({ scope: null, limit: 5 }).count, 1);
  } finally { restore(); }
}));

test('a journal path that cannot be probed is an error for the cold read, a silent drop for the append', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-n-'));
  const restore = capture.setEventsJournalPathForTests(join(dir, 'ev\0ents.jsonl'));
  try {
    assert.throws(() => capture.journalLines());
    assert.equal(capture.appendEvent('run_started', { agent: 'lead', run: '1-2', call: 'send', status: 'started' }), false);
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

test('service parents: a missing leaf is creatable, a missing ancestor is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-s-'));
  try {
    assert.equal(capture.verifyServiceParent(dir), true);
    assert.equal(capture.verifyServiceParent(join(dir, 'leaf')), null);
    assert.equal(capture.verifyServiceParent(join(dir, 'missing', 'leaf')), false);
    assert.equal(capture.ensureServiceParent(join(dir, 'missing', 'leaf')), false);
    assert.equal(capture.ensureServiceParent(join(dir, 'leaf')), true);
    assert.equal(existsSync(join(dir, 'leaf')), true);
    writeFileSync(join(dir, 'file'), 'x');
    assert.equal(capture.verifyServiceParent(join(dir, 'file')), false);
    assert.equal(capture.ensureServiceParent(join(dir, 'file', 'child')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('key publication: an occupied name means another creator won; other errors surface', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-k-'));
  try {
    const temp = join(dir, 'temp.tmp');
    const target = join(dir, 'events-key.json');
    writeFileSync(temp, 'key');
    assert.equal(keyMod.linkPublish(temp, target), true);
    assert.equal(keyMod.linkPublish(temp, target), false);
    assert.throws(() => keyMod.linkPublish(temp, join(dir, 'missing', 'events-key.json')), { code: 'ENOENT' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a key path that cannot be probed fails closed instead of being created', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-gaps-p-'));
  const restore = keyMod.setEventsKeyDepsForTests({ keyPath: join(dir, 'events\0key.json') });
  try {
    const error = refusal(() => keyMod.loadEventsKey());
    assert.equal(error.code, 2);
    assert.match(error.message, /could not be determined/);
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

test('an exhausted events mutex drops the append and refuses the cold read with exit 7', () => withJournal(() => {
  const restore = capture.setEventsMutexDepsForTests({ mutex: () => { throw new MutexTimeoutError('events-journal'); } });
  try {
    assert.equal(capture.appendEvent('run_started', { agent: 'lead', run: '1-2', call: 'send', status: 'started' }), false);
    assert.equal(refusal(() => readEventsPage({ scope: null, limit: 5 })).code, 7);
  } finally { restore(); }
}));
