import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync, lstatSync, readlinkSync, renameSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
const agentsRoot = sandbox('agent-tree-area-return-model-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const { state, meta, model, store, scan, apply, commands, outcome, LEAD, CHILD, OTHER, OUTSIDER, hashOf, freshTree, createNode, writeNote, callCommand, nextOperationId } = fx;

const codeOne = (error) => error instanceof state.EngineDie && error.code === 1;
const passportPath = (address) => join(state.AGENTS_ROOT, '_meta', ...address.split('/'), 'passport.json');
const nodeJsonPath = (address) => join(state.AGENTS_ROOT, ...address.split('/'), 'node.json');
const cellNotes = (address) => join(state.AGENTS_ROOT, ...address.split('/'), 'notes');

function rawPlan({ id = nextOperationId(), specialist = CHILD, parent = LEAD, topic = 'Area topic', notes } = {}) {
  return {
    operation_id: id, specialist, parent, topic,
    selected_notes: notes ?? [
      { path: 'topic.md', sha256: hashOf('x'), destination: null },
      { path: 'details.md', sha256: hashOf('y'), destination: 'returned/details.md' },
    ],
  };
}
const mkPlan = (overrides) => model.normalizeReturnPlan(rawPlan(overrides));
const diesOne = (fn) => assert.throws(fn, codeOne);
const codes = (result) => result.findings.map((f) => f.code);

// Recursive snapshot of the sandbox tree: file hashes plus junction/link targets.
function treeSnapshot() {
  const rows = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch { rows.push(`err:${relative(state.AGENTS_ROOT, dir)}`); return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) rows.push(`link:${relative(state.AGENTS_ROOT, full)}:${readlinkSync(full)}`);
      else if (entry.isDirectory()) walk(full);
      else rows.push(`f:${relative(state.AGENTS_ROOT, full)}:${hashOf(readFileSync(full))}`);
    }
  };
  walk(state.AGENTS_ROOT);
  return rows.join('\n');
}

test('normalizeReturnPlan accepts a valid plan and hashes it stably', () => {
  const raw = rawPlan();
  const plan = model.normalizeReturnPlan(raw);
  assert.deepEqual(plan, raw);
  const digest = model.returnPlanSha256(plan);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(model.returnPlanSha256(mkPlan({ topic: 'Other topic' })), digest);
});

test('normalizeReturnPlan rejects structurally invalid plans', () => {
  diesOne(() => model.normalizeReturnPlan(null));
  diesOne(() => model.normalizeReturnPlan([]));
  const missing = rawPlan(); delete missing.topic;
  diesOne(() => model.normalizeReturnPlan(missing));
  const unknown = rawPlan(); unknown.extra = 1;
  diesOne(() => model.normalizeReturnPlan(unknown));
  diesOne(() => model.normalizeReturnPlan({ ...rawPlan(), selected_notes: 'nope' }));
  diesOne(() => model.normalizeReturnPlan({ ...rawPlan(), notes: undefined, selected_notes: Array.from({ length: 8 }, (_, i) => ({ path: `n${i}.md`, sha256: hashOf(String(i)), destination: null })) }));
  diesOne(() => model.normalizeReturnPlan({ ...rawPlan(), selected_notes: ['x'] }));
  diesOne(() => model.normalizeReturnPlan({ ...rawPlan(), selected_notes: [{ path: 'a.md', sha256: hashOf('a'), destination: null, extra: 1 }] }));
});

test('notePath rejects each unsafe relative path shape', () => {
  for (const bad of ['/abs', '../x', 'a\\b', 'C:' + '/x', 'a:b', 'a//b', '.', 'x/./y', 'x%y', 'x?y', 'x#y']) {
    diesOne(() => model.notePath(bad));
  }
  diesOne(() => model.normalizeReturnPlan(rawPlan({ notes: [{ path: '../x', sha256: hashOf('x'), destination: null }] })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ notes: [{ path: 'a.md', sha256: 'nothex', destination: null }] })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ notes: [{ path: 'a.md', sha256: hashOf('a'), destination: '/abs' }] })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ notes: [
    { path: 'Topic.md', sha256: hashOf('a'), destination: null },
    { path: 'topic.md', sha256: hashOf('b'), destination: null },
  ] })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ notes: [
    { path: 'a.md', sha256: hashOf('a'), destination: 'Out.md' },
    { path: 'b.md', sha256: hashOf('b'), destination: 'out.md' },
  ] })));
});

test('identity fields and addresses are validated', () => {
  diesOne(() => model.normalizeReturnPlan(rawPlan({ specialist: '', parent: LEAD })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ specialist: CHILD, parent: '' })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ specialist: CHILD, parent: OTHER })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ id: 'not-a-uuid' })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ topic: '' })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ topic: ' padded' })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ topic: 'line\nbreak' })));
  diesOne(() => model.normalizeReturnPlan(rawPlan({ topic: 'x'.repeat(201) })));
  diesOne(() => model.plainText('ok\u0007', 'topic', 200));
  assert.equal(model.plainText('fine', 'topic', 200), 'fine');
});

const ident = { address: CHILD, role: 'role-x', token: 'tok' };
test('validIdentity accepts exactly the canonical identity shape', () => {
  assert.equal(model.validIdentity(ident, CHILD), true);
  assert.equal(model.validIdentity(null, CHILD), false);
  assert.equal(model.validIdentity([ident], CHILD), false);
  assert.equal(model.validIdentity({ ...ident, extra: 1 }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, address: OTHER }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, role: '' }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, role: 'r'.repeat(1001) }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, token: '' }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, token: 't'.repeat(201) }, CHILD), false);
  assert.equal(model.validIdentity({ ...ident, token: 'bad\u0001' }, CHILD), false);
  assert.equal(model.sameIdentity(ident, { ...ident }), true);
  assert.equal(model.sameIdentity(ident, { ...ident, token: 'other' }), false);
  assert.equal(model.sameIdentity(null, ident), false);
});

test('markdown escaping and agent links round-trip safely', () => {
  assert.equal(model.markdownText('a*b'), 'a\\*b');
  assert.equal(model.markdownText('x\u0001y'), 'x\\u0001y');
  assert.equal(model.markdownText('a\u007fb'), 'a\\u007fb');
  assert.equal(model.agentLink('a b/c'), 'agent:a%20b/c');
  assert.equal(model.decodeAgentLink(model.agentLink(CHILD)), CHILD);
  assert.equal(model.decodeAgentLink(null), null);
  assert.equal(model.decodeAgentLink('x:lead'), null);
  assert.equal(model.decodeAgentLink('agent:%2'), null);
  assert.equal(model.decodeAgentLink('agent:../x'), null);
  assert.equal(model.decodeAgentLink('agent:_meta'), null);
  assert.equal(model.encodeNotePath('a b/c.md'), 'a%20b/c.md');
  assert.equal(model.decodeNotePath(model.encodeNotePath('a b/c.md')), 'a b/c.md');
  assert.equal(model.decodeNotePath(null), null);
  assert.equal(model.decodeNotePath('%2'), null);
  assert.equal(model.decodeNotePath('%2e%2e/x'), null);
});

test('ownerMapBytes emits only returned notes and parseReturnMap round-trips', () => {
  const plan = mkPlan();
  const bytes = model.ownerMapBytes(plan);
  const text = bytes.toString('utf8');
  assert.ok(text.startsWith(`<!-- area-return:${plan.operation_id}:`));
  assert.ok(text.includes(`- returned/details.md ${hashOf('y')}`));
  assert.ok(!text.includes('- topic.md'));
  assert.deepEqual(model.parseReturnMap(bytes), {
    id: plan.operation_id, planSha256: model.returnPlanSha256(plan),
    parent: LEAD, specialist: CHILD,
    notes: [{ path: 'returned/details.md', sha256: hashOf('y') }],
  });
});

test('a plan with zero returned notes parses to an empty notes list', () => {
  const plan = mkPlan({ notes: [{ path: 'a.md', sha256: hashOf('a'), destination: null }] });
  assert.deepEqual(model.parseReturnMap(model.ownerMapBytes(plan)).notes, []);
});

test('parseReturnMap returns null for non-map bytes', () => {
  assert.equal(model.parseReturnMap(null), null);
  assert.equal(model.parseReturnMap(undefined), null);
  assert.equal(model.parseReturnMap(Buffer.from('not a map')), null);
});

test('damaged markers and links degrade to invalid', () => {
  const good = model.ownerMapBytes(mkPlan()).toString('utf8');
  const badId = good.replace(/area-return:[0-9a-f-]{36}/, `area-return:${'z'.repeat(36)}`);
  assert.deepEqual(model.parseReturnMap(Buffer.from(badId)), { invalid: true });
  const badHash = good.replace(/:[0-9a-f]{64} -->/, ':zz -->');
  assert.deepEqual(model.parseReturnMap(Buffer.from(badHash)), { invalid: true });
  const noOwner = good.replace(/^Owner: .*\r?\n/m, '');
  assert.deepEqual(model.parseReturnMap(Buffer.from(noOwner)), { invalid: true });
  const noFormer = good.replace(/^Former specialist: .*\r?\n/m, '');
  assert.deepEqual(model.parseReturnMap(Buffer.from(noFormer)), { invalid: true });
  assert.deepEqual(model.parseReturnMap(Buffer.from(good.replace('agent:lead', 'agent:%2'))), { invalid: true });
  assert.deepEqual(model.parseReturnMap(Buffer.from(good.replace('agent:lead', 'agent:..%2F..'))), { invalid: true });
  const markerOnly = `<!-- area-return:${nextOperationId()}:${hashOf('p')} -->\n# Area owner: t\n\nFormer specialist: [${CHILD}](${model.agentLink(CHILD)})\n`;
  assert.deepEqual(model.parseReturnMap(Buffer.from(markerOnly)), { invalid: true });
});

test('note lines are validated: shape, encoding, traversal, duplicates', () => {
  const head = `<!-- area-return:${nextOperationId()}:${hashOf('p')} -->\n# Area owner: t\n\nOwner: [${LEAD}](${model.agentLink(LEAD)})\nFormer specialist: [${CHILD}](${model.agentLink(CHILD)})\nReturned notes:\n`;
  const map = (notes) => model.parseReturnMap(Buffer.from(head + notes));
  assert.deepEqual(map('- nothash\n'), { invalid: true });
  assert.deepEqual(map('- %2 0000000000000000000000000000000000000000000000000000000000000000\n'), { invalid: true });
  assert.deepEqual(map('- %2e%2e%2Fx 0000000000000000000000000000000000000000000000000000000000000000\n'), { invalid: true });
  const dup = `- A%2Eb.md ${hashOf('a')}\n- a.b.md ${hashOf('b')}\n`;
  assert.deepEqual(map(dup), { invalid: true });
  const valid = `\n- a%20b%2Fc.md ${hashOf('a')}\n\n- d.md ${hashOf('d')}\n`;
  assert.deepEqual(map(valid).notes, [
    { path: 'a b/c.md', sha256: hashOf('a') },
    { path: 'd.md', sha256: hashOf('d') },
  ]);
});

test('special markdown in topic and addresses stays parseable', () => {
  const plan = mkPlan({ topic: 'A *b* [x] (y) #tag!', notes: [{ path: 'a.md', sha256: hashOf('a'), destination: 'r/a.md' }] });
  const parsed = model.parseReturnMap(model.ownerMapBytes(plan));
  assert.equal(parsed.parent, LEAD);
  assert.equal(parsed.specialist, CHILD);
  assert.deepEqual(parsed.notes, [{ path: 'r/a.md', sha256: hashOf('a') }]);
});

test('readReturnIdentity establishes a live passport identity', () => {
  freshTree();
  for (const address of [LEAD, CHILD]) {
    const found = scan.readReturnIdentity(address);
    assert.equal(found.problem, null);
    assert.deepEqual(found.identity, {
      address, role: meta.readMeta(address).role, token: meta.readMeta(address).node_id,
    });
  }
});

test('a missing passport reads as a missing specialist', () => {
  freshTree();
  createNode('lead/missingpass', { parent: LEAD });
  rmSync(passportPath('lead/missingpass'));
  const found = scan.readReturnIdentity('lead/missingpass');
  assert.equal(found.problem, 'missing');
  const result = scan.scanReturn({ address: 'lead/missingpass', notes: [] });
  assert.ok(codes(result).includes('specialist_missing'));
});

test('a retired specialist reads as missing', () => {
  freshTree();
  createNode('lead/retired', { parent: LEAD, state: 'retired' });
  assert.equal(scan.readReturnIdentity('lead/retired').problem, 'missing');
  assert.ok(codes(scan.scanReturn({ address: 'lead/retired', notes: [] })).includes('specialist_missing'));
});

test('a passport leaf directory is unsafe', () => {
  freshTree();
  createNode('lead/dirpass', { parent: LEAD });
  rmSync(passportPath('lead/dirpass'));
  mkdirSync(passportPath('lead/dirpass'));
  const found = scan.readReturnIdentity('lead/dirpass');
  assert.equal(found.problem, 'unsafe');
  assert.ok(found.unsafePath.endsWith('passport.json'));
  assert.ok(codes(scan.scanReturn({ address: 'lead/dirpass', notes: [] })).includes('unsafe_path'));
});

test('a junctioned passport ancestor is unsafe', () => {
  freshTree();
  const address = 'lead/linkedpass';
  createNode(address, { parent: LEAD });
  const metaDir = join(state.AGENTS_ROOT, '_meta', 'lead', 'linkedpass');
  const real = `${metaDir}-real`;
  renameSync(metaDir, real);
  symlinkSync(real, metaDir, 'junction');
  const found = scan.readReturnIdentity(address);
  assert.equal(found.problem, 'unsafe');
  assert.equal(found.unsafePath, '_meta/lead/linkedpass');
  assert.ok(codes(scan.scanReturn({ address, notes: [] })).includes('unsafe_path'));
});

test('a corrupt node.json conflicts', () => {
  freshTree();
  const address = 'lead/corruptprofile';
  createNode(address, { parent: LEAD });
  writeFileSync(nodeJsonPath(address), '{bad');
  assert.equal(scan.readReturnIdentity(address).problem, 'conflicting');
  assert.ok(codes(scan.scanReturn({ address, notes: [] })).includes('specialist_missing'));
});

test('an unknown profile schema conflicts', () => {
  freshTree();
  const address = 'lead/newschema';
  const nodeId = createNode(address, { parent: LEAD });
  writeFileSync(nodeJsonPath(address), `${JSON.stringify({ schema_version: 9, id: nodeId, role: `role-${address}`, state: 'active' })}\n`);
  assert.equal(scan.readReturnIdentity(address).problem, 'conflicting');
});

test('a profile id mismatch conflicts', () => {
  freshTree();
  const address = 'lead/idmismatch';
  createNode(address, { parent: LEAD });
  writeFileSync(nodeJsonPath(address), `${JSON.stringify({ schema_version: 1, id: '5b000000-0000-4000-8000-00000000005b', role: `role-${address}`, state: 'active' })}\n`);
  assert.equal(scan.readReturnIdentity(address).problem, 'conflicting');
});

test('a profile role mismatch conflicts', () => {
  freshTree();
  const address = 'lead/rolemismatch';
  const nodeId = createNode(address, { parent: LEAD });
  writeFileSync(nodeJsonPath(address), `${JSON.stringify({ schema_version: 1, id: nodeId, role: 'other-role', state: 'active' })}\n`);
  assert.equal(scan.readReturnIdentity(address).problem, 'conflicting');
});

test('a retired profile with a live passport conflicts', () => {
  freshTree();
  const address = 'lead/stateretired';
  const nodeId = createNode(address, { parent: LEAD });
  writeFileSync(nodeJsonPath(address), `${JSON.stringify({ schema_version: 1, id: nodeId, role: `role-${address}`, state: 'retired' })}\n`);
  assert.equal(scan.readReturnIdentity(address).problem, 'conflicting');
});

test('a node.json directory is unsafe', () => {
  freshTree();
  const address = 'lead/dirprofile';
  createNode(address, { parent: LEAD });
  rmSync(nodeJsonPath(address));
  mkdirSync(nodeJsonPath(address));
  const found = scan.readReturnIdentity(address);
  assert.equal(found.problem, 'unsafe');
  assert.ok(found.unsafePath.endsWith('node.json'));
});

test('a junctioned node.json is unsafe', () => {
  freshTree();
  const address = 'lead/linkprofile';
  createNode(address, { parent: LEAD });
  rmSync(nodeJsonPath(address));
  symlinkSync(join(state.AGENTS_ROOT, OTHER), nodeJsonPath(address), 'junction');
  const found = scan.readReturnIdentity(address);
  assert.equal(found.problem, 'unsafe');
  assert.ok(found.unsafePath.endsWith('node.json'));
});

test('born-based identity is a valid fallback', () => {
  freshTree();
  const address = 'lead/bornonly';
  createNode(address, { parent: LEAD, id: false, nodeProfile: false });
  const found = scan.readReturnIdentity(address);
  assert.equal(found.problem, null);
  assert.ok(found.identity.token.startsWith('born:'));
  assert.ok(!codes(scan.scanReturn({ address, notes: [] })).includes('specialist_missing'));
});

test('a node with no identity at all is missing', () => {
  freshTree();
  const address = 'lead/noid';
  meta.writeMeta(address, {
    address, role: 'r', parent: LEAD, children: [], contacts: [], limits: {},
    pending_requests: [], state: 'live', ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  mkdirSync(cellNotes(address), { recursive: true });
  assert.equal(scan.readReturnIdentity(address).problem, 'no_identity');
  assert.ok(codes(scan.scanReturn({ address, notes: [] })).includes('specialist_missing'));
});

test('scanReturn classifies copy, identical and conflicting notes', () => {
  freshTree();
  writeNote(CHILD, 'parent-note.md', 'child version\n');
  writeNote(LEAD, 'same.md', 'shared\n');
  writeNote(CHILD, 'same.md', 'shared\n');
  const result = scan.scanReturn({ address: CHILD, notes: ['topic.md', 'details.md', 'parent-note.md', 'same.md'] });
  assert.deepEqual(result.notes.map((n) => n.action), ['copy', 'copy', 'conflict', 'identical']);
  assert.deepEqual(result.notes.map((n) => n.path), ['topic.md', 'details.md', 'parent-note.md', 'same.md']);
  const conflict = result.findings.find((f) => f.code === 'note_conflict');
  assert.equal(conflict.path, 'lead/notes/parent-note.md');
  assert.equal(conflict.address, LEAD);
  assert.deepEqual(codes(result), ['note_conflict']);
  assert.equal(result.parent, LEAD);
  assert.equal(result.specialist, CHILD);
  assert.ok(result.topic.length > 0);
  assert.equal(result.specialistIdentity.address, CHILD);
  assert.equal(result.parentIdentity.address, LEAD);
});

test('onConflict skip turns conflicts into skipped rows', () => {
  freshTree();
  writeNote(CHILD, 'parent-note.md', 'child version\n');
  const result = scan.scanReturn({ address: CHILD, notes: ['parent-note.md'], onConflict: 'skip' });
  assert.deepEqual(result.notes.map((n) => [n.action, n.destination]), [['skip', null]]);
  assert.deepEqual(codes(result), []);
});

test('resolve renames, skips and detects duplicate destinations', () => {
  freshTree();
  writeNote(LEAD, 'alt.md', 'parent alt\n');
  const renamed = scan.scanReturn({ address: CHILD, notes: ['details.md'], resolve: new Map([['details.md', { action: 'path', destination: 'alt.md' }]]) });
  assert.equal(renamed.notes[0].action, 'conflict');
  assert.equal(renamed.findings.find((f) => f.code === 'note_conflict').path, 'lead/notes/alt.md');
  const skipped = scan.scanReturn({ address: CHILD, notes: ['details.md'], resolve: new Map([['details.md', { action: 'skip' }]]) });
  assert.equal(skipped.notes[0].action, 'skip');
  const dup = scan.scanReturn({ address: CHILD, notes: ['topic.md', 'details.md'], resolve: new Map([['details.md', { action: 'path', destination: 'topic.md' }]]) });
  assert.deepEqual(codes(dup), ['duplicate_destination']);
  assert.equal(dup.notes[1].action, 'conflict');
});

test('scan input validation dies with code 1', () => {
  freshTree();
  diesOne(() => scan.scanReturn({ address: CHILD, notes: [], onConflict: 'nope' }));
  diesOne(() => scan.scanReturn({ address: CHILD, notes: [], resolve: {} }));
  diesOne(() => scan.scanReturn({ address: CHILD, notes: [], resolve: new Map([['unselected.md', { action: 'skip' }]]) }));
  diesOne(() => scan.scanReturn({ address: CHILD, notes: [], resolve: new Map([['topic.md', { action: 'bogus' }]]) }));
  diesOne(() => scan.scanReturn({ address: CHILD, notes: Array.from({ length: 8 }, (_, i) => `n${i}.md`) }));
});

test('missing, non-file and junctioned sources are refused per row', () => {
  freshTree();
  mkdirSync(join(cellNotes(OTHER), 'target'), { recursive: true });
  symlinkSync(join(state.AGENTS_ROOT, OTHER, 'target'), join(cellNotes(CHILD), 'linked'), 'junction');
  mkdirSync(join(cellNotes(CHILD), 'dir.md'));
  const result = scan.scanReturn({ address: CHILD, notes: ['missing.md', 'linked/secret.md', 'dir.md'] });
  const byNote = Object.fromEntries(result.notes.map((n) => [n.path, n]));
  assert.deepEqual(codes(result), ['unsafe_path', 'unsafe_path', 'note_missing']);
  assert.equal(byNote['missing.md'].action, 'blocked');
  assert.equal(byNote['missing.md'].sha256, null);
  for (const path of ['linked/secret.md', 'dir.md']) {
    assert.equal(byNote[path].action, 'blocked');
    assert.equal(byNote[path].sha256, null);
  }
  assert.ok(result.findings.some((f) => f.code === 'unsafe_path' && f.note === 'linked/secret.md'));
});

test('unsafe parent destinations (directory or junction ancestor) block rows', () => {
  freshTree();
  mkdirSync(join(cellNotes(LEAD), 'topic.md'));
  symlinkSync(join(state.AGENTS_ROOT, OTHER), join(cellNotes(LEAD), 'linked2'), 'junction');
  const dirResult = scan.scanReturn({ address: CHILD, notes: ['topic.md'] });
  assert.deepEqual(codes(dirResult), ['unsafe_path']);
  assert.equal(dirResult.notes[0].action, 'blocked');
  const linkResult = scan.scanReturn({ address: CHILD, notes: ['topic.md'], resolve: new Map([['topic.md', { action: 'path', destination: 'linked2/x.md' }]]) });
  assert.deepEqual(codes(linkResult), ['unsafe_path']);
  assert.equal(linkResult.notes[0].action, 'blocked');
});

test('root areas and mismatched targets are not direct parents', () => {
  freshTree();
  const fromRoot = scan.scanReturn({ address: LEAD, notes: ['parent-note.md'] });
  assert.deepEqual(codes(fromRoot), ['not_direct_parent']);
  assert.deepEqual(fromRoot.notes, []);
  assert.equal(fromRoot.parent, null);
  const toMismatch = scan.scanReturn({ address: CHILD, to: OTHER, notes: [] });
  const mismatch = toMismatch.findings.find((f) => f.code === 'not_direct_parent');
  assert.equal(mismatch.ref, OTHER);
});

test('return preview renders notes and summary and writes nothing', () => {
  freshTree();
  const before = treeSnapshot();
  const run = callCommand({ argv: ['return', 'preview', CHILD], flags: { notes: 'topic.md,details.md' }, caller: CHILD });
  assert.equal(run.error, null);
  assert.ok(run.lines[0].includes('Area return preview'));
  assert.ok(run.lines.includes('Notes:'));
  assert.ok(run.lines.some((line) => line.includes('[copy]')));
  assert.ok(run.lines.some((line) => line.includes('0 blocker(s)')));
  assert.equal(run.result.scope, CHILD);
  assert.equal(run.result.specialist, CHILD);
  assert.equal(run.result.parent, LEAD);
  assert.equal(run.result.notes.length, 2);
  assert.deepEqual(run.machine.reason_code, 'area_return_preview_ok');
  assert.equal(run.machine.exit_code, 0);
  assert.equal(existsSync(join(state.AGENTS_ROOT, '_meta', 'area-returns')), false);
  assert.equal(treeSnapshot(), before);
});

test('preview with no notes says so and json mode emits the document', () => {
  freshTree();
  const text = callCommand({ argv: ['return', 'preview', CHILD], caller: CHILD });
  assert.equal(text.error, null);
  assert.ok(text.lines.includes('Notes: (none selected)'));
  const json = callCommand({ argv: ['return', 'preview', CHILD], flags: { json: true }, caller: CHILD });
  assert.equal(json.error, null);
  const doc = JSON.parse(json.lines[0]);
  assert.equal(doc.scope, CHILD);
  assert.equal(doc.parent, LEAD);
  assert.deepEqual(doc.notes, []);
  assert.deepEqual(doc.findings, []);
});

test('preview blockers refuse with exit 4 in text and json modes', () => {
  freshTree();
  writeNote(CHILD, 'parent-note.md', 'child version\n');
  const run = callCommand({ argv: ['return', 'preview', CHILD], flags: { notes: 'parent-note.md' }, caller: CHILD });
  assert.ok(run.error instanceof state.EngineDie);
  assert.equal(run.error.code, 4);
  assert.ok(run.lines.some((line) => line.includes('note_conflict (error)')));
  assert.ok(run.lines.some((line) => line.includes('Refused: area_return_preview_blockers_present')));
  assert.equal(run.machine.reason_code, 'area_return_preview_blockers_present');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.work_started, false);
  const json = callCommand({ argv: ['return', 'preview', CHILD], flags: { notes: 'parent-note.md', json: true }, caller: CHILD });
  assert.equal(json.error.code, 4);
  const doc = JSON.parse(json.lines[0]);
  assert.equal(doc.notes.length, 1);
  assert.deepEqual(doc.findings.map((f) => f.code), ['note_conflict']);
  assert.equal(doc.refusal, undefined);
});

test('preview scoping and grammar errors die with code 1', () => {
  freshTree();
  const outsider = callCommand({ argv: ['return', 'preview', CHILD], caller: OTHER });
  assert.ok(outsider.error instanceof state.EngineDie);
  assert.equal(outsider.error.code, 1);
  assert.match(outsider.error.message, /outside your subtree/);
  assert.equal(callCommand({ argv: ['return', 'preview', '../x'], caller: CHILD }).error?.code, 1);
  assert.equal(callCommand({ argv: ['return', 'preview', CHILD, 'extra'], caller: CHILD }).error?.code, 1);
});

test('all scanning and previews are read-only: the tree snapshot never changes', () => {
  freshTree();
  const before = treeSnapshot();
  scan.scanReturn({ address: CHILD, notes: ['topic.md', 'details.md', 'parent-note.md'] });
  scan.scanReturn({ address: LEAD, notes: [] });
  scan.scanReturn({ address: CHILD, to: OTHER, notes: [] });
  scan.readReturnIdentity(CHILD);
  callCommand({ argv: ['return', 'preview', CHILD], flags: { notes: 'topic.md' }, caller: CHILD });
  callCommand({ argv: ['return', 'preview', CHILD], caller: CHILD });
  assert.equal(existsSync(join(state.AGENTS_ROOT, '_meta', 'area-returns')), false);
  assert.equal(treeSnapshot(), before);
});
