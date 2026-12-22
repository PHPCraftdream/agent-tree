import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';
import { closeFlags } from '../../helpers/lifecycle/task-close.js';

// Consumer-contract harness for the #41 `events` command: isolated temporary
// tree, stubbed backend, no model. Every assertion runs the real CLI in a
// fresh process (each run is also a restart, which is what cursor replay, the
// durable key, and the prefix anchor are checked against).
function setup() {
  const root = sandbox('agent-tree-events-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  const marker = message.split('SENTINEL:')[1];",
    "  const result = marker ? `SENTINEL-ANSWER:${marker.trim().split(/\\s+/)[0]}` : 'stub born';",
    "  return { isError: false, result, sessionId: 'stub-session-PRIVATE-tok', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project'), agents = join(project, '.agents');
  mkdirSync(agents, { recursive: true });
  const run = (args, { input = '', caller = null } = {}) => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
    { input, encoding: 'utf8', ...(caller ? { env: { ...process.env, AGENT_TREE_CALLER: caller } } : {}) });
  return { run, engine, project, agents, meta: join(agents, '_meta'), journal: join(agents, '_meta', 'events.jsonl') };
}

// Test-side re-implementation of the cursor format, used to build cursors the
// engine must REFUSE (future offset, tampered scope, stale anchor).
function forgeCursor(meta, { scope = null, limit = 50, offset = 0, anchor = '0'.repeat(16), tamper = false } = {}) {
  const key = JSON.parse(readFileSync(join(meta, 'events-key.json'), 'utf8'));
  const payload = { v: 2, tree: key.tree_id, scope, limit, offset, anchor };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', Buffer.from(key.key, 'hex')).update(body).digest('hex').slice(0, 32);
  if (!tamper) return `${body}.${sig}`;
  // Same signature over a DIFFERENT payload: must be refused, never decoded.
  const other = Buffer.from(JSON.stringify({ ...payload, scope: 'root' }), 'utf8').toString('base64url');
  return `${other}.${sig}`;
}

function seed(journal, rows) {
  mkdirSync(join(journal, '..'), { recursive: true });
  appendFileSync(journal, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const runStarted = (agent, run) => ({ t: '2026-12-16T10:00:00.000Z', kind: 'run_started', agent, run, call: 'send', status: 'started' });
const runEnded = (agent, run) => ({ t: '2026-12-16T10:01:00.000Z', kind: 'run_ended', agent, run, outcome: 'ok', cost_usd: 0.5 });

function readAll(run) {
  return JSON.parse(run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout).result;
}

test('events pages with an opaque cursor, replays identically across processes, and redacts private fields', () => {
  const { run, journal } = setup();
  assert.equal(run(['new', 'root', '--backend', 'stub']).status, 0);
  const token = 'tok-events-41a7';
  assert.equal(run(['send', 'root', '--task', 'build', '--reason', 'progress', '--output-format', 'json-v2'],
    { input: `SENTINEL:${token} PROMPT-ONLY-zz` }).status, 0);

  const out = run(['events', '--output-format', 'json-v2']);
  assert.equal(out.status, 0, out.stderr);
  const doc = JSON.parse(out.stdout);
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'events');
  assert.equal(doc.outcome, 'success');
  assert.equal(doc.coverage.family, 'events');
  assert.equal(doc.result.scope, null);
  const kinds = doc.result.events.map((e) => e.kind);
  assert.ok(kinds.includes('task_assigned'), 'task assignment captured');
  assert.ok(kinds.includes('run_started') && kinds.includes('run_ended'), 'run start/end mirrored');
  const assigned = doc.result.events.find((e) => e.kind === 'task_assigned');
  assert.equal(assigned.to, 'root');
  assert.equal(assigned.status, 'assigned');
  assert.match(assigned.brief, /^tasks\//);
  assert.ok(!('role' in assigned) && !('reason' in assigned), 'role/reason prose leaked');
  assert.ok(!('session' in assigned) && !('pid' in assigned), 'private fields leaked');
  const started = doc.result.events.find((e) => e.kind === 'run_started');
  assert.equal(started.status, 'started', 'run start carries the bounded status');
  assert.ok(!('session' in started) && !('pid' in started) && !('brief' in started), 'private run fields leaked');
  const ended = doc.result.events.find((e) => e.kind === 'run_ended');
  assert.ok(!('error' in ended) && !('session' in ended) && !('pid' in ended), 'private run fields leaked');
  assert.ok(doc.result.events.every((e) => Object.keys(e).length <= 7), 'row exceeded the 7-field bound');
  assert.ok(!out.stdout.includes('stub-session-PRIVATE-tok'), 'backend session id leaked');
  assert.ok(!out.stdout.includes('PROMPT-ONLY-zz'), 'prompt text leaked');
  assert.ok(!out.stdout.includes('SENTINEL-ANSWER'), 'answer text leaked');
  assert.match(doc.result.next_cursor ?? '', /^[\w-]+\.[0-9a-f]{32}$/, 'next_cursor is opaque body+signature');

  // Ids are durable across processes (each run is a restart): two identical
  // full reads agree row for row.
  const page1 = run(['events', '--limit', '100', '--output-format', 'json-v2']);
  const full1 = run(['events', '--limit', '100', '--output-format', 'json-v2']);
  assert.deepEqual(JSON.parse(full1.stdout).result.events.map(({ id }) => id),
    JSON.parse(page1.stdout).result.events.map(({ id }) => id),
    'ids are durable across processes (restart)');

  // A hostile journal line (a regressed writer) must not surface: it lacks the
  // required status evidence AND carries private fields — dropped whole.
  seed(journal, [{ t: '2026-12-16T10:02:00.000Z', kind: 'run_started', agent: 'root', run: '9-9', call: 'send',
    session: 'PRIVATE-SESSION-SEED', pid: 31337, prompt: 'PROMPT-SEED-zz' }]);
  const after = readAll(run);
  assert.ok(after.events.every((e) => e.run !== '9-9'), 'a required-evidence-missing row was exposed');
  assert.ok(!run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout.includes('PROMPT-SEED-zz'));
  // With the required evidence present, the same private fields are stripped
  // row-wide and the rest of the row survives.
  seed(journal, [{ t: '2026-12-16T10:03:00.000Z', kind: 'run_started', agent: 'root', run: '9-8', call: 'send',
    status: 'started', session: 'PRIVATE-SESSION-SEED-2', pid: 31338, prompt: 'PROMPT-SEED-2-zz' }]);
  const after2 = readAll(run);
  const hostile = after2.events.find((e) => e.run === '9-8');
  assert.ok(hostile, 'well-formed row survives a regressed writer');
  assert.ok(!('session' in hostile) && !('pid' in hostile) && !('prompt' in hostile), 'private fields leaked');
  assert.ok(!run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout.includes('PROMPT-SEED-2-zz'));
});

test('area request/decision and handoff events carry bounded statuses only, never role or reason prose', () => {
  const { run, journal } = setup();
  assert.equal(run(['new', 'root', '--backend', 'stub']).status, 0);
  const roleText = 'ROLE-PROSE-PRIVATE-zz';
  const requestOut = run(['delegate', 'area', 'root/child', '--role', roleText, '--reason', 'REASON-PROSE-PRIVATE-zz'], { caller: 'root' });
  // Exit 5 = pending (delegate area records the request and refuses to proceed).
  assert.equal(requestOut.status, 5, requestOut.stderr);
  seed(journal, [
    { t: '2026-12-16T10:04:00.000Z', kind: 'area_decision', requester: 'root', address: 'root/child', decision: 'refused' },
    { t: '2026-12-16T10:05:00.000Z', kind: 'area_handoff', operation_id: randomUUID(), sender: 'root', recipient: 'root/child', status: 'prepared' },
  ]);
  const doc = readAll(run);
  const request = doc.events.find((e) => e.kind === 'area_request');
  assert.ok(request, 'area request captured');
  assert.equal(request.status, 'pending');
  assert.equal(request.requester, 'root');
  assert.equal(request.address, 'root/child');
  assert.ok(!('role' in request) && !('reason' in request), 'role/reason leaked');
  const decision = doc.events.find((e) => e.kind === 'area_decision');
  assert.equal(decision.decision, 'refused');
  assert.ok(!('by' in decision) && !('reason' in decision), 'decider identity/reason leaked');
  const handoff = doc.events.find((e) => e.kind === 'area_handoff');
  assert.equal(handoff.status, 'prepared');
  assert.match(handoff.operation_id, /^[0-9a-f-]{36}$/);
  assert.ok(!('topic' in handoff) && !('boundaries' in handoff) && !('notes' in handoff), 'plan content leaked');
  assert.ok(doc.events.every((e) => Object.keys(e).length <= 7), 'row exceeded the 7-field bound');
  assert.ok(!run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout.includes(roleText));
  assert.ok(!run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout.includes('REASON-PROSE-PRIVATE-zz'));
});

test('pagination is bounded, cursors are query-bound, and appends after a cutoff appear on the next page', () => {
  const { run, journal } = setup();
  // No nodes needed: this test is purely journal-relative, so any engine-captured
  // birth events cannot shift the expected page contents.
  seed(journal, [
    runStarted('root', '1-1'), runEnded('root', '1-1'),
    runStarted('root', '2-2'), runEnded('root', '2-2'),
    runStarted('root', '3-3'), runEnded('root', '3-3'),
  ]);
  const p1 = JSON.parse(run(['events', '--limit', '2', '--output-format', 'json-v2']).stdout).result;
  assert.equal(p1.count, 2);
  assert.equal(p1.has_more, true);
  assert.ok(p1.next_cursor);
  const p2 = JSON.parse(run(['events', '--limit', '2', '--cursor', p1.next_cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(p2.count, 2);
  const p3 = JSON.parse(run(['events', '--limit', '2', '--cursor', p2.next_cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(p3.count, 2);
  assert.equal(p3.has_more, false);
  const p4 = JSON.parse(run(['events', '--limit', '2', '--cursor', p3.next_cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(p4.count, 0);
  assert.equal(p4.next_cursor, null);
  const ids = [p1, p2, p3].flatMap((p) => p.events.map((e) => e.id));
  assert.equal(new Set(ids).size, 6, 'no row appears twice or is skipped across pages');

  // Concurrent append AFTER the p3 cutoff: visible on the next page, never retroactively.
  seed(journal, [runStarted('root', '4-4')]);
  const p5 = JSON.parse(run(['events', '--limit', '2', '--cursor', p3.next_cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(p5.count, 1);
  assert.equal(p5.events[0].run, '4-4');

  // --limit is part of the cursor binding, and 1..100 is validated. A bare or
  // empty --limit is MISSING, never a legal page size.
  assert.equal(run(['events', '--limit', '3', '--cursor', p1.next_cursor, '--output-format', 'json-v2']).status, 2);
  assert.equal(run(['events', '--limit', '0', '--output-format', 'json-v2']).status, 1);
  assert.equal(run(['events', '--limit', '101', '--output-format', 'json-v2']).status, 1);
  assert.equal(run(['events', '--limit']).status, 1);
  assert.match(run(['events', '--limit']).stderr, /--limit requires a value/);
  assert.equal(run(['events', '--limit', '']).status, 1);
  assert.equal(run(['events', '--limit', 'abc']).status, 1);
});

test('a cursor refuses a same-size rewrite or truncation before its offset, but survives later appends', () => {
  const { run, journal } = setup();
  seed(journal, [
    runStarted('root', '1-1'), runEnded('root', '1-1'),
    runStarted('root', '2-2'), runEnded('root', '2-2'),
  ]);
  const p1 = JSON.parse(run(['events', '--limit', '2', '--output-format', 'json-v2']).stdout).result;
  const cursor = p1.next_cursor; // offset 2

  // Appends strictly after the offset keep the cursor valid.
  appendFileSync(journal, JSON.stringify(runStarted('root', '3-3')) + '\n');
  const p2 = JSON.parse(run(['events', '--limit', '2', '--cursor', cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(p2.count, 2);
  assert.deepEqual(p2.events.map((e) => e.run), ['2-2', '2-2']);

  // Same-size rewrite BEFORE the offset: '1-1' -> '1-9' keeps byte length.
  const raw = readFileSync(journal, 'utf8');
  assert.ok(raw.includes('"1-1"'));
  writeFileSync(journal, raw.replace('"1-1"', '"1-9"'));
  const rewritten = run(['events', '--limit', '2', '--cursor', cursor, '--output-format', 'json-v2']);
  assert.equal(rewritten.status, 2, rewritten.stderr);
  const plain = run(['events', '--limit', '2', '--cursor', cursor]);
  assert.match(plain.stderr, /journal changed before the cursor position/);

  // Truncation before the offset (fewer lines) is also refused diagnostically.
  const lines = raw.split('\n');
  writeFileSync(journal, lines.slice(0, 1).join('\n') + '\n');
  const truncated = run(['events', '--limit', '2', '--cursor', cursor]);
  assert.equal(truncated.status, 2);
  assert.match(truncated.stderr, /stale or ahead|journal changed before the cursor position/);
});

test('invalid, foreign-tree and future cursors are refused diagnostically', () => {
  const { run, journal, meta } = setup();
  // One cold read first: it creates the tree-local key the forged cursors below bind to.
  assert.equal(run(['events', '--output-format', 'json-v2']).status, 0);
  seed(journal, [runStarted('root', '1-1')]);

  // Refusals are diagnostic: text mode carries the reason on stderr (exit 2).
  const malformed = run(['events', '--cursor', 'garbage']);
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /cursor/);

  const forged = run(['events', '--cursor', 'aGVsbG8.' + '0'.repeat(32)]);
  assert.equal(forged.status, 2);
  assert.match(forged.stderr, /signature does not verify/, 'a forged cursor is refused, never decoded for scope');

  const future = run(['events', '--cursor', forgeCursor(meta, { offset: 99 })]);
  assert.equal(future.status, 2);
  assert.match(future.stderr, /stale or ahead/);

  const tamperedScope = run(['events', '--cursor', forgeCursor(meta, { offset: 0, tamper: true })]);
  assert.equal(tamperedScope.status, 2);
  assert.match(tamperedScope.stderr, /signature does not verify/);

  // Wrong-prefix anchor (forged cursor with a valid signature but an anchor
  // the journal never had) is refused with its own diagnostic.
  const wrongAnchor = run(['events', '--cursor', forgeCursor(meta, { offset: 0, anchor: 'f'.repeat(16) })]);
  assert.equal(wrongAnchor.status, 2);
  assert.match(wrongAnchor.stderr, /journal changed before the cursor position/);

  // The same refusal under json-v2 stays a machine outcome (stderr suppressed).
  const futureV2 = run(['events', '--cursor', forgeCursor(meta, { offset: 98 }), '--output-format', 'json-v2']);
  assert.equal(futureV2.status, 2);
  assert.equal(JSON.parse(futureV2.stdout).exit_code, 2);

  // Foreign tree: another sandbox's cursor (different key) is refused here.
  const other = setup();
  assert.equal(other.run(['events', '--output-format', 'json-v2']).status, 0);
  seed(other.journal, [runStarted('root', '1-1')]);
  const foreignCursor = forgeCursor(other.meta, { offset: 0 });
  const foreign = run(['events', '--cursor', foreignCursor]);
  assert.equal(foreign.status, 2);
  assert.match(foreign.stderr, /signature does not verify|another agent tree|cursor/);
});

test('the tree-local key is created exclusively, persisted, and fails closed when corrupt', () => {
  const { run, meta, project } = setup();
  const keyPath = join(meta, 'events-key.json');
  // First read publishes the key; later reads must reuse it, not rewrite it.
  assert.equal(run(['events', '--output-format', 'json-v2']).status, 0);
  const key = readFileSync(keyPath, 'utf8');
  assert.equal(run(['events', '--limit', '100', '--output-format', 'json-v2']).status, 0);
  assert.equal(readFileSync(keyPath, 'utf8'), key, 'the key was rewritten by a later reader');

  // Corrupt key: fail closed with a diagnostic that is generic — no absolute
  // service path, no raw filesystem/parse error prose.
  writeFileSync(keyPath, '{"tree_id":"nope"}\n');
  const corrupt = run(['events', '--cursor', 'aGVsbG8.' + '0'.repeat(32)]);
  assert.equal(corrupt.status, 2);
  assert.match(corrupt.stderr, /events key/);
  assert.ok(!corrupt.stderr.includes(meta), 'absolute key path leaked');
  assert.ok(!corrupt.stderr.includes(project), 'absolute project path leaked');
  assert.ok(!corrupt.stderr.includes('JSON') && !corrupt.stderr.includes('Unexpected'), 'raw parse-error prose leaked');
});

test('task_assigned fires only after the brief file is confirmed: never for a missing or closed --task-file', () => {
  const { run, agents } = setup();
  assert.equal(run(['new', 'root', '--backend', 'stub']).status, 0);
  const rowsOf = (kind) => readAll(run).events.filter((e) => e.kind === kind);

  // Missing brief file: the dispatch dies before any backend call and no event exists.
  const missing = run(['send', 'root', '--task-file', 'nope', '--reason', 'r'], { input: '' });
  assert.notEqual(missing.status, 0);
  assert.equal(rowsOf('task_assigned').length, 0, 'a task_assigned event was emitted for a missing brief');

  // Closed brief: same refusal, still no event.
  const opened = run(['task', 'open', 'root', '--slug', 'gone'], { input: 'brief body' });
  assert.equal(opened.status, 0, opened.stderr);
  const briefName = opened.stdout.trim().replace(/^tasks\//, '');
  assert.equal(run(['task', 'done', 'root', briefName, ...closeFlags(agents, 'root')], { input: 'done report' }).status, 0);
  const closed = run(['send', 'root', '--task-file', briefName, '--reason', 'r'], { input: '' });
  assert.notEqual(closed.status, 0);
  assert.equal(rowsOf('task_assigned').length, 0, 'a task_assigned event was emitted for a closed brief');

  // Success: exactly one event, emitted only after the brief was read, and the
  // (stubbed, non-model) backend still ran the dispatch.
  const ok = run(['task', 'open', 'root', '--slug', 'live'], { input: 'brief body' });
  assert.equal(ok.status, 0, ok.stderr);
  const liveName = ok.stdout.trim().replace(/^tasks\//, '');
  const sent = run(['send', 'root', '--task-file', liveName, '--reason', 'r'], { input: '' });
  assert.equal(sent.status, 0, sent.stderr);
  const assigned = rowsOf('task_assigned');
  assert.equal(assigned.length, 1, 'the successful dispatch did not emit exactly one task_assigned event');
  assert.equal(assigned[0].status, 'assigned');
  assert.equal(assigned[0].to, 'root');
  assert.equal(assigned[0].brief, `tasks/${liveName}`);
});

test('caller subtree confinement holds, and cursor substitution across scopes is refused', () => {
  const { run, journal } = setup();
  assert.equal(run(['new', 'root', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/child', '--backend', 'stub']).status, 0);
  seed(journal, [runStarted('root', '1-1'), runStarted('root/child', '2-2')]);

  const owner = readAll(run);
  // Births also emit run events; assert on the seeded rows, not the whole page.
  assert.ok(owner.events.some((e) => e.run === '1-1' && e.agent === 'root'), 'root row visible to owner');
  assert.ok(owner.events.some((e) => e.run === '2-2' && e.agent === 'root/child'), 'child row visible to owner');

  // The child's own scope (dispatcher hands the agent its subtree): only its rows.
  const child = run(['events', '--limit', '100', '--output-format', 'json-v2'], { caller: 'root/child' });
  assert.equal(child.status, 0, child.stderr);
  const childDoc = JSON.parse(child.stdout).result;
  assert.equal(childDoc.scope, 'root/child');
  assert.ok(childDoc.events.some((e) => e.run === '2-2'), 'own subtree row visible');
  assert.ok(childDoc.events.every((e) => e.run !== '1-1'), 'a row outside the caller subtree leaked');
  assert.ok(childDoc.events.every((e) => (e.agent ?? e.sender ?? '').startsWith('root/child')));

  // Reading outside its subtree is refused before any content is read.
  assert.equal(run(['events', 'root', '--output-format', 'json-v2'], { caller: 'root/child' }).status, 1);

  // Substituting the owner's whole-tree cursor into the child's scoped query is refused.
  const cursor = JSON.parse(run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout).result.next_cursor;
  const substituted = run(['events', '--limit', '100', '--cursor', cursor], { caller: 'root/child' });
  assert.equal(substituted.status, 2);
  assert.match(substituted.stderr, /different authorized scope/);
});

test('a crash-torn unterminated tail is skipped and never fused with later records', () => {
  const { run, journal } = setup();
  assert.equal(run(['new', 'root', '--backend', 'stub']).status, 0);
  seed(journal, [runStarted('root', '1-1')]);
  // Simulate a hard kill mid-append: one complete record, then a torn tail
  // with NO trailing newline.
  appendFileSync(journal, JSON.stringify(runStarted('root', '2-2')) + '\n{"t":"2026-12-16T10:02','utf8');

  const before = readAll(run);
  assert.ok(before.events.some((e) => e.run === '2-2'), 'complete record before the torn tail is visible');
  assert.ok(before.events.every((e) => e.kind === 'run_started' || e.kind === 'run_ended' || e.kind === 'task_assigned'),
    'the torn tail did not surface as a row');

  // A later engine append must start on a fresh line, preserving the bad tail.
  assert.equal(run(['send', 'root', '--task', 'after-torn', '--reason', 'r', '--output-format', 'json-v2'],
    { input: 'SENTINEL:tok-after-torn' }).status, 0);
  const after = readAll(run);
  const fresh = after.events.filter((e) => e.kind === 'task_assigned' && (e.brief ?? '').includes('after-torn'));
  assert.ok(fresh.length === 1, 'the post-torn append produced exactly one well-formed event');
  const raw = readFileSync(journal, 'utf8');
  assert.ok(raw.includes('{"t":"2026-12-16T10:02'), 'the torn tail was preserved, not erased');
  assert.ok(raw.includes('\n{"t":"2026-12-16T10:02'), 'the new record started on its own line');
  assert.ok(after.events.every((e) => Object.keys(e).length <= 7), 'no fused garbage row appeared');
});

test('concurrent first use: simultaneous appenders and key creators share one stable journal and key', async () => {
  const { run, engine, project, agents, meta, journal } = setup();
  const WORKERS = 6;

  // Each worker: spin on a start-file barrier, then append one distinct valid
  // safe event through the copied engine's appendEvent (which takes the real
  // tree-local journal mutex), then page-read through readEventsPage (which
  // loads-or-creates the tree key exclusively). No backend, no model, no paid
  // operation — a cold local import and two file operations per process. The
  // worker enables the test-only append diagnostics seam so a rare failure
  // carries one marked JSON report on stderr.
  const goPath = join(meta, 'events-go');
  const scriptPath = join(meta, 'events-child.mjs');
  mkdirSync(meta, { recursive: true });
  writeFileSync(scriptPath, [
    "import { existsSync, readFileSync } from 'node:fs';",
    `const go = ${JSON.stringify(goPath)};`,
    `const deadline = Date.now() + 30000;`,
    `const pause = new Int32Array(new SharedArrayBuffer(4));`,
    `while (!existsSync(go)) { if (Date.now() > deadline) process.exit(3); Atomics.wait(pause, 0, 0, 2); }`,
    `const run = process.argv[2];`, // the worker's run id, before argv is redirected
    `Atomics.wait(pause, 0, 0, (Number(run.split("-")[0]) % 6) * 12);`,
    `process.argv = [process.execPath, 'events-child', 'status', '--cwd', ${JSON.stringify(project)}, '--agents-root', ${JSON.stringify(agents)}];`,
    `const capture = await import('${pathToFileURL(join(engine, 'lib', 'events', 'capture.js')).href}');
    const read = await import('${pathToFileURL(join(engine, 'lib', 'events', 'read.js')).href}');`,
    `capture.setEventsAppendDiagnosticsForTests(true);`, // failure-only flake log, opt-in for this concurrency contract
    `const ok = capture.appendEvent('run_started', { agent: 'root', run, call: 'send', status: 'started' });`,
    `if (!ok) { console.error('append failed'); process.exit(1); }`,
    `const page = read.readEventsPage({ scope: null, limit: 100 });`,
    `if (!Array.isArray(page.events)) { console.error('bad page'); process.exit(1); }`,
    `console.log(JSON.stringify({ run, page_events: page.events.length }));`,
  ].join('\n'));

  const children = [];
  for (let i = 0; i < WORKERS; i++) {
    children.push({ id: `${i + 1}-${i + 1}`, child: spawn(process.execPath, [scriptPath, `${i + 1}-${i + 1}`], { stdio: ["ignore", "pipe", "pipe"] }) });
  }
  mkdirSync(meta, { recursive: true });
  writeFileSync(goPath, 'go\n'); // release the barrier: all workers race at once
  const outcomes = await Promise.all(children.map(({ id, child }) => new Promise((resolvePromise) => {
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolvePromise({ id, code, stdout, stderr }));
    child.on('error', () => resolvePromise({ id, code: 1, stdout }));
  })));
  // Every worker succeeded — in particular, every one that lost the key
  // publication race adopted the published key and read a coherent page.
  for (const outcome of outcomes) {
    assert.equal(outcome.code, 0, `worker ${outcome.id} failed: ${outcome.stdout} ${outcome.stderr}`);
    const parsed = JSON.parse(outcome.stdout);
    assert.equal(parsed.run, outcome.id);
    assert.ok(Number.isInteger(parsed.page_events), 'worker page read failed');
  }

  // One stable tree key survived the simultaneous first use.
  const key = JSON.parse(readFileSync(join(meta, 'events-key.json'), 'utf8'));
  assert.match(key.tree_id, /^[0-9a-f]{32}$/);
  assert.match(key.key, /^[0-9a-f]{64}$/);

  // Every event is present, exactly once, with the bounded status — no lost
  // or duplicated update from the concurrent appends.
  const doc = JSON.parse(run(['events', '--limit', '100', '--output-format', 'json-v2']).stdout);
  const rows = doc.result.events.filter((e) => e.kind === 'run_started' && e.agent === 'root' && /^\d+-\d+$/.test(e.run));
  assert.deepEqual(rows.map((e) => e.run).sort(), children.map(({ id }) => id).sort(), 'a concurrent append was lost or duplicated');
  assert.equal(new Set(rows.map((e) => e.id)).size, WORKERS, 'duplicate event ids across concurrent appends');
  assert.ok(rows.every((e) => e.status === 'started' && Object.keys(e).length <= 7));

  // One cursor is stable across processes: two fresh full reads of the same
  // concurrently-written journal agree row for row (restart replay).
  const a = readAll(run);
  const b = readAll(run);
  assert.deepEqual(a.events.map(({ id }) => id), b.events.map(({ id }) => id));
  // End-of-page projection: an explicit null cursor, never an omitted field.
  let page = JSON.parse(run(['events', '--limit', '2', '--output-format', 'json-v2']).stdout).result;
  for (let hops = 0; page.has_more && hops < 50; hops++) {
    assert.match(page.next_cursor ?? '', /^[\w-]+\.[0-9a-f]{32}$/);
    page = JSON.parse(run(['events', '--limit', '2', '--cursor', page.next_cursor, '--output-format', 'json-v2']).stdout).result;
  }
  assert.equal(page.has_more, false);
  // The last page with rows keeps a resume cursor; the page after it is empty and projects an explicit null.
  if (page.next_cursor) page = JSON.parse(run(['events', '--limit', '2', '--cursor', page.next_cursor, '--output-format', 'json-v2']).stdout).result;
  assert.equal(page.next_cursor, null, 'end-of-page must project next_cursor: null, not omit it');
});

test('events is local-only: an empty tree page succeeds with zero backend invocation', () => {
  const { run, journal } = setup();
  const out = run(['events', '--output-format', 'json-v2']);
  assert.equal(out.status, 0, out.stderr);
  const doc = JSON.parse(out.stdout);
  assert.deepEqual(doc.result, { scope: null, count: 0, has_more: false, next_cursor: null, events: [] });
  assert.equal(doc.paid_stage, 'not_started');
  assert.equal(doc.work_started, false);
  // Text mode is bounded by the same limit, never a whole-journal dump.
  seed(journal, [
    runStarted('root', '1-1'), runStarted('root', '1-2'), runStarted('root', '1-3'),
  ]);
  const text = run(['events', '--limit', '2']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout.trim().split('\n').length, 2, 'text mode prints at most --limit rows');
});
