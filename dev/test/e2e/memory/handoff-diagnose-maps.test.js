// #44 phase 2: owner-map and private-state coverage for `area handoff diagnose`.
// Owner maps are read from the portable notes tree, so their link shapes, the handoff copy
// directories they point at, and the private `_meta/area-handoffs` manifests are exercised
// here with mutated fixtures (hand-written maps, junctioned directories, real finalized
// maps). Lifecycle/copy decay and output contracts live in handoff-diagnose.test.js and
// area-handoff-diagnose-clone.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-handoff-diagnose-maps-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const diagnose = await import('../../../../skills/agent-new/assets/lib/views/cold/diagnose.js');
const outcome = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const LEAD = 'map-lead';
const CHILD = `${LEAD}/specialist`;
const CHILD2 = `${LEAD}/second`;
const OTHER = 'map-other';
const TOPIC = 'API compatibility';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const FAKE_HASH = 'a'.repeat(64);
const NOTE = '# Compatibility\n\nPreserve the stable response shape.\n';
const ABSENT = /absence of private state is not evidence of staleness/;
let nextId = 0;
const newId = () => `20000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
let nextNodeId = 0;
const newNodeId = () => `35000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;

function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
function asOwner(fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  delete process.env.AGENT_TREE_CALLER;
  try { return fn(); }
  finally { if (previous !== undefined) process.env.AGENT_TREE_CALLER = previous; }
}
function diagnoseOnce({ address = null, caller = null } = {}) {
  const previousArgs = state.args._;
  const lines = [], events = [];
  const restoreObserver = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = ['handoff', 'diagnose', ...(address ? [address] : [])];
  delete state.args.json;
  let error = null, result = null;
  try { result = diagnose.cmdHandoffDiagnose({ caller: caller ? { agent: caller } : null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog;
    restoreObserver();
    state.args._ = previousArgs;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const findingsOf = (run) => run.result?.findings ?? run.machine?.findings ?? [];
const codesOf = (run) => findingsOf(run).map((f) => f.code);
const findingsWithCode = (run, code) => findingsOf(run).filter((f) => f.code === code);

function createNode(address, { parent, children = [], id } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const nodeId = id ?? newNodeId(); // one consistent identity: passport meta id == node.json profile id
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: {}, pending_requests: [],
    state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: nodeId,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(join(cell, 'notes'), { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: nodeId, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function setupParties() {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(LEAD, { children: ['specialist', 'second'] });
  createNode(CHILD);
  createNode(CHILD2);
  writeFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), NOTE);
}
// A hand-written owner map: marker comment plus one Markdown link, exactly the
// two shapes diagnose must understand (agent: with encoded parts, or relative).
// The marker ID and the link target share one `id` unless a test deliberately splits them.
function writeMap({ id = newId(), link = null, sender = LEAD, name = null, heading = null, specialistLink = null, label = 'x' } = {}) {
  const dir = join(agentsRoot, ...sender.split('/'), 'notes', 'area-handoffs');
  mkdirSync(dir, { recursive: true });
  const target = specialistLink ?? link;
  if (target === null) throw new Error('writeMap needs a link');
  const headingLine = heading === null ? '# Area owner: t' : heading;
  const mapName = name ?? `${id}.md`;
  const bytes = `<!-- area-handoff:${id}:${FAKE_HASH} -->\n${headingLine}\n\nSpecialist: [${label}](${target})\n`;
  writeFileSync(join(dir, mapName), bytes);
  return id;
}
function copyDir(address, id, files = ['topic.md']) {
  const dir = join(agentsRoot, ...address.split('/'), 'notes', '.handoff', id);
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), NOTE);
  return dir;
}
function junction(from, to) {
  try { symlinkSync(to, from, 'junction'); }
  catch (error) {
    // Junctions need no elevated symlink privilege on Windows; fail rather than silently omit link coverage.
    throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`);
  }
}
const agentLink = (address) => `agent:${address.split('/').map(encodeURIComponent).join('%2F')}`;
const copyLink = (address, id) => `../../../${address}/notes/.handoff/${id}/`;
// A real, terminal handoff (prepare → receipt → phases → finalize) with matching copies.
function completeHandoff({ id = newId(), recipient = CHILD, topic = TOPIC } = {}) {
  const input = {
    operation_id: id, sender: LEAD, recipient, topic, overview: `Overview for ${recipient}.`,
    boundaries: ['API behavior only'], selected_notes: [{ path: 'topic.md', sha256: HASH(NOTE) }],
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoff(input)).status, 'awaiting_receipt');
  assert.equal(withCaller(recipient, () => handoff.recordHandoffReceipt(id, 'accepted')).status, 'accepted');
  for (const phase of ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']) {
    asOwner(() => handoff.recordHandoffPhase(id, phase));
  }
  assert.equal(asOwner(() => handoff.finalizeHandoff(id)).progress.owner_map_done, true);
  const stored = withCaller(LEAD, () => handoff.readHandoff(id));
  for (const item of stored.selected_notes) {
    const copy = join(agentsRoot, ...stored.recipient.split('/'), 'notes', '.handoff', stored.operation_id, ...item.path.split('/'));
    mkdirSync(join(copy, '..'), { recursive: true });
    writeFileSync(copy, readFileSync(join(agentsRoot, LEAD, 'notes', ...item.path.split('/'))));
  }
  return stored;
}

test('the real finalized owner map (published relative link) diagnoses clean', () => {
  setupParties();
  const stored = completeHandoff({});
  assert.match(readFileSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${stored.operation_id}.md`), 'utf8'),
    /Specialist: \[[^\]]*\]\(\.\.\/\.\.\//, 'the published map really uses a ../../ relative link');
  const run = diagnoseOnce({});
  assert.deepEqual(codesOf(run), [], 'the published ../../ link resolves to the copy directory without findings');
  assert.equal(run.error, null);
});

test('agent: links: a live specialist passes, a retired one is owner_specialist_missing', () => {
  setupParties();
  writeMap({ link: agentLink(CHILD) });
  writeMap({ link: agentLink(`${LEAD}/ghost`) });
  const run = diagnoseOnce({});
  assert.deepEqual([...new Set(codesOf(run))].sort(), ['owner_specialist_missing', 'private_state_absent']);
  const missing = findingsWithCode(run, 'owner_specialist_missing')[0];
  assert.equal(missing.recipient, `${LEAD}/ghost`);
  assert.equal(missing.sender, LEAD);
  assert.equal(missing.severity, 'warn');
});

test('malformed or escaping agent links are unsafe_path, never decoded into a traversal', () => {
  setupParties();
  writeMap({ link: 'agent:%2' }); // decode failure
  writeMap({ link: 'agent:..%2F..%2Foutside' }); // decodes to a traversal, refused by safeAddress
  const run = diagnoseOnce({});
  const unsafe = findingsWithCode(run, 'unsafe_path');
  assert.equal(unsafe.length, 2);
  for (const finding of unsafe) {
    assert.equal(finding.severity, 'error');
    assert.match(finding.detail, /traversal is refused/);
  }
  assert.ok(codesOf(run).every((code) => ['private_state_absent', 'unsafe_path'].includes(code)),
    'no decoded address, recipient or path from an unsafe link is echoed');
});

test('a relative link that escapes .agents is unsafe_path; one inside but foreign is silently not a handoff shape', () => {
  setupParties();
  writeMap({ id: newId(), link: '../../../../../../../../../../outside.md' }); // escapes the agents root
  writeMap({ id: newId(), link: 'plain.md' }); // foreign relative link: neither published shape
  writeMap({ id: newId(), link: 'https://example.invalid/x' }); // foreign scheme
  writeMap({ id: newId(), link: '/absolute/path' }); // absolute
  writeMap({ id: newId(), link: 'a\\b' }); // backslash
  const run = diagnoseOnce({});
  const unsafe = findingsWithCode(run, 'unsafe_path');
  assert.equal(unsafe.length, 1, 'only the escaping link is refused');
  assert.match(unsafe[0].detail, /traversal is refused/);
  assert.deepEqual([...new Set(codesOf(run))].sort(), ['private_state_absent', 'unsafe_path']);
});

test('copy-directory links: populated passes, missing/empty/deep-empty is handoff_copy_missing', () => {
  setupParties();
  // The marker ID and the link target directory must be the same operation ID.
  const good = writeMap({ id: '30000000-0000-4000-8000-000000000001', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000001') });
  copyDir(CHILD, good);
  mkdirSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', good, 'nested'), { recursive: true });
  writeFileSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', good, 'nested', 'inner.md'), NOTE);
  const empty = writeMap({ id: '30000000-0000-4000-8000-000000000002', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000002') });
  mkdirSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', empty), { recursive: true });
  const missing = writeMap({ id: '30000000-0000-4000-8000-000000000003', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000003') });
  const deep = writeMap({ id: '30000000-0000-4000-8000-000000000004', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000004') });
  let dir = join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', deep);
  for (let level = 0; level < 10; level++) { dir = join(dir, `level${level}`); mkdirSync(dir, { recursive: true }); }
  const run = diagnoseOnce({});
  const copyMissing = findingsWithCode(run, 'handoff_copy_missing');
  assert.deepEqual(new Set(copyMissing.map((f) => f.operation_id)), new Set([empty, missing, deep]),
    'empty, missing and exhausted-depth copy directories are all reported');
  for (const finding of copyMissing) {
    assert.equal(finding.recipient, CHILD);
    assert.match(finding.path, /\.handoff\/30000000-0000-4000-8000-\d{12}\/$/);
  }
  assert.equal(findingsWithCode(run, 'unsafe_path').length, 0);
});

test('symlinked copy paths are unsafe_path: the target directory, a file inside, a copy-file junction, or a nested link', () => {
  setupParties();
  const id = writeMap({ id: '30000000-0000-4000-8000-000000000011', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000011') });
  const dir = join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', id);
  mkdirSync(join(dir, '..'), { recursive: true });
  junction(dir, join(agentsRoot, ...CHILD2.split('/'))); // the copy directory itself is a link
  const fileId = writeMap({ id: '30000000-0000-4000-8000-000000000012', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000012') });
  const fileDir = copyDir(CHILD, fileId, []);
  junction(join(fileDir, 'linked.md'), join(agentsRoot, ...CHILD2.split('/'))); // a link inside the copy dir
  // A link nested BELOW the copy directory must propagate out of the recursive scan too.
  const nestedId = writeMap({ id: '30000000-0000-4000-8000-000000000013', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000013') });
  const nestedDir = copyDir(CHILD, nestedId, []);
  mkdirSync(join(nestedDir, 'deep'), { recursive: true });
  junction(join(nestedDir, 'deep', 'linked.md'), join(agentsRoot, ...CHILD2.split('/')));
  const run = diagnoseOnce({});
  const unsafe = findingsWithCode(run, 'unsafe_path');
  assert.equal(unsafe.length, 3, 'the nested symlink refusal propagates (not reported as a missing copy)');
  for (const finding of unsafe) assert.match(finding.detail, /unsafe or symlinked handoff copy path/);
  assert.equal(findingsWithCode(run, 'handoff_copy_missing').length, 0, 'no nested link is downgraded to a missing copy');
  assert.deepEqual([...new Set(codesOf(run))].sort(), ['private_state_absent', 'unsafe_path']);
});

test('private_state_absent carries info severity and never claims staleness, from maps and from copies', () => {
  setupParties();
  const id = writeMap({ link: agentLink(CHILD) });
  copyDir(CHILD2, '40000000-0000-4000-8000-000000000021'); // portable copies with no manifest
  mkdirSync(join(agentsRoot, ...CHILD2.split('/'), 'notes', '.handoff', 'not-a-uuid'), { recursive: true });
  const run = diagnoseOnce({});
  const absent = findingsWithCode(run, 'private_state_absent');
  assert.equal(absent.length, 2);
  for (const finding of absent) {
    assert.equal(finding.severity, 'info');
    assert.match(finding.detail, ABSENT);
    assert.equal(/stale(?!ness)/.test(finding.detail), false, 'no staleness claim');
  }
  assert.deepEqual(absent.map((f) => f.operation_id).sort(), [id, '40000000-0000-4000-8000-000000000021']);
  const fromMap = absent.find((f) => f.operation_id === id);
  assert.equal(fromMap.sender, LEAD);
  assert.match(fromMap.path, /area-handoffs\/[^/]+\.md$/);
  const fromCopy = absent.find((f) => f.operation_id === '40000000-0000-4000-8000-000000000021');
  assert.equal(fromCopy.recipient, CHILD2);
  assert.match(fromCopy.path, /\.handoff\/40000000-0000-4000-8000-000000000021\/$/);
});

test('unsafe private service paths: linked _meta, linked manifest root, unreadable manifest, non-file manifest', () => {
  setupParties();
  const metaDir = join(agentsRoot, '_meta');
  // _meta itself as a junction: passports stay reachable, manifests are refused wholesale.
  const inner = join(agentsRoot, '_meta-inner');
  cpSync(metaDir, inner, { recursive: true });
  rmSync(metaDir, { recursive: true, force: true });
  junction(metaDir, inner);
  let run = diagnoseOnce({});
  const linked = findingsWithCode(run, 'unsafe_path');
  assert.equal(linked.length, 1);
  assert.equal(linked[0].path, '_meta/area-handoffs');
  assert.match(linked[0].detail, /manifest checks are skipped/);
  assert.deepEqual(codesOf(run).filter((code) => code !== 'unsafe_path'), [], 'no manifest is read past an unsafe service path');
  rmSync(metaDir, { recursive: true, force: true });
  cpSync(inner, metaDir, { recursive: true });
  rmSync(inner, { recursive: true, force: true });

  const service = join(metaDir, 'area-handoffs');
  mkdirSync(service, { recursive: true });
  const real = join(metaDir, 'area-handoffs-real');
  cpSync(service, real, { recursive: true });
  rmSync(service, { recursive: true, force: true });
  junction(service, real);
  run = diagnoseOnce({});
  assert.deepEqual(findingsWithCode(run, 'unsafe_path').map((f) => f.path), ['_meta/area-handoffs']);
  rmSync(service, { recursive: true, force: true });
  cpSync(real, service, { recursive: true });
  rmSync(real, { recursive: true, force: true });

  writeFileSync(join(service, '50000000-0000-4000-8000-000000000031.json'), '{ not json');
  mkdirSync(join(service, '50000000-0000-4000-8000-000000000032.json')); // a directory posing as a manifest
  run = diagnoseOnce({});
  const unsafe = findingsWithCode(run, 'unsafe_path');
  assert.deepEqual(unsafe.map((f) => f.path).sort(), [
    '_meta/area-handoffs/50000000-0000-4000-8000-000000000031.json',
    '_meta/area-handoffs/50000000-0000-4000-8000-000000000032.json',
  ].sort());
  for (const finding of unsafe) assert.match(finding.detail, /private handoff (state|manifest)/);
});

test('unsafe owner-map locations: a linked map directory and a non-file map entry', () => {
  setupParties();
  const dir = join(agentsRoot, LEAD, 'notes', 'area-handoffs');
  mkdirSync(dir, { recursive: true });
  const real = join(agentsRoot, LEAD, 'notes', 'area-handoffs-real');
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, '60000000-0000-4000-8000-000000000041.md'), 'x');
  rmSync(dir, { recursive: true, force: true });
  junction(dir, real);
  let run = diagnoseOnce({});
  let unsafe = findingsWithCode(run, 'unsafe_path');
  assert.equal(unsafe.length, 1);
  assert.equal(unsafe[0].path, `${LEAD}/notes/area-handoffs`);
  // The leaf-safety check is part of the ordered ancestor walk, so the linked map DIRECTORY
  // is reported as the offending ancestor itself (the path is the same either way).
  assert.match(unsafe[0].detail, /ancestor/);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, '60000000-0000-4000-8000-000000000041.md')); // a directory posing as a map
  run = diagnoseOnce({});
  unsafe = findingsWithCode(run, 'unsafe_path');
  assert.equal(unsafe.length, 1);
  assert.equal(unsafe[0].path, `${LEAD}/notes/area-handoffs/60000000-0000-4000-8000-000000000041.md`);
  assert.match(unsafe[0].detail, /owner-map path/);
});

test('competing complete owner maps under one sender are reported with both ids and recipients', () => {
  setupParties();
  const a = completeHandoff({ id: '70000000-0000-4000-8000-000000000001', recipient: CHILD, topic: 'timeout rule' });
  const b = completeHandoff({ id: '70000000-0000-4000-8000-000000000002', recipient: CHILD2, topic: 'Timeout Rule' }); // casefolded group
  const run = diagnoseOnce({});
  const competing = findingsWithCode(run, 'competing_owners');
  assert.equal(competing.length, 1);
  const finding = competing[0];
  assert.equal(finding.sender, LEAD);
  assert.deepEqual([...finding.operation_id].sort(), [a.operation_id, b.operation_id].sort());
  assert.deepEqual([...finding.recipient].sort(), [CHILD, CHILD2].sort());
  assert.equal(finding.severity, 'warn');
  // Array pairing: each operation ID belongs to the recipient of the same map.
  const ownerOf = Object.fromEntries(finding.recipient.map((recipient, index) => [recipient, finding.operation_id[index]]));
  assert.equal(ownerOf[CHILD], a.operation_id);
  assert.equal(ownerOf[CHILD2], b.operation_id);
});

test('same-recipient maps and incomplete maps never compete', () => {
  setupParties();
  const a = completeHandoff({ id: '70000000-0000-4000-8000-000000000011', recipient: CHILD, topic: 'one owner' });
  const b = completeHandoff({ id: '70000000-0000-4000-8000-000000000012', recipient: CHILD, topic: 'one owner' });
  withCaller(LEAD, () => handoff.prepareHandoff({
    operation_id: '70000000-0000-4000-8000-000000000013', sender: LEAD, recipient: CHILD, topic: 'incomplete topic',
    overview: 'Overview.', boundaries: ['API behavior only'],
    selected_notes: [{ path: 'topic.md', sha256: HASH(NOTE) }], first_task: 'Review.',
  }));
  withCaller(LEAD, () => handoff.prepareHandoff({
    operation_id: '70000000-0000-4000-8000-000000000014', sender: LEAD, recipient: CHILD2, topic: 'incomplete topic',
    overview: 'Overview.', boundaries: ['API behavior only'],
    selected_notes: [{ path: 'topic.md', sha256: HASH(NOTE) }], first_task: 'Review.',
  }));
  const run = diagnoseOnce({});
  assert.deepEqual(findingsWithCode(run, 'competing_owners'), [],
    'two owners of the same specialist are not competing, and non-terminal maps never compete');
  assert.ok(findingsWithCode(run, 'handoff_incomplete').length >= 2);
});

test('a relative (copy-shape) link to a non-live recipient is owner_specialist_missing', () => {
  setupParties();
  const ghost = `${LEAD}/ghost`;
  const id = writeMap({ id: '30000000-0000-4000-8000-000000000031', link: copyLink(ghost, '30000000-0000-4000-8000-000000000031') });
  copyDir(CHILD, '30000000-0000-4000-8000-000000000032'); // an unrelated live copy: never mixed into the finding
  const run = diagnoseOnce({});
  const missing = findingsWithCode(run, 'owner_specialist_missing');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].recipient, ghost);
  assert.equal(missing[0].sender, LEAD);
  assert.equal(missing[0].operation_id, id);
  assert.equal(missing[0].severity, 'warn');
  // The dead recipient's (also missing) copies are still reported, but under its own ID only.
  const copy = findingsWithCode(run, 'handoff_copy_missing').find((f) => f.operation_id === id);
  assert.equal(copy.recipient, ghost);
});

test('the Specialist: line is the only source of the specialist link; a linked topic heading never substitutes', () => {
  setupParties();
  // A dead address appears only in the heading link: it must not be diagnosed.
  writeMap({ id: '30000000-0000-4000-8000-000000000041', heading: `# Area owner: [ghost](agent:${encodeURIComponent(`${LEAD}/ghost-heading`)})`,
    specialistLink: agentLink(CHILD) });
  // A live address in the heading, the real Specialist line dead: exactly that one is reported.
  writeMap({ id: '30000000-0000-4000-8000-000000000042', heading: `# Area owner: [live](agent:${encodeURIComponent(CHILD)})`,
    specialistLink: agentLink(`${LEAD}/ghost-line`) });
  const run = diagnoseOnce({});
  const missing = findingsWithCode(run, 'owner_specialist_missing');
  assert.equal(missing.length, 1, 'only the Specialist: line link counts');
  assert.equal(missing[0].recipient, `${LEAD}/ghost-line`);
  assert.equal(missing[0].operation_id, '30000000-0000-4000-8000-000000000042');
  assert.ok(codesOf(run).every((code) => ['owner_specialist_missing', 'private_state_absent'].includes(code)));
});

test('a symlinked ancestor of a copy link (notes/ or .handoff/) is refused with the ancestor path', () => {
  setupParties();
  const id = writeMap({ id: '30000000-0000-4000-8000-000000000051', link: copyLink(CHILD, '30000000-0000-4000-8000-000000000051') });
  copyDir(CHILD, id);
  const notesDir = join(agentsRoot, ...CHILD.split('/'), 'notes');
  const realNotes = join(agentsRoot, ...CHILD.split('/'), 'notes-real');
  cpSync(notesDir, realNotes, { recursive: true });
  rmSync(notesDir, { recursive: true, force: true });
  junction(notesDir, realNotes);
  const run = diagnoseOnce({});
  const unsafe = findingsWithCode(run, 'unsafe_path');
  assert.ok(unsafe.length >= 1);
  for (const finding of unsafe) {
    assert.equal(finding.path, `${CHILD}/notes`, 'the offending ancestor itself is named, never its contents');
    assert.match(finding.detail, /ancestor/);
  }
  assert.equal(findingsWithCode(run, 'handoff_copy_missing').length, 0, 'nothing under the linked ancestor is scanned');
});

test('only active recipients compete, and each operation ID pairs with its own recipient', () => {
  setupParties();
  const a = completeHandoff({ id: '70000000-0000-4000-8000-000000000021', recipient: CHILD, topic: 'active owner' });
  const b = completeHandoff({ id: '70000000-0000-4000-8000-000000000022', recipient: CHILD2, topic: 'Active OWNER' }); // casefolded group
  const retired = meta.readMeta(CHILD2);
  meta.writeMeta(CHILD2, { ...retired, state: 'retired' }); // one owner is no longer active
  const run = diagnoseOnce({});
  assert.deepEqual(findingsWithCode(run, 'competing_owners'), [],
    'a retired recipient is not an active owner; one live owner never competes');
  // And while both were live the pairing stayed per-map (checked with both active again).
  meta.writeMeta(CHILD2, { ...retired, state: 'live' });
  const both = findingsWithCode(diagnoseOnce({}), 'competing_owners');
  assert.equal(both.length, 1);
  const ownerOf = Object.fromEntries(both[0].recipient.map((recipient, index) => [recipient, both[0].operation_id[index]]));
  assert.equal(ownerOf[CHILD], a.operation_id);
  assert.equal(ownerOf[CHILD2], b.operation_id);
});

test('scope discipline: out-of-scope maps, links and manifests are never followed, judged or leaked', () => {
  setupParties();
  createNode(OTHER, { children: ['worker'] });
  createNode(`${OTHER}/worker`);
  const foreignId = '70000000-0000-4000-8000-000000000061';
  writeMap({ id: foreignId, link: agentLink(`${OTHER}/worker`), sender: OTHER }); // a foreign map naming a foreign specialist
  const localId = '30000000-0000-4000-8000-000000000063';
  writeMap({ id: localId, link: copyLink(OTHER, localId), sender: LEAD });
  // No copy directory exists for the foreign target: the owner-run copy finding below proves
  // the link was parsed and followed, so the scoped silence is scope-driven, not parse failure.
  const corrupt = '70000000-0000-4000-8000-000000000064';
  mkdirSync(join(agentsRoot, '_meta', 'area-handoffs'), { recursive: true });
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${corrupt}.json`), '{ not json');

  // The owner sees everything: the foreign map, the out-of-scope copy link, the corrupt manifest.
  const owner = diagnoseOnce({});
  const ownerCodes = codesOf(owner);
  assert.ok(ownerCodes.includes('unsafe_path'), 'the corrupt manifest is reported to the owner');
  assert.ok(findingsWithCode(owner, 'handoff_copy_missing').some((f) => f.operation_id === '30000000-0000-4000-8000-000000000063'),
    'the owner-run copy finding proves the link was parsed, not ignored');

  // The scoped caller hears nothing about the foreign operation IDs, recipients or manifest.
  const scoped = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.equal(scoped.error?.code, 4);
  assert.deepEqual(codesOf(scoped), ['private_state_absent']);
  const serialized = JSON.stringify({ findings: findingsOf(scoped), machine: scoped.machine, lines: scoped.lines });
  for (const secret of [OTHER, `${OTHER}/worker`, foreignId, corrupt, '_meta']) {
    assert.equal(serialized.includes(secret), false, `nothing about "${secret}" leaks to a scoped caller`);
  }
  assert.ok(findingsWithCode(scoped, 'unsafe_path').length === 0, 'no foreign error result is reported either');
  // The in-scope map pointing out of the subtree is silently skipped: not followed, not judged.
  assert.equal(findingsWithCode(scoped, 'handoff_copy_missing').some((f) => f.recipient === OTHER), false);
});

test('a copy link targeting another map\'s operation ID is inconsistent evidence: the map path only, never a competing owner', () => {
  setupParties();
  const a = completeHandoff({ id: '70000000-0000-4000-8000-000000000071', recipient: CHILD, topic: 'same area' });
  const b = completeHandoff({ id: '70000000-0000-4000-8000-000000000072', recipient: CHILD2, topic: 'Same AREA' }); // would compete once consistent
  // Point B's map at A's copy directory: marker and link then name different operations.
  writeFileSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${b.operation_id}.md`),
    `<!-- area-handoff:${b.operation_id}:${FAKE_HASH} -->\n# Area owner: t\n\nSpecialist: [x](${copyLink(CHILD, a.operation_id)})\n`);
  const run = diagnoseOnce({});
  assert.deepEqual(findingsWithCode(run, 'competing_owners'), [], 'a map inconsistent with its own evidence never counts as a competing owner');
  const mismatch = findingsWithCode(run, 'unsafe_path').filter((f) => f.path === `${LEAD}/notes/area-handoffs/${b.operation_id}.md`); assert.equal(mismatch.length, 1);
  assert.deepEqual(Object.keys(mismatch[0]).filter((k) => !['code', 'severity', 'path', 'detail'].includes(k)), [],
    'the finding carries the map path ONLY: no sender, recipient or operation id');
  assert.ok(findingsWithCode(run, 'handoff_copy_missing').every((f) => f.operation_id !== b.operation_id),
    'the mismatched map is not scanned as evidence for its own marker ID');
});

test('an escaped markdown label (\\]) before the real bracket still parses as the Specialist link', () => {
  setupParties();
  // handoff-owner-map.js markdownText escapes specials in the address label; the line can
  // therefore contain an escaped bracket BEFORE the closing one (target percent-encoded).
  writeMap({ id: '30000000-0000-4000-8000-000000000061', label: 'spec\\]ial (retired)', link: agentLink(`${LEAD}/ghost`) });
  const run = diagnoseOnce({});
  const missing = findingsWithCode(run, 'owner_specialist_missing');
  assert.equal(missing.length, 1, 'the map was parsed despite the escaped bracket in the label');
  assert.equal(missing[0].recipient, `${LEAD}/ghost`, 'the percent-encoded target after the label is decoded');
  assert.equal(missing[0].operation_id, '30000000-0000-4000-8000-000000000061');
});
