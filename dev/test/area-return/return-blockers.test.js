// #47 `area return` — blocker/helper coverage for scan.js: active tasks, unassigned
// children, pending requests, open handoff operations, active runs, active locks and
// lifecycle mutexes, boundary validation, and the sort order of findings. Every test
// rebuilds a fresh tree; sandbox cleanup is automatic via fixture.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
const agentsRoot = sandbox('agent-tree-area-return-blockers-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const handoff = await import('../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const { parseProfileKtav } = await import('../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js');
const { meta, scan, apply, outcome, LEAD, CHILD, OTHER, OUTSIDER, hashOf, freshTree, createNode, writeNote, nextOperationId, withCaller, model, store } = fx;

// Normalize a path to forward slashes so expectations are portable across platforms.
const norm = (p) => String(p).replace(/\\/g, '/');
const cell = (address, ...parts) => join(agentsRoot, ...address.split('/'), ...parts);
const svc = (...parts) => join(agentsRoot, '_meta', ...parts);

// Create a directory junction; junctions are the only symlink shape guaranteed on
// Windows, and a failure here is a hard test-environment error (fail loudly).
function junction(targetDir, linkPath) {
  try {
    symlinkSync(targetDir, linkPath, 'junction');
  } catch (error) {
    throw new Error(`junction creation failed for ${linkPath}: ${error.message}`);
  }
}
const findingsOf = (result) => result.findings;
const byCode = (findings, code) => findings.filter((f) => f.code === code);
const codes = (findings) => findings.map((f) => f.code);
const indexOfCode = (code) => scan.RETURN_FINDING_CODES.indexOf(code);

// A prepared, valid handoff from LEAD to CHILD (freshTree must already exist).
function prepareHandoffFromLead(operationId) {
  const note = '# Handoff note\n';
  writeNote(LEAD, 'handoff-note.md', note);
  const plan = {
    operation_id: operationId, sender: LEAD, recipient: CHILD,
    topic: 'Return me', overview: 'Move the area back', boundaries: ['no secrets'],
    selected_notes: [{ path: 'handoff-note.md', sha256: hashOf(note) }],
    first_task: 'Do the return',
  };
  return withCaller(LEAD, () => handoff.prepareHandoff(plan));
}
const nowIso = () => new Date().toISOString();
// Write a session lock body whose owner is provably dead (no such pid => 'dead' liveness).
const deadToken = () => `999999-deadbeef`;

test('active_tasks: one open brief under tasks/ produces an active_tasks finding', () => {
  freshTree();
  mkdirSync(cell(CHILD, 'tasks'), { recursive: true });
  writeFileSync(cell(CHILD, 'tasks', 'open.md'), 'brief');
  const result = scan.scanReturn({ address: CHILD });
  const rows = byCode(findingsOf(result), 'active_tasks');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, CHILD);
  assert.equal(rows[0].count, 1);
  assert.equal(rows[0].severity, 'error');
});

test('active_tasks: only .md files count; directories and non-md files are ignored', () => {
  freshTree();
  mkdirSync(cell(CHILD, 'tasks', 'done'), { recursive: true });
  writeFileSync(cell(CHILD, 'tasks', 'open.md'), 'brief');
  writeFileSync(cell(CHILD, 'tasks', 'scratch.txt'), 'ignored');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'active_tasks');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
});

test('active_tasks: a symlink entry inside tasks/ is an unsafe_path; it is not read', () => {
  freshTree();
  mkdirSync(cell(CHILD, 'tasks'), { recursive: true });
  junction(cell(OTHER), cell(CHILD, 'tasks', 'link'));
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  const rows = byCode(findings, 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('lead/specialist/tasks/link'));
  assert.ok(codes(findings).every((code) => code === 'unsafe_path'));
});

test('active_tasks: tasks as a plain file is an unsafe_path (not a directory)', () => {
  freshTree();
  mkdirSync(dirname(cell(CHILD, 'tasks')), { recursive: true });
  writeFileSync(cell(CHILD, 'tasks'), 'not a directory');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('lead/specialist/tasks'));
  assert.equal(rows[0].address, CHILD);
});

test('active_tasks: tasks as a junction is an unsafe ancestor; the directory is not read', () => {
  freshTree();
  rmSync(cell(CHILD, 'tasks'), { recursive: true, force: true });
  junction(cell(OTHER), cell(CHILD, 'tasks'));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('lead/specialist/tasks'));
});

test('unassigned_children: a live discovered child blocks the return', () => {
  freshTree();
  createNode('lead/specialist/kid', { parent: CHILD });
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), children: ['kid'] });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unassigned_children');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, CHILD);
  assert.equal(rows[0].ref, 'lead/specialist/kid');
});

test('unassigned_children: a retired child does not block the return', () => {
  freshTree();
  createNode('lead/specialist/dead', { parent: CHILD, state: 'retired' });
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), children: ['dead'] });
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.equal(byCode(findings, 'unassigned_children').length, 0);
});

test('unassigned_children: a listed child with no discoverable node blocks by full address', () => {
  freshTree();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), children: ['ghostkid'] });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unassigned_children');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, 'lead/specialist/ghostkid');
  assert.equal(rows[0].address, CHILD);
});

test('unassigned_children: a non-array passport children value is tolerated without throwing', () => {
  freshTree();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), children: undefined });
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.equal(byCode(findings, 'unassigned_children').length, 0);
});

test('unassigned_children: a child whose passport.json is a directory yields unsafe_path only', () => {
  freshTree();
  createNode('lead/specialist/badkid', { parent: CHILD });
  rmSync(join(agentsRoot, '_meta', 'lead', 'specialist', 'badkid', 'passport.json'));
  mkdirSync(join(agentsRoot, '_meta', 'lead', 'specialist', 'badkid', 'passport.json'), { recursive: true });
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.ok(byCode(findings, 'unsafe_path').some((f) =>
    norm(f.path).endsWith('lead/specialist/badkid/passport.json')));
  // The blocked child must not also surface as a plain unassigned_children row.
  assert.equal(byCode(findings, 'unassigned_children').filter((f) => String(f.ref).includes('badkid')).length, 0);
});

test('pending_request: pending area requests block with a count', () => {
  freshTree();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), pending_requests: [{ kind: 'area', address: 'x' }] });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'pending_request');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, CHILD);
  assert.equal(rows[0].count, 1);
});

test('open_handoff_operation: a prepared handoff names sender, recipient and operation', () => {
  freshTree();
  const id = nextOperationId();
  prepareHandoffFromLead(id);
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'open_handoff_operation');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].operation_id, id);
  assert.equal(rows[0].sender, LEAD);
  assert.equal(rows[0].recipient, CHILD);
});

test('open_handoff_operation: a rejected receipt is terminal and no longer blocks', () => {
  freshTree();
  const id = nextOperationId();
  prepareHandoffFromLead(id);
  withCaller(CHILD, () => handoff.recordHandoffReceipt(id, 'rejected', 'no'));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'open_handoff_operation');
  assert.equal(rows.length, 0);
});

test('open_handoff_operation: a corrupt manifest is an unreadable unsafe_path', () => {
  freshTree();
  const id = nextOperationId();
  mkdirSync(svc('area-handoffs'), { recursive: true });
  writeFileSync(svc('area-handoffs', `${id}.json`), '{not json');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm(`_meta/area-handoffs/${id}.json`));
});

test('open_handoff_operation: the handoff service root as a plain file is an unsafe_path', () => {
  freshTree();
  writeFileSync(svc('area-handoffs'), 'not a directory');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/area-handoffs'));
});

test('open_handoff_operation: the handoff service root as a junction is an unsafe ancestor', () => {
  freshTree();
  junction(cell(OTHER), svc('area-handoffs'));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/area-handoffs'));
});

test('active_run: a live detached run of the address blocks with its run id', () => {
  freshTree();
  mkdirSync(svc('runs'), { recursive: true });
  writeFileSync(svc('runs', '99-100.json'), JSON.stringify({ run_id: '99-100', address: CHILD, pid: process.pid }));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'active_run');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].run_id, '99-100');
  assert.equal(rows[0].address, CHILD);
});

test('active_run: a run whose pid is provably gone reads as lost and still blocks', () => {
  freshTree();
  mkdirSync(svc('runs'), { recursive: true });
  writeFileSync(svc('runs', '99-101.json'), JSON.stringify({ run_id: '99-101', address: CHILD, pid: 999999 }));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'active_run');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].run_id, '99-101');
});

test('active_run: a terminal (done) run of the address does not block', () => {
  freshTree();
  mkdirSync(svc('runs'), { recursive: true });
  writeFileSync(svc('runs', '99-102.json'), JSON.stringify({ run_id: '99-102', address: CHILD, state: 'done', pid: process.pid }));
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.equal(byCode(findings, 'active_run').length, 0);
});

test('active_run: a run descriptor that is a directory is an unsafe_path', () => {
  freshTree();
  mkdirSync(svc('runs', '99-103.json'), { recursive: true });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/runs/99-103.json'));
});

test('active_run: the runs service root as a plain file is an unsafe_path', () => {
  freshTree();
  writeFileSync(svc('runs'), 'not a directory');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/runs'));
});

test('active_run: descriptors of other addresses never block this scan', () => {
  freshTree();
  mkdirSync(svc('runs'), { recursive: true });
  writeFileSync(svc('runs', '99-104.json'), JSON.stringify({ run_id: '99-104', address: OTHER, pid: process.pid }));
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.equal(byCode(findings, 'active_run').length, 0);
});

test('active_lock: a live session lock blocks with address, session and call', () => {
  freshTree();
  mkdirSync(svc('lead', 'specialist', 'locks'), { recursive: true });
  writeFileSync(svc('lead', 'specialist', 'locks', 'main.json'),
    JSON.stringify({ started_at: nowIso(), call: 'send', session: 'main', token: `${process.pid}-tok` }));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'active_lock');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, CHILD);
  assert.equal(rows[0].session, 'main');
  assert.equal(rows[0].call, 'send');
});

test('active_lock: a provably dead owner past the stale ceiling reads reclaimable, not active', () => {
  freshTree();
  mkdirSync(svc('lead', 'specialist', 'locks'), { recursive: true });
  writeFileSync(svc('lead', 'specialist', 'locks', 'old.json'),
    JSON.stringify({ started_at: '2000-01-01T00:00:00.000Z', call: 'send', token: deadToken() }));
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  assert.equal(byCode(findings, 'active_lock').length, 0);
});

test('active_lock: a live lifecycle mutex blocks as session _lifecycle', () => {
  freshTree();
  mkdirSync(svc('lead', 'specialist', 'locks'), { recursive: true });
  writeFileSync(svc('lead', 'specialist', 'locks', '_lifecycle.mutex'),
    JSON.stringify({ started_at: nowIso() }));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'active_lock');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session, '_lifecycle');
  assert.equal(rows[0].address, CHILD);
});

test('active_lock: the locks directory as a plain file is an unsafe_path', () => {
  freshTree();
  mkdirSync(svc('lead', 'specialist', 'locks'), { recursive: true });
  rmSync(svc('lead', 'specialist', 'locks'), { recursive: true, force: true });
  writeFileSync(svc('lead', 'specialist', 'locks'), 'not a directory');
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/lead/specialist/locks'));
});

test('active_lock: the locks directory as a junction is an unsafe ancestor', () => {
  freshTree();
  junction(cell(OTHER), svc('lead', 'specialist', 'locks'));
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/lead/specialist/locks'));
});

test('active_lock: a lock entry that is a directory is an unsafe_path', () => {
  freshTree();
  mkdirSync(svc('lead', 'specialist', 'locks', 'odd.json'), { recursive: true });
  const findings = findingsOf(scan.scanReturn({ address: CHILD }));
  const rows = byCode(findings, 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/lead/specialist/locks/odd.json'));
  assert.equal(byCode(findings, 'active_lock').length, 0);
});

test('boundaries: a root address (no parent) is refused as not_direct_parent', () => {
  freshTree();
  const findings = findingsOf(scan.scanReturn({ address: LEAD }));
  const rows = byCode(findings, 'not_direct_parent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, LEAD);
  assert.ok(!('ref' in rows[0]));
  // No parent means the scan short-circuits before blocker sweeps.
  assert.equal(byCode(findings, 'active_lock').length, 0);
});

test('boundaries: scanning with to pointing at a non-parent is refused', () => {
  freshTree();
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD, to: OTHER })), 'not_direct_parent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, OTHER);
});

test('boundaries: a missing specialist yields specialist_missing, not a crash', () => {
  freshTree();
  const result = scan.scanReturn({ address: 'lead/ghost' });
  const rows = byCode(findingsOf(result), 'specialist_missing');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, 'lead/ghost');
  assert.equal(result.specialistIdentity, null);
});

test('boundaries: a missing parent yields parent_missing', () => {
  freshTree();
  createNode('ghost/specialist', { parent: 'ghost' });
  const rows = byCode(findingsOf(scan.scanReturn({ address: 'ghost/specialist' })), 'parent_missing');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, 'ghost');
});

test('boundaries: a specialist passport naming a different parent is refused', () => {
  freshTree();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), parent: OTHER });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'not_direct_parent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address, CHILD);
  assert.equal(rows[0].ref, LEAD);
});

test('boundaries: a parent passport that omits the specialist is refused', () => {
  freshTree();
  meta.writeMeta(LEAD, { ...meta.readMeta(LEAD), children: [] });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'not_direct_parent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, LEAD);
});

test('boundaries: a parent passport.json replaced by a directory is an unsafe_path', () => {
  freshTree();
  rmSync(svc('lead', 'passport.json'));
  mkdirSync(svc('lead', 'passport.json'), { recursive: true });
  const rows = byCode(findingsOf(scan.scanReturn({ address: CHILD })), 'unsafe_path');
  assert.equal(rows.length, 1);
  assert.equal(norm(rows[0].path), norm('_meta/lead/passport.json'));
  assert.equal(rows[0].address, 'lead');
});

test('findings are sorted by RETURN_FINDING_CODES order across multiple blockers', () => {
  freshTree();
  mkdirSync(cell(CHILD, 'tasks'), { recursive: true });
  writeFileSync(cell(CHILD, 'tasks', 'open.md'), 'brief');
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), pending_requests: [{ kind: 'area', address: 'x' }] });
  const seen = codes(findingsOf(scan.scanReturn({ address: CHILD })));
  const indexes = seen.map(indexOfCode);
  assert.ok(indexes.length >= 2);
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b));
  // Stable codes only, every one declared in RETURN_FINDING_CODES.
  assert.ok(seen.every((code) => indexOfCode(code) >= 0));
  // Every finding carries a severity and a detail string.
  for (const finding of findingsOf(scan.scanReturn({ address: CHILD }))) {
    assert.equal(finding.severity, 'error');
    assert.equal(typeof finding.detail, 'string');
    assert.ok(finding.detail.length > 0);
  }
});

test('read-only guarantee: a scan that surfaces blockers writes nothing under _meta', () => {
  freshTree();
  mkdirSync(cell(CHILD, 'tasks'), { recursive: true });
  writeFileSync(cell(CHILD, 'tasks', 'open.md'), 'brief');
  const before = JSON.stringify([...walkTree(svc())].sort());
  scan.scanReturn({ address: CHILD });
  const after = JSON.stringify([...walkTree(svc())].sort());
  assert.equal(after, before);
});

// Small recursive listing helper for the read-only assertion above.
function* walkTree(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    yield norm(full);
    if (entry.isDirectory()) yield* walkTree(full);
  }
}

// ---- apply.js identity and safePassport coverage -------------------------------

const childCell = (...parts) => join(agentsRoot, ...CHILD.split('/'), ...parts);

function requestAsChild(id) {
  return fx.callCommand({ argv: ['return', 'request', CHILD], flags: { notes: 'topic.md', topic: 'T', operation: id }, caller: CHILD });
}

test('apply identity: no node.json but passport node_id completes the return', () => {
  freshTree();
  rmSync(childCell('node.json'));
  const id = nextOperationId();
  assert.equal(requestAsChild(id).error.code, 5);
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  assert.equal(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), 'utf8'), readFileSync(childCell('notes', 'topic.md'), 'utf8'));
});
test('apply identity: born-based fallback completes when node_id and profile are absent', () => {
  freshTree();
  rmSync(childCell('node.json'));
  const m = meta.readMeta(CHILD); delete m.node_id;
  meta.writeMeta(CHILD, m);
  const id = nextOperationId();
  assert.equal(requestAsChild(id).error.code, 5);
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  const profile = parseProfileKtav(readFileSync(childCell('agent.ktav'), 'utf8'), `agent.ktav at ${CHILD}`);
  assert.equal(existsSync(childCell('node.json')), false);
  assert.equal(profile.state, 'retired');
  assert.equal(meta.readMeta(CHILD).node_id, profile.id);
  assert.equal(store.readReturnJournal(id).find((r) => r.step === 'retire_intent' && r.status === 'done').adopted_id, profile.id);
});

test('apply retirement: an unsafe specialist passport leaf refuses with specialist_missing', () => {
  freshTree();
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  fx.seedPrivate(id, { decision: 'accepted', journal: [{ step: 'retire_intent', status: 'done' }] });
  const pass = join(agentsRoot, '_meta', ...CHILD.split('/'), 'passport.json');
  rmSync(pass);
  mkdirSync(pass, { recursive: true });
  const run = (() => { try { return { r: apply.resumeReturn({ caller: null, id }) }; } catch (e) { return { e }; } })();
  assert.ok(run.e instanceof outcome.ReturnRefusal);
  assert.equal(run.e.reasonCode, 'area_return_conflict');
  assert.equal(run.e.findings[0].code, 'specialist_missing');
});

test('one active operation: request B refuses while A is unfinished; same-ID retry stays idempotent', () => {
  freshTree();
  const a = nextOperationId(), b = nextOperationId();
  assert.equal(requestAsChild(a).error.code, 5);
  const before = readFileSync(store.manifestPath(a));
  const refused = requestAsChild(b);
  assert.equal(refused.error?.code, 4); assert.equal(refused.machine.reason_code, 'area_return_operation_conflict');
  assert.equal(refused.machine.work_started, false);
  assert.equal(refused.machine.findings[0].code, 'operation_conflict');
  assert.equal(refused.machine.findings[0].operation_id, a);
  assert.ok(!existsSync(store.manifestPath(b)) && readFileSync(store.manifestPath(a)).equals(before));
  const retry = requestAsChild(a);
  assert.equal(retry.error?.code, 5); assert.equal(retry.result.created, false);
  fx.seedPrivate(a, { decision: 'rejected' });
  assert.equal(requestAsChild(b).error.code, 5);
});

test('one active operation: fresh accept of B refuses while A is unfinished and B stays untouched', () => {
  freshTree();
  const a = nextOperationId(), b = nextOperationId();
  assert.equal(requestAsChild(a).error.code, 5);
  const manifest = fx.readManifestFile(a);
  const plan = model.normalizeReturnPlan({ operation_id: b, specialist: manifest.specialist,
    parent: manifest.parent, topic: manifest.topic, selected_notes: manifest.selected_notes });
  store.serviceRoot(true);
  store.publishReturnJson(store.manifestPath(b), { ...manifest, operation_id: b,
    plan_sha256: model.returnPlanSha256(plan), created_at: manifest.created_at }, 'test manifest');
  const before = readFileSync(store.manifestPath(a));
  const refused = fx.callCommand({ argv: ['return', 'accept', b], caller: LEAD });
  assert.equal(refused.error?.code, 4);
  assert.equal(refused.machine.reason_code, 'area_return_operation_conflict');
  assert.equal(refused.machine.work_started, false);
  assert.equal(refused.machine.findings[0].operation_id, a);
  assert.ok(!existsSync(store.decisionPath(b)) && readFileSync(store.manifestPath(a)).equals(before));
  assert.equal(meta.readMeta(CHILD).state, 'live');
});
