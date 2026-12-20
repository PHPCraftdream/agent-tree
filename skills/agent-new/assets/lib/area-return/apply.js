// Lifecycle layer for `area return` (#47): prepare (request), status, decide
// (accept/reject), resume and rollback. All mutation runs under the global
// `_meta/locks/_area-return.mutex` via withReturnLock. Authorization refusals
// die with exit 1 (`die`), input/plan errors use `invalid` (exit 1), and every
// typed outcome — lock timeout, unknown operation, blockers, byte conflicts —
// is a ReturnRefusal (exit 4, or 5 for a successful no-op) that the command
// layer routes through finishReturn.
//
// Crash safety mirrors move/handoff: an intent row is appended BEFORE each
// mutation and a done row AFTER; resume reconciles the journal against the
// filesystem step by step and never rewrites foreign bytes — a mismatching
// destination is a byte-conflict refusal, never an overwrite. Every portable
// result is committed through the cell commit policy (commitCell) BEFORE its
// done journal row, so a retry after a crash before the commit still commits
// files that are already on disk (an empty diff stays a no-op). Retirement and
// unretirement use the shared durable retireCell/unretireCell primitive
// (lifecycle mutex, open-session locks, profile-first + passport rollback +
// cell commit). While another unfinished operation exists for the same
// specialist, request and fresh accept refuse without touching it.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync, linkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { AGENTS_ROOT, EngineDie, MutexTimeoutError } from '../foundation/state.js';
import { commitCell } from '../foundation/git.js';
import { appendEvent } from '../events/capture.js';
import { statQuiet, rel, unsafeAncestor, safePassport } from '../views/cold/move-preview-scan.js';
import { retireCell, unretireCell, CellLifecycleBusyError } from '../lifecycle/session-lifecycle/cell-retire.js';
import { scanReturn, buildReturnPlan, requestBlockers, rescanReturnPlan } from './scan.js';
import { opId, plainText, returnPlanSha256, ownerMapBytes, invalid, RETURN_SCHEMA_VERSION, storedPlan, normalizeRequestInput, requestMatches } from './model.js';
import { serviceRoot, manifestPath, decisionPath, readReturnManifest, readReturnJournal, appendReturnJournal, publishReturnJson, stateOf, activeReturnConflict, profileOf, matchesStoredIdentity, priorStarted, withReturnLock } from './store.js';
import { ReturnRefusal, unknownOperation, decisionConflict, blockersRefusal, conflictRefusal, assertParty, assertDecider, lockedRefusal, activeOperationConflict } from './outcome.js';

// ---- small helpers ---------------------------------------------------------

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function done(rows, step) { return rows.some((row) => row.step === step && row.status === 'done'); }

// Injectable commit seam: tests record parent commits without a git checkout.
let returnCommitCell = commitCell;
export function setReturnDeps({ commit } = {}) { returnCommitCell = commit || commitCell; }

// Cell-policy commit for the parent. commitCell is loud-non-fatal by policy
// (off/task/failed/empty never throw), so the only escapes are a cell-mutex
// timeout (typed lock refusal) and a hard failure from the git plumbing (typed
// conflict); a reported failed commit never blocks the journal row.
function parentCommit(stored, started, message) {
  try { return returnCommitCell(stored.parent, message); }
  catch (error) {
    if (error instanceof MutexTimeoutError) throw lockedRefusal({ operation_id: stored.operation_id }, started);
    throw conflictRefusal([{ code: 'operation_conflict', severity: 'error', address: stored.parent,
      detail: 'the parent cell commit refused; resolve the git state, then resume.' }], stored, started);
  }
}

// Busy cell lifecycle state and cell write/commit failures become typed
// refusals with honest work_started/partial; the refusal detail always matches
// the observed state because the primitive stages every failure it throws.
function specialistStep(stored, started, fn) {
  try { return fn(); }
  catch (error) {
    if (error instanceof CellLifecycleBusyError) {
      throw blockersRefusal([{ code: 'active_lock', severity: 'error', address: stored.specialist,
        ...(error.session ? { session: error.session } : {}), detail: error.message }], stored, started);
    }
    if (error instanceof MutexTimeoutError) throw lockedRefusal({ operation_id: stored.operation_id }, started);
    if (error instanceof EngineDie && error.code === 7) {
      throw blockersRefusal([{ code: 'active_lock', severity: 'error', address: stored.specialist,
        detail: String(error.message).slice(0, 300) }], stored, started);
    }
    throw conflictRefusal([{ code: 'specialist_missing', severity: 'error', address: stored.specialist,
      detail: specialistFailureDetail(error) }], stored, started);
  }
}

// Refusal detail per observed stage: never claim a restore that did not happen.
function specialistFailureDetail(error) {
  if (error.rollbackError) return 'specialist profile rollback could not be verified; manual restore is required.';
  if (error.stage === 'commit') return 'the specialist cell commit failed after the passport was updated; resume retries it.';
  if (error.stage === 'profile') return 'the specialist profile update failed before the passport changed; no lifecycle change was applied.';
  return error.stage === 'passport' ? 'the specialist profile was restored after the passport update failed.'
    : 'the specialist lifecycle write was refused before the passport changed; inspect the cell, then resume.';
}

// Exclusive leaf publication: write a unique temp, hard-link into place, drop
// the temp. The link fails with EEXIST if another writer won the gap.
function writeExclusive(path, bytes) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { flag: 'wx' });
  try { linkSync(temp, path); } finally { try { unlinkSync(temp); } catch { /* temp cleanup */ } }
}

// ---- request preparation ---------------------------------------------------

export function prepareReturn(options) {
  const req = normalizeRequestInput(options);
  return withReturnLock(`area return ${req.id}`, () => {
    const existing = readReturnManifest(req.id);
    if (existing) {
      if (!requestMatches(existing, req)) {
        throw new ReturnRefusal('area_return_operation_conflict', { exitCode: 4, workStarted: false,
          ids: { address: req.address, operation_id: req.id }, nextAction: 'inspect_state_no_retry',
          refusalExtra: { operation_id: req.id },
          findings: [{ code: 'operation_conflict', severity: 'error', address: req.address, operation_id: req.id, detail: 'operation ID conflicts with another plan or owner.' }] });
      }
      return { state: stateOf(existing), created: false, findings: [] };
    }
    // One unfinished return per specialist (its address fixes the parent pair):
    // a second ID refuses before any scan, publish or event.
    const active = activeReturnConflict({ specialist: req.address, exceptId: req.id });
    if (active) throw activeOperationConflict(req.id, active);
    const scan = scanReturn({ address: req.address, to: req.to, notes: req.selected, topic: req.topic, onConflict: req.onConflict, resolve: req.resolve });
    // Findings describing the requester's OWN work (its live session lock, open
    // briefs, detached runs) never block request fixation; they stay visible
    // and keep blocking accept/resume. Other error findings are hard blockers.
    const blockers = requestBlockers(scan.findings);
    if (blockers.length) {
      throw new ReturnRefusal('area_return_request_blockers_present', { exitCode: 4, workStarted: false, partial: false,
        ids: { address: req.address }, nextAction: 'resolve_blockers_no_automatic_return',
        findings: scan.findings,
        machineExtra: { specialist: req.address, parent: scan.parent, notes: scan.notes, findings: scan.findings } });
    }
    const plan = buildReturnPlan(scan, req.id);
    const stored = { schema_version: RETURN_SCHEMA_VERSION, ...plan,
      specialist_identity: scan.specialistIdentity, parent_identity: scan.parentIdentity,
      plan_sha256: returnPlanSha256(plan), created_at: new Date().toISOString() };
    serviceRoot(true);
    publishReturnJson(manifestPath(req.id), stored, `operation ${req.id}`);
    appendEvent('area_return', { operation_id: req.id, specialist: plan.specialist, parent: plan.parent, status: 'requested' });
    return { state: stateOf(stored), created: true, findings: scan.findings };
  });
}

export function readReturnStatus({ caller, id: idValue }) {
  const id = opId(idValue);
  const stored = readReturnManifest(id);
  if (!stored) return null;
  assertParty(caller, stored);
  return stateOf(stored);
}

// ---- apply (accept / resume) ------------------------------------------------

function applyPlanLocked(stored, scanInfo = null) {
  const id = stored.operation_id;
  const plan = storedPlan(stored);
  const rows = readReturnJournal(id);
  const state = stateOf(stored);
  if (done(rows, 'complete')) return { state, changed: false, alreadyComplete: true };
  if (state.status === 'rolled_back') {
    throw new ReturnRefusal('area_return_already_resolved', { exitCode: 4, workStarted: false, ids: { operation_id: id }, findings: [], nextAction: 'inspect_state_no_retry' });
  }
  const retireStarted = rows.some((r) => r.step === 'retire_intent' && r.status === 'done');
  let check = scanInfo;
  if (!check && !retireStarted) check = rescanReturnPlan(stored);
  const started = priorStarted(rows);
  if (check) {
    const blockers = check.findings.filter((f) => f.severity === 'error');
    if (blockers.length) throw blockersRefusal(check.findings, stored, started);
  }
  let mutatedThisCall = false;
  const fail = (finding) => { throw conflictRefusal([finding], stored, started || mutatedThisCall); };

  // --- copies: intent before each write, done after; foreign bytes preserved.
  if (!done(rows, 'copy_intent')) appendReturnJournal(id, { step: 'copy_intent', status: 'done' });
  for (const note of plan.selected_notes) {
    if (note.destination === null) continue;
    const dest = note.destination;
    const parent = stored.parent;
    const badDest = unsafeAncestor([...parent.split('/'), 'notes', ...dest.split('/')]);
    if (badDest) fail({ code: 'unsafe_path', severity: 'error', path: badDest, address: parent, note: note.path, detail: 'unsafe return destination path.' });
    const full = join(AGENTS_ROOT, ...parent.split('/'), 'notes', ...dest.split('/'));
    const already = rows.find((r) => r.step === 'copy_note' && r.status === 'done' && r.path === note.path && r.destination === dest);
    if (already) {
      // A previously returned note: verify the bytes still match, never rewrite.
      const found = statQuiet(full);
      if (!found || !found.isFile()) {
        fail({ code: 'note_conflict', severity: 'error', path: rel(full), address: parent, note: note.path, detail: 'a previously returned note is missing or no longer a regular file.' });
      }
      if (sha256(readFileSync(full)) !== note.sha256) {
        fail({ code: 'note_conflict', severity: 'error', path: rel(full), address: parent, note: note.path, detail: 'the returned note was edited after the copy; the foreign bytes are preserved.' });
      }
      continue;
    }
    const sourceBad = unsafeAncestor([...stored.specialist.split('/'), 'notes', ...note.path.split('/')]);
    if (sourceBad) fail({ code: 'unsafe_path', severity: 'error', path: sourceBad, address: stored.specialist, note: note.path, detail: 'unsafe specialist source path.' });
    const sourceFull = join(AGENTS_ROOT, ...stored.specialist.split('/'), 'notes', ...note.path.split('/'));
    const sstat = statQuiet(sourceFull);
    if (!sstat || !sstat.isFile()) {
      fail({ code: 'source_changed', severity: 'error', address: stored.specialist, note: note.path, path: `${stored.specialist}/notes/${note.path}`, detail: 'the selected source note is missing or not a regular file.' });
    }
    const bytes = readFileSync(sourceFull);
    if (sha256(bytes) !== note.sha256) {
      fail({ code: 'source_changed', severity: 'error', address: stored.specialist, note: note.path, path: `${stored.specialist}/notes/${note.path}`, detail: 'the selected source note changed since the request.' });
    }
    const dstat = statQuiet(full);
    if (dstat) {
      // The destination already exists: identical bytes are adoptable progress.
      if (!dstat.isFile()) {
        fail({ code: 'unsafe_path', severity: 'error', address: parent, path: rel(full), note: note.path, detail: 'unsafe return destination.' });
      }
      if (sha256(readFileSync(full)) !== note.sha256) {
        fail({ code: 'note_conflict', severity: 'error', address: parent, note: note.path, path: rel(full), detail: 'the parent destination holds different bytes; the foreign bytes are preserved.' });
      }
      const priorIntent = rows.find((r) => r.step === 'copy_note' && r.status === 'intent' && r.path === note.path && r.destination === dest && r.existed === false);
      appendReturnJournal(id, { step: 'copy_note', status: 'done', path: note.path, destination: dest, created: !!priorIntent, existed: true, sha256: note.sha256 });
      if (priorIntent) mutatedThisCall = true;
      continue;
    }
    appendReturnJournal(id, { step: 'copy_note', status: 'intent', path: note.path, destination: dest, existed: false });
    mkdirSync(dirname(full), { recursive: true });
    writeExclusive(full, bytes);
    mutatedThisCall = true;
    appendReturnJournal(id, { step: 'copy_note', status: 'done', path: note.path, destination: dest, created: true, existed: false, sha256: note.sha256 });
  }
  // Commit the returned notes under the parent BEFORE the copied done row: a
  // crash before this commit still reaches it on resume, and a retry with the
  // files already on disk but uncommitted commits them (empty diff = no-op).
  parentCommit(stored, started || mutatedThisCall, `area return: ${id} returned notes`);
  if (!done(rows, 'copied')) {
    appendReturnJournal(id, { step: 'copied', status: 'done' });
    appendEvent('area_return', { operation_id: id, specialist: plan.specialist, parent: plan.parent, status: 'copied' });
  }

  // --- owner map: exact planned bytes at `_meta`-adjacent handoff location.
  const expectedMap = ownerMapBytes(plan);
  const mapPath = join(AGENTS_ROOT, ...stored.parent.split('/'), 'notes', 'area-handoffs', `${id}.md`);
  const mapBad = unsafeAncestor([...stored.parent.split('/'), 'notes', 'area-handoffs', `${id}.md`]);
  if (mapBad) fail({ code: 'unsafe_path', severity: 'error', path: mapBad, address: stored.parent, operation_id: id, detail: 'unsafe owner map path.' });
  const mapDone = rows.some((r) => r.step === 'map_done' && r.status === 'done');
  const mapIntent = rows.find((r) => r.step === 'map_intent' && r.status === 'done');
  let mapCreated = false;
  const mstat = statQuiet(mapPath);
  if (mstat) {
    if (!mstat.isFile()) {
      fail({ code: 'unsafe_path', severity: 'error', address: stored.parent, operation_id: id, path: rel(mapPath), detail: 'unsafe owner map path.' });
    }
    if (!readFileSync(mapPath).equals(expectedMap)) {
      fail({ code: 'map_conflict', severity: 'error', address: stored.parent, operation_id: id, path: rel(mapPath), detail: 'the parent owner map holds different bytes; the foreign bytes are preserved.' });
    }
    mapCreated = !mapDone && mapIntent?.existed === false;
    if (!mapDone && !mapIntent) appendReturnJournal(id, { step: 'map_intent', status: 'done', existed: true });
  } else {
    if (mapDone && rows.some((r) => r.step === 'map_done' && r.status === 'done' && r.created === true)) {
      fail({ code: 'map_conflict', severity: 'error', address: stored.parent, operation_id: id, path: rel(mapPath), detail: 'the previously published owner map is missing.' });
    }
    if (mapIntent?.existed === true) {
      fail({ code: 'map_conflict', severity: 'error', address: stored.parent, operation_id: id, path: rel(mapPath), detail: 'the pre-existing owner map disappeared.' });
    }
    if (!mapIntent) appendReturnJournal(id, { step: 'map_intent', status: 'done', existed: false });
    mkdirSync(dirname(mapPath), { recursive: true });
    writeExclusive(mapPath, expectedMap);
    mutatedThisCall = true;
    mapCreated = true;
  }
  // Same crash-safety contract as the notes: commit before the map_done row,
  // also when the map already existed from an earlier interrupted run.
  parentCommit(stored, started || mutatedThisCall, `area return: ${id} owner map`);
  if (!mapDone) {
    appendReturnJournal(id, { step: 'map_done', status: 'done', created: mapCreated });
    if (mapCreated) {
      mutatedThisCall = true;
      appendEvent('area_return', { operation_id: id, specialist: plan.specialist, parent: plan.parent, status: 'map_published' });
    }
  }

  // --- retirement: the shared durable primitive (lifecycle mutex, open-session
  // locks, profile first, passport fields, profile rollback on failure, commit).
  const hadRetireIntent = rows.some((r) => r.step === 'retire_intent' && r.status === 'done');
  const readSpec = safePassport(() => {}, stored.specialist);
  if (readSpec.blocked || !readSpec.meta) {
    fail({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist passport unavailable or unsafe.' });
  }
  const metaNow = readSpec.meta;
  const profile = profileOf(stored.specialist);
  const adoptedId = hadRetireIntent ? rows.find((r) => r.step === 'retire_intent' && r.status === 'done')?.adopted_id ?? null : null;
  if (profile === undefined || !matchesStoredIdentity(stored, metaNow, profile, adoptedId)) {
    fail({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist identity conflicts with the recorded operation.' });
  }
  if (!['live', 'retired'].includes(metaNow.state)) {
    fail({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist passport state is neither live nor retired.' });
  }
  if (!done(rows, 'retired')) {
    const chosenId = adoptedId ?? profile?.id ?? metaNow.node_id ?? metaNow.id ?? randomUUID();
    if (!hadRetireIntent) appendReturnJournal(id, { step: 'retire_intent', status: 'done', was_state: metaNow.state, adopted_id: chosenId });
    specialistStep(stored, started || mutatedThisCall, () => retireCell(stored.specialist, { adoptedId: chosenId }));
    mutatedThisCall = true;
    appendReturnJournal(id, { step: 'retired', status: 'done' });
    appendEvent('area_return', { operation_id: id, specialist: plan.specialist, parent: plan.parent, status: 'retired' });
  }
  if (!done(rows, 'complete')) {
    appendReturnJournal(id, { step: 'complete', status: 'done' });
    appendEvent('area_return', { operation_id: id, specialist: plan.specialist, parent: plan.parent, status: 'complete' });
  }
  return { state: stateOf(readReturnManifest(id)), changed: mutatedThisCall || !done(rows, 'complete'), alreadyComplete: false };
}

// ---- decide / resume / rollback ---------------------------------------------

export function decideReturn({ caller, id: idValue, decision, reason = null }) {
  const id = opId(idValue);
  if (!['accepted', 'rejected'].includes(decision)) invalid('decision must be accepted or rejected.');
  const reasonText = decision === 'rejected' && reason !== null && reason !== undefined
    ? plainText(reason, 'rejection reason', 1000) : null;
  return withReturnLock(`area return ${id}`, () => {
    const stored = readReturnManifest(id);
    if (!stored) throw unknownOperation(id);
    assertDecider(caller, stored);
    const state = stateOf(stored);
    const by = caller?.agent ?? 'user';
    const existing = state.decision;
    if (existing) {
      if (existing.decision !== decision) throw decisionConflict(id);
      if (decision === 'rejected') {
        if ((existing.reason ?? null) !== reasonText || existing.by !== by) throw decisionConflict(id);
        return { state, applied: false, created: false, changed: false };
      }
      // Terminal states (complete/rolled_back) are refused by applyPlanLocked.
      const res = applyPlanLocked(stored, null);
      return { ...res, applied: !res.alreadyComplete, created: false };
    }
    if (decision === 'rejected') {
      const receipt = { schema_version: RETURN_SCHEMA_VERSION, operation_id: id, plan_sha256: stored.plan_sha256,
        decision: 'rejected', by, identity: by === 'user' ? null : stored.parent_identity, reason: reasonText, at: new Date().toISOString() };
      serviceRoot(true);
      publishReturnJson(decisionPath(id), receipt, 'decision receipt');
      appendEvent('area_return', { operation_id: id, specialist: stored.specialist, parent: stored.parent, status: 'rejected' });
      return { state: stateOf(readReturnManifest(id)), applied: false, created: true, changed: false };
    }
    // Fresh accept: one unfinished operation per specialist and clear blockers
    // must both hold BEFORE the decision receipt exists.
    const active = activeReturnConflict({ specialist: stored.specialist, exceptId: id });
    if (active) throw activeOperationConflict(id, active);
    const check = rescanReturnPlan(stored);
    const blockers = check.findings.filter((f) => f.severity === 'error');
    if (blockers.length) throw blockersRefusal(check.findings, stored, false);
    const receipt = { schema_version: RETURN_SCHEMA_VERSION, operation_id: id, plan_sha256: stored.plan_sha256,
      decision: 'accepted', by, identity: by === 'user' ? null : stored.parent_identity, reason: null, at: new Date().toISOString() };
    serviceRoot(true);
    publishReturnJson(decisionPath(id), receipt, 'decision receipt');
    appendEvent('area_return', { operation_id: id, specialist: stored.specialist, parent: stored.parent, status: 'accepted' });
    const res = applyPlanLocked(stored, check);
    return { ...res, applied: true, created: true };
  });
}

export function resumeReturn({ caller, id: idValue }) {
  const id = opId(idValue);
  return withReturnLock(`area return ${id}`, () => {
    const stored = readReturnManifest(id);
    if (!stored) throw unknownOperation(id);
    assertParty(caller, stored);
    const state = stateOf(stored);
    if (!state.decision || state.decision.decision !== 'accepted') {
      throw new ReturnRefusal('area_return_not_accepted', { exitCode: 4, workStarted: false, ids: { operation_id: id }, findings: [], nextAction: 'inspect_state_no_retry' });
    }
    // Terminal states (complete/rolled_back) are refused by applyPlanLocked.
    const res = applyPlanLocked(stored, null);
    return { ...res, applied: !res.alreadyComplete };
  });
}

export function rollbackReturn({ caller, id: idValue }) {
  const id = opId(idValue);
  return withReturnLock(`area return ${id}`, () => {
    const stored = readReturnManifest(id);
    if (!stored) throw unknownOperation(id);
    assertParty(caller, stored);
    const state = stateOf(stored);
    if (state.status === 'complete') {
      throw new ReturnRefusal('area_return_completed_refused', { exitCode: 4, workStarted: false, ids: { operation_id: id }, findings: [], nextAction: 'inspect_state_no_retry' });
    }
    if (state.status === 'rolled_back') return { state, reversed: 0, changed: false };
    if (state.status === 'awaiting_approval' || state.status === 'rejected') {
      throw new ReturnRefusal('area_return_not_accepted', { exitCode: 4, workStarted: false, ids: { operation_id: id }, findings: [], nextAction: 'inspect_state_no_retry' });
    }
    const rows = readReturnJournal(id);
    const started = priorStarted(rows);
    const plan = storedPlan(stored);
    const parent = stored.parent;
    const expectedMap = ownerMapBytes(plan);
    const mapPath = join(AGENTS_ROOT, ...parent.split('/'), 'notes', 'area-handoffs', `${id}.md`);
    // Durable artifacts this operation itself created (intent without pre-existing bytes).
    const createdNotes = [];
    const seenCreated = new Set();
    for (const row of rows) {
      if (row.step !== 'copy_note') continue;
      if (!((row.status === 'done' && row.created === true) || (row.status === 'intent' && row.existed === false))) continue;
      if (typeof row.destination !== 'string' || seenCreated.has(row.destination)) continue;
      if (!plan.selected_notes.some((n) => n.destination === row.destination)) continue;
      seenCreated.add(row.destination);
      createdNotes.push(row.destination);
    }
    const mapIntent = rows.find((r) => r.step === 'map_intent' && r.status === 'done');
    const mapDoneRow = rows.find((r) => r.step === 'map_done' && r.status === 'done');
    const mapOwned = !!((mapDoneRow && mapDoneRow.created === true) || (mapIntent && mapIntent.existed === false && !mapDoneRow));
    const retireStartedRows = rows.some((r) => r.step === 'retire_intent' && r.status === 'done');
    const adoptedId = retireStartedRows ? rows.find((r) => r.step === 'retire_intent' && r.status === 'done')?.adopted_id ?? null : null;
    // Preflight: every reverse target must be byte-exact ours, else refuse with data intact.
    const findings = [];
    for (const dest of createdNotes) {
      const bad = unsafeAncestor([...parent.split('/'), 'notes', ...dest.split('/')]);
      if (bad) findings.push({ code: 'unsafe_path', severity: 'error', path: bad, address: parent, detail: 'unsafe returned note path.' });
      else {
        const full = join(AGENTS_ROOT, ...parent.split('/'), 'notes', ...dest.split('/'));
        const found = statQuiet(full);
        if (found) {
          if (!found.isFile()) {
            findings.push({ code: 'unsafe_path', severity: 'error', address: parent, path: rel(full), detail: 'unsafe returned note path; it is not read.' });
          } else {
            const note = plan.selected_notes.find((n) => n.destination === dest);
            if (sha256(readFileSync(full)) !== note.sha256) {
              findings.push({ code: 'note_conflict', severity: 'error', address: parent, note: note.path, path: rel(full), detail: 'the returned note was edited after the return; rollback keeps the foreign bytes.' });
            }
          }
        }
      }
    }
    if (mapOwned) {
      const bad = unsafeAncestor([...parent.split('/'), 'notes', 'area-handoffs', `${id}.md`]);
      if (bad) findings.push({ code: 'unsafe_path', severity: 'error', path: bad, address: parent, detail: 'unsafe owner map path.' });
      else {
        const mstat = statQuiet(mapPath);
        if (mstat) {
          if (!mstat.isFile()) {
            findings.push({ code: 'unsafe_path', severity: 'error', address: parent, path: rel(mapPath), detail: 'unsafe owner map path; it is not read.' });
          } else if (!readFileSync(mapPath).equals(expectedMap)) {
            findings.push({ code: 'map_conflict', severity: 'error', address: parent, operation_id: id, path: rel(mapPath), detail: 'the owner map was edited after publication; rollback keeps the foreign bytes.' });
          }
        }
      }
    }
    // Specialist preflight: identity must still match; retirement outside this
    // operation is never reverted here.
    const specRead = safePassport(() => {}, stored.specialist);
    let metaNow = null;
    let profile = null;
    if (specRead.blocked || !specRead.meta) {
      findings.push({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist passport unavailable or unsafe.' });
    } else {
      metaNow = specRead.meta;
      profile = profileOf(stored.specialist);
      if (profile === undefined || !matchesStoredIdentity(stored, metaNow, profile, adoptedId)) {
        findings.push({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist identity conflicts with the recorded operation.' });
      } else if (metaNow.state === 'retired') {
        if (!retireStartedRows) {
          findings.push({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist was retired outside this operation; rollback leaves it unchanged.' });
        }
      } else if (metaNow.state !== 'live') {
        findings.push({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist passport state is neither live nor retired.' });
      }
    }
    if (findings.length) throw conflictRefusal(findings, stored, started);
    if (!rows.some((r) => r.step === 'rollback_intent' && r.status === 'done')) {
      appendReturnJournal(id, { step: 'rollback_intent', status: 'done' });
    }
    let reversed = 0;
    const wasRetired = (metaNow && metaNow.state === 'retired') || (profile && profile.state === 'retired');
    // Unretire through the shared primitive whenever retirement was started
    // (so a crash between the unretire writes and its commit still retries the
    // commit) or the passport/profile still shows retired; a crash after
    // retire_intent but before any write is a locked no-op plus commit retry.
    if (retireStartedRows || wasRetired) {
      specialistStep(stored, started, () => unretireCell(stored.specialist, { commitMessage: `area return: ${id} rollback` }));
      if (wasRetired) {
        appendReturnJournal(id, { step: 'rollback_retire', status: 'done' });
        reversed += 1;
      }
    }
    if (mapOwned) {
      const mstat = statQuiet(mapPath);
      if (mstat) {
        unlinkSync(mapPath);
        appendReturnJournal(id, { step: 'rollback_map', status: 'done' });
        reversed += 1;
      }
    }
    for (const dest of [...createdNotes].reverse()) {
      const full = join(AGENTS_ROOT, ...parent.split('/'), 'notes', ...dest.split('/'));
      const found = statQuiet(full);
      if (!found) continue;
      unlinkSync(full);
      appendReturnJournal(id, { step: 'rollback_note', status: 'done', destination: dest });
      reversed += 1;
    }
    // Parent commit mirrors the apply commits; a retry after a crash before it
    // still commits the removals that are already on disk.
    if (mapOwned || createdNotes.length) parentCommit(stored, started || reversed > 0, `area return: ${id} rollback`);
    appendReturnJournal(id, { step: 'rolled_back', status: 'done' });
    appendEvent('area_return', { operation_id: id, specialist: stored.specialist, parent: stored.parent, status: 'rolled_back' });
    return { state: stateOf(readReturnManifest(id)), reversed, changed: true };
  });
}
