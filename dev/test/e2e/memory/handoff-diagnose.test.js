// #44 phase 2: read-only diagnostics of area handoffs (`area handoff diagnose`).
// In-process tests on a real tree: a full handoff lifecycle (prepare → receipt →
// durable phases → finalize) must diagnose clean, while mutated/decay fixtures
// produce each finding code. Every call runs the real cmdHandoffDiagnose with the
// operands the dispatcher would pass (args._ = ['handoff', 'diagnose', address]).
// Owner-map/link-shape coverage and the CLI output contracts live in
// handoff-diagnose-maps.test.js and area-handoff-diagnose-clone.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-handoff-diagnose-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const diagnose = await import('../../../../skills/agent-new/assets/lib/views/cold/diagnose.js');
const outcome = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const LEAD = 'handoff-lead';
const CHILD = `${LEAD}/specialist`;
const CHILD2 = `${LEAD}/second`;
const OTHER = 'handoff-other';
const TOPIC = 'API compatibility';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const TEXTS = {
  'topic.md': '# Compatibility\n\nSee [details](<details.md#versioning>) and [overview](#local).\n',
  'details.md': '# Versioning\n\nPreserve the stable response shape.\n',
};
let nextId = 0;
const newId = () => `10000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
// Helper-generated identities: one unique UUID v4 per node, shared by the passport meta and
// the node.json profile (review a2 1a) — never derived from the address, so equal-length
// addresses cannot collide and the two stored IDs can never drift apart.
let nextNodeId = 0;
const newNodeId = () => `34000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;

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
// One diagnose call exactly as the dispatcher drives it, with stdout and the
// machine outcome observer captured and operands/flags restored afterwards.
function diagnoseOnce({ address = null, json = false, caller = null } = {}) {
  const previousArgs = state.args._, previousJson = state.args.json;
  const lines = [], events = [];
  const restoreObserver = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = ['handoff', 'diagnose', ...(address ? [address] : [])];
  if (json) state.args.json = true; else delete state.args.json;
  let error = null, result = null;
  try { result = diagnose.cmdHandoffDiagnose({ caller: caller ? { agent: caller } : null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog;
    restoreObserver();
    state.args._ = previousArgs;
    if (previousJson === undefined) delete state.args.json; else state.args.json = previousJson;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const findingsOf = (run) => run.result?.findings ?? run.machine?.findings ?? [];
const codesOf = (run) => findingsOf(run).map((f) => f.code);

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
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: nodeId, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function note(path, content, sender = LEAD) {
  const target = join(agentsRoot, ...sender.split('/'), 'notes', ...path.split('/'));
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
  return target;
}
function plan({ id = newId(), topic = TOPIC, recipient = CHILD, paths = ['topic.md', 'details.md'], sender = LEAD } = {}) {
  return {
    operation_id: id, sender, recipient, topic, overview: `Overview for ${recipient}.`,
    boundaries: ['API behavior only'],
    selected_notes: paths.map((path) => ({ path, sha256: HASH(TEXTS[path] ?? '') })),
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
}
function writeCopies(stored) {
  for (const item of stored.selected_notes) {
    const copy = join(agentsRoot, ...stored.recipient.split('/'), 'notes', '.handoff', stored.operation_id, ...item.path.split('/'));
    mkdirSync(join(copy, '..'), { recursive: true });
    writeFileSync(copy, readFileSync(join(agentsRoot, ...stored.sender.split('/'), 'notes', ...item.path.split('/'))));
  }
}
// A real, terminal handoff: prepare, explicit child receipt, the durable phase
// chain and the senior finalize (copies match what the copy phase would publish).
function completeHandoff({ id = newId(), recipient = CHILD, topic = TOPIC } = {}) {
  const input = plan({ id, recipient, topic });
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoff(input)).status, 'awaiting_receipt');
  assert.equal(withCaller(recipient, () => handoff.recordHandoffReceipt(id, 'accepted')).status, 'accepted');
  for (const phase of ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']) {
    asOwner(() => handoff.recordHandoffPhase(id, phase));
  }
  assert.equal(asOwner(() => handoff.finalizeHandoff(id)).progress.owner_map_done, true);
  const stored = withCaller(LEAD, () => handoff.readHandoff(id));
  writeCopies(stored);
  return stored;
}
function setupParties() {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(LEAD, { children: ['specialist', 'second'] });
  createNode(CHILD);
  createNode(CHILD2);
  createNode(OTHER, { children: ['worker'] });
  createNode(`${OTHER}/worker`);
  for (const [path, text] of Object.entries(TEXTS)) note(path, text);
}

test('a completed handoff diagnoses clean: text, schema-1 --json and machine outcome, exit 0', () => {
  setupParties();
  completeHandoff({});
  const owner = diagnoseOnce({});
  assert.equal(owner.error, null);
  assert.deepEqual(owner.lines, ['No handoff findings.', 'diagnose: 0 finding(s).']);
  assert.deepEqual(owner.result, { scope: null, findings: [] });
  assert.equal(owner.machine.outcome, 'success');
  assert.equal(owner.machine.reason_code, 'diagnostics_ok');
  assert.equal(owner.machine.exit_code, 0);
  assert.equal(owner.machine.paid_stage, 'not_started');
  assert.deepEqual(owner.machine.ids, {});
  assert.equal(owner.machine.safe_next_action, 'none');

  const jsonRun = diagnoseOnce({ json: true });
  assert.equal(jsonRun.error, null);
  const document = JSON.parse(jsonRun.lines.join('\n'));
  assert.equal(document.schema, 1);
  assert.equal(document.scope, null);
  assert.deepEqual(document.findings, []);

  const scoped = diagnoseOnce({ address: LEAD });
  assert.equal(scoped.error, null);
  assert.equal(scoped.result.scope, LEAD);
  assert.deepEqual(scoped.result.findings, []);
  assert.deepEqual(scoped.machine.ids, { address: LEAD });
  // An agent may diagnose its own subtree and gets the same clean verdict.
  const agent = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.equal(agent.error, null);
  assert.deepEqual(agent.result.findings, []);
  assert.equal(agent.machine.reason_code, 'diagnostics_ok');
});

test('findings die with exit 4 and report codes, sorted by code then path, in text and --json shapes', () => {
  setupParties();
  const incomplete = completeHandoff({});
  rmSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', incomplete.operation_id, 'topic.md')); // copy lost
  withCaller(LEAD, () => handoff.prepareHandoff(plan({}))); // awaiting_receipt: not terminal
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4, 'findings keep the process exit at 4');
  assert.ok(run.result === null, 'a dying diagnose returns nothing');
  const findings = findingsOf(run);
  const codes = codesOf(run);
  const order = ['competing_owners', 'handoff_copy_missing', 'handoff_incomplete', 'owner_specialist_missing',
    'private_state_absent', 'source_hash_mismatch', 'unsafe_path'];
  const indexes = codes.map((code) => order.indexOf(code));
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), 'findings are sorted by code');
  assert.ok(codes.includes('handoff_incomplete'));
  const incompleteFinding = findings.find((f) => f.code === 'handoff_incomplete');
  assert.match(incompleteFinding.detail, /status: awaiting_receipt/, 'the non-terminal status name appears');
  assert.equal(incompleteFinding.severity, 'warn');
  const copyFinding = findings.find((f) => f.code === 'handoff_copy_missing');
  assert.equal(copyFinding.recipient, CHILD);
  assert.equal(copyFinding.operation_id, incomplete.operation_id);
  assert.equal(copyFinding.path, `${CHILD}/notes/.handoff/${incomplete.operation_id}/`);
  // Two findings of the same code are tie-broken by path.
  const paths = findings.filter((f) => f.code === 'handoff_copy_missing').map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort());
  assert.match(run.lines.at(-1), /diagnose: \d+ finding\(s\): /, 'the text summary counts every code');
  assert.ok(run.lines.some((line) => line.startsWith('handoff_incomplete (warn): ')));
  assert.ok(run.lines.some((line) => /sender=handoff-lead recipient=handoff-lead\/specialist/.test(line)));
  assert.equal(run.machine.reason_code, 'diagnostics_findings_present');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.safe_next_action, 'review_findings_no_automatic_fix');
  assert.deepEqual(run.machine.findings, findings, 'the machine outcome carries the findings');

  const jsonRun = diagnoseOnce({ json: true });
  assert.ok(jsonRun.error instanceof state.EngineDie && jsonRun.error.code === 4, '--json still exits 4 with findings');
  const document = JSON.parse(jsonRun.lines.join('\n'));
  assert.equal(document.schema, 1);
  assert.equal(document.scope, null);
  assert.deepEqual(document.findings.map((f) => f.code), codes);
});

test('manifest decay: a lost or non-file recipient copy is handoff_copy_missing, sender decay is source_hash_mismatch or unsafe', () => {
  setupParties();
  const a = completeHandoff({});
  rmSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', a.operation_id, 'topic.md'));
  mkdirSync(join(agentsRoot, ...CHILD.split('/'), 'notes', '.handoff', a.operation_id, 'topic.md')); // copy replaced by a directory
  const c = completeHandoff({});
  writeFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), '# changed after approval\n'); // hash divergence
  rmSync(join(agentsRoot, LEAD, 'notes', 'details.md'));
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4);
  const copy = findingsOf(run).find((f) => f.code === 'handoff_copy_missing' && f.operation_id === a.operation_id);
  assert.equal(copy.path, `${CHILD}/notes/.handoff/${a.operation_id}/`);
  const mismatch = findingsOf(run).find((f) => f.code === 'source_hash_mismatch' && f.operation_id === a.operation_id && f.path.endsWith('/topic.md'));
  assert.equal(mismatch.sender, LEAD);
  assert.equal(mismatch.operation_id, a.operation_id);
  assert.equal(mismatch.path, `${LEAD}/notes/topic.md`);
  // A missing sender original is also reported as a hash mismatch, never guessed about.
  const missing = findingsOf(run).find((f) => f.code === 'source_hash_mismatch' && f.operation_id === c.operation_id);
  assert.equal(missing.path, `${LEAD}/notes/details.md`);
  const unsafe = findingsOf(run).filter((f) => f.code === 'unsafe_path');
  assert.deepEqual(unsafe, [], 'no unsafe path is invented for ordinary decay');
});

test('an unsafe sender note path is refused as unsafe_path, never traversed: a directory junction at the leaf and a file symlink', () => {
  setupParties();
  completeHandoff({});
  const notePath = join(agentsRoot, LEAD, 'notes', 'topic.md');
  rmSync(notePath);
  // Real Windows junctions point at directories: the leaf junction targets a directory here.
  const outsideDir = join(agentsRoot, OTHER, 'notes', 'secret-dir');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.md'), '# Secret\n');
  try { symlinkSync(outsideDir, notePath, 'junction'); }
  catch (error) {
    // Junctions need no elevated symlink privilege on Windows; fail rather than silently omit link coverage.
    throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`);
  }
  // The file case is covered with a real file symlink (may need privilege on Windows; skipped
  // gracefully when the platform refuses it — the junction case above still runs).
  const detailsPath = join(agentsRoot, LEAD, 'notes', 'details.md');
  rmSync(detailsPath);
  let symlinked = true;
  try { symlinkSync(join(outsideDir, 'secret.md'), detailsPath, 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    symlinked = false;
    writeFileSync(detailsPath, TEXTS['details.md']);
  }
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4);
  const unsafe = findingsOf(run).filter((f) => f.code === 'unsafe_path');
  const unsafePaths = unsafe.map((f) => f.path).sort();
  assert.deepEqual(unsafePaths, symlinked ? [`${LEAD}/notes/details.md`, `${LEAD}/notes/topic.md`] : [`${LEAD}/notes/topic.md`]);
  for (const finding of unsafe) assert.equal(finding.severity, 'error');
  assert.deepEqual(codesOf(run).filter((code) => code !== 'unsafe_path'), [], 'no content of the linked file leaks');
});

test('a symlinked sender notes directory (an ancestor, not the leaf) is refused with the ancestor path', () => {
  setupParties();
  completeHandoff({});
  const notesDir = join(agentsRoot, LEAD, 'notes');
  const realNotes = join(agentsRoot, LEAD, 'notes-real');
  mkdirSync(realNotes, { recursive: true });
  writeFileSync(join(realNotes, 'topic.md'), TEXTS['topic.md']);
  writeFileSync(join(realNotes, 'details.md'), TEXTS['details.md']);
  rmSync(notesDir, { recursive: true, force: true });
  try { symlinkSync(realNotes, notesDir, 'junction'); }
  catch (error) {
    throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`);
  }
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4);
  const unsafe = findingsOf(run).filter((f) => f.code === 'unsafe_path');
  assert.ok(unsafe.length >= 1, 'the symlinked ancestor is refused');
  for (const finding of unsafe) {
    assert.equal(finding.path, `${LEAD}/notes`, 'the reported path is the offending ancestor itself');
    assert.match(finding.detail, /ancestor/);
  }
  assert.deepEqual(codesOf(run).filter((code) => code !== 'unsafe_path'), [], 'nothing under the linked ancestor is read');
});

test('diagnose never writes: the .agents tree is byte-identical after every run, even with no private state', () => {
  setupParties();
  const complete = completeHandoff({});
  withCaller(LEAD, () => handoff.prepareHandoff(plan({})));
  const snap = (dir) => {
    const out = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), key = path.slice(dir.length + 1);
      if (entry.isDirectory()) Object.assign(out, snap(path));
      else out[key] = HASH(readFileSync(path));
    }
    return out;
  };
  const before = snap(agentsRoot);
  diagnoseOnce({});
  diagnoseOnce({ address: CHILD, caller: OTHER }); // refused run must not write either
  diagnoseOnce({ json: true });
  assert.deepEqual(snap(agentsRoot), before, 'diagnose with findings created nothing (no .mutex, no journal)');
  rmSync(join(agentsRoot, '_meta', 'area-handoffs'), { recursive: true, force: true });
  assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs')), false);
  const beforeAbsent = snap(agentsRoot);
  const absent = diagnoseOnce({});
  // The portable owner maps under notes/area-handoffs survive, so their private state is
  // absent: findings stay present and the documented exit stays 4 — absence is never silence.
  assert.ok(absent.error instanceof state.EngineDie && absent.error.code === 4,
    'absence of private state is still a findings run: exit 4');
  assert.equal(absent.machine.reason_code, 'diagnostics_findings_present');
  assert.equal(absent.machine.exit_code, 4);
  assert.deepEqual(snap(agentsRoot), beforeAbsent, 'a tree without private handoff state gains nothing');
  const portable = findingsOf(absent).map((f) => f.code);
  assert.deepEqual([...new Set(portable)].sort(), ['private_state_absent'],
    'only the absence-of-evidence code remains once private state is gone');
});

test('rights: agents are scoped to their subtree, refusals exit 1/3, the owner sees the whole tree', () => {
  setupParties();
  completeHandoff({});
  const outside = diagnoseOnce({ address: LEAD, caller: OTHER });
  assert.ok(outside.error instanceof state.EngineDie && outside.error.code === 1, 'out-of-scope caller is refused with exit 1');
  assert.match(outside.error.message, /outside your subtree/);
  const unknown = diagnoseOnce({ address: 'no-such-agent' });
  assert.ok(unknown.error instanceof state.EngineDie && unknown.error.code === 3, 'unknown address is refused with exit 3');
  assert.match(unknown.error.message, /not found/);
  const descendant = diagnoseOnce({ address: CHILD, caller: LEAD });
  assert.equal(descendant.error, null, 'an agent may diagnose itself and its descendants');
  assert.equal(descendant.result.scope, CHILD);
  const unrelated = diagnoseOnce({ address: OTHER, caller: CHILD });
  assert.ok(unrelated.error instanceof state.EngineDie && unrelated.error.code === 1);
  const whole = diagnoseOnce({});
  assert.equal(whole.error, null, 'the owner (no caller) sees the whole tree');
  assert.equal(whole.result.scope, null);
});

// A forged-but-structurally valid manifest (its plan hash matches its own plan), so the
// lifecycle integrity check passes and stateOf really runs — only its participants are
// foreign. This is the only way to reach the "exactly one participant in scope" shape,
// because the real lifecycle can never pair a foreign sender with an in-scope recipient.
function forgeManifest({ id, sender, recipient }) {
  const input = plan({ id, sender, recipient });
  const stored = {
    schema_version: handoff.HANDOFF_SCHEMA_VERSION, ...input,
    sender_identity: { address: sender, role: `role-${sender}`, token: newNodeId() },
    recipient_identity: { address: recipient, role: `role-${recipient}`, token: newNodeId() },
    recipient_pending: false, plan_sha256: handoff.handoffPlanSha256(input), created_at: new Date().toISOString(),
  };
  mkdirSync(join(agentsRoot, '_meta', 'area-handoffs'), { recursive: true });
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
}

test('scope redaction: a manifest with one out-of-scope participant omits that address from every finding', () => {
  setupParties();
  forgeManifest({ id: newId(), sender: OTHER, recipient: CHILD }); // sender foreign, recipient in scope
  const scoped = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.ok(scoped.error instanceof state.EngineDie && scoped.error.code === 4, 'one finding remains, exit 4');
  const incomplete = findingsOf(scoped).filter((f) => f.code === 'handoff_incomplete');
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].recipient, CHILD, 'the in-scope participant is kept');
  assert.equal('sender' in incomplete[0], false, 'the out-of-scope sender is redacted (field omitted), not emitted');
  const serialized = JSON.stringify({ findings: findingsOf(scoped), machine: scoped.machine, lines: scoped.lines });
  assert.equal(serialized.includes(OTHER), false, 'the foreign address never leaks, in text or JSON');
  const owner = diagnoseOnce({});
  const ownerIncomplete = findingsOf(owner).find((f) => f.code === 'handoff_incomplete');
  assert.equal(ownerIncomplete.sender, OTHER, 'the owner (no scope) still sees both participants');
});

test('absent vs invalid: an invalid manifest behind an in-scope owner map is an explicit unsafe_path error, never private_state_absent', () => {
  setupParties();
  const id = completeHandoff({}).operation_id; // a real owner map exists for this ID
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.json`), '{ not json');
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4);
  assert.ok(findingsOf(run).some((f) => f.code === 'unsafe_path' && f.path === `_meta/area-handoffs/${id}.json`),
    'the invalid manifest is an explicit error finding');
  // Neither the map's nor the recipient copies' evidence may reframe the invalid manifest
  // as mere absence of private state.
  assert.equal(findingsOf(run).some((f) => f.code === 'private_state_absent' && f.operation_id === id), false,
    'invalid is never silently lumped into absence of private state');
  const scoped = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.ok(findingsOf(scoped).some((f) => f.code === 'unsafe_path' && f.path === `_meta/area-handoffs/${id}.json`),
    'a scoped caller still sees the invalid manifest attributed through its own in-scope map');
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', '70000000-0000-4000-8000-000000000099.json'), '{ not json');
  const quiet = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.equal(JSON.stringify({ findings: findingsOf(quiet), machine: quiet.machine, lines: quiet.lines }).includes('70000000'),
    false, 'an invalid manifest with no in-scope map says nothing to a scoped caller');
});

test('a complete manifest whose participants differ from its map link is unsafe_path and never a competing owner', () => {
  setupParties();
  // Two genuinely complete handoffs of one topic: on their own they would form a single
  // competing-owners group only if both maps were self-consistent owner evidence.
  const a = completeHandoff({ id: newId(), recipient: CHILD, topic: TOPIC });
  completeHandoff({ id: newId(), recipient: CHILD2, topic: TOPIC });
  // Break map `a` only in its link: the marker still names a.operation_id, but the
  // Specialist link now points at another live in-scope participant (agent-link shape).
  writeFileSync(
    join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${a.operation_id}.md`),
    `<!-- area-handoff:${a.operation_id}:${HASH('marker')} -->\n# Area owner: t\n\nSpecialist: [x](agent:${encodeURIComponent(CHILD2)})\n`,
  );
  const run = diagnoseOnce({});
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 4);
  const mismatch = findingsOf(run).filter((f) => f.code === 'unsafe_path' && f.path === `${LEAD}/notes/area-handoffs/${a.operation_id}.md`);
  assert.equal(mismatch.length, 1, 'the participant mismatch is reported exactly once, via the map path');
  assert.equal(mismatch[0].detail,
    'owner map is inconsistent with its own evidence: the private manifest names different participants than the map link.');
  assert.equal(mismatch[0].severity, 'error');
  assert.deepEqual(Object.keys(mismatch[0]).sort(), ['code', 'detail', 'path', 'severity'],
    'the projection allowlist is closed: no sender, recipient or operation ID');
  assert.deepEqual(findingsOf(run).filter((f) => f.code === 'competing_owners'), [],
    'the inconsistent map is never counted as a competing owner');
});
