// `move apply` / `move rollback` (#46) shared helpers: emitOutcome, refuseBlockers, and
// the shared verification for BOTH phases. Import graph stays acyclic.
import { appendFileSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { args, die, META_ROOT } from '../../../foundation/state.js';
import { jsonRequested, emitJson } from '../../json.js';
import { OP, safeAddress } from '../../../foundation/backend-call/result-projections.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { PROFILE_ID_PATTERN } from '../../../work/profiles/profile-schema.js';
import { cellDir, metaAt, readNodeId, rel, safePassport, statQuiet, unsafeAncestor } from '../move-preview-scan.js';

export function publicMoves(moves) {
  return (Array.isArray(moves) ? moves : [])
    .filter((m) => m && OP.test(m.id ?? '') && safeAddress(m.old ?? '') && safeAddress(m.new ?? ''))
    .map(({ id, old, new: to }) => ({ id, old, new: to }));
}

export function emitOutcome({ reasonCode, exitCode, workStarted, partial = false, ids = {}, nextAction = 'none', extra = {} }) {
  const moves = publicMoves(extra.moves); // ONLY the public projection is ever emitted
  const findings = Array.isArray(extra.findings) ? extra.findings : [];
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: exitCode === 0 ? 'success' : (workStarted ? 'failure_after_work' : 'pre_call_refusal'),
    reason_code: reasonCode, exit_code: exitCode, work_started: workStarted, partial,
    paid_stage: 'not_started', ids, safe_next_action: nextAction,
    ...(extra.target !== undefined ? { target: extra.target } : {}),
    ...(Array.isArray(extra.moves) ? { moves } : {}),
    ...(findings.length ? { findings } : {}),
    ...(typeof extra.detail === 'string' && extra.detail ? { detail: extra.detail } : {}),
  } });
  if (jsonRequested(args)) {
    emitJson({ schema: 1, scope: ids.address ?? null,
      ...(safeAddress(ids.address ?? '') ? { src: ids.address } : {}),
      refusal: reasonCode,
      ...(extra.target !== undefined ? { target: extra.target } : {}),
      ...(Array.isArray(extra.moves) ? { moves } : {}),
      ...(findings.length ? { findings } : {}) });
  } else if (exitCode !== 0) { // text mode: reason code, top findings, honest work_started
    const cause = (Array.isArray(extra.findings) ? extra.findings : [])
      .filter((f) => f && f.severity === 'error').slice(0, 3)
      .map((f) => `${f.code}${findingTags(f)}`).join(', ');
    console.log(`Refused: ${reasonCode}${cause ? ` (${cause})` : ''} — work_started: ${!!workStarted}. Next: ${nextAction}.`);
  }
  die('', exitCode);
}

function findingTags(f) {
  const tags = ['address', 'sender', 'recipient', 'operation_id', 'ref', 'path', 'run_id']
    .filter((key) => f[key] !== undefined).map((key) => `${key}=${f[key]}`);
  return tags.length ? ` [${tags.join(' ')}]` : '';
}

function printMoves(moves) { // text sections, preview's style
  console.log('Moves (stable UUID: old -> new)');
  for (const move of moves) console.log(`  ${move.id ?? '(no stable ID)'}: ${move.old} -> ${move.new}`);
}

function printFindings(findings, summary) {
  const blockers = findings.filter((f) => f.severity === 'error');
  const section = (title, codes) => {
    const rows = findings.filter((f) => codes.includes(f.code));
    if (!rows.length) return;
    console.log(title);
    for (const f of rows) console.log(`  ${f.code} (${f.severity})${findingTags(f)}: ${f.causes?.join(' ') ?? f.detail}`);
  };
  section('Identity', ['node_identity_missing', 'node_id_conflict']);
  section('Dependencies and links', ['external_parent_ref', 'external_child_ref', 'external_contact_ref', 'contact_ref', 'completed_handoff_link', 'handoff_map_link']);
  section('Active calls and open operations', ['active_run', 'active_lock', 'open_handoff_operation', 'pending_request']);
  const sessions = findings.filter((f) => f.code === 'cwd_bound_session');
  if (sessions.length) {
    console.log('Sessions');
    for (const f of sessions) console.log(`  ${f.address} session=${f.session}${f.backend ? ` backend=${f.backend}` : ''} (${f.severity}): ${f.detail}`);
  }
  section('Blockers', blockers.map((f) => f.code));
  console.log(summary);
}

export function refuseBlockers(src, target, scan, verb) {
  const blockers = scan.findings.filter((f) => f.severity === 'error');
  if (!jsonRequested(args)) {
    printMoves(scan.moves);
    printFindings(scan.findings, `${verb}: blocked by ${blockers.length} blocker(s); nothing was moved.`);
  }
  emitOutcome({ reasonCode: 'move_apply_blockers_present', exitCode: 4, workStarted: false,
    ids: safeAddress(src) ? { address: src } : {}, nextAction: 'resolve_blockers_no_automatic_move',
    extra: { target, moves: scan.moves, findings: scan.findings } });
}

// --- move run/journal/plan reading (used by run + rollback + CLI) -----------

export const MOVES_ROOT = join(META_ROOT, 'moves'); // append-only journal; writeJsonAtomic only for plan.json
export const MOVE_MUTEX = join(META_ROOT, 'locks', '_move.mutex');

export function journal(runDir, step, status, extra = {}) {
  const path = join(runDir, 'journal.jsonl');
  chainPlain(runDir, 'dir');
  chainPlain(path, 'any'); // absent ok; if present: a plain file, never a link
  let text = '';
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (text.length > 0 && !text.endsWith('\n')) {
    writeFileSync(path, text.slice(0, text.lastIndexOf('\n') + 1)
      + `${JSON.stringify({ at: new Date().toISOString(), step: 'torn_tail', status: 'skipped' })}\n`);
  }
  appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), step, status, ...extra }) + '\n');
}

// Per-run journal read: a torn TRAILING line stays skippable; anything else undecodable
// refuses through `onConflict`; a MISSING journal is zero progress.
export function readJournal(runDir, onConflict) {
  const path = join(runDir, 'journal.jsonl');
  let found;
  try { found = lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) { /* node:coverage ignore next 6 */ // lstat failure other than ENOENT: an OS error
    // ENOENT is the ONLY legitimate absence (zero progress); any other lstat error is a
    // conflict — a read failure must never silently zero recorded progress.
    if (error?.code === 'ENOENT') return [];
    onConflict?.('journal.jsonl could not be stat-ed');
    return [];
  }
  if (found === undefined) return [];
  if (found.isSymbolicLink() || !found.isFile()) {
    onConflict?.('journal.jsonl is not a regular file (symlink or substitution suspected)');
    return [];
  }
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch { /* node:coverage ignore next 3 */ // journal unreadable: an OS read failure
    onConflict?.('journal.jsonl exists but could not be read');
    return [];
  }
  const raw = text.split('\n');
  const rows = [];
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (line === '') continue;
    let row = null;
    try { row = JSON.parse(line); } catch { row = null; }
    const ok = row && typeof row === 'object' && !Array.isArray(row)
      && typeof row.step === 'string' && typeof row.status === 'string';
    if (ok) { if (row.step !== 'torn_tail') rows.push(row); continue; } // marker = non-event
    if (i === raw.length - 1) continue; // torn trailing append: skippable
    onConflict?.(`journal.jsonl line ${i + 1} is unreadable or not a move journal event`);
    return [];
  }
  return rows;
}

export function stepDone(rows, step, address, ref) {
  return rows.some((row) => row.step === step && row.address === address && row.status === 'done'
    && (ref === undefined || row.ref === ref));
}

export function hasStep(rows, step) { return rows.some((row) => row.step === step && row.status === 'done'); }

// --- plan-shape validation (a structurally invalid plan is never trusted) ---
export function validatePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || plan.schema !== 1) return 'schema';
  if (typeof plan.src !== 'string' || !safeAddress(plan.src)) return 'src';
  if (plan.target !== undefined && plan.target !== null
    && (typeof plan.target !== 'string' || !safeAddress(plan.target))) return 'target';
  if (typeof plan.new_root !== 'string' || !plan.new_root) return 'new_root';
  // Internal consistency: new_root IS the re-stitched src target geometry; every row's
  // `new` follows src-prefix restitching exactly; old_parent fields only on the src row,
  // consistent with its old address; every row (no-op rows included) has a valid UUID id.
  const leaf = plan.src.slice(plan.src.lastIndexOf('/') + 1);
  if (plan.new_root !== (plan.target ? `${plan.target}/${leaf}` : leaf)) return 'new_root geometry';
  if (!Array.isArray(plan.moves) || !plan.moves.length) return 'moves';
  const restitch = (address) => address === plan.src ? plan.new_root : `${plan.new_root}${address.slice(plan.src.length)}`;
  for (const row of plan.moves) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return 'moves row';
    if (row.local_section !== undefined && row.local_section !== null && (typeof row.local_section !== 'object' || Array.isArray(row.local_section))) return 'moves row local_section';
    if (typeof row.id !== 'string' || !OP.test(row.id)) return 'moves row id';
    if (typeof row.old !== 'string' || !safeAddress(row.old)) return 'moves row old';
    if (typeof row.new !== 'string' || !safeAddress(row.new)) return 'moves row new';
    if (row.old !== plan.src && !row.old.startsWith(`${plan.src}/`)) return 'moves row old scope';
    if (row.old !== row.new && row.new !== restitch(row.old)) return 'moves row new restitch';
    if (row.old !== plan.src) {
      if (row.old_parent !== undefined || row.old_parent_children_removed !== undefined) return 'moves row old_parent scope';
    } else {
      if (row.old_parent !== undefined && row.old_parent !== null && row.old_parent !== parentOf(plan.src)) return 'moves row old_parent';
      if (row.old_parent_children_removed !== undefined && row.old_parent_children_removed !== null
        && row.old_parent_children_removed !== leaf) return 'moves row old_parent_children_removed';
    }
    const was = row.was;
    if (!was || typeof was !== 'object' || Array.isArray(was)) return 'moves row was';
    if (typeof was.address !== 'string') return 'was.address';
    if (!('parent' in was) || !(was.parent === null || typeof was.parent === 'string')) return 'was.parent';
    if (!('contacts' in was) || !(was.contacts === null || Array.isArray(was.contacts))) return 'was.contacts';
    if (!was.sessions || typeof was.sessions !== 'object' || Array.isArray(was.sessions)) return 'was.sessions';
  }
  if (plan.cross_before !== undefined && !Array.isArray(plan.cross_before)) return 'cross_before';
  for (const snap of plan.cross_before ?? []) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return 'cross_before row';
    if (typeof snap.address !== 'string' || !safeAddress(snap.address)) return 'cross_before address';
    if (!(snap.parent === null || snap.parent === undefined || typeof snap.parent === 'string')) return 'cross_before parent';
    if (!(snap.children === null || snap.children === undefined || Array.isArray(snap.children))) return 'cross_before children';
    if (!(snap.contacts === null || snap.contacts === undefined || Array.isArray(snap.contacts))) return 'cross_before contacts';
  }
  if (plan.target_children_before !== undefined && plan.target_children_before !== null
    && !Array.isArray(plan.target_children_before)) return 'target_children_before';
  return null;
}

export function readPlan(runDir) {
  const path = join(runDir, 'plan.json');
  const found = statQuiet(path);
  if (!found || found.isSymbolicLink() || !found.isFile()) return null;
  try {
    const plan = JSON.parse(readFileSync(path, 'utf8'));
    return validatePlan(plan) ? null : plan;
  } catch { return null; }
}

// lstat with an ABSENCE-vs-ERROR contract: ENOENT → undefined; any other error THROWS.
function lstatStrict(path) {
  try { return lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

// Every `_meta/moves/<id>/` run dir with a usable plan; ANY non-ENOENT stat error,
// symlink/junction, vanished entry, non-dir non-file entry, corrupt/invalid plan, or
// plan.move_run_id ≠ the dir name is ambiguous → null (only a MISSING root is []).
export function listRuns() {
  let root;
  try { root = lstatStrict(MOVES_ROOT); } catch { return null; }
  if (root === undefined) return [];
  if (root.isSymbolicLink() || !root.isDirectory()) return null;
  const entries = readdirSafe(MOVES_ROOT);
  if (entries === null) return null;
  const out = [];
  for (const entry of entries) {
    let found;
    try { found = lstatStrict(join(MOVES_ROOT, entry)); } catch { return null; }
    if (found && found.isFile() && !found.isSymbolicLink()) continue; // provably inert
    if (!found || found.isSymbolicLink() || !found.isDirectory()) return null;
    const dir = join(MOVES_ROOT, entry);
    const plan = readPlan(dir);
    if (!plan || !safeAddress(plan.src ?? '') || plan.move_run_id !== entry) return null;
    out.push({ id: entry, dir, plan });
  }
  return out;
}

function readdirSafe(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { entries = null; }
  return entries;
}

export function planMatches(plan, src, target, moves) {
  const sameMoves = (a, b) => a.length === b.length && a.every((row, i) =>
    row.id === b[i].id && row.old === b[i].old && row.new === b[i].new);
  const targetOf = (p) => (typeof p.target === 'string' ? p.target : null);
  return plan.src === src && targetOf(plan) === target && Array.isArray(plan.moves)
    && sameMoves(plan.moves, moves.map(({ id, old, new: to }) => ({ id, old, new: to })));
}

export function passportOrRefuse(push, address, src, workStarted = false, partial = false, extra = {}) {
  const { meta, blocked } = safePassport(push, address);
  if (blocked || !meta) { /* node:coverage ignore next 3 */ // an unsafe or unreadable passport met mid-run
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted, partial,
      ids: safeAddress(src) ? { address: src } : {}, nextAction: 'inspect_state_no_retry', extra });
  }
  return meta;
}

// Fresh-scan error findings NOT forgivable for `--resume`/rollback: ONLY this plan's own
// rename-mid-flight artifacts, proven by the landed root pair on the fs; the rest never.
export function reconcilableWith(plan, finding) {
  if (!['source_missing', 'node_identity_missing', 'node_id_conflict', 'address_collision'].includes(finding.code)) return false;
  if (typeof finding.address !== 'string') return false;
  const oldRoot = plan.src;
  const newRoot = typeof plan.new_root === 'string' ? plan.new_root : null;
  if (!newRoot) return false;
  // The landed-rename proof: this run's own root pair on the fs (statQuiet fails closed).
  if (statQuiet(cellDir(oldRoot)) || !statQuiet(cellDir(newRoot))) return false;
  return plan.moves.some((row) => row.old === finding.address || row.new === finding.address);
}

// The run-conflict scan, pre-mutex and re-run inside the move mutex (verdict table:
// already_done / already_resolved / conflict / interrupted / rollback-in-progress).
export function refuseOnRunConflicts(runs, src, target, moves, resume) {
  for (const run of runs.filter((candidate) => candidate.plan.src === src)) {
    const matches = planMatches(run.plan, src, target, moves);
    const rows = readJournal(run.dir, () => emitOutcome({
      reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry',
      extra: { target, moves: run.plan.moves, findings: [] } }));
    const observed = { target, moves: run.plan.moves, findings: [] };
    if (hasStep(rows, 'complete')) {
      if (matches) {
        emitOutcome({ reasonCode: 'move_apply_already_done', exitCode: 4, workStarted: false,
          ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry', extra: observed });
      }
      continue;
    }
    if (hasStep(rows, 'rolled_back')) {
      if (resume) {
        emitOutcome({ reasonCode: 'move_apply_already_resolved', exitCode: 4, workStarted: false,
          ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry', extra: observed });
      }
      continue;
    }
    if (!matches) {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry', extra: observed });
    }
    // A rollback BEGUN but unfinished (any rollback_* intent/done, `rolled_back` absent)
    // must never be run over: a forward `--resume` refuses typed, naming the rollback,
    // with NO writes; a fresh apply already refused above as move_apply_interrupted.
    if (resume && rows.some((r) => typeof r.step === 'string' && r.step.startsWith('rollback_'))) {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry',
        extra: { ...observed, detail: 'a rollback is in progress on this run' } });
    }
    if (!resume) {
      emitOutcome({ reasonCode: 'move_apply_interrupted', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: run.id }, nextAction: 'inspect_state_no_retry', extra: observed });
    }
  }
}

// --- dual-hierarchy row identity (real geometry at every interruption point) ---

// `was` completeness: every field a restore may need is present and typed — a missing
// snapshot is a refusal; absence of evidence is never evidence of absence.
function wasProblem(row) {
  const was = row.was;
  if (!was || typeof was !== 'object' || Array.isArray(was)) return `plan row ${row.old} has no restorable was snapshot`;
  if (typeof was.address !== 'string' || was.address !== row.old) return `plan row ${row.old} has an invalid was.address`;
  if (!('parent' in was) || !(was.parent === null || typeof was.parent === 'string')) return `plan row ${row.old} is missing was.parent`;
  if (!('contacts' in was) || !(was.contacts === null || Array.isArray(was.contacts))) return `plan row ${row.old} is missing was.contacts`;
  if (!was.sessions || typeof was.sessions !== 'object' || Array.isArray(was.sessions)) return `plan row ${row.old} is missing was.sessions`;
  return null;
}

// Location probe over BOTH hierarchies: exactly one of the two addresses may exist.
export function locationOf(oldPath, newPath) {
  const oldFound = statQuiet(oldPath);
  const newFound = statQuiet(newPath);
  if (oldFound && newFound) return { error: 'present at BOTH old and new (collision)' };
  if (!oldFound && !newFound) return { error: 'absent at BOTH old and new' };
  return { at: newFound ? 'new' : 'old' };
}

function normalizeUuid(value) {
  return typeof value === 'string' && PROFILE_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function readCellUuid(address) {
  try { return normalizeUuid(readNodeId(address).id); } catch { return null; }
}

// Portable-UUID proof at KNOWN cell/_meta addresses: both ids exist and AGREE with each
// other and the plan row id; applied to no-op rows too (at old).
function uuidProblem(row, cellAddress, metaAddress) {
  const cellId = readCellUuid(cellAddress); /* node:coverage ignore next 1 */ // no-op sink for an unsafe passport
  const passport = safePassport(() => {}, metaAddress);
  const raw = typeof passport.meta?.node_id === 'string' ? passport.meta.node_id
    : typeof passport.meta?.id === 'string' ? passport.meta.id : null;
  const passportId = passport.blocked ? null : normalizeUuid(raw);
  if (!cellId) return `no portable id in node.json at the cell dir of ${row.old}`;
  if (!passportId) return `no portable id in the passport at the _meta dir of ${row.old}`;
  if (cellId !== passportId) return `cell/passport identity disagreement for ${row.old}`;
  if (row.id && cellId !== row.id.toLowerCase()) return `the node at ${row.old} is not plan row ${row.id} (foreign substitution)`;
  return null;
}

// Claimed rename progress for one SOURCE-row step, BOTH directions: forward
// `move_cell`/`move_meta` claim NEW via `done` or a bare `intent` only when the fs confirms
// the rename landed (intent+fs-proof); `done` against an `old` geometry stays drift. Mirrored
// `rollback_*` steps claim OLD under the same discipline and WIN; with NO journal row for
// the step the ACTUAL geometry is neutral (claim = verified location, UUIDs still proven).
function renameClaim(rows, step, address, at) {
  const rb = `rollback_${step}`;
  const rbDone = stepDone(rows, rb, address);
  const rbIntended = rows.some((r) => r.step === rb && r.address === address && r.status === 'intent');
  if (rbDone || (rbIntended && at === 'old')) return 'old';
  if (stepDone(rows, step, address)) return 'new';
  const intended = rows.some((r) => r.step === step && r.address === address && r.status === 'intent');
  return intended && at === 'new' ? 'new' : at;
}

// Dual-hierarchy identity for ONE plan row, valid at EVERY interruption point. Geometry
// truth table — SOURCE row (no-op rows prove identity at old): pre-rename cell=old,
// _meta=old; between renames cell=new, _meta=old; after move_meta cell=new, _meta=new
// (renameClaim decides what the journal claims). A DESCENDANT never journals the renames:
// it INHERITS the source's ACTUAL cell/_meta location. Proof: (a) UUID agreement at the
// ACTUAL locations (uuidProblem); (b) geometry matches the claim; (c) `was` complete.
export function verifyRowIdentity(row, journalRows, plan) {
  const was = wasProblem(row);
  if (was) return was;
  if (row.old === row.new) return uuidProblem(row, row.old, row.old);
  const cell = locationOf(cellDir(row.old), cellDir(row.new));
  if (cell.error) return `cell dir of ${row.old}: ${cell.error}`;
  const meta = locationOf(metaAt(row.old), metaAt(row.new));
  if (meta.error) return `_meta dir of ${row.old}: ${meta.error}`;
  const srcRow = !plan || row.old === plan.src ? row : plan.moves.find((r) => r.old === plan.src);
  if (!srcRow) return `plan row ${row.old} names no source row to inherit rename progress from`;
  if (srcRow === row) {
    if (cell.at !== renameClaim(journalRows, 'move_cell', row.old, cell.at)) return `cell dir of ${row.old} is at ${cell.at} but the journal claims otherwise`;
    if (meta.at !== renameClaim(journalRows, 'move_meta', row.old, meta.at)) return `_meta dir of ${row.old} is at ${meta.at} but the journal claims otherwise`;
  } else {
    // A descendant moves with the ONE root pair: its location must equal the source's.
    const srcCell = locationOf(cellDir(srcRow.old), cellDir(srcRow.new));
    const srcMeta = locationOf(metaAt(srcRow.old), metaAt(srcRow.new));
    if (srcCell.error || srcMeta.error) return `source row ${srcRow.old}: ${srcCell.error ?? srcMeta.error}`;
    if (cell.at !== srcCell.at) return `cell dir of ${row.old} is at ${cell.at} but the source cell is at ${srcCell.at}`;
    if (meta.at !== srcMeta.at) return `_meta dir of ${row.old} is at ${meta.at} but the source _meta is at ${srcMeta.at}`;
  }
  return uuidProblem(row, cell.at === 'new' ? row.new : row.old, meta.at === 'new' ? row.new : row.old);
}

// --- shared write-target proofs (never follow a symbolic link) --- /* node:coverage ignore next 7 */ // symlink substitution while proving a write target

function failUnsafe(path) {
  const error = new Error(`unsafe path: ${path}`);
  error.code = 'EUNSAFE';
  error.unsafePath = path;
  throw error;
}

export function unsafeAt(address) {
  for (const parts of [['_meta', ...address.split('/')], [...address.split('/')]]) {
    const bad = unsafeAncestor(parts);
    if (bad) return bad;
  }
  return null;
}

// lstat-proof of one path under `.agents`: ancestors plain dirs (never links); the leaf
// — when it exists — matches `kind` ('file' | 'dir' | 'absent').
export function chainPlain(path, kind) {
  const parts = rel(path).split('/').filter(Boolean);
  const bad = unsafeAncestor(parts);
  if (bad) failUnsafe(bad);
  let found;
  try { found = lstatSync(path, { throwIfNoEntry: false }); }
  catch { failUnsafe(rel(path)); }
  if (!found) { if (kind !== 'absent' && kind !== 'any') failUnsafe(rel(path)); return; }
  if (kind === 'absent') failUnsafe(rel(path)); // the leaf must NOT exist for this write
  if (found.isSymbolicLink()) failUnsafe(rel(path));
  if (kind === 'file' && !found.isFile()) failUnsafe(rel(path));
  if (kind === 'dir' && !found.isDirectory()) failUnsafe(rel(path));
}

// Proof that a passport write through updateMeta(address) is safe: both chains lstat-proven.
export function proveForWrite(address) {
  const bad = unsafeAt(address);
  if (bad) failUnsafe(bad);
}

// --- shared pure reconciliation verdicts ---

function parentOf(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? null : address.slice(0, i);
}

// Pure per-row re-stitch verdict vs the CURRENT passport at the row's NEW address, ONLY
// the re-stitch fields (address, parent, contacts); sessions reconcile individually.
// 'landed' = what THIS plan wrote; 'original' = the `was` snapshot; else 'conflict'.
export function restitchVerdict(row, plan, meta) {
  if (!meta || typeof meta !== 'object' || !row.was) return 'conflict';
  const map = {}; const revMap = {};
  // No-op rows (old === new) are EXCLUDED from both maps: never contact drift. `parent`
  // absence is two JSON shapes (deleted key or explicit null) meaning the SAME thing.
  for (const r of plan.moves) { if (r.old === r.new) continue; map[r.old] = r.new; revMap[r.new] = r.old; }
  const isSrc = row.old === plan.src;
  const plannedParent = isSrc ? (plan.target ?? null) : parentOf(row.new);
  const parentIs = (value, want) => (want == null ? value == null : value === want);
  const contacts = Array.isArray(meta.contacts) ? meta.contacts : [];
  const wasAddress = typeof row.was.address === 'string' ? row.was.address : row.old;
  const wasParent = row.was.parent === null ? undefined : row.was.parent;
  const landed = meta.address === row.new && parentIs(meta.parent, plannedParent)
    && !contacts.some((c) => c && typeof c.address === 'string' && map[c.address]);
  if (landed) return 'landed';
  const original = meta.address === wasAddress && parentIs(meta.parent, wasParent)
    && !contacts.some((c) => c && typeof c.address === 'string' && revMap[c.address]);
  return original ? 'original' : 'conflict';
}

// Per-session verdict: 'landed' — closed with THIS run's moved marking; 'original' —
// still open; 'conflict' — anything else.
export function sessionVerdict(name, row, meta) {
  const sessions = meta?.sessions && typeof meta.sessions === 'object' ? meta.sessions : {};
  const s = sessions[name];
  if (s && s.state === 'closed' && s.moved_from_state === 'open'
    && s.state_reason === `moved to ${row.new}`) return 'landed';
  if (s && s.state === 'open') return 'original';
  return 'conflict';
}

// Cross-pass verdict for ONE outside field: 'apply' — still names a moved OLD address;
// 'confirm' — owned AND at the planned NEW value; 'conflict' — owned but neither.
export function crossVerdict(owned, stale, landed) {
  if (stale) return 'apply';
  if (landed) return owned ? 'confirm' : 'evidence';
  return owned ? 'conflict' : 'evidence';
}
