// Shared fixtures for the `area return` (#47) tests. Import AFTER the test file
// has called sandbox()/useAgentsRoot()/process.argv.push('--cwd', ...) so the
// engine modules bind to the per-file sandbox. Mirrors the handoff test helpers
// (caller env capture, in-process command runs with stdout/machine capture).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as state from '../../../skills/agent-new/assets/lib/foundation/state.js';
import * as meta from '../../../skills/agent-new/assets/lib/coordination/meta.js';
import * as outcomeEvent from '../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import * as model from '../../../skills/agent-new/assets/lib/area-return/model.js';
import * as store from '../../../skills/agent-new/assets/lib/area-return/store.js';
import * as scan from '../../../skills/agent-new/assets/lib/area-return/scan.js';
import * as apply from '../../../skills/agent-new/assets/lib/area-return/apply.js';
import * as commands from '../../../skills/agent-new/assets/lib/area-return/commands.js';
import * as outcome from '../../../skills/agent-new/assets/lib/area-return/outcome.js';
import * as locks from '../../../skills/agent-new/assets/lib/coordination/locks-core.js';
import * as cellRetire from '../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/cell-retire.js';

export { state, meta, outcomeEvent, model, store, scan, apply, commands, outcome, locks, cellRetire };

// Stable party addresses shared by every #47 test file (each has its own sandbox).
export const LEAD = 'lead';
export const CHILD = 'lead/specialist';
export const OTHER = 'other';
export const OUTSIDER = 'outsider';

// sha256 hex of a string or Buffer.
export function hashOf(value) { return createHash('sha256').update(value).digest('hex'); }

// Run fn as `address`, then restore AGENT_TREE_CALLER (undefined deletes it).
export function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
// Run fn as the owner (no caller identity), then restore.
export function asOwner(fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  delete process.env.AGENT_TREE_CALLER;
  try { return fn(); }
  finally { if (previous !== undefined) process.env.AGENT_TREE_CALLER = previous; }
}

// Stable per-file UUID v4 generators (lowercase, valid variant digits).
let idCounter = 0;
export const nextId = () => `47000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`;
export const nextOperationId = nextId;
let nodeIdCounter = 0;
const nextNodeId = () => `3a000000-0000-4000-8000-${String(++nodeIdCounter).padStart(12, '0')}`;

// Create one agent cell: passport meta + node.json profile + directories.
// - `parent` omitted: derived from the address (slice before last slash); pass null explicitly for a root.
// - `id === false`: omit node_id from meta (tests born-based identity fallback); null/omitted: generated.
// - `nodeProfile === false`: skip node.json (missing-profile tests).
export function createNode(address, {
  parent, children = [], contacts = [], pending = [], state: nodeState = 'live',
  role = null, id = null, born = null, nodeProfile = true,
} = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const resolvedRole = role ?? `role-${address}`;
  const metaBody = {
    address, role: resolvedRole, parent: actualParent, children, contacts, limits: {},
    pending_requests: pending, state: nodeState, born: born ?? `2026-12-15T00:00:00.000Z-${address}`,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  };
  if (id !== false) metaBody.node_id = id ?? nextNodeId();
  meta.writeMeta(address, metaBody);
  const cell = join(state.AGENTS_ROOT, ...address.split('/'));
  mkdirSync(join(cell, 'notes'), { recursive: true });
  if (nodeProfile) {
    const profile = {
      schema_version: 1, id: metaBody.node_id, role: resolvedRole,
      state: nodeState === 'retired' ? 'retired' : 'active',
    };
    if (metaBody.node_id === undefined) delete profile.id;
    writeFileSync(join(cell, 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
  }
  return metaBody.node_id;
}

// Write a note file under <AGENTS_ROOT>/<sender>/notes/<path>; returns the full path.
export function writeNote(sender, path, content) {
  const target = join(state.AGENTS_ROOT, ...sender.split('/'), 'notes', ...path.split('/'));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

// Minimal live tree: lead with one specialist child, plus an unrelated party,
// and the seed notes the return scenarios read.
export function freshTree() {
  rmSync(state.AGENTS_ROOT, { recursive: true, force: true });
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(LEAD, { children: ['specialist'] });
  createNode(CHILD);
  createNode(OTHER);
  writeNote(LEAD, 'parent-note.md', 'parent original\n');
  writeNote(CHILD, 'topic.md', '# Child topic\n');
  writeNote(CHILD, 'details.md', '# Child details\n');
  return { lead: LEAD, child: CHILD, other: OTHER };
}

// Run a function with console.log and the machine-outcome observer captured;
// state.args and process.argv are restored afterwards. Returns { lines, error,
// result, machine } — `machine` is the machine_outcome document, or null.
export function runCaptured(run) {
  const lines = [], events = [];
  const restoreObserver = outcomeEvent.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  let error = null, result = null;
  try { result = run(); }
  catch (caught) { error = caught; result = caught?.result ?? null; }
  finally { console.log = realLog; restoreObserver(); }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}

// One `area return` invocation exactly as the dispatcher drives it: replaces
// state.args (operands at `argv`, extra `flags`), optionally pushes rawArgv onto
// process.argv (for repeatable flags like --resolve), and runs `command`.
// `caller` is passed through as the resolved caller ({ agent: address } shape).
export function callCommand({ command = commands.cmdAreaReturn, argv = ['return'], flags = {}, caller = null, rawArgv = [] } = {}) {
  const savedArgs = { ...state.args };
  const savedArgv = process.argv.slice();
  if (rawArgv.length) process.argv.push(...rawArgv);
  for (const key of Object.keys(state.args)) delete state.args[key];
  state.args._ = [...argv];
  for (const [key, value] of Object.entries(flags)) state.args[key] = value;
  try {
    const { lines, error, result, machine } = runCaptured(() => command({ caller: caller ? { agent: caller } : null }));
    return { lines, error, result, machine };
  } finally {
    process.argv.length = 0;
    process.argv.push(...savedArgv);
    for (const key of Object.keys(state.args)) delete state.args[key];
    Object.assign(state.args, savedArgs);
  }
}

// Raw JSON.parse of a manifest by operation id (no validation, unlike store.readReturnManifest).
export function readManifestFile(id) {
  return JSON.parse(readFileSync(store.manifestPath(id), 'utf8'));
}

// Seed the private service for an already-prepared operation: optionally a
// parent decision receipt and journal rows. `by === 'user'` stores identity
// null; otherwise the parent identity from the manifest. Returns the manifest.
export function seedPrivate(id, { decision = null, reason = null, by = 'user', journal = [] } = {}) {
  store.serviceRoot(true);
  mkdirSync(dirname(store.manifestPath(id)), { recursive: true });
  const manifest = readManifestFile(id);
  if (decision === 'accepted' || decision === 'rejected') {
    const identity = by === 'user' ? null : manifest.parent_identity;
    const receipt = {
      schema_version: 1, operation_id: id, plan_sha256: manifest.plan_sha256, decision, by, identity,
      reason: decision === 'rejected' ? reason : null, at: new Date().toISOString(),
    };
    writeFileSync(store.decisionPath(id), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  for (const row of journal) {
    appendFileSync(store.journalPath(id), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
  }
  return manifest;
}

// Append JSON lines to an operation journal (interrupted-run fixtures).
export function appendJournalLines(id, rows) {
  for (const row of rows) {
    appendFileSync(store.journalPath(id), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
  }
}

// Hold the global return mutex (tests must set process.env.AT_MUTEX_WAIT_MS
// BEFORE importing state for a bounded wait). Returns the mutex path.
export function holdReturnMutex() {
  mkdirSync(dirname(store.RETURN_MUTEX), { recursive: true });
  writeFileSync(store.RETURN_MUTEX, `${JSON.stringify({
    started_at: new Date().toISOString(), what: 'test-holder', pid: process.pid, token: 'test-holder',
  })}\n`);
  return store.RETURN_MUTEX;
}

// Release the mutex held by holdReturnMutex().
export function releaseReturnMutex() {
  rmSync(store.RETURN_MUTEX, { force: true });
}

// Remove the whole private area-return service (clean-clone simulation).
export function removeReturnService() {
  rmSync(store.RETURNS_ROOT, { recursive: true, force: true });
}

// Read the shared events.jsonl ledger synchronously and return area_return rows.
export function areaEvents() {
  return readFileSync(join(state.META_ROOT, 'events.jsonl'), 'utf8')
    .split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'area_return');
}

// Path helpers for the shared party addresses (each test file has its own sandbox).
export const childPath = (...parts) => join(state.AGENTS_ROOT, ...CHILD.split('/'), ...parts);
export const parentPath = (...parts) => join(state.AGENTS_ROOT, ...LEAD.split('/'), 'notes', ...parts);
// Journal readers shared by the lifecycle/rollback suites.
export const journalRows = (id) => readFileSync(store.journalPath(id), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
export const stepsOf = (id) => journalRows(id).map((row) => row.step);
// A `copy_note` done row whose recorded sha256 is the current specialist bytes.
export function copyDoneRow(notePath, dest = notePath, extra = {}) {
  return { step: 'copy_note', status: 'done', path: notePath, destination: dest, created: true, existed: false,
    sha256: hashOf(readFileSync(childPath('notes', ...notePath.split('/')))), ...extra };
}

// An interrupted apply whose retirement already landed: parent files, journal
// rows INCLUDING retire_intent, passport/profile retired — the world the two
// unretire tests need (a retirement outside the operation must stay refused).
export function retiredWorld(id = nextOperationId(), notes = ['topic.md']) {
  freshTree();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes, topic: 'T' });
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'retired' });
  const profileFile = childPath('node.json');
  const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
  profile.state = 'retired';
  writeFileSync(profileFile, `${JSON.stringify(profile, null, 2)}\n`);
  const manifest = readManifestFile(id);
  for (const note of notes) {
    mkdirSync(dirname(parentPath(note)), { recursive: true });
    writeFileSync(parentPath(note), readFileSync(childPath('notes', ...note.split('/'))));
  }
  mkdirSync(dirname(parentPath('area-handoffs', `${id}.md`)), { recursive: true });
  writeFileSync(parentPath('area-handoffs', `${id}.md`), model.ownerMapBytes(model.storedPlan(manifest)));
  seedPrivate(id, { decision: 'accepted', journal: [copyDoneRow(notes[0]), { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false }, { step: 'map_done', status: 'done', created: true },
    { step: 'retire_intent', status: 'done', was_state: 'live' }] });
  return id;
}
