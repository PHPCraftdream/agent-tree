// Read-only preview/blocker scanner for `area return` (#47). It NEVER writes:
// no lock, no journal, no directory, no `.mutex` — every read is preceded by an
// lstat of its ancestor chain, so nothing is ever read through a symlink, and
// every fs read failure is a refusal (failRead), never partial evidence.
// Findings carry only addresses, `.agents`-relative paths, operation IDs and
// portable identity tokens; note content is hashed, never output.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AGENTS_ROOT, assertValidAddress } from '../foundation/state.js';
import { parentAddress, readMeta, walkMeta } from '../coordination/meta.js';
import { stat, statQuiet, rel, unsafeAncestor, checkTreeRoot, safePassport, safeLockFiles, cellDir, passportAt } from '../views/cold/move-preview-scan.js';
import { lockEntriesReadOnly } from '../views/locks-display.js';
import { lifecycleMutexLive } from '../coordination/locks-core.js';
import { safeName } from '../foundation/backend-call/result-projections.js';
import { RUNS_DIR, effectiveRunState, readRunDescriptor, validRunId } from '../foundation/state/runs.js';
import { readManifest, stateOf as handoffStateOf } from '../lifecycle/area/handoff.js';
import { readPortableProfile } from '../work/profiles/profile-schema.js';
import { parseProfileKtav } from '../work/profiles/profile-ktav.js';
import { notePath, plainText, invalid, normalizeReturnPlan, MAX_RETURN_NOTES, sameIdentity, storedPlan } from './model.js';

export const RETURN_FINDING_CODES = [
  'specialist_missing', 'parent_missing', 'not_direct_parent', 'unsafe_path',
  'note_missing', 'note_changed', 'note_conflict', 'duplicate_destination',
  'active_tasks', 'unassigned_children', 'open_handoff_operation', 'active_run', 'active_lock', 'pending_request',
  'source_changed', 'map_conflict', 'operation_conflict',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIVE_LOCK_STATUSES = ['live', 'unknown', 'suspected-orphan', 'git-suspected-orphan'];
const ACTIVE_RUN_STATES = ['running', 'lost'];

export function sortReturnFindings(findings) {
  return findings.sort((a, b) => (RETURN_FINDING_CODES.indexOf(a.code) - RETURN_FINDING_CODES.indexOf(b.code))
    || String(a.path ?? a.address ?? a.note ?? '').localeCompare(String(b.path ?? b.address ?? b.note ?? '')));
}

// Read-only identity establishment for one address: the live passport plus the
// portable node.json profile. Never writes; a non-ENOENT fs failure dies via
// the shared stat contract, a damaged profile degrades to problem 'conflicting'.
export function readReturnIdentity(address) {
  const result = { identity: null, meta: null, problem: null, unsafePath: null, detail: '' };
  const badMeta = unsafeAncestor(['_meta', ...address.split('/')]);
  if (badMeta) return { ...result, problem: 'unsafe', unsafePath: badMeta, detail: 'unsafe passport path' };
  const leaf = stat(passportAt(address));
  if (leaf && (leaf.isSymbolicLink() || !leaf.isFile())) {
    return { ...result, problem: 'unsafe', unsafePath: rel(passportAt(address)), detail: 'unsafe passport leaf' };
  }
  const meta = readMeta(address);
  if (!meta || typeof meta !== 'object' || meta.address !== address || typeof meta.role !== 'string'
    || !meta.role.trim() || meta.state !== 'live') {
    return { ...result, problem: 'missing', detail: 'cannot establish a live node identity.' };
  }
  // Both portable profile kinds are read; both at once is a conflict (no winner).
  const legacyPath = join(cellDir(address), 'node.json');
  const ktavPath = join(cellDir(address), 'agent.ktav');
  const badProfile = unsafeAncestor([...address.split('/'), 'node.json']);
  if (badProfile) return { ...result, meta, problem: 'unsafe', unsafePath: badProfile, detail: 'unsafe profile path' };
  const legacyStat = stat(legacyPath), ktavStat = stat(ktavPath);
  let id = meta.node_id ?? meta.id ?? null;
  if (legacyStat && ktavStat) return { ...result, meta, problem: 'conflicting', detail: 'conflicting portable identity.' };
  const profilePath = legacyStat ? legacyPath : ktavPath;
  const profileStat = legacyStat ?? ktavStat;
  if (profileStat) {
    if (profileStat.isSymbolicLink() || !profileStat.isFile()) {
      return { ...result, meta, problem: 'unsafe', unsafePath: rel(profilePath), detail: 'unsafe profile leaf' };
    }
    let profile;
    try {
      profile = legacyStat
        ? JSON.parse(readFileSync(profilePath, 'utf8'))
        : parseProfileKtav(readFileSync(profilePath, 'utf8'), `agent.ktav at ${address}`);
    } catch { return { ...result, meta, problem: 'conflicting', detail: 'unreadable portable identity.' }; }
    try { readPortableProfile(profile, address); } catch { return { ...result, meta, problem: 'conflicting', detail: 'conflicting portable identity.' }; }
    if (id && String(id).toLowerCase() !== profile.id.toLowerCase()) {
      return { ...result, meta, problem: 'conflicting', detail: 'conflicting portable identity.' };
    }
    if (profile.role !== meta.role || profile.state !== 'active') {
      return { ...result, meta, problem: 'conflicting', detail: 'conflicting portable identity.' };
    }
    id = profile.id;
  }
  if (!id && meta.born) id = `born:${meta.born}`;
  if (typeof id !== 'string' || !id || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) {
    return { ...result, meta, problem: 'no_identity', detail: 'no stable identity.' };
  }
  return { ...result, identity: { address, role: meta.role, token: id }, meta };
}

// Stable hash of one note file; a symlink leaf is rejected by the caller's
// unsafeAncestor proof, but a non-regular leaf (a directory) still refuses.
function stableHash(pushUnsafe, path, fields) {
  const found = stat(path);
  if (!found) return { problem: 'missing' };
  if (!found.isFile()) {
    pushUnsafe(rel(path), { ...fields }, 'unsafe or non-file note path; it is not read.');
    return { problem: 'unsafe' };
  }
  return { hash: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

function scanActiveTasks(push, address) {
  const parts = [...address.split('/'), 'tasks'];
  const bad = unsafeAncestor(parts);
  if (bad) { push('unsafe_path', { path: bad }, 'unsafe tasks path ancestor; it is not read.'); return; }
  const dir = join(AGENTS_ROOT, ...parts), found = stat(dir);
  if (!found) return;
  if (found.isSymbolicLink() || !found.isDirectory()) {
    push('unsafe_path', { address, path: rel(dir) }, 'unsafe tasks directory; the active-task count cannot be taken.'); return;
  }
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) push('unsafe_path', { address, path: rel(join(dir, entry.name)) }, 'unsafe task entry; it is not read.');
    else if (entry.isFile() && entry.name.endsWith('.md')) count++;
  }
  if (count > 0) push('active_tasks', { address, count }, 'the specialist still holds open task briefs.');
}

function scanUnassignedChildren(push, address) {
  const walked = walkMeta(address).filter((child) => parentAddress(child) === address);
  const known = new Set(walked);
  for (const child of walked) {
    const { meta, blocked } = safePassport(push, child);
    if (blocked) continue;
    if (meta && meta.state !== 'retired') {
      push('unassigned_children', { address, ref: child }, 'the specialist area still holds a live child node.');
    }
  }
  const meta = readMeta(address);
  if (!meta || !Array.isArray(meta.children)) return;
  for (const name of meta.children) {
    if (typeof name !== 'string') continue;
    const child = `${address}/${name}`;
    if (known.has(child)) continue;
    const { meta: childMeta, blocked } = safePassport(push, child);
    if (blocked || childMeta) continue; // a discovered node is handled above
    push('unassigned_children', { address, ref: child }, 'the passport lists a child that has no discoverable node.');
  }
}

function scanOpenHandoffs(push, address) {
  const bad = unsafeAncestor(['_meta', 'area-handoffs']);
  if (bad) { push('unsafe_path', { path: bad }, 'unsafe private handoff service path; it is not read.'); return; }
  const dir = join(AGENTS_ROOT, '_meta', 'area-handoffs'), root = stat(dir);
  if (root?.isSymbolicLink() || (root && !root.isDirectory())) {
    push('unsafe_path', { path: rel(dir) }, 'unsafe private handoff service directory; it is not read.'); return;
  }
  if (!root) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) continue;
    const full = join(dir, entry.name), found = stat(full);
    if (!found) continue;
    if (found.isSymbolicLink() || !found.isFile()) { /* node:coverage ignore next 2 */ // substituted manifest path
      push('unsafe_path', { path: rel(full) }, 'unsafe private handoff manifest path.'); continue;
    }
    try {
      const stored = readManifest(entry.name.slice(0, -5));
      if (!stored || (stored.sender !== address && stored.recipient !== address)) continue;
      const state = handoffStateOf(stored);
      const status = state.status === 'accepted' && state.progress.owner_map_done ? 'complete' : state.status;
      if (!['complete', 'rejected'].includes(status)) {
        push('open_handoff_operation', { sender: stored.sender, recipient: stored.recipient, operation_id: stored.operation_id },
          `Handoff operation is not terminal (status: ${status}).`);
      }
    } catch {
      push('unsafe_path', { path: rel(full) }, 'private handoff state is unreadable, invalid, or changed while read.');
    }
  }
}

function scanActiveRuns(push, address) {
  const root = statQuiet(RUNS_DIR);
  if (root?.isSymbolicLink() || (root && !root.isDirectory())) {
    push('unsafe_path', { path: rel(RUNS_DIR) }, 'unsafe runs service directory; it is not read.'); return;
  }
  if (!root) return;
  for (const entry of readdirSync(RUNS_DIR, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json') || !validRunId(entry.name.slice(0, -5))) continue;
    const full = join(RUNS_DIR, entry.name), found = stat(full);
    if (!found) continue;
    if (found.isSymbolicLink() || !found.isFile()) {
      push('unsafe_path', { path: rel(full) }, 'unsafe run descriptor path.'); continue;
    }
    const desc = readRunDescriptor(entry.name.slice(0, -5));
    if (desc && desc.address === address && ACTIVE_RUN_STATES.includes(effectiveRunState(desc))) {
      push('active_run', { run_id: desc.run_id, address }, 'a detached run of this node has not terminated.');
    }
  }
}

function scanActiveLocks(push, address) {
  const bad = unsafeAncestor(['_meta', ...address.split('/'), 'locks']);
  if (bad) { push('unsafe_path', { path: bad }, 'unsafe locks path ancestor; it is not read.'); return; }
  if (safeLockFiles(push, address)) {
    for (const row of lockEntriesReadOnly(address)) {
      if (!ACTIVE_LOCK_STATUSES.includes(row.status)) continue;
      const fields = { address };
      if (safeName(row.session)) fields.session = row.session;
      if (typeof row.call === 'string' && row.call) fields.call = row.call;
      push('active_lock', fields, 'the specialist holds an active session lock.');
    }
  }
  if (lifecycleMutexLive(address)) {
    push('active_lock', { address, session: '_lifecycle' }, 'the node lifecycle mutex is live.');
  }
}

// The read-only preview. Returns { specialist, parent, topic, notes, findings,
// specialistIdentity, parentIdentity }; `notes` rows carry action
// 'copy'|'identical'|'conflict'|'skip'|'blocked'. `resolve` maps a selected note
// path to { action: 'skip' } | { action: 'path', destination }.
export function scanReturn({ address, to = null, notes = [], topic = undefined, onConflict = 'fail', resolve = new Map() }) {
  assertValidAddress(address);
  if (to !== null) assertValidAddress(to);
  if (!['fail', 'skip'].includes(onConflict)) invalid('conflict policy must be fail or skip.');
  if (!(resolve instanceof Map)) invalid('conflict resolution must be a Map.');
  const selected = notes.map((note) => notePath(note));
  const seenSelected = new Set();
  for (const note of selected) {
    const folded = note.normalize('NFC').toLowerCase();
    if (seenSelected.has(folded)) invalid(`duplicate selected note ${note}.`);
    seenSelected.add(folded);
  }
  for (const [key, value] of resolve) {
    if (!selected.includes(key)) invalid('conflict resolution names an unselected note.');
    if (value?.action === 'skip') continue;
    if (value?.action !== 'path' || typeof value.destination !== 'string') invalid('conflict resolution must skip or rename a note.');
    notePath(value.destination);
  }
  const findings = [];
  const push = (code, fields = {}, detail = '', severity = 'error') => findings.push({ code, severity, ...fields, detail });
  const pushUnsafe = (path, fields = {}, detail = '') => {
    if (findings.some((finding) => finding.code === 'unsafe_path' && finding.path === path)) return;
    push('unsafe_path', { ...fields, path }, detail);
  };
  checkTreeRoot();
  const parent = parentAddress(address);
  if (!parent) push('not_direct_parent', { address }, 'Area can be returned only to its direct parent.');
  if (to !== null && to !== parent) push('not_direct_parent', { address, ref: to }, 'Area can be returned only to its direct parent.');
  const topicFinal = topic === undefined ? '' : plainText(topic, 'topic', 200);
  if (!parent) {
    sortReturnFindings(findings);
    return { specialist: address, parent: null, topic: topicFinal, notes: [], findings, specialistIdentity: null, parentIdentity: null };
  }
  const specialistIdentity = readReturnIdentity(address);
  const specialistMeta = specialistIdentity.meta;
  if (specialistIdentity.problem === 'unsafe') {
    pushUnsafe(specialistIdentity.unsafePath, { address }, specialistIdentity.detail);
  } else if (specialistIdentity.problem !== null) {
    push('specialist_missing', { address }, specialistIdentity.detail || 'specialist is missing or not live.');
  }
  const parentIdentity = readReturnIdentity(parent);
  const parentMeta = parentIdentity.meta;
  if (parentIdentity.problem === 'unsafe') {
    pushUnsafe(parentIdentity.unsafePath, { address: parent }, parentIdentity.detail);
  } else if (parentIdentity.problem !== null) {
    push('parent_missing', { address: parent }, parentIdentity.detail || 'parent is missing or not live.');
  }
  if (specialistMeta && specialistMeta.parent !== parent) {
    push('not_direct_parent', { address, ref: parent }, 'specialist passport parent differs from the direct parent address.');
  }
  if (parentMeta && (!Array.isArray(parentMeta.children) || !parentMeta.children.includes(address.split('/').pop()))) {
    push('not_direct_parent', { address, ref: parent }, 'parent passport does not list the specialist as a direct child.');
  }
  const topicValue = topic === undefined
    ? (specialistMeta && typeof specialistMeta.role === 'string'
      ? String(specialistMeta.role).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) || 'returned area'
      : 'returned area')
    : topicFinal;
  const notesResult = [];
  const seenDest = new Set();
  if (selected.length > MAX_RETURN_NOTES) invalid(`selected_notes may contain at most ${MAX_RETURN_NOTES} entries.`);
  for (const note of selected) {
    const row = { path: note, sha256: null, destination: null, action: 'blocked' };
    const badSource = unsafeAncestor([...address.split('/'), 'notes', ...note.split('/')]);
    if (badSource) { pushUnsafe(badSource, { address, note }, 'unsafe source note path ancestor; it is not read.'); notesResult.push(row); continue; }
    const source = join(cellDir(address), 'notes', ...note.split('/'));
    const sourceHash = stableHash(pushUnsafe, source, { address, note });
    if (sourceHash.problem === 'missing') {
      push('note_missing', { address, note, path: rel(source) }, 'the selected source note does not exist.');
      notesResult.push(row); continue;
    }
    if (sourceHash.problem) { notesResult.push(row); continue; }
    row.sha256 = sourceHash.hash;
    const resolution = resolve.get(note);
    if (resolution?.action === 'skip') { row.action = 'skip'; notesResult.push(row); continue; }
    const destination = resolution?.action === 'path' ? resolution.destination : note;
    row.destination = destination;
    const badDest = unsafeAncestor([...parent.split('/'), 'notes', ...destination.split('/')]);
    if (badDest) { pushUnsafe(badDest, { address: parent, note }, 'unsafe destination path ancestor; it is not read.'); notesResult.push(row); continue; }
    const destFull = join(cellDir(parent), 'notes', ...destination.split('/'));
    const destFolded = destination.normalize('NFC').toLowerCase();
    if (seenDest.has(`dst:${destFolded}`)) {
      push('duplicate_destination', { address: parent, note, ref: destination }, 'two selected notes return to the same destination.');
      row.action = 'conflict'; notesResult.push(row); continue;
    }
    seenDest.add(`dst:${destFolded}`);
    const existing = statQuiet(destFull);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      pushUnsafe(rel(destFull), { address: parent, note }, 'unsafe destination path; it is not read.');
      notesResult.push(row); continue;
    }
    if (!existing) { row.action = 'copy'; notesResult.push(row); continue; }
    const destHash = stableHash(pushUnsafe, destFull, { address: parent, note });
    if (destHash.problem && destHash.problem !== 'missing') { notesResult.push(row); continue; }
    if (destHash.hash === sourceHash.hash) { row.action = 'identical'; notesResult.push(row); continue; }
    if (onConflict === 'skip') { row.destination = null; row.action = 'skip'; notesResult.push(row); continue; }
    push('note_conflict', { address: parent, note, path: rel(destFull) },
      'Parent note differs from the selected specialist note; choose to skip or rename it explicitly.');
    row.action = 'conflict';
    notesResult.push(row);
  }
  if (specialistMeta) scanActiveTasks(push, address);
  if (specialistMeta) scanUnassignedChildren(push, address);
  if (specialistMeta && Array.isArray(specialistMeta.pending_requests) && specialistMeta.pending_requests.length) {
    push('pending_request', { address, count: specialistMeta.pending_requests.length }, 'the specialist has pending area requests.');
  }
  scanOpenHandoffs(push, address);
  scanActiveRuns(push, address);
  if (specialistMeta) scanActiveLocks(push, address);
  sortReturnFindings(findings);
  return { specialist: address, parent, topic: topicValue, notes: notesResult, findings,
    specialistIdentity: specialistIdentity.identity, parentIdentity: parentIdentity.identity };
}

// Plan builders used by the apply layer (later chunks); pure, no I/O.
export function buildReturnPlan(scan, operationId) {
  return normalizeReturnPlan({
    operation_id: operationId, specialist: scan.specialist, parent: scan.parent, topic: scan.topic,
    selected_notes: scan.notes.map((note) => ({
      path: note.path, sha256: note.sha256, destination: note.action === 'skip' ? null : note.destination ?? null,
    })),
  });
}
export function resolutionsFromPlan(plan) {
  const map = new Map();
  for (const note of plan.selected_notes) {
    if (note.destination === null) map.set(note.path, { action: 'skip' });
    else if (note.destination !== note.path) map.set(note.path, { action: 'path', destination: note.destination });
  }
  return map;
}

// Findings caused by the requester's OWN in-flight work never block request
// fixation (the specialist calls from inside its own live session), but they
// stay visible on the request and keep blocking accept/resume before the node
// closes.
export const SELF_WORK_FINDING_CODES = ['active_tasks', 'active_run', 'active_lock'];
export function requestBlockers(findings) {
  return findings.filter((f) => f.severity === 'error' && !SELF_WORK_FINDING_CODES.includes(f.code));
}

// Re-runs the read-only scan for the STORED plan (fail policy, plan-derived
// resolutions) and adds drift findings: a source note changed since the
// request, or either party's identity changed.
export function rescanReturnPlan(stored) {
  const plan = storedPlan(stored);
  const scan = scanReturn({ address: stored.specialist, to: stored.parent,
    notes: plan.selected_notes.map((n) => n.path), topic: plan.topic,
    onConflict: 'fail', resolve: resolutionsFromPlan(plan) });
  const findings = [...scan.findings];
  for (const note of plan.selected_notes) {
    if (note.destination === null) continue;
    const row = scan.notes.find((r) => r.path === note.path);
    if (row?.sha256 && row.sha256 !== note.sha256) {
      findings.push({ code: 'source_changed', severity: 'error', address: stored.specialist, note: note.path,
        path: `${stored.specialist}/notes/${note.path}`, detail: 'the specialist source note changed since the request.' });
    }
  }
  if (!sameIdentity(scan.specialistIdentity, stored.specialist_identity)) {
    findings.push({ code: 'specialist_missing', severity: 'error', address: stored.specialist, detail: 'specialist identity changed since the request.' });
  }
  if (!sameIdentity(scan.parentIdentity, stored.parent_identity)) {
    findings.push({ code: 'parent_missing', severity: 'error', address: stored.parent, detail: 'parent identity changed since the request.' });
  }
  sortReturnFindings(findings);
  return { findings };
}
