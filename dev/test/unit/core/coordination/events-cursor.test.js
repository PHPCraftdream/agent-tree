import test from 'node:test';
import assert from 'node:assert/strict';

// Isolated regressions for the #41 events cursor, address validation, mutex
// retry and row projection. Everything here uses an explicit fake key and no
// real `_meta` access; the single key-publication seam test below writes only
// into its own mkdtemp directory under the OS tempdir (never .agents). The
// journal/CLI behavior (concurrent first use, shared append locking, torn
// tail, replay across restart, concurrent append, redaction end-to-end) is
// exercised by dev/test/e2e/cli-v2/events-contract.test.js.
import { encodeEventsCursor, decodeEventsCursor } from '../../../../../skills/agent-new/assets/lib/events/cursor.js';
import {
  projectJournalRow, projectEventRow, KIND_FIELDS, REQUIRED_FIELDS, ENUMS,
} from '../../../../../skills/agent-new/assets/lib/events/schema.js';
import { runUnderEventsMutex, EVENTS_MUTEX_ATTEMPTS, setEventsMutexDepsForTests } from '../../../../../skills/agent-new/assets/lib/events/capture.js';
import { setEventsKeyDepsForTests, loadEventsKey } from '../../../../../skills/agent-new/assets/lib/events/key.js';
import { MutexTimeoutError } from '../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEY = { tree_id: 'a'.repeat(32), key: 'b'.repeat(64) };
const ANCHOR = '0123456789abcdef';
const BASE = { v: 2, tree: KEY.tree_id, scope: 'root', limit: 50, offset: 3, anchor: ANCHOR };

// die() throws EngineDie with a `code`; classify refusals by code and message.
function cursorCode(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return { code: error.code, message: error.message };
  }
}

const decode = (cursor, overrides = {}) => decodeEventsCursor(cursor, {
  key: KEY, scope: 'root', limit: 50, total: 10, anchor: ANCHOR, ...overrides,
});

test('a cursor encodes opaquely and decodes to its payload when bound', () => {
  const cursor = encodeEventsCursor(KEY, BASE);
  assert.match(cursor, /^[\w-]+\.[0-9a-f]{32}$/, 'cursor is body+dot+32-hex signature');
  assert.ok(!cursor.includes('"'), 'the payload carries no raw JSON punctuation (opaque body)');
  assert.equal(decode(cursor), 3);
});

test('a signature from another key (foreign tree / forged cursor) is refused, not honored', () => {
  const cursor = encodeEventsCursor(KEY, BASE);
  const foreign = cursorCode(() => decodeEventsCursor(cursor, {
    key: { tree_id: 'c'.repeat(32), key: 'd'.repeat(64) }, scope: 'root', limit: 50, total: 10, anchor: ANCHOR,
  }));
  assert.equal(foreign.code, 2);
  assert.match(foreign.message, /signature does not verify/);

  const tampered = cursorCode(() => decode(cursor.slice(0, -1) + '0'));
  assert.equal(tampered.code, 2);
  assert.match(tampered.message, /signature does not verify/);
});

test('cursor substitution (different scope or query) is refused diagnostically', () => {
  const cursor = encodeEventsCursor(KEY, BASE);
  assert.match(cursorCode(() => decode(cursor, { scope: 'other' })).message, /different authorized scope/);
  assert.match(cursorCode(() => decode(cursor, { limit: 99 })).message, /different query/);
});

test('malformed, unsupported-version and out-of-range cursors are refused', () => {
  assert.equal(cursorCode(() => decode('no-dot')).code, 2);
  assert.equal(cursorCode(() => decode('aGVsbG8.sig')).code, 2);
  assert.match(cursorCode(() => decode(encodeEventsCursor(KEY, { ...BASE, v: 1 }))).message, /unsupported cursor version/);
  assert.match(cursorCode(() => decode(encodeEventsCursor(KEY, { ...BASE, offset: 11 }))).message, /stale or ahead/);
  assert.equal(cursorCode(() => decode(encodeEventsCursor(KEY, { ...BASE, offset: -1 }))).code, 2);
});

test('a cursor whose prefix anchor no longer matches is refused diagnostically (same-size rewrite/truncation)', () => {
  const cursor = encodeEventsCursor(KEY, BASE);
  const changed = cursorCode(() => decode(cursor, { anchor: 'ffffffffffffffff' }));
  assert.equal(changed.code, 2);
  assert.match(changed.message, /journal changed before the cursor position/);
  // A cursor with no anchor at all is malformed, not silently accepted.
  assert.equal(cursorCode(() => decode(encodeEventsCursor(KEY, { ...BASE, anchor: undefined }))).code, 2);
  // The digestPrefix seam: matching prefix accepts; a different computed
  // prefix (what a rewrite/truncation produces) refuses — even at offset 0.
  assert.equal(decode(cursor, { anchor: null, digestPrefix: (o) => (o === 3 ? ANCHOR : 'ffffffffffffffff') }), 3);
  const atZero = encodeEventsCursor(KEY, { ...BASE, offset: 0, anchor: 'ffffffffffffffff' });
  assert.match(cursorCode(() => decode(atZero, { anchor: null, digestPrefix: () => '0000000000000000' })).message,
    /journal changed before the cursor position/);
});

test('event addresses follow the safe READ rules: traversal, _meta and root reserved names are dropped', () => {
  const cases = [
    ['root/../evil', 'parent traversal'],
    ['root/child/../other', 'embedded traversal'],
    ['..', 'bare traversal'],
    ['_meta/node', '_meta service directory'],
    ['config.json', 'root reserved metadata name (first segment)'],
    ['cost-journal.jsonl/x', 'root reserved metadata name as prefix'],
    ['root/..', 'trailing traversal'],
    ['root\\db', 'backslash'],
  ];
  for (const [address, what] of cases) {
    const line = JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'area_request', requester: 'root', address, status: 'pending' });
    assert.equal(projectJournalRow(line, 0, KEY, null), null, `${what} address must be dropped: ${address}`);
    const appended = { t: '2026-12-16T10:00:00Z', kind: 'area_request', requester: address, address: 'root/ok', status: 'pending' };
    assert.equal(projectJournalRow(JSON.stringify(appended), 0, KEY, null), null, `${what} requester must be dropped: ${address}`);
  }
  // Valid identities survive: case, Unicode, dots in the middle of a segment.
  for (const address of ['root', 'root/MiXeD.Case', 'root/über-node', 'root/v1.2', 'root/deep/leaf']) {
    const line = JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'area_request', requester: 'root', address, status: 'pending' });
    assert.ok(projectJournalRow(line, 0, KEY, null), `valid address rejected: ${address}`);
  }
});

test('journal rows project through the per-kind allowlist; private fields never survive', () => {
  const line = JSON.stringify({
    t: '2026-12-16T10:00:00.000Z', kind: 'run_ended', agent: 'root/db', run: '1-2',
    outcome: 'ok', cost_usd: 0.25,
    // Private fields a real runs.jsonl end line carries — must all be dropped:
    session: 'PRIVATE-SESSION', pid: 4242, error: 'INTERNAL-ERROR-PROSE', brief: 'PRIVATE-PROMPT', role: 'PRIVATE-ROLE',
  });
  const row = projectJournalRow(line, 2, KEY, null);
  assert.match(row.id, /^evt-3-[0-9a-f]{8}$/, 'id is evt-<line+1>-<sig>');
  assert.deepEqual(Object.keys(row).sort(), ['agent', 'cost_usd', 'id', 'kind', 'outcome', 'run', 't']);
  assert.ok(!JSON.stringify(row).includes('PRIVATE-'), 'a private field leaked');
});

test('unknown kinds, out-of-vocabulary statuses, torn lines and missing required evidence are dropped', () => {
  assert.equal(projectJournalRow(JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'dialog', address: 'root' }), 0, KEY, null), null);
  assert.equal(projectJournalRow('{torn', 0, KEY, null), null);
  assert.equal(projectJournalRow(JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'run_started', agent: 'root', run: '1-2' }), 0, KEY, null), null, 'no status evidence');
  assert.equal(projectJournalRow(JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'area_request', requester: 'root', address: 'root/x', status: 'freeform-prose' }), 0, KEY, null), null, 'unbounded status value');
  assert.equal(projectJournalRow(JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'area_decision', requester: 'root', address: 'root/x', decision: 'maybe' }), 0, KEY, null), null, 'decision outside the bounded vocabulary drops required evidence');
  const maximal = projectJournalRow(JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'run_started', agent: 'root', run: '1-2', status: 'started', call: 'send', session: 'PRIVATE', pid: 9 }), 0, KEY, null);
  assert.ok(maximal, 'maximal in-allowlist row projects');
  assert.equal(Object.keys(maximal).length, 7, 'a row never exceeds 7 fields');
  assert.ok(!JSON.stringify(maximal).includes('PRIVATE'), 'private fields dropped from the maximal row');
});

test('a row is exposed only inside the authorized scope, at read time', () => {
  const line = JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'area_request', requester: 'other', address: 'other/node', status: 'pending' });
  assert.equal(projectJournalRow(line, 0, KEY, 'root'), null, 'out-of-scope row must be invisible');
  assert.ok(projectJournalRow(line, 0, KEY, 'other'), 'in-scope row is visible');
  const mixed = JSON.stringify({ t: '2026-12-16T10:00:00Z', kind: 'task_assigned', from: 'root', to: 'other/node', brief: 'tasks/a', status: 'assigned' });
  assert.equal(projectJournalRow(mixed, 0, KEY, 'root'), null, 'a row touching any out-of-scope address is refused whole');
});

test('mutex contention retries the LOCK only, a bounded number of times, never a performed write', () => {
  assert.equal(EVENTS_MUTEX_ATTEMPTS, 3);
  // Two lock-acquisition timeouts, then success: the callback runs EXACTLY
  // ONCE, because MutexTimeoutError is thrown before the callback ever runs —
  // a performed write is never re-run.
  let failures = 0;
  const restore = setEventsMutexDepsForTests({ mutex: (fn) => {
    if (failures < 2) { failures++; throw new MutexTimeoutError('events-journal'); }
    return fn();
  } });
  try {
    let runs = 0;
    const result = runUnderEventsMutex(() => { runs++; return 'ok'; }, () => 'exhausted');
    assert.equal(result, 'ok');
    assert.equal(runs, 1, 'the callback was re-run after contention');
    assert.equal(failures, 2);

    // Exhaustion: bounded attempts, then the caller's onExhausted decides —
    // the callback still never ran.
    setEventsMutexDepsForTests({ mutex: () => { throw new MutexTimeoutError('events-journal'); } });
    let ran = 0;
    const exhausted = runUnderEventsMutex(() => { ran++; return 'ran'; }, (last) => `gave-up:${last.name}`);
    assert.equal(exhausted, 'gave-up:MutexTimeoutError');
    assert.equal(ran, 0, 'the callback ran despite never acquiring the lock');

    // A non-lock filesystem error is neither retried nor swallowed by the helper.
    setEventsMutexDepsForTests({ mutex: () => { throw new Error('ENOSPC-ish'); } });
    assert.throws(() => runUnderEventsMutex(() => 'x', () => 'exhausted'), /ENOSPC-ish/);
  } finally {
    restore();
  }
});

test('key publication is exclusive: a losing creator adopts the already-published key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-key-'));
  const keyPath = join(dir, 'events-key.json');
  const winner = { tree_id: '1'.repeat(32), key: '2'.repeat(64) };
  let attempts = 0;
  // Simulated race loss: another process published its key before our link
  // landed, so publish() reports false after the winner's file is in place.
  const restore = setEventsKeyDepsForTests({
    keyPath,
    publish: (temp, path) => {
      attempts++;
      writeFileSync(path, JSON.stringify(winner) + '\n');
      return false;
    },
  });
  try {
    const loser = loadEventsKey();
    assert.equal(attempts, 1);
    assert.equal(loser.tree_id, winner.tree_id, 'the loser did not adopt the winner key');
    assert.equal(loser.key, winner.key);
    assert.equal(JSON.parse(readFileSync(keyPath, 'utf8')).tree_id, winner.tree_id,
      'the loser overwrote the already-published key');
    // An already-published key is loaded as-is: publication is never re-run.
    const again = loadEventsKey();
    assert.equal(again.tree_id, winner.tree_id);
    assert.equal(attempts, 1);

    // A non-EEXIST publication failure dies closed, generically (no absolute
    // path, no raw filesystem prose).
    setEventsKeyDepsForTests({ keyPath: join(dir, 'never-published.json'), publish: () => {
      throw Object.assign(new Error('EPERM-ish'), { code: 'EPERM' });
    } });
    try {
      loadEventsKey();
      assert.ok(false, 'loadEventsKey succeeded after a non-EEXIST publication failure');
    } catch (error) {
      assert.equal(error.code, 2);
      assert.match(error.message, /events key could not be created/);
      assert.ok(!error.message.includes(dir), 'absolute path leaked');
      assert.ok(!error.message.includes('EPERM'), 'raw filesystem prose leaked');
    }
  } finally {
    restore();
  }
});

test('schema-2 row projection re-validates the same allowlist (reader/envelope cannot drift)', () => {
  const good = projectEventRow({ id: 'evt-1-aaaaaaaa', kind: 'area_decision', t: '2026-12-16T10:00:00Z', requester: 'root', address: 'root/db', decision: 'approved', extra: 'LEAK' });
  assert.ok(good);
  assert.ok(!JSON.stringify(good).includes('LEAK'), 'unknown field leaked through the envelope projection');
  assert.equal(projectEventRow({ id: 'not-an-id', kind: 'run_ended' }), null);
  assert.equal(projectEventRow({ id: 'evt-1-aaaaaaaa', kind: 'totally-unknown' }), null);
  assert.equal(projectEventRow({ id: 'evt-1-aaaaaaaa', kind: 'area_request', requester: 'root', address: 'root/x' }), null, 'missing required status');
  // A top-level requester has no parent: requester is optional for area_decision,
  // and the address alone is the scope evidence.
  const topLevel = projectEventRow({ id: 'evt-2-bbbbbbbb', kind: 'area_decision', t: '2026-12-16T10:00:00Z', address: 'root', decision: 'refused' });
  assert.ok(topLevel, 'a top-level requester decision was dropped');
  assert.deepEqual(topLevel, { id: 'evt-2-bbbbbbbb', kind: 'area_decision', t: '2026-12-16T10:00:00Z', address: 'root', decision: 'refused' });
  assert.equal(projectEventRow({ id: 'evt-3-cccccccc', kind: 'area_decision', decision: 'refused' }), null, 'no address evidence');
  assert.deepEqual(Object.keys(KIND_FIELDS).sort(),
    ['area_decision', 'area_handoff', 'area_request', 'area_return', 'run_ended', 'run_started', 'task_assigned']);
  // Every kind's payload fits the <=7-fields bound (id, kind, t, <=4 payload).
  for (const fields of Object.values(KIND_FIELDS)) assert.ok(Object.keys(fields).length <= 4);
  // Status vocabularies are bounded and small.
  for (const values of Object.values(ENUMS)) assert.ok(values.length <= 12 && values.every((v) => /^[a-z][a-z_-]*$/.test(v)));
  assert.deepEqual(REQUIRED_FIELDS.area_request, ['requester', 'address', 'status']);
  assert.deepEqual(REQUIRED_FIELDS.area_decision, ['address', 'decision']);
  assert.deepEqual(REQUIRED_FIELDS.task_assigned, ['to', 'brief', 'status']);
  assert.deepEqual(REQUIRED_FIELDS.area_return, ['operation_id', 'specialist', 'status']);
  assert.ok(ENUMS.return.includes('complete') && ENUMS.return.includes('rolled_back'));
});
