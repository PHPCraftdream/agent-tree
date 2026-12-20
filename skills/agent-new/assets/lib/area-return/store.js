// Private durable service for area returns (#47) under `_meta/area-returns/`:
// manifest, parent decision receipt and a phase journal per operation, guarded
// by the global `_meta/locks/_area-return.mutex`. Read-only paths never create
// directories; every leaf is lstat'ed before it is read, so no symlink is ever
// followed. State derivation (`stateOf`) mirrors handoff.js conventions.
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AGENTS_ROOT, META_ROOT, MutexTimeoutError } from '../foundation/state.js';
import { withMutexAt } from '../coordination/locks-core.js';
import { RETURN_SCHEMA_VERSION, invalid, opId, normalizeReturnPlan, returnPlanSha256, validIdentity, sameIdentity, plainText } from './model.js';
import { captureNodeProfile } from '../work/profile-export.js';
import { lockedRefusal } from './outcome.js';

export const RETURNS_ROOT = join(META_ROOT, 'area-returns');
export const RETURN_MUTEX = join(META_ROOT, 'locks', '_area-return.mutex');
const PLAN_KEYS = ['operation_id', 'specialist', 'parent', 'topic', 'selected_notes'];
const MANIFEST_KEYS = ['schema_version', ...PLAN_KEYS, 'specialist_identity', 'parent_identity', 'plan_sha256', 'created_at'];
const DECISION_KEYS = ['schema_version', 'operation_id', 'plan_sha256', 'decision', 'by', 'identity', 'reason', 'at'];
const APPLY_STEPS = ['copy_intent', 'copy_note', 'copied', 'map_intent', 'map_done', 'retire_intent', 'retired'];
const PHASE_STEPS = ['copy_intent', 'copied', 'map_intent', 'map_done', 'retire_intent', 'retired', 'complete', 'rolled_back'];

function statOrNull(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function assertDir(found) { return !!found && !found.isSymbolicLink() && found.isDirectory(); }
export function serviceRoot(create = false) {
  const meta = statOrNull(META_ROOT);
  if (meta?.isSymbolicLink() || (meta && !meta.isDirectory())) invalid('private area-return service path is missing or unsafe.');
  if (!meta && !create) return null;
  if (!meta) mkdirSync(META_ROOT, { recursive: true });
  if (!assertDir(statOrNull(META_ROOT))) invalid('private area-return service path is missing or unsafe.');
  const root = statOrNull(RETURNS_ROOT);
  if (root?.isSymbolicLink() || (root && !root.isDirectory())) invalid('private area-return service path is missing or unsafe.');
  if (!root && !create) return null;
  if (!root) mkdirSync(RETURNS_ROOT, { recursive: true });
  if (!assertDir(statOrNull(RETURNS_ROOT))) invalid('private area-return service path is missing or unsafe.');
  return RETURNS_ROOT;
}
export function manifestPath(id) { return join(RETURNS_ROOT, `${opId(id)}.json`); }
export function decisionPath(id) { return join(RETURNS_ROOT, `${opId(id)}.decision.json`); }
export function journalPath(id) { return join(RETURNS_ROOT, `${opId(id)}.journal.jsonl`); }
function readJson(path, label) {
  const before = statOrNull(path); if (!before) return null;
  if (before.isSymbolicLink() || !before.isFile()) invalid(`private ${label} path is unsafe.`);
  const text = readFileSync(path, 'utf8');
  try { return JSON.parse(text); } catch { invalid(`unreadable private ${label}.`); }
}
function exact(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object.`);
  const got = Object.keys(value).sort(), want = [...keys].sort();
  if (got.length !== want.length || got.some((key, index) => key !== want[index])) invalid(`${label} has missing or unknown fields.`);
}
export function readReturnManifest(id) {
  if (!serviceRoot(false)) return null;
  const stored = readJson(manifestPath(id), 'manifest'); if (!stored) return null;
  exact(stored, MANIFEST_KEYS, 'manifest');
  const plan = normalizeReturnPlan({ operation_id: stored.operation_id, specialist: stored.specialist, parent: stored.parent,
    topic: stored.topic, selected_notes: stored.selected_notes });
  const iso = (value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (stored.schema_version !== RETURN_SCHEMA_VERSION || stored.operation_id !== id
    || stored.plan_sha256 !== returnPlanSha256(plan) || !/^[0-9a-f]{64}$/.test(stored.plan_sha256)
    || !validIdentity(stored.specialist_identity, stored.specialist) || !validIdentity(stored.parent_identity, stored.parent)
    || !iso(stored.created_at)) invalid(`manifest integrity failed for ${id}.`);
  return stored;
}
export function readReturnDecision(stored) {
  if (!serviceRoot(false)) return null;
  const receipt = readJson(decisionPath(stored.operation_id), 'decision'); if (!receipt) return null;
  exact(receipt, DECISION_KEYS, 'decision receipt');
  const iso = (value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (receipt.schema_version !== RETURN_SCHEMA_VERSION || receipt.operation_id !== stored.operation_id
    || receipt.plan_sha256 !== stored.plan_sha256 || !['accepted', 'rejected'].includes(receipt.decision)
    || typeof receipt.by !== 'string' || !receipt.by || !iso(receipt.at)) invalid('invalid decision receipt.');
  if (receipt.decision === 'accepted') {
    if (receipt.reason !== null) invalid('invalid decision receipt.');
  } else if (receipt.reason !== null) plainText(receipt.reason, 'rejection reason', 1000);
  if (receipt.by === 'user') {
    if (receipt.identity !== null) invalid('invalid decision receipt.');
  } else if (!(receipt.by === stored.parent && validIdentity(receipt.identity, stored.parent)
    && sameIdentity(receipt.identity, stored.parent_identity))) invalid('invalid decision receipt.');
  return receipt;
}
export function readReturnJournal(id) {
  const root = serviceRoot(false); if (!root) return [];
  const path = journalPath(id);
  const found = statOrNull(path); if (!found) return [];
  if (found.isSymbolicLink() || !found.isFile()) invalid('private journal path is unsafe.');
  const raw = readFileSync(path, 'utf8').split('\n');
  const rows = [];
  for (let index = 0; index < raw.length; index++) {
    const line = raw[index];
    if (line === '') continue;
    let row;
    try { row = JSON.parse(line); } catch {
      // A torn trailing append (crash mid-write) is tolerated; anything else is corruption.
      if (index === raw.length - 1) continue;
      invalid('journal line is unreadable.');
    }
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.step !== 'string' || typeof row.status !== 'string') {
      if (index === raw.length - 1) continue;
      invalid('journal line is unreadable.');
    }
    rows.push(row);
  }
  return rows;
}
export function appendReturnJournal(id, row) {
  serviceRoot(true);
  const path = journalPath(id);
  const found = statOrNull(path);
  if (found && (found.isSymbolicLink() || !found.isFile())) invalid('journal path is unsafe.');
  let prefix = '';
  if (found) { const text = readFileSync(path, 'utf8'); if (text && !text.endsWith('\n')) prefix = '\n'; }
  appendFileSync(path, `${prefix}${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
}
// Exclusive publication: write a sibling temp, hard-link it into place, remove
// the temp. The `stat` pre-check refuses overwrites of an existing artifact.
export function publishReturnBytes(path, bytes, label) {
  if (statOrNull(path)) invalid(`${label} already exists; refusing to replace it.`);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { flag: 'wx' });
  try { linkSync(temp, path); } finally { try { unlinkSync(temp); } catch { /* temp cleanup */ } }
}
export function publishReturnJson(path, value, label) {
  publishReturnBytes(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), label);
}
export function withReturnMutex(label, fn) { return withMutexAt(RETURN_MUTEX, label, fn); }
export function stateOf(stored) {
  const rows = readReturnJournal(stored.operation_id);
  const decision = readReturnDecision(stored);
  const done = (step) => rows.some((row) => row.step === step && row.status === 'done');
  const progress = Object.fromEntries(PHASE_STEPS.map((step) => [step, done(step)]));
  let status;
  if (progress.rolled_back) status = 'rolled_back';
  else if (progress.complete) status = 'complete';
  else if (!decision) status = 'awaiting_approval';
  else if (decision.decision === 'rejected') status = 'rejected';
  else if (rows.some((row) => typeof row.step === 'string' && row.step.startsWith('rollback_'))) status = 'rolling_back';
  else if (rows.some((row) => APPLY_STEPS.includes(row.step))) status = 'in_progress';
  else status = 'accepted';
  return { ...stored, decision, status, progress };
}

// Global-mutex wrapper with the typed `area_return_locked` refusal.
export function withReturnLock(label, fn) {
  try { return withReturnMutex(label, fn); }
  catch (error) {
    if (error instanceof MutexTimeoutError) throw lockedRefusal();
    throw error;
  }
}

// Portable node.json profile: null = absent, undefined = unreadable/conflicting.
export function profileOf(address) {
  try {
    const cap = captureNodeProfile(address, { root: AGENTS_ROOT });
    return cap.exists ? cap.profile : null;
  } catch { return undefined; }
}

// Identity bond against the stored manifest. `adoptedId` is the stable node id
// recorded in the `retire_intent` journal row for a born-identity node whose
// first node.json was created by this operation's retirement.
export function matchesStoredIdentity(stored, meta, profile, adoptedId = null) {
  if (meta.address !== stored.specialist || meta.role !== stored.specialist_identity.role) return false;
  const rawId = meta.node_id ?? meta.id ?? null;
  const token = stored.specialist_identity.token;
  const born = token === `born:${meta.born}`;
  if (profile) {
    return (profile.id === token || (born && adoptedId !== null && profile.id === adoptedId))
      && profile.role === stored.specialist_identity.role && ['active', 'retired'].includes(profile.state)
      && (!rawId || String(rawId).toLowerCase() === profile.id.toLowerCase());
  }
  if (rawId) return String(rawId) === token || (born && adoptedId !== null && String(rawId) === adoptedId);
  return born;
}

// True when a previous attempt already MUTATED anything durable (bytes on disk
// or a retirement), so a mid-flight refusal must report partial: true.
export function priorStarted(rows) {
  return rows.some((r) => (r.status === 'done' && ((r.step === 'copy_note' && r.created === true)
    || (r.step === 'map_done' && r.created === true) || r.step === 'retired' || r.step === 'complete'))
    || (r.status === 'intent' && r.step === 'copy_note' && r.existed === false));
}

const NON_TERMINAL_RETURN = ['awaiting_approval', 'accepted', 'in_progress', 'rolling_back'];
const MANIFEST_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// The other unfinished operation for one specialist (its address fixes the
// parent pair), or null. Read-only; only `<uuid>.json` manifests are read, so
// decision receipts and journals never match.
export function activeReturnConflict({ specialist, exceptId }) {
  const root = serviceRoot(false);
  if (!root) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!MANIFEST_UUID.test(id) || id === exceptId) continue;
    const stored = readReturnManifest(id);
    if (!stored || stored.specialist !== specialist) continue;
    if (NON_TERMINAL_RETURN.includes(stateOf(stored).status)) return stored;
  }
  return null;
}
