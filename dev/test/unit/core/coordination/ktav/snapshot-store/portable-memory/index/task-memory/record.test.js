// Unit tests for skills/agent-new/assets/lib/work/tasks/record.js (§11, #93).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskMemoryError,
  TASK_START,
  TASK_END,
  CHECKPOINT_START,
  CHECKPOINT_END,
  deterministicDocId,
  assertNoSelfDependency,
  normalizeTaskRequest,
  normalizeCheckpointRequest,
  applyManagedRegion,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';

const ID1 = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';
const DOC_ID_PATTERN = /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MARKER_TEXT = `a ${TASK_START}`;
const LONG65 = Array.from({ length: 65 }, (_, i) => `item-${i}`);

function expectCode(fn, code) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TaskMemoryError, `expected TaskMemoryError, got ${error}`);
  assert.equal(error.name, 'TaskMemoryError');
  assert.equal(error.code, code);
  return error;
}

test('TaskMemoryError constructor', () => {
  const plain = new TaskMemoryError('invalid_request', 'no cause here');
  assert.equal(plain.code, 'invalid_request');
  assert.equal(plain.message, 'no cause here');
  assert.equal(plain.cause, undefined);
  const original = new Error('inner');
  const wrapped = new TaskMemoryError('invalid_markup', 'outer', original);
  assert.equal(wrapped.cause, original);
});

test('deterministicDocId format, determinism and part sensitivity', () => {
  const a = deterministicDocId('tasks', '2026-12-22-0100-ship');
  assert.match(a, DOC_ID_PATTERN);
  assert.equal(a, deterministicDocId('tasks', '2026-12-22-0100-ship'));
  assert.notEqual(a, deterministicDocId('tasks', 'other'));
  assert.notEqual(a, deterministicDocId('other', '2026-12-22-0100-ship'));
});

test('assertNoSelfDependency', () => {
  expectCode(() => assertNoSelfDependency({ depends_on: [ID1] }, ID1), 'invalid_request');
  assert.doesNotThrow(() => assertNoSelfDependency({ depends_on: [ID1] }, ID2));
  assert.doesNotThrow(() => assertNoSelfDependency({}, ID1));
});

test('normalizeTaskRequest: valid full request', () => {
  const result = normalizeTaskRequest({
    address: 'coord',
    brief: '2026-12-22-0100-ship.md',
    goal: '  ship  ',
    criteria: ['a', ' b '],
    depends_on: [ID1],
    status: ' in_progress ',
    next_step: 'next step',
    links: [ID2],
    attempt: '  attempt-1 ',
  });
  assert.equal(result.address, 'coord');
  assert.equal(result.brief, '2026-12-22-0100-ship.md');
  assert.equal(result.key, '2026-12-22-0100-ship');
  assert.deepEqual(result.fields, {
    goal: 'ship',
    criteria: ['a', 'b'],
    depends_on: [ID1],
    status: 'in_progress',
    next_step: 'next step',
  });
  assert.deepEqual(result.links, [ID2]);
  assert.equal(result.attempt, 'attempt-1');
});

test('normalizeTaskRequest: minimal request', () => {
  const result = normalizeTaskRequest({ address: 'coord', brief: 'x.md', goal: '' });
  assert.deepEqual(result.fields, { goal: null });
  assert.equal(result.links, undefined);
  assert.equal(result.attempt, 'main');
});

test('normalizeTaskRequest: request object validation', () => {
  for (const bad of [null, [], 'x']) {
    expectCode(() => normalizeTaskRequest(bad), 'invalid_request');
  }
  expectCode(
    () => normalizeTaskRequest({ address: 'coord', brief: 'x.md', goal: 'g', extra: 1 }),
    'invalid_request',
  );
});

test('normalizeTaskRequest: address validation', () => {
  expectCode(() => normalizeTaskRequest({ brief: 'x.md', goal: 'g' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ address: '', brief: 'x.md', goal: 'g' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ address: 5, brief: 'x.md', goal: 'g' }), 'invalid_request');
  const caused = expectCode(
    () => normalizeTaskRequest({ address: '../bad', brief: 'x.md', goal: 'g' }),
    'invalid_request',
  );
  assert.notEqual(caused.cause, undefined);
});

test('normalizeTaskRequest: brief and key validation', () => {
  const base = { address: 'coord', goal: 'g' };
  expectCode(() => normalizeTaskRequest({ ...base, brief: 5 }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, brief: 'noext' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, brief: 'UPPER.md' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ address: 'coord', brief: 'x.md', attempt: 'a' }), 'invalid_request');
});

test('normalizeTaskRequest: goal validation', () => {
  const base = { address: 'coord', brief: 'x.md' };
  expectCode(() => normalizeTaskRequest({ ...base, goal: 5 }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, goal: 'a\u0000b' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, goal: 'x'.repeat(2001) }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, goal: MARKER_TEXT }), 'invalid_request');
});

test('normalizeTaskRequest: criteria validation', () => {
  const base = { address: 'coord', brief: 'x.md' };
  expectCode(() => normalizeTaskRequest({ ...base, criteria: 'a' }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: LONG65 }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: [5] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: ['a\u0000'] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: ['   '] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: ['x'.repeat(501)] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, criteria: [MARKER_TEXT] }), 'invalid_request');
});

test('normalizeTaskRequest: depends_on validation', () => {
  const base = { address: 'coord', brief: 'x.md' };
  expectCode(() => normalizeTaskRequest({ ...base, depends_on: 'x' }), 'invalid_request');
  expectCode(
    () => normalizeTaskRequest({ ...base, depends_on: Array.from({ length: 65 }, () => ID1) }),
    'invalid_request',
  );
  expectCode(() => normalizeTaskRequest({ ...base, depends_on: ['not-an-id'] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, depends_on: [ID1, ID1] }), 'invalid_request');
});

test('normalizeTaskRequest: status validation', () => {
  const base = { address: 'coord', brief: 'x.md' };
  expectCode(() => normalizeTaskRequest({ ...base, status: 5 }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, status: 'bogus' }), 'invalid_request');
  assert.equal(normalizeTaskRequest({ ...base, status: ' in_progress ' }).fields.status, 'in_progress');
});

test('normalizeTaskRequest: links validation', () => {
  const base = { address: 'coord', brief: 'x.md' };
  expectCode(() => normalizeTaskRequest({ ...base, links: 'x' }), 'invalid_request');
  expectCode(
    () => normalizeTaskRequest({ ...base, links: Array.from({ length: 65 }, () => ID1) }),
    'invalid_request',
  );
  expectCode(() => normalizeTaskRequest({ ...base, links: ['bad'] }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, links: [ID1, ID1] }), 'invalid_request');
});

test('normalizeTaskRequest: attempt validation', () => {
  const base = { address: 'coord', brief: 'x.md', goal: 'g' };
  expectCode(() => normalizeTaskRequest({ ...base, attempt: 5 }), 'invalid_request');
  expectCode(() => normalizeTaskRequest({ ...base, attempt: 'Bad!' }), 'invalid_request');
});

test('normalizeTaskRequest: links-only, empty lists and clearing', () => {
  const linksOnly = normalizeTaskRequest({ address: 'coord', brief: 'x.md', links: [] });
  assert.deepEqual(linksOnly.links, []);
  assert.deepEqual(linksOnly.fields, {});
  const emptyLists = normalizeTaskRequest({
    address: 'coord', brief: 'x.md', criteria: [], depends_on: [],
  });
  assert.deepEqual(emptyLists.fields, { criteria: [], depends_on: [] });
  const cleared = normalizeTaskRequest({ address: 'coord', brief: 'x.md', goal: '', next_step: '' });
  assert.deepEqual(cleared.fields, { goal: null, next_step: null });
});

test('normalizeCheckpointRequest: valid full request', () => {
  const result = normalizeCheckpointRequest({
    area: 'coord',
    goal: 'g',
    done: ['a'],
    decisions: ['d'],
    blockers: ['b'],
    verification: 'v',
    next_step: 'n',
    links: [ID1],
    attempt: 'a2',
  });
  assert.equal(result.area, 'coord');
  assert.deepEqual(result.fields, {
    goal: 'g', done: ['a'], decisions: ['d'], blockers: ['b'], verification: 'v', next_step: 'n',
  });
  assert.deepEqual(result.links, [ID1]);
  assert.equal(result.attempt, 'a2');
});

test('normalizeCheckpointRequest: valid request without area', () => {
  const result = normalizeCheckpointRequest({ goal: 'g' });
  assert.equal(result.area, undefined);
});

test('normalizeCheckpointRequest: object and area validation', () => {
  expectCode(() => normalizeCheckpointRequest(null), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ goal: 'g', extra: 1 }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ area: 5, goal: 'g' }), 'invalid_request');
  const caused = expectCode(
    () => normalizeCheckpointRequest({ area: '../bad', goal: 'g' }),
    'invalid_request',
  );
  assert.notEqual(caused.cause, undefined);
  expectCode(() => normalizeCheckpointRequest({ attempt: 'a' }), 'invalid_request');
});

test('normalizeCheckpointRequest: list field validation', () => {
  expectCode(() => normalizeCheckpointRequest({ done: 'x' }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ done: [5] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ done: ['a\u0000'] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ done: ['   '] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ decisions: ['x'.repeat(501)] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ decisions: [MARKER_TEXT] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ blockers: [MARKER_TEXT] }), 'invalid_request');
});

test('normalizeCheckpointRequest: text field validation', () => {
  expectCode(() => normalizeCheckpointRequest({ verification: 5 }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ verification: 'a\u0000b' }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ verification: 'x'.repeat(2001) }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ next_step: 5 }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ goal: MARKER_TEXT }), 'invalid_request');
});

test('normalizeCheckpointRequest: links validation', () => {
  expectCode(() => normalizeCheckpointRequest({ links: 'x' }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ links: ['bad'] }), 'invalid_request');
  expectCode(() => normalizeCheckpointRequest({ links: [ID1, ID1] }), 'invalid_request');
});

test('applyManagedRegion: body and kind validation', () => {
  expectCode(() => applyManagedRegion(5, 'task', { goal: 'g' }), 'invalid_request');
  expectCode(() => applyManagedRegion('', 'bogus', { goal: 'g' }), 'invalid_request');
});

test('applyManagedRegion: empty body and empty patch', () => {
  assert.deepEqual(applyManagedRegion('', 'task', {}), { fields: {}, body: '' });
});

test('applyManagedRegion: task insert into author body', () => {
  const result = applyManagedRegion('author text', 'task', {
    goal: 'ship', criteria: ['a', 'b'], depends_on: [ID1], status: 'planned', next_step: 'go',
  });
  assert.ok(result.body.startsWith(`${TASK_START}\n`));
  assert.ok(result.body.includes(TASK_END));
  assert.ok(result.body.includes('goal:'));
  assert.ok(result.body.endsWith('author text'));
  assert.deepEqual(result.fields, {
    goal: 'ship', criteria: ['a', 'b'], depends_on: [ID1], status: 'planned', next_step: 'go',
  });
});

test('applyManagedRegion: idempotent unchanged region', () => {
  const inserted = applyManagedRegion('author text', 'task', { goal: 'ship' });
  const again = applyManagedRegion(inserted.body, 'task', {});
  assert.equal(again.body, inserted.body);
  assert.deepEqual(again.fields, inserted.fields);
});

test('applyManagedRegion: task update patch', () => {
  const inserted = applyManagedRegion('author text', 'task', {
    goal: 'ship', criteria: ['a', 'b'], status: 'planned',
  });
  const updated = applyManagedRegion(inserted.body, 'task', { goal: 'new', criteria: [] });
  assert.ok(updated.body.startsWith(`${TASK_START}\n`));
  assert.ok(updated.body.includes('goal: new'));
  assert.ok(!updated.body.includes('criteria'));
  assert.ok(updated.body.endsWith('author text'));
  assert.equal(updated.fields.goal, 'new');
  assert.equal(updated.fields.criteria, undefined);
  assert.equal(updated.fields.status, 'planned');
});

test('applyManagedRegion: clearing all task fields removes the region', () => {
  const inserted = applyManagedRegion('author text', 'task', {
    goal: 'ship', status: 'planned', next_step: 'go', depends_on: [ID1],
  });
  const cleared = applyManagedRegion(inserted.body, 'task', {
    goal: null, status: null, next_step: null, depends_on: [],
  });
  assert.equal(cleared.body, 'author text');
  assert.deepEqual(cleared.fields, {});
});

test('applyManagedRegion: region in the middle', () => {
  const region = applyManagedRegion('', 'task', { goal: 'g' }).body;
  const composed = `before\n${region}after`;
  const cleared = applyManagedRegion(composed, 'task', { goal: null });
  assert.equal(cleared.body, 'before\nafter');
});

test('applyManagedRegion: CRLF bodies stay CRLF', () => {
  const inserted = applyManagedRegion('author\r\nline\r\n', 'task', { goal: 'g' });
  assert.ok(inserted.body.includes(`${TASK_START}\r\n`));
  assert.ok(inserted.body.includes(`${TASK_END}\r\n`));
  assert.ok(inserted.body.endsWith('author\r\nline\r\n'));
  const updated = applyManagedRegion(inserted.body, 'task', { next_step: 'n' });
  assert.ok(updated.body.includes(`${TASK_START}\r\n`));
  assert.ok(updated.body.includes('next_step:'));
  assert.ok(updated.body.endsWith('author\r\nline\r\n'));
});

test('applyManagedRegion: checkpoint insert, update and clear', () => {
  const inserted = applyManagedRegion('', 'checkpoint', {
    goal: 'g', done: ['d1'], decisions: ['d2'], blockers: ['b1'], verification: 'v', next_step: 'n',
  });
  assert.ok(inserted.body.startsWith(`${CHECKPOINT_START}\n`));
  assert.ok(inserted.body.includes(CHECKPOINT_END));
  assert.deepEqual(inserted.fields, {
    goal: 'g', done: ['d1'], decisions: ['d2'], blockers: ['b1'], verification: 'v', next_step: 'n',
  });
  const updated = applyManagedRegion(inserted.body, 'checkpoint', { goal: 'g2' });
  assert.equal(updated.fields.goal, 'g2');
  const cleared = applyManagedRegion(updated.body, 'checkpoint', {
    goal: null, done: [], decisions: [], blockers: [], verification: null, next_step: null,
  });
  assert.equal(cleared.body, '');
  assert.deepEqual(cleared.fields, {});
});

test('applyManagedRegion: end marker without start marker', () => {
  expectCode(() => applyManagedRegion(`${TASK_END}\n`, 'task', { goal: 'g' }), 'ambiguous_markup');
});

test('applyManagedRegion: start marker without end marker', () => {
  expectCode(() => applyManagedRegion(`${TASK_START}\n`, 'task', { goal: 'g' }), 'ambiguous_markup');
});

test('applyManagedRegion: nested start marker', () => {
  const body = `${TASK_START}\n${TASK_START}\n${TASK_END}\n`;
  expectCode(() => applyManagedRegion(body, 'task', { goal: 'g' }), 'ambiguous_markup');
});

test('applyManagedRegion: duplicate start markers', () => {
  const valid = applyManagedRegion('', 'task', { goal: 'g' }).body;
  const body = `${valid}\n${TASK_START}\n${TASK_END}\n`;
  expectCode(() => applyManagedRegion(body, 'task', { goal: 'g' }), 'ambiguous_markup');
});

test('applyManagedRegion: marker inside backtick fenced block', () => {
  const body = '```js\n' + `${TASK_START}\n` + '```\n';
  expectCode(() => applyManagedRegion(body, 'task', { goal: 'g' }), 'ambiguous_markup');
});

test('applyManagedRegion: tilde fences are tracked and skipped', () => {
  const body = '~~~\ninside\n~~~~ \t\nauthor\n';
  const result = applyManagedRegion(body, 'task', { goal: 'g' });
  assert.ok(result.body.endsWith(body));
  const following = applyManagedRegion('', 'task', { goal: 'after' });
  assert.equal(applyManagedRegion(body + following.body, 'task', {}).fields.goal, 'after');
  assert.ok(result.body.includes(`${TASK_START}\n`));
  assert.equal(result.fields.goal, 'g');
});

test('applyManagedRegion: malformed Ktav in region', () => {
  const valid = applyManagedRegion('', 'task', { goal: 'g' }).body;
  const body = valid.replace('goal: g', 'not: [');
  assert.notEqual(body, valid);
  const error = expectCode(() => applyManagedRegion(body, 'task', {}), 'invalid_markup');
  assert.notEqual(error.cause, undefined);
});

test('applyManagedRegion: depends_on ids must be document ids', () => {
  const valid = applyManagedRegion('', 'task', { depends_on: [ID1] }).body;
  const body = valid.replaceAll(ID1, 'z'.repeat(40));
  assert.notEqual(body, valid);
  expectCode(() => applyManagedRegion(body, 'task', {}), 'invalid_markup');
});
