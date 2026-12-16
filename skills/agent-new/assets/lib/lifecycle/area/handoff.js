// Private durable lifecycle for direct-child area knowledge handoffs.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readSync, linkSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { AGENTS_ROOT, args, assertValidAddress, die, requireFlagValue, unsafeSegmentReason, resolveCaller } from '../../foundation/state.js';
import { parentAddress, readMeta, updateMeta } from '../../coordination/meta.js';
import { MUTEX_TIMEOUT, withMutexAt } from '../../coordination/locks-core.js';
import { birthNode } from '../birth/impl.js';
import { preflightBirth } from '../birth/preflight.js';
import { cmdSend } from '../wake.js';
import { mainSessionOf, backendFlags, requestModel, approvalModel, refuseAckInRequest, refuseAgentAck } from './backend.js';
import { pendingAreaFor, dropAreaRequest, journalArea, noteDialog } from './store.js';
import { treePath } from '../../work/prompts/chain.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { commitCell, cellGitOrphanSuspected } from '../../foundation/git.js';
export const HANDOFF_SCHEMA_VERSION = 1;
export const MAX_HANDOFF_NOTES = 7;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const PLAN_KEYS = ['operation_id', 'sender', 'recipient', 'topic', 'overview', 'boundaries', 'selected_notes', 'first_task'];
const MANIFEST_KEYS = ['schema_version', ...PLAN_KEYS, 'sender_identity', 'recipient_identity', 'recipient_pending', 'plan_sha256', 'created_at'];
const PHASES = ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done'];
const SERVICE = 'area-handoffs';
function invalid(message) { die(`Invalid area handoff: ${message}`, 1); }
function opId(value) { if (typeof value !== 'string' || !UUID.test(value)) invalid('operation ID must be a lowercase UUID v4.'); return value; }
function stat(path) { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function exact(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object.`);
  const got = Object.keys(value).sort(), want = [...keys].sort();
  if (got.length !== want.length || got.some((key, index) => key !== want[index])) invalid(`${label} has missing or unknown fields.`);
}
function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || CONTROL.test(value)) invalid(`${label} must be trimmed text of at most ${max} characters.`);
  return value;
}
function address(value) { if (typeof value !== 'string' || !value) invalid('sender and recipient must be addresses.'); assertValidAddress(value); return value; }
function notePath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || /^[a-z]:/i.test(value) || /[:%?#]/.test(value)
    || value.split('/').some((part) => !part || part === '.' || part === '..' || unsafeSegmentReason(part))) invalid('selected notes must use safe relative paths under notes/.');
  return value;
}
export function normalizeHandoffPlan(input) {
  exact(input, PLAN_KEYS, 'plan');
  if (!Array.isArray(input.boundaries) || !input.boundaries.length || input.boundaries.length > MAX_HANDOFF_NOTES) invalid(`boundaries must have 1..${MAX_HANDOFF_NOTES} entries.`);
  if (!Array.isArray(input.selected_notes) || input.selected_notes.length > MAX_HANDOFF_NOTES) invalid(`selected_notes may contain at most ${MAX_HANDOFF_NOTES} entries.`);
  const seen = new Set(), notes = input.selected_notes.map((entry, index) => {
    exact(entry, ['path', 'sha256'], `selected_notes[${index}]`);
    const path = notePath(entry.path), folded = path.normalize('NFC').toLowerCase();
    if (seen.has(folded) || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)) invalid(`invalid or duplicate selected note ${path}.`);
    seen.add(folded); return { path, sha256: entry.sha256 };
  });
  return { operation_id: opId(input.operation_id), sender: address(input.sender), recipient: address(input.recipient),
    topic: text(input.topic, 'topic', 200), overview: text(input.overview, 'overview', 1000),
    boundaries: input.boundaries.map((item) => text(item, 'boundary', 1000)),
    selected_notes: notes, first_task: text(input.first_task, 'first_task', 5000) };
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function planHash(plan) { return hash(Buffer.from(JSON.stringify(plan), 'utf8')); }
export function handoffPlanSha256(input) { return planHash(normalizeHandoffPlan(input)); }
function checkRoot(root) {
  const absolute = resolve(root), volume = parse(absolute).root;
  for (let path = absolute; ; path = dirname(path)) {
    const found = stat(path);
    if (found?.isSymbolicLink() || (path === absolute && found && !found.isDirectory())) invalid(`unsafe tree root ${path}.`);
    if (path === volume) break;
  }
}
function checkedPath(root, parts, allowMissing = false) {
  checkRoot(root); let path = resolve(root);
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]); const found = stat(path), last = i === parts.length - 1;
    if (!found) { if (!allowMissing) invalid(`missing selected path ${path}.`); path = join(path, ...parts.slice(i + 1)); break; }
    if (found.isSymbolicLink() || (!last && !found.isDirectory()) || (last && !found.isFile())) invalid(`unsafe selected path ${path}.`);
  }
  const rel = relative(resolve(root), path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || resolve(path) === resolve(root)) invalid(`path escapes tree root: ${path}.`);
  if (existsSync(path)) {
    const realRel = relative(realpathSync.native(resolve(root)), realpathSync.native(path));
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`)) invalid(`real path escapes tree root: ${path}.`);
  }
  return path;
}
function sourceBytes(sender, item, checkDigest = true) {
  const path = checkedPath(AGENTS_ROOT, [...sender.split('/'), 'notes', ...item.path.split('/')]);
  const before = lstatSync(path), bytes = readFileSync(path), after = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || !bytes.equals(readFileSync(path))) invalid(`selected source changed while reading: ${item.path}.`);
  if (checkDigest && hash(bytes) !== item.sha256) invalid(`source hash mismatch: ${item.path}.`);
  return bytes;
}
function checkLinks(bytes, source, selected) {
  const links = [], content = bytes.toString('utf8');
  for (const m of content.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+[^)]*)?\s*\)/g)) links.push(m[1]);
  for (const m of content.matchAll(/^\s*\[[^\]]+\]:\s*(<[^>]*>|\S+)/gm)) links.push(m[1]);
  for (const m of content.matchAll(/\b(?:href|src)\s*=\s*(?:(['"])(.*?)\1|([^\s>]+))/gi)) links.push(m[2] ?? m[3]);
  for (const m of content.matchAll(/\b[a-z][a-z0-9+.-]*:[^\s<>"')]+/g)) links.push(m[0]);
  for (const raw of links) {
    let target = raw.trim().replace(/^<|>$/g, '');
    try { for (let i = 0; i < 4 && /%[0-9a-f]{2}/i.test(target); i++) target = decodeURIComponent(target); } catch { invalid(`malformed encoded link in ${source}.`); }
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || /^(\/|\\|[a-z]:)/i.test(target) || target.includes('\\')) invalid(`external or absolute link in ${source}.`);
    if (target.startsWith('#')) continue;
    const parts = target.split(/[?#]/, 1)[0].split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) invalid(`traversal link in ${source}.`);
    const resolved = [...source.split('/').slice(0, -1), ...parts].join('/').normalize('NFC').toLowerCase();
    if (!selected.has(resolved)) invalid(`unselected link target from ${source}.`);
  }
}
function readSources(plan) {
  const selected = new Set(plan.selected_notes.map((item) => item.path.normalize('NFC').toLowerCase()));
  return plan.selected_notes.map((item) => {
    const bytes = sourceBytes(plan.sender, item); checkLinks(bytes, item.path, selected);
    return { path: item.path, sha256: item.sha256, bytes };
  });
}
function identity(addr) {
  const meta = readMeta(addr);
  if (!meta || meta.address !== addr || typeof meta.role !== 'string' || !meta.role.trim() || meta.state !== 'live') invalid(`cannot establish live identity for ${addr}.`);
  const profilePath = checkedPath(AGENTS_ROOT, [...addr.split('/'), 'node.json'], true);
  let id = meta.node_id ?? meta.id ?? null;
  if (existsSync(profilePath)) {
    let profile; try { profile = JSON.parse(readFileSync(profilePath, 'utf8')); } catch { invalid(`unreadable portable identity for ${addr}.`); }
    if (!profile || profile.schema_version !== 1 || typeof profile.id !== 'string' || !UUID.test(profile.id) || profile.role !== meta.role || profile.state !== 'active'
      || Object.keys(profile).some((key) => !['schema_version', 'id', 'role', 'state'].includes(key)) || (id && id !== profile.id)) invalid(`conflicting portable identity for ${addr}.`);
    id = profile.id;
  }
  if (!id && meta.born) id = `born:${meta.born}`;
  if (typeof id !== 'string' || !id || id.length > 200 || CONTROL.test(id)) invalid(`no stable identity for ${addr}.`);
  return { address: addr, role: meta.role, token: id };
}
function same(a, b) { return !!a && !!b && a.address === b.address && a.role === b.role && a.token === b.token; }
function parties(sender, recipient) {
  const parent = readMeta(sender), child = readMeta(recipient), leaf = recipient.slice(recipient.lastIndexOf('/') + 1);
  if (parentAddress(recipient) !== sender || !parent?.children?.includes(leaf) || child?.address !== recipient || child.parent !== sender) invalid('recipient is not a registered direct child.');
  return { sender: identity(sender), recipient: identity(recipient) };
}
function service(create = false) {
  checkRoot(AGENTS_ROOT);
  const base = resolve(AGENTS_ROOT), metaPath = join(base, '_meta'), root = join(metaPath, SERVICE);
  const meta = stat(metaPath);
  if (meta?.isSymbolicLink() || (meta && !meta.isDirectory())) invalid('private handoff service path is missing or unsafe.');
  if (!meta && !create) return null;
  const found = stat(root);
  if (found?.isSymbolicLink() || (found && !found.isDirectory())) invalid('private handoff service path is missing or unsafe.');
  if (!create && !found) return null;
  if (create && !found) { mkdirSync(root, { recursive: true });
    const remeta = stat(metaPath), fresh = stat(root);
    if (remeta?.isSymbolicLink() || !remeta?.isDirectory() || fresh?.isSymbolicLink() || !fresh?.isDirectory()) invalid('private handoff service path is missing or unsafe.'); }
  return root;
}
function manifestPath(id) { const root = service(); return root ? join(root, `${opId(id)}.json`) : null; }
function artifactPath(id, suffix) { return join(service(), `${opId(id)}.${suffix}.json`); }
function locked(id, action) {
  service(true);
  const value = withMutexAt(`${manifestPath(id)}.mutex`, `area handoff ${id}`, action, { failClosed: true });
  if (value === MUTEX_TIMEOUT) die(`Handoff ${id} is busy; retry after the concurrent operation finishes.`, 7);
  return value;
}
function readJson(path, label) {
  const before = stat(path); if (!before) return null;
  if (before.isSymbolicLink() || !before.isFile()) invalid(`invalid private ${label} path.`);
  const bytes = readFileSync(path), after = stat(path);
  if (!after || before.dev !== after.dev || before.ino !== after.ino || !bytes.equals(readFileSync(path))) invalid(`private ${label} changed while read.`);
  try { return JSON.parse(bytes.toString('utf8')); } catch { invalid(`unreadable private ${label}.`); }
}
function planOf(value) { return Object.fromEntries(PLAN_KEYS.map((key) => [key, value[key]])); }
function validIdentity(value, addr) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'address,role,token'
    && value.address === addr && typeof value.role === 'string' && !!value.role && value.role.length <= 1000
    && typeof value.token === 'string' && !!value.token && value.token.length <= 200 && !CONTROL.test(value.token);
}
function readManifest(id) {
  const path = manifestPath(id); if (!path) return null;
  const stored = readJson(path, 'manifest'); if (!stored) return null;
  exact(stored, MANIFEST_KEYS, 'manifest'); const plan = normalizeHandoffPlan(planOf(stored));
  if (stored.schema_version !== HANDOFF_SCHEMA_VERSION || stored.operation_id !== id || stored.plan_sha256 !== planHash(plan) || !HASH.test(stored.plan_sha256)
    || !validIdentity(stored.sender_identity, stored.sender) || typeof stored.recipient_pending !== 'boolean'
    || (stored.recipient_pending ? stored.recipient_identity !== null : !validIdentity(stored.recipient_identity, stored.recipient))
    || !Number.isFinite(Date.parse(stored.created_at)) || stored.created_at !== new Date(stored.created_at).toISOString()) invalid(`manifest integrity failed for ${id}.`);
  return stored;
}
function readPhase(stored, phase) {
  const event = readJson(artifactPath(stored.operation_id, phase), 'progress'); if (!event) return null;
  exact(event, ['schema_version', 'operation_id', 'plan_sha256', 'phase', 'details', 'at'], 'progress');
  if (event.schema_version !== HANDOFF_SCHEMA_VERSION || event.operation_id !== stored.operation_id || event.plan_sha256 !== stored.plan_sha256
    || event.phase !== phase || !Number.isFinite(Date.parse(event.at)) || event.at !== new Date(event.at).toISOString() || !event.details || typeof event.details !== 'object') invalid(`invalid ${phase} progress.`);
  if (phase === 'born' && !validIdentity(event.details.identity, stored.recipient)) invalid('invalid child identity progress.');
  if (phase !== 'born' && Object.keys(event.details).length) invalid(`unexpected ${phase} progress details.`);
  return event;
}
function phasesOf(stored) { return Object.fromEntries(PHASES.map((phase) => [phase, readPhase(stored, phase)])); }
function childIdentity(stored, phases = phasesOf(stored)) { return phases.born?.details.identity ?? stored.recipient_identity; }
function receiptOf(stored, phases = phasesOf(stored)) {
  const receipt = readJson(artifactPath(stored.operation_id, 'receipt'), 'receipt'); if (!receipt) return null;
  exact(receipt, ['schema_version', 'operation_id', 'plan_sha256', 'decision', 'by', 'identity', 'reason', 'at'], 'receipt');
  if (receipt.schema_version !== HANDOFF_SCHEMA_VERSION || receipt.operation_id !== stored.operation_id || receipt.plan_sha256 !== stored.plan_sha256
    || !['accepted', 'rejected'].includes(receipt.decision) || receipt.by !== stored.recipient || !same(receipt.identity, childIdentity(stored, phases))
    || !Number.isFinite(Date.parse(receipt.at)) || receipt.at !== new Date(receipt.at).toISOString()) invalid('invalid child receipt.');
  if (receipt.decision === 'rejected') text(receipt.reason, 'rejection reason', 1000);
  else if (receipt.reason !== null) invalid('accepted receipt must have a null reason.');
  return receipt;
}
function currentParties(stored, birthWindow = false) {
  if (!same(identity(stored.sender), stored.sender_identity) || parentAddress(stored.recipient) !== stored.sender) invalid('sender identity or direct-child boundary changed.');
  const phases = phasesOf(stored), expected = childIdentity(stored, phases), child = readMeta(stored.recipient);
  if (!expected && !child) return phases;
  if (!expected && birthWindow && child?.parent === stored.sender && child.handoff_operation_id === stored.operation_id) return phases;
  const current = parties(stored.sender, stored.recipient);
  if (!same(expected, current.recipient)) invalid('recipient identity changed.');
  return phases;
}
function stateOf(stored) {
  const phases = phasesOf(stored), receipt = receiptOf(stored, phases);
  let status = receipt?.decision ?? (stored.recipient_pending ? 'awaiting_approval' : 'awaiting_receipt');
  if (stored.recipient_pending) {
    if (phases.owner_map_done) status = 'complete';
    else if (receipt?.decision === 'accepted' && phases.task_sent) status = 'accepted';
    else if (receipt?.decision === 'rejected') status = 'rejected';
    else if (phases.task_intent && !phases.task_sent) status = 'task_uncertain';
    else if (phases.task_sent) status = 'awaiting_receipt';
    else if (phases.copy_intent && !phases.copied) status = 'copy_pending';
    else if (phases.copied) status = 'ready_to_task';
    else if (phases.birth_intent && !phases.born) status = 'birth_uncertain';
    else if (phases.born) status = 'born';
  }
  return { ...stored, status, receipt, progress: Object.fromEntries(Object.entries(phases).map(([key, value]) => [key, !!value])) };
}
function publishExclusive(path, value, label, before = () => {}) {
  if (stat(path)) invalid(`${label} already exists; refusing to replace it.`);
  const temp = `${path}.${randomUUID()}.tmp`;
  let owned = false;
  try { writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' }); owned = true; before(); if (stat(path)) invalid(`${label} appeared during publication.`); linkSync(temp, path); }
  catch (error) { if (error.code === 'EEXIST') invalid(`${label} appeared during publication.`); throw error; }
  finally { if (owned) try { unlinkSync(temp); } catch {} }
}
function prepare(input, pending) {
  const plan = normalizeHandoffPlan(input), caller = resolveCaller();
  if (caller.agent !== plan.sender) invalid('only the resolved sender may prepare a handoff.');
  const captured = { sender: identity(plan.sender), recipient: pending ? null : parties(plan.sender, plan.recipient).recipient };
  if (pending && (parentAddress(plan.recipient) !== plan.sender || readMeta(plan.recipient))) invalid('requested recipient must be an unused direct child.');
  return locked(plan.operation_id, () => {
    const existing = readManifest(plan.operation_id);
    if (existing) {
      if (JSON.stringify(plan) !== JSON.stringify(normalizeHandoffPlan(planOf(existing))) || existing.recipient_pending !== pending
        || !same(existing.sender_identity, captured.sender) || (!pending && !same(existing.recipient_identity, captured.recipient))) invalid('operation ID conflicts with another owner or plan.');
      return stateOf(existing);
    }
    const snapshot = readSources(plan), stored = { schema_version: HANDOFF_SCHEMA_VERSION, ...plan,
      sender_identity: captured.sender, recipient_identity: captured.recipient, recipient_pending: pending,
      plan_sha256: planHash(plan), created_at: new Date().toISOString() };
    publishExclusive(manifestPath(plan.operation_id), stored, `operation ${plan.operation_id}`, () => {
      const fresh = readSources(plan);
      if (fresh.some((item, i) => !item.bytes.equals(snapshot[i].bytes)) || !same(identity(plan.sender), stored.sender_identity)) invalid('selected source or sender changed before publication.');
      if (!pending) parties(plan.sender, plan.recipient);
    });
    return stateOf(readManifest(plan.operation_id));
  });
}
export function prepareHandoff(plan) { return prepare(plan, false); }
export function prepareHandoffRequest(plan) { return prepare(plan, true); }
export function newHandoffOperationId() { return randomUUID(); }
export function snapshotHandoffNote(sender, pathValue) {
  const path = notePath(pathValue), full = checkedPath(AGENTS_ROOT, [...sender.split('/'), 'notes', ...path.split('/')]);
  const before = lstatSync(full), bytes = readFileSync(full), after = lstatSync(full);
  if (!before.isFile() || before.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino || !bytes.equals(readFileSync(full))) invalid(`selected note changed while reading: ${path}.`);
  return { path, sha256: hash(bytes) };
}
export function readHandoff(idValue) {
  const stored = readManifest(opId(idValue)); if (!stored) return null;
  const caller = resolveCaller();
  if (!caller.agent || (caller.agent !== stored.sender && caller.agent !== stored.recipient)) invalid('resolved caller may not read this private handoff.');
  currentParties(stored, true);
  return stateOf(stored);
}
export function readHandoffForApproval(idValue) {
  const stored = readManifest(opId(idValue)); if (!stored) return null;
  const caller = resolveCaller(); if ((caller.agent ?? null) !== parentAddress(stored.sender)) invalid('only the direct senior may approve this handoff.');
  currentParties(stored, true); return stateOf(stored);
}
export function readVerifiedHandoffNotes(id) { const state = readHandoff(id); return state ? readSources(planOf(state)) : null; }
export function readVerifiedHandoffNotesForApproval(id) { const state = readHandoffForApproval(id); return state ? readSources(planOf(state)) : null; }
function assertApprover(stored) { if ((resolveCaller().agent ?? null) !== parentAddress(stored.sender)) invalid('only the direct senior may advance this handoff.'); }
export function recordHandoffPhase(idValue, phase) {
  const id = opId(idValue); if (!PHASES.includes(phase)) invalid('unknown operation phase.');
  return locked(id, () => {
    const stored = readManifest(id); if (!stored) invalid('unknown handoff request.');
    assertApprover(stored);
    const phases = currentParties(stored, phase === 'born'), prior = readPhase(stored, phase);
    if (prior && ['birth_intent', 'task_intent'].includes(phase)) invalid(`${phase} is durable; the external result is uncertain.`);
    if (prior) return stateOf(stored);
    if (phase === 'birth_intent' && Object.values(phases).some(Boolean)) invalid('birth intent is out of order.');
    if ((phase === 'born' && !phases.birth_intent) || (phase === 'copy_intent' && !phases.born)
      || (phase === 'copied' && !phases.copy_intent) || (phase === 'task_intent' && !phases.copied)
      || (phase === 'task_sent' && !phases.task_intent)
      || (phase === 'owner_map_intent' && (!phases.task_sent || receiptOf(stored, phases)?.decision !== 'accepted'))
      || (phase === 'owner_map_done' && !phases.owner_map_intent)) invalid(`phase ${phase} is out of order.`);
    const details = phase === 'born' ? { identity: parties(stored.sender, stored.recipient).recipient } : {};
    const event = { schema_version: HANDOFF_SCHEMA_VERSION, operation_id: id, plan_sha256: stored.plan_sha256, phase, details, at: new Date().toISOString() };
    publishExclusive(artifactPath(id, phase), event, `${phase} marker`, () => currentParties(stored, phase === 'born'));
    return stateOf(stored);
  });
}
function childCopyPath(stored, note) { return join(AGENTS_ROOT, ...stored.recipient.split('/'), 'notes', '.handoff', stored.operation_id, ...note.path.split('/')); }
function safeDestination(path) {
  checkRoot(AGENTS_ROOT); let current = resolve(AGENTS_ROOT), parts = relative(current, resolve(path)).split(sep);
  if (!parts.length || parts[0] === '..') invalid(`destination escapes .agents: ${path}.`);
  for (let i = 0; i < parts.length; i++) { current = join(current, parts[i]); const found = stat(current);
    if (found?.isSymbolicLink() || (found && i < parts.length - 1 && !found.isDirectory()) || (found && i === parts.length - 1 && !found.isFile())) invalid(`unsafe destination ${current}.`); }
  return current;
}
function copySelected(stored, notes) {
  for (const note of notes) {
    const dest = safeDestination(childCopyPath(stored, note)), bytes = Buffer.from(note.bytes);
    if (hash(bytes) !== note.sha256) invalid(`verified note changed: ${note.path}.`);
    if (existsSync(dest)) { if (!readFileSync(dest).equals(bytes)) invalid(`copy conflict for ${note.path}.`); continue; }
    mkdirSync(dirname(dest), { recursive: true }); const temp = `${dest}.${randomUUID()}.tmp`; let owned = false;
    try { writeFileSync(temp, bytes, { flag: 'wx' }); owned = true; linkSync(temp, dest); } catch (error) { invalid(`exclusive selected copy failed: ${error.message}`); } finally { if (owned) try { unlinkSync(temp); } catch {} }
  }
}
function taskMessage(stored) {
  const refs = stored.selected_notes.map((note) => `- notes/.handoff/${stored.operation_id}/${note.path} (${note.sha256})`).join('\n');
  return `Area handoff ${stored.operation_id}: ${stored.topic}\n\nBoundaries:\n${stored.boundaries.map((v) => `- ${v}`).join('\n')}\n\nSelected copies:\n${refs}\n\nFirst task:\n${stored.first_task}\n\nReview only the selected copies and explicitly accept/reject with \`area handoff accept ${stored.operation_id}\` or \`area handoff reject ${stored.operation_id} --reason "..."\`. Never modify/delete the sender originals.`;
}
function reconcileBirth(stored) {
  const child = readMeta(stored.recipient);
  if (!child || child.parent !== stored.sender || child.handoff_operation_id !== stored.operation_id) return false;
  updateMeta(stored.sender, (parent) => { const name = stored.recipient.slice(stored.recipient.lastIndexOf('/') + 1); if (!parent.children.includes(name)) parent.children.push(name); });
  recordHandoffPhase(stored.operation_id, 'born'); return true;
}
function finalizeAcceptedAfterTask(id, state) { return state.progress.task_sent && !state.progress.owner_map_done && state.receipt?.decision === 'accepted' ? finalizeHandoff(id) : state; }
function approveHandoff(id, childAddress, caller) {
  let state = readHandoffForApproval(id);
  if (!state?.recipient_pending || state.recipient !== childAddress) invalid('handoff does not match the approved child.');
  if (state.progress.task_intent && !state.progress.task_sent) invalid('first-task outcome is uncertain; no replay is permitted.');
  const pending = pendingAreaFor(childAddress);
  if (!pending || pending.handoff_operation_id !== id || pending.handoff_plan_sha256 !== state.plan_sha256) {
    if (!pending && state.progress.task_sent) return finalizeAcceptedAfterTask(id, state);
    invalid('matching area request and immutable plan reservation are not pending.');
  }
  const chosen = backendFlags({ backendName: pending.backend, backendOpts: pending.backend_opts });
  if (chosen.ackGiven) refuseAgentAck(caller, chosen.backendName);
  const model = approvalModel({ backendName: chosen.backendName, pending });
  const effort = requireFlagValue('effort', '--effort requires a level.') || pending.effort || 'low';
  if (state.status === 'birth_uncertain' && !reconcileBirth(state)) invalid('birth outcome is ambiguous; no charged retry is permitted.');
  if (state.status === 'birth_uncertain') state = readHandoffForApproval(id);
  if (!state.progress.born) readVerifiedHandoffNotesForApproval(id); // verify selected paths/hashes/links before any paid birth
  if (!state.progress.birth_intent) {
    recordHandoffPhase(id, 'birth_intent');
    birthNode({ address: childAddress, role: pending.role, model, effort, forkFrom: null, backendName: chosen.backendName, backendOpts: chosen.backendOpts, policyArgv: [], limits: {}, handoffOperationId: id });
    state = recordHandoffPhase(id, 'born');
  } else if (!state.progress.born) invalid('birth intent exists without provable operation-bound child; fail closed.');
  if (!state.progress.copy_intent) recordHandoffPhase(id, 'copy_intent');
  if (!state.progress.copied) {
    const copiedNotes = readVerifiedHandoffNotesForApproval(id);
    copySelected(state, copiedNotes);
    state = readHandoffForApproval(id);
    if (cellGitOrphanSuspected(state.recipient)) invalid('child cell Git state is orphan-suspect; no paid task will be attempted.');
    commitCell(state.recipient, `area handoff: ${id} selected notes`);
    recordHandoffPhase(id, 'copied');
    state = readHandoffForApproval(id);
  }
  if (state.progress.task_sent) return finalizeAcceptedAfterTask(id, state);
  if (state.progress.task_intent && !state.progress.task_sent) invalid('first-task outcome is uncertain; no replay is permitted.');
  if (!pending || pending.handoff_operation_id !== id) invalid('matching area request is not pending.');
  const childMeta = readMeta(childAddress), stored = readManifest(id), reservation = pendingAreaFor(childAddress);
  if (!childMeta || childMeta.handoff_operation_id !== id || !same(identity(childAddress), childIdentity(stored))
    || reservation?.handoff_operation_id !== id || reservation.handoff_plan_sha256 !== stored.plan_sha256) invalid('child identity or immutable plan reservation no longer matches this handoff.');
  recordHandoffPhase(id, 'task_intent');
  cmdSend(childAddress, taskMessage(state), 'delegate', 'main', { kind: 'delegate', from: state.sender, caller, delegatedBy: state.sender, slugText: `handoff ${state.topic}` });
  // A child may receipt during cmdSend; finalize only after its successful return and durable task_sent.
  state = recordHandoffPhase(id, 'task_sent'); dropAreaRequest(childAddress);
  const receiptNote = state.receipt?.decision === 'accepted' ? 'The child accepted.'
    : state.receipt?.decision === 'rejected' ? 'The child rejected.' : 'Acceptance is pending.';
  journalArea({ kind: 'area_decision', from: caller?.agent ?? null, to: state.sender, text: `Handoff ${id} approved; ${childAddress} received only selected copies and its first task. ${receiptNote}`, slugText: `handoff ${state.topic}`, caller });
  noteDialog(state.sender, state.receipt ? `handoff ${state.topic} ${state.receipt.decision}; owner map ${state.receipt.decision === 'accepted' ? 'finalized' : 'not published'} (${id})` : `handoff ${state.topic} assigned to ${childAddress}; await receipt ${id}`);
  return finalizeAcceptedAfterTask(id, state);
}
function markdownText(value) {
  const special = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '.', '!', '|', '>', '~']);
  return Array.from(value, (char) => { const code = char.codePointAt(0); return code < 32 || code === 127 ? `\\u${code.toString(16).padStart(4, '0')}` : special.has(char) ? `\\${char}` : char; }).join('');
}
function encodedPathPart(part) { return part === '.' || part === '..' ? part : encodeURIComponent(part).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`); }
function ownerMapLink(stored, mapPath) {
  const copyDir = join(AGENTS_ROOT, ...stored.recipient.split('/'), 'notes', '.handoff', stored.operation_id);
  const target = relative(dirname(mapPath), copyDir), rootRelative = relative(resolve(AGENTS_ROOT), resolve(copyDir));
  if (target && !isAbsolute(target) && resolve(dirname(mapPath), target) === resolve(copyDir)
    && rootRelative && rootRelative !== '..' && !rootRelative.startsWith(`..${sep}`)) return `${target.split(sep).map(encodedPathPart).join('/')}/`;
  return `agent:${stored.recipient.split('/').map(encodedPathPart).join('/')}`;
}
function ownerBytes(stored, mapPath) {
  const body = `# Area owner: ${stored.topic}\n\nSpecialist: [${markdownText(stored.recipient)}](${ownerMapLink(stored, mapPath)})\n\nOverview:\n${stored.overview}\n\nBoundaries:\n${stored.boundaries.map((v) => `- ${v}`).join('\n')}\n`;
  return Buffer.from(`<!-- area-handoff:${stored.operation_id}:${stored.plan_sha256} -->\n${body}<!-- /area-handoff:${stored.operation_id} -->\n`);
}
function publishOwnerMap(stored) {
  const dest = safeDestination(join(AGENTS_ROOT, ...stored.sender.split('/'), 'notes', 'area-handoffs', `${stored.operation_id}.md`)), bytes = ownerBytes(stored, dest);
  if (existsSync(dest)) {
    if (!readFileSync(dest).equals(bytes)) invalid('owner-map destination belongs to different data.');
    commitCell(stored.sender, `area handoff: ${stored.operation_id} owner map`); // retry must persist even when the destination already exists
    return;
  }
  mkdirSync(dirname(dest), { recursive: true }); const temp = `${dest}.${randomUUID()}.tmp`; let owned = false;
  try { writeFileSync(temp, bytes, { flag: 'wx' }); owned = true; linkSync(temp, dest); } catch (error) { invalid(`owner-map publication failed exclusively: ${error.message}`); } finally { if (owned) try { unlinkSync(temp); } catch {} }
  commitCell(stored.sender, `area handoff: ${stored.operation_id} owner map`);
}
export function finalizeHandoff(idValue) {
  const id = opId(idValue), state = readHandoffForApproval(id);
  if (!state?.progress.task_sent || state.receipt?.decision !== 'accepted') invalid('only an explicitly accepted child can publish an owner map.');
  const stored = readManifest(id);
  if (!state.progress.owner_map_intent) recordHandoffPhase(id, 'owner_map_intent');
  if (!readPhase(stored, 'owner_map_intent')) invalid('owner-map intent is not durable.');
  publishOwnerMap(stored);
  recordHandoffPhase(id, 'owner_map_done');
  noteDialog(stored.sender, `handoff ${stored.topic} accepted; owner map references ${stored.recipient} (${id})`);
  return stateOf(readManifest(id));
}
function verifySelectedCopies(stored) {
  for (const note of stored.selected_notes) {
    const copy = safeDestination(childCopyPath(stored, note));
    if (!existsSync(copy) || hash(readFileSync(copy)) !== note.sha256) invalid(`child copy missing or changed: ${note.path}.`);
  }
}
export function recordHandoffReceipt(idValue, decision, reasonValue) {
  const id = opId(idValue); if (!['accepted', 'rejected'].includes(decision)) invalid('receipt must be accepted or rejected.');
  const reason = decision === 'rejected' ? text(reasonValue, 'rejection reason', 1000) : null;
  return locked(id, () => {
    const stored = readManifest(id); if (!stored) invalid(`unknown handoff ${id}.`);
    const caller = resolveCaller(), phases = currentParties(stored);
    if (caller.agent !== stored.recipient || !same(identity(stored.recipient), childIdentity(stored, phases))) invalid('only the identified recipient may receipt after task delivery.');
    if (stored.recipient_pending && !phases.task_sent) {
      if (!phases.task_intent) invalid('only the identified recipient may receipt after task delivery.');
      verifySelectedCopies(stored);
    }
    const old = receiptOf(stored, phases);
    if (old) { if (old.decision === decision && old.reason === reason && same(old.identity, identity(caller.agent))) return stateOf(stored); invalid('receipt conflicts with the existing decision.'); }
    if (decision === 'accepted' && stored.recipient_pending && phases.task_sent) verifySelectedCopies(stored);
    const receipt = { schema_version: HANDOFF_SCHEMA_VERSION, operation_id: id, plan_sha256: stored.plan_sha256, decision, by: caller.agent,
      identity: childIdentity(stored, phases), reason, at: new Date().toISOString() };
    publishExclusive(artifactPath(id, 'receipt'), receipt, 'child receipt', () => currentParties(stored));
    return stateOf(stored);
  });
}
// First task input: read once from stdin by the real command path; tests may inject
// chunks via setHandoffStdin (the only seam — every byte of validation is shared).
let readFirstTaskStdin = () => {
  const chunks = [], buffer = Buffer.alloc(8192);
  for (let n = readSync(0, buffer, 0, buffer.length, null); n > 0; n = readSync(0, buffer, 0, buffer.length, null)) chunks.push(Buffer.from(buffer.subarray(0, n)));
  return Buffer.concat(chunks);
};
export function setHandoffStdin(fn) { const previous = readFirstTaskStdin; readFirstTaskStdin = fn; return () => { readFirstTaskStdin = previous; }; }
export function cmdDelegateAreaHandoff({ caller }) {
  const actual = resolveCaller();
  if ((actual.agent ?? null) === null || (caller?.agent ?? null) !== actual.agent) invalid('delegate area handoff requires an actual agent caller that matches the declared caller.');
  const sender = actual.agent, recipient = args._[1];
  if (!sender || !recipient) invalid('Usage: delegate area <address> --handoff --operation <UUID> --topic <topic> --overview <overview> --boundaries "a;b" --notes <path,...> --role <role> (first task on stdin).');
  const operation = requireFlagValue('operation', '--operation is required for retry-safe handoffs.'), topic = requireFlagValue('topic', '--topic is required.');
  const overview = requireFlagValue('overview', '--overview is required.');
  const boundaries = String(requireFlagValue('boundaries', '--boundaries is required.')).split(';').map((v) => v.trim()).filter(Boolean);
  const paths = String(requireFlagValue('notes', '--notes is required.')).split(',').map((v) => v.trim()).filter(Boolean);
  const selected_notes = paths.map((path) => snapshotHandoffNote(sender, path));
  const plan = normalizeHandoffPlan({ operation_id: operation, sender, recipient, topic: String(topic), overview: String(overview), boundaries, selected_notes, first_task: readFirstTaskStdin().toString('utf8').trim() });
  if (parentAddress(recipient) !== sender) invalid('recipient must be a direct child.');
  const base = mainSessionOf(sender), chosen = backendFlags(base); refuseAckInRequest(chosen.ackGiven);
  const model = requestModel({ backendName: chosen.backendName, base }), effort = requireFlagValue('effort', '--effort requires a level.') || base.effort || 'low';
  const role = requireFlagValue('role', '--role requires a responsibility.') || `Specialist: ${plan.topic}`;
  preflightBirth({ address: recipient, backendName: chosen.backendName, backendOpts: chosen.backendOpts, forkFrom: null, deferEnforcement: true });
  const request = { kind: 'area', address: recipient, requester: sender, role, model, effort, source: null,
    reason: `Handoff ${operation}: ${plan.topic}`, time: new Date().toISOString(), backend: chosen.backendName,
    backend_opts: chosen.backendOpts, handoff_operation_id: operation, handoff_plan_sha256: planHash(plan) };
  updateMeta(sender, (meta) => {
    meta.pending_requests ||= [];
    const reservations = meta.pending_requests.filter((value) => value.kind === 'area' && value.address === recipient);
    if (reservations.length) {
      if (reservations.length !== 1 || reservations[0].requester !== sender || reservations[0].handoff_operation_id !== operation
        || reservations[0].handoff_plan_sha256 !== request.handoff_plan_sha256) {
        invalid('another request reserves the address, or its legacy plan hash cannot be verified.');
      }
    } else meta.pending_requests.push(request);
  });
  const state = prepareHandoffRequest(plan);
  const senior = parentAddress(sender);
  journalArea({ kind: 'area_request', from: sender, to: senior ?? 'user', chain: senior ? treePath(sender, senior) : [sender],
    text: `Handoff ${operation}: ${plan.topic}\nSelected notes/hashes: ${plan.selected_notes.map((v) => `${v.path} ${v.sha256}`).join(', ')}\nBoundaries: ${plan.boundaries.join('; ')}\nFirst task: ${plan.first_task}\nApprove: area approve ${recipient} --handoff ${operation}.`, slugText: `handoff ${plan.topic}`, caller });
  console.log(`Handoff ${state.operation_id} recorded; no child is created until approval.`);
  observeOutcome({ type: 'machine_outcome', document: { outcome: 'success', reason_code: 'area_request_pending', exit_code: 5, work_started: false, partial: false, paid_stage: 'not_started', ids: { address: recipient, ...(UUID.test(operation) ? { operation_id: operation } : {}) }, safe_next_action: 'wait_for_senior_decision_no_retry' } }); die('', 5);
}
export function cmdApproveHandoff({ address: childAddress, caller }) {
  const id = opId(requireFlagValue('handoff', '--handoff requires an operation ID.'));
  const state = approveHandoff(id, childAddress, caller);
  if (state.status === 'accepted') return finalizeHandoff(id);
  if (state.status === 'complete' || state.status === 'rejected') { console.log(`Handoff ${id}: ${state.status}.`); return state; }
  console.log(`Handoff ${id}: ${state.status}; explicit child receipt is required.`); return state;
}
export function cmdAreaHandoff() {
  const action = args._[1], raw = args._[2], id = typeof raw === 'string' ? opId(raw) : null;
  if (!id || !['status', 'accept', 'reject', 'finalize'].includes(action)) invalid('Usage: area handoff status|accept|reject|finalize <operation-id>.');
  if (action === 'status') { const state = readHandoff(id); if (!state) { console.log('No handoff operation found.'); return null; }
    const result = { operation_id: id, status: state.status, progress: Object.fromEntries(Object.entries(state.progress || {}).filter(([, value]) => typeof value === 'boolean')) };
    console.log(JSON.stringify(result, null, 2)); return result; }
  if (action === 'accept' || action === 'reject') { const state = recordHandoffReceipt(id, action === 'accept' ? 'accepted' : 'rejected', action === 'reject' ? args.reason : undefined); console.log(`Handoff ${id}: ${state.status}.`); return state; }
  const state = finalizeHandoff(id); console.log(`Handoff ${id}: ${state.status}.`); return state;
}
