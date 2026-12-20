// #47 diagnostics integration: `area handoff diagnose` x the area-return evidence
// scanner (area-return/diagnose.js scanReturnEvidence, the new return branches in
// views/cold/diagnose.js) and the store.js journal edge cases. Private state lives
// under `_meta/area-returns`, so the fixtures mutate it directly (junctions, broken
// manifests, torn journals) exactly as the handoff-diagnose-maps tests do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
const agentsRoot = sandbox('agent-tree-area-return-diagnostics-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const diagnoseMod = await import('../../../skills/agent-new/assets/lib/views/cold/diagnose.js');
const gitMod = await import('../../../skills/agent-new/assets/lib/foundation/git.js');
const { repositoryDeps } = gitMod;
const { state, meta, model, store, apply, LEAD, CHILD, OTHER, freshTree, createNode, writeNote, nextOperationId, readManifestFile, seedPrivate, locks, cellRetire, outcome, retiredWorld } = fx;

const CELL = (address) => join(state.AGENTS_ROOT, ...address.split('/'));
const notePath = (address, path) => join(CELL(address), 'notes', ...path.split('/'));
const mapPath = (id) => join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`);
const manifestPath = (id) => store.manifestPath(id);

// One `handoff diagnose` run, text or --json, owner or scoped caller.
function diagnoseOnce({ address = null, caller = null, json = false } = {}) {
  return fx.callCommand({ command: diagnoseMod.cmdHandoffDiagnose,
    argv: ['handoff', 'diagnose', ...(address ? [address] : [])],
    flags: json ? { json: true } : {}, caller });
}
const findingsOf = (r) => r.result?.findings ?? r.machine?.findings ?? [];
const codesOf = (r) => findingsOf(r).map((f) => f.code);
const withCode = (r, code) => findingsOf(r).filter((f) => f.code === code);

function junction(from, to) { symlinkSync(to, from, 'junction'); }

// A full accepted return: request as the specialist, accept as the tree owner.
function completeReturn(id, { notes = ['topic.md'], caller = CHILD } = {}) {
  assert.equal(apply.prepareReturn({ caller: { agent: caller }, operation: id, address: caller, notes, topic: 'T' }).state.status, 'awaiting_approval');
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  return id;
}
// A prepared (pending) request only.
function requestReturn(id, { notes = ['topic.md'], caller = CHILD } = {}) {
  apply.prepareReturn({ caller: { agent: caller }, operation: id, address: caller, notes, topic: 'T' });
  return id;
}
// Valid portable owner-map bytes rebuilt from the stored manifest plan.
function mapBytesFor(id) {
  const m = readManifestFile(id);
  return model.ownerMapBytes(model.normalizeReturnPlan({ operation_id: m.operation_id, specialist: m.specialist, parent: m.parent, topic: m.topic, selected_notes: m.selected_notes }));
}
function writeMapFile(id, bytes) {
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), bytes);
}

// ---- 1. happy path ------------------------------------------------------------

test('a completed return with intact private state diagnoses clean, unscoped and scoped', () => {
  freshTree();
  completeReturn(nextOperationId());
  store.serviceRoot(true);
  writeFileSync(join(store.RETURNS_ROOT, 'junk.json'), '{ not a manifest }\n');
  writeFileSync(join(store.RETURNS_ROOT, 'junk.txt'), 'ignored\n');
  const r = diagnoseOnce({});
  assert.equal(r.error, null);
  assert.deepEqual(findingsOf(r), []);
  assert.equal(r.machine.reason_code, 'diagnostics_ok');
  assert.equal(r.machine.exit_code, 0);
  assert.equal(r.lines[0], 'No handoff findings.');
  const scoped = diagnoseOnce({ address: LEAD, caller: LEAD });
  assert.equal(scoped.error, null);
  assert.deepEqual(findingsOf(scoped), []);
  assert.match(scoped.lines[0], /No handoff findings/);
});

// ---- 2. clean clone: absent private service is informational only -------------

test('a clean clone (no _meta/area-returns) reports one info private_state_absent per map', () => {
  freshTree();
  const id = completeReturn(nextOperationId());
  fx.removeReturnService();
  const r = diagnoseOnce({});
  assert.equal(r.error?.code, 4);
  const absent = withCode(r, 'private_state_absent');
  assert.equal(absent.length, 1);
  const f = absent[0];
  assert.equal(f.severity, 'info');
  assert.equal(f.operation_id, id);
  assert.equal(f.parent, LEAD);
  assert.equal(f.specialist, CHILD);
  assert.equal(f.path, `lead/notes/area-handoffs/${id}.md`);
  assert.deepEqual(codesOf(r), ['private_state_absent']);
  assert.ok(r.lines.some((line) => line.includes('private_state_absent (info)')));
  const json = diagnoseOnce({ json: true });
  assert.equal(json.error?.code, 4);
  const doc = JSON.parse(json.lines[0]);
  assert.equal(doc.schema, 1);
  assert.equal(doc.findings.length, 1);
  assert.equal(doc.findings[0].code, 'private_state_absent');
  assert.equal(doc.findings[0].operation_id, id);
});

// ---- 3. returned-note findings -------------------------------------------------

test('missing, rewritten and non-file returned notes are return_notes_missing / unsafe_path', () => {
  freshTree();
  const id = completeReturn(nextOperationId());
  rmSync(notePath(LEAD, 'topic.md'));
  let r = diagnoseOnce({});
  let f = withCode(r, 'return_notes_missing');
  assert.equal(f.length, 1);
  assert.equal(f[0].parent, LEAD);
  assert.equal(f[0].specialist, CHILD);
  assert.equal(f[0].operation_id, id);
  assert.equal(f[0].path, 'lead/notes/topic.md');
  assert.match(f[0].detail, /missing/);

  writeFileSync(notePath(LEAD, 'topic.md'), 'rewritten bytes\n');
  r = diagnoseOnce({});
  f = withCode(r, 'return_notes_missing');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'lead/notes/topic.md');
  assert.match(f[0].detail, /sha256/);

  rmSync(notePath(LEAD, 'topic.md'));
  mkdirSync(notePath(LEAD, 'topic.md'));
  r = diagnoseOnce({});
  f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'lead/notes/topic.md');
  assert.match(f[0].detail, /not a regular file/);
});

test('a junctioned returned-note ancestor is refused with the ancestor path', () => {
  freshTree();
  writeNote(CHILD, 'nested/topic.md', '# nested\n');
  const id = completeReturn(nextOperationId(), { notes: ['nested/topic.md'] });
  const target = notePath(LEAD, 'nested');
  const real = join(CELL(LEAD), 'nested-real');
  renameSync(target, real);
  junction(target, real);
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'lead/notes/nested');
  assert.match(f[0].detail, /ancestor/);
});

// ---- 4. unsafe service / meta branches -----------------------------------------

test('a plain file where _meta/area-returns belongs is an unsafe service path', () => {
  freshTree();
  completeReturn(nextOperationId());
  rmSync(store.RETURNS_ROOT, { recursive: true, force: true });
  writeFileSync(store.RETURNS_ROOT, 'not a directory\n');
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, '_meta/area-returns');
  assert.match(f[0].detail, /unsafe private area-return service path/);
  assert.deepEqual(codesOf(r), ['unsafe_path'], 'manifest checks are skipped past the unsafe service');
});

test('a junctioned _meta refuses manifest checks without throwing and never claims staleness', () => {
  freshTree();
  const metaDir = join(state.META_ROOT);
  const real = join(agentsRoot, '_meta-real');
  renameSync(metaDir, real);
  junction(metaDir, real);
  let r;
  try {
    r = diagnoseOnce({});
    const f = withCode(r, 'unsafe_path');
    assert.equal(f.length, 1);
    assert.equal(f[0].path, '_meta/area-handoffs');
    assert.match(f[0].detail, /manifest checks are skipped/);
    assert.equal(codesOf(r).some((code) => code === 'private_state_absent'), false, 'no staleness or absence claims past an unsafe _meta');
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
    renameSync(real, metaDir);
  }
  assert.equal(r.error?.code, 4);
});

// ---- 5. manifest scanning branches ---------------------------------------------

test('a manifest replaced by a directory is an unsafe path and never reported absent', () => {
  freshTree();
  const id = completeReturn(nextOperationId());
  rmSync(manifestPath(id));
  mkdirSync(manifestPath(id));
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, `_meta/area-returns/${id}.json`);
  assert.match(f[0].detail, /unsafe private area-return manifest path/);
  assert.equal(withCode(r, 'private_state_absent').length, 0, 'an invalid manifest is not absence');
  assert.ok(existsSync(mapPath(id)), 'the owner map is still present');
});

test('an unparseable manifest hits the unreadable-state branch', () => {
  freshTree();
  const id = completeReturn(nextOperationId());
  rmSync(manifestPath(id));
  writeFileSync(manifestPath(id), '{broken');
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, `_meta/area-returns/${id}.json`);
  assert.match(f[0].detail, /unreadable, invalid/);
});

test('a fully foreign operation is skipped before any state read when scoped to LEAD', () => {
  freshTree();
  const existing = meta.readMeta(OTHER);
  meta.writeMeta(OTHER, { ...existing, children: ['spec'] });
  createNode('other/spec', { parent: OTHER });
  writeNote('other/spec', 'topic.md', '# other spec topic\n');
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: 'other/spec' }, operation: id, address: 'other/spec', notes: ['topic.md'], topic: 'T' });
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  const r = diagnoseOnce({ address: LEAD });
  const serialized = JSON.stringify(findingsOf(r));
  assert.equal(serialized.includes(id), false, 'no finding names the foreign operation');
  assert.equal(serialized.includes('other'), false);
  assert.equal(withCode(r, 'unsafe_path').length, 0);
  assert.equal(withCode(r, 'return_map_missing').length, 0);
  assert.equal(withCode(r, 'private_state_absent').length, 0);
});

// ---- 6. map <-> private state correspondence -----------------------------------

test('an owner map for a rejected (not applied) operation is an unsafe path', () => {
  freshTree();
  const id = requestReturn(nextOperationId());
  seedPrivate(id, { decision: 'rejected' });
  writeMapFile(id, mapBytesFor(id));
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, `lead/notes/area-handoffs/${id}.md`);
  assert.match(f[0].detail, /not applied/);
  assert.equal(withCode(r, 'private_state_absent').length, 0);
});

test('a completed private state whose owner map was removed is return_map_missing', () => {
  freshTree();
  const id = completeReturn(nextOperationId());
  rmSync(mapPath(id));
  const r = diagnoseOnce({});
  const f = withCode(r, 'return_map_missing');
  assert.equal(f.length, 1);
  assert.equal(f[0].operation_id, id);
  assert.equal(f[0].parent, LEAD);
  assert.equal(f[0].specialist, CHILD);
  assert.equal(withCode(r, 'return_notes_missing').length, 0);
});

test('a pending request (awaiting_approval, no map) is return_incomplete with parent and specialist in text', () => {
  freshTree();
  const id = requestReturn(nextOperationId());
  const r = diagnoseOnce({});
  const f = withCode(r, 'return_incomplete');
  assert.equal(f.length, 1);
  assert.equal(f[0].operation_id, id);
  assert.equal(f[0].parent, LEAD);
  assert.equal(f[0].specialist, CHILD);
  assert.match(f[0].detail, /awaiting_approval/);
  const line = r.lines.find((l) => l.startsWith('return_incomplete'));
  assert.match(line, /specialist=lead\/specialist/);
  assert.match(line, /parent=lead/);
  assert.match(line, new RegExp(`operation=${id}`));
});

test('a map with the service present but its manifest removed is private_state_absent', () => {
  freshTree();
  const id = requestReturn(nextOperationId());
  writeMapFile(id, mapBytesFor(id));
  rmSync(manifestPath(id));
  const r = diagnoseOnce({});
  const absent = withCode(r, 'private_state_absent');
  assert.equal(absent.length, 1);
  assert.equal(absent[0].operation_id, id);
  assert.equal(absent[0].severity, 'info');
  assert.equal(withCode(r, 'unsafe_path').length, 0);
});

// ---- 7. the new return branches in views/cold/diagnose.js ----------------------

test('a malformed area-return map file is an unsafe path and not evidence', () => {
  freshTree();
  const badMap = join(CELL(LEAD), 'notes', 'area-handoffs', 'bad.md');
  mkdirSync(dirname(badMap), { recursive: true });
  writeFileSync(badMap, '<!-- area-return:not-a-valid-marker -->\n');
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'lead/notes/area-handoffs/bad.md');
  assert.match(f[0].detail, /malformed or escaping area-return owner map/);
});

test('an area-return map naming a different owner than its cell is refused', () => {
  freshTree();
  const id = nextOperationId();
  const bytes = model.ownerMapBytes(model.normalizeReturnPlan({ operation_id: id, specialist: 'other/spec', parent: 'other', topic: 'T', selected_notes: [] }));
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), bytes);
  const r = diagnoseOnce({});
  const f = withCode(r, 'unsafe_path');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, `lead/notes/area-handoffs/${id}.md`);
  assert.match(f[0].detail, /names a different owner than its cell sender/);
});

test('a completed return suppresses owner_specialist_missing for its retired specialist', () => {
  freshTree();
  completeReturn(nextOperationId());
  const handId = nextOperationId();
  const hash = 'b'.repeat(64);
  const bytes = `<!-- area-handoff:${handId}:${hash} -->\n# Area owner: t\n\nSpecialist: [x](agent:lead%2Fspecialist)\n`;
  writeMapFile(handId, bytes);
  const r = diagnoseOnce({});
  assert.equal(withCode(r, 'owner_specialist_missing').length, 0, 'the returned (parent\\0specialist) pair suppresses the dead-specialist warn');
  const absent = withCode(r, 'private_state_absent');
  assert.equal(absent.length, 1);
  assert.equal(absent[0].operation_id, handId);
  assert.equal(absent[0].sender, LEAD);
});

// ---- 8. store.js journal edge cases ---------------------------------------------

test('readReturnJournal: mid-file garbage dies, torn/malformed tails are tolerated', () => {
  freshTree();
  const id = requestReturn(nextOperationId());
  store.serviceRoot(true);
  const journal = store.journalPath(id);
  writeFileSync(journal, 'not-json\n{"step":"complete","status":"done"}\n');
  assert.throws(() => store.readReturnJournal(id), (e) => e.code === 1 && /journal line is unreadable/.test(e.message));
  writeFileSync(journal, '{"foo":1}');
  assert.deepEqual(store.readReturnJournal(id), [], 'a malformed trailing row without a newline is torn-append tolerance');
  writeFileSync(journal, '{"foo":1}\n{"step":"complete","status":"done"}\n');
  assert.throws(() => store.readReturnJournal(id), (e) => e.code === 1 && /journal line is unreadable/.test(e.message));
  writeFileSync(journal, '{"step":"copy_intent","status":"done"}\n{"step":"x"');
  const rows = store.readReturnJournal(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, 'copy_intent');
  assert.equal(rows[0].status, 'done');
});

test('readReturnJournal returns [] with no area-returns service at all', () => {
  freshTree();
  assert.deepEqual(store.readReturnJournal(nextOperationId()), []);
});

test('appendReturnJournal adds the missing newline prefix before its first row', () => {
  freshTree();
  const id = requestReturn(nextOperationId());
  store.serviceRoot(true);
  writeFileSync(store.journalPath(id), '{"step":"a","status":"done"}');
  store.appendReturnJournal(id, { step: 'b', status: 'done' });
  const lines = readFileSync(store.journalPath(id), 'utf8').split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).step, 'a');
  assert.equal(JSON.parse(lines[1]).step, 'b');
  assert.deepEqual(store.readReturnJournal(id).map((r) => r.step), ['a', 'b']);
});

// ---- 7. lifecycle refusal typing and real commitCell wiring (a3) -------------

const realGitCell = repositoryDeps.gitCell;
test.after(() => { repositoryDeps.gitCell = realGitCell; });

function prepareTopic() {
  freshTree();
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  return id;
}
const attempt = (fn) => { try { return { ok: fn(), error: null }; } catch (error) { return { ok: null, error }; } };

test('lifecycle mutex and birth in flight refuse retirement through the shared primitive', () => {
  const id = prepareTopic();
  const token = locks.acquireLifecycleMutex(CHILD, 'test');
  const locked = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
  locks.releaseTokenChecked(locks.lifecycleMutexPath(CHILD), token);
  assert.ok(locked.error instanceof outcome.ReturnRefusal);
  assert.equal(locked.error.reasonCode, 'area_return_blockers_present');
  assert.match(locked.error.findings[0].detail, /create\/retire in flight|lifecycle mutex is live/);
  assert.equal(locked.error.workStarted, false);
  mkdirSync(join(state.metaDir(CHILD), 'locks'), { recursive: true });
  const birthPath = locks.birthInFlightPath(CHILD, `${CHILD}/kid`);
  writeFileSync(birthPath, JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid, timeout_ms: 30000 }));
  const birth = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
  rmSync(birthPath);
  assert.match(birth.error.findings[0].detail, /child birth in flight/);
  const done = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
  assert.equal(done.ok.state.status, 'complete');
});

test('retire-side failures are typed refusals with honest flags and recover on resume', () => {
  const id = prepareTopic();
  const profileFile = join(CELL(CHILD), 'node.json');
  const priorProfileBytes = readFileSync(profileFile);
  const attempts = [
    { deps: { writeProfile: () => { throw new Error('profile boom'); } }, code: 'area_return_conflict', detail: /before the passport changed/ },
    { deps: { commit: () => { throw new state.MutexTimeoutError('cell mutex'); } }, code: 'area_return_locked', finding: null, detail: null },
    { deps: { commit: () => { throw new state.EngineDie('Session "main" of "lead/specialist" is busy (retire, started 0m ago) — wait for the in-flight call to finish before waking the same session again.', 7); } },
      code: 'area_return_blockers_present', finding: 'active_lock', detail: /busy/ },
    { deps: { commit: () => { throw new Error('git commit failed'); } }, code: 'area_return_conflict', detail: /commit failed after the passport was updated/ },
    { deps: { updatePassport: () => { writeFileSync(profileFile, '{"foreign":true}\n'); throw new Error('passport boom'); } },
      code: 'area_return_conflict', detail: /could not be verified/ },
  ];
  for (const row of attempts) {
    cellRetire.setCellRetireDeps(row.deps);
    const run = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
    cellRetire.setCellRetireDeps();
    assert.ok(run.error instanceof outcome.ReturnRefusal, row.code);
    assert.equal(run.error.reasonCode, row.code);
    assert.equal(run.error.workStarted, true);
    assert.equal(run.error.partial, true);
    if (row.finding === null) assert.deepEqual(run.error.findings, []);
    else assert.equal(run.error.findings[0].code, row.finding ?? 'specialist_missing');
    if (row.detail) assert.match(run.error.findings[0].detail, row.detail);
  }
  writeFileSync(profileFile, priorProfileBytes);
  const retry = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
  assert.equal(retry.ok.state.status, 'complete');
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('unretire-side failures are typed refusals and the rollback retry completes', () => {
  const id = retiredWorld(nextOperationId());
  const profileFile = join(CELL(CHILD), 'node.json');
  const priorProfileBytes = readFileSync(profileFile);
  const attempts = [
    { deps: { writeProfile: () => { throw new Error('profile boom'); } }, detail: /before the passport changed/ },
    { deps: { commit: () => { throw new Error('git commit failed'); } }, detail: /commit failed after the passport was updated/ },
  ];
  for (const row of attempts) {
    cellRetire.setCellRetireDeps(row.deps);
    const run = attempt(() => apply.rollbackReturn({ caller: null, id }));
    cellRetire.setCellRetireDeps();
    assert.ok(run.error instanceof outcome.ReturnRefusal);
    assert.equal(run.error.reasonCode, 'area_return_conflict');
    assert.equal(run.error.findings[0].code, 'specialist_missing');
    assert.match(run.error.findings[0].detail, row.detail);
    assert.equal(run.error.workStarted, true);
  }
  writeFileSync(profileFile, priorProfileBytes);
  const retry = apply.rollbackReturn({ caller: null, id });
  assert.equal(retry.state.status, 'rolled_back');
  assert.equal(meta.readMeta(CHILD).state, 'live');
});

test('a refused parent commit is a typed conflict and resume retries it', () => {
  const id = prepareTopic();
  apply.setReturnDeps({ commit: () => { throw new state.EngineDie('lead cell git plumbing refused the commit.', 7); } });
  const run = attempt(() => apply.decideReturn({ caller: null, id, decision: 'accepted' }));
  apply.setReturnDeps();
  assert.ok(run.error instanceof outcome.ReturnRefusal);
  assert.equal(run.error.reasonCode, 'area_return_conflict');
  assert.equal(run.error.findings[0].code, 'operation_conflict');
  assert.equal(run.error.workStarted, true);
  assert.equal(run.error.partial, true);
  const retry = apply.decideReturn({ caller: null, id, decision: 'accepted' });
  assert.equal(retry.state.status, 'complete');
});

test('cell_commits current drives the real commitCell with the scripted git runner', () => {
  freshTree();
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'current' });
  mkdirSync(join(agentsRoot, '.git'), { recursive: true });
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  const commands = [];
  repositoryDeps.gitCell = (address, args) => {
    commands.push(args);
    const defaults = args[0] !== 'rev-parse' ? (args[0] === 'diff' ? { status: 1 } : {})
      : args.includes('--show-toplevel') ? { stdout: `${agentsRoot}\n` } : { stdout: `${join(agentsRoot, '.git')}\n` };
    return { status: 0, stdout: '', stderr: '', ...defaults };
  };
  let run;
  try { run = apply.decideReturn({ caller: null, id, decision: 'accepted' }); }
  finally { repositoryDeps.gitCell = realGitCell; }
  assert.equal(run.state.status, 'complete');
  assert.ok(commands.some((args) => args[0] === 'add' && args.includes(':(exclude)specialist')));
  const commits = commands.filter((args) => args[0] === 'commit');
  assert.deepEqual(commits.map((args) => args[args.indexOf('-m') + 1]),
    [`area return: ${id} returned notes`, `area return: ${id} owner map`, 'retire: mark cell retired']);
  assert.ok(commits[0].includes('--only') && !commits[2].includes(':(exclude)'));
});
