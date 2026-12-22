// Per-command JSON v2 allowlists. json-v2.js owns the envelope, ids,
// paid-stage/coverage and error classification.
//
// Everything the caller sees passes three gates:
//   1. IDs: only strict validated operand ids (never a verb, never a raw
//      operand echo); backend session ids, answers, prompts and paths are out.
//   2. Result: a per-command allowlisted projection of the command's real
//      return — the designated caller-facing answer included — never the raw
//      schema-1 document, session objects, prompts, or internal error prose.
//   3. Machine outcome: a fixed field allowlist; no extra observer fields leak.
import { projectIndexResult } from './index-projections.js';
import { projectIntegrityResult } from '../../coordination/meta/portable-memory-integrity/projections.js';
import { projectKnowledgeImpactResult } from '../../coordination/meta/knowledge-impact/projections.js';
import { projectKnowledgeMoveResult, projectKnowledgePublicationResult } from '../../coordination/meta/knowledge-command/projections.js';
import { unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../state.js';
import { projectEventRow } from '../../events/schema.js';

// Safe identity echoes (non-throwing), exactly aligned with the READ/PATH identity rules in
// state/paths.js: unsafeSegmentReason (built-in Object prototype names, `parent`, ASK(...)
// parentheses, Windows reserved devices, trailing dot/space, Windows-unsafe characters),
// traversal/empty/backslash/control characters, and the exact `_meta` and first-segment
// ROOT_RESERVED_META_NAMES reservations — but NOT the case-folded new-birth validator, so
// POSIX `_META` cells still read and Unicode/uppercase nodes never drop.
function unsafeSegmentEcho(seg) {
  return !seg || seg === '.' || seg === '..' || seg.includes('\\') || /[\0-\x1f]/.test(seg) || unsafeSegmentReason(seg) !== null;
}
export function safeAddress(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.endsWith('/')) return false;
  const segs = value.split('/');
  if (segs.some((s) => s === '')) return false;
  return segs.every((seg, i) => !unsafeSegmentEcho(seg) && seg !== '_meta'
    && !(i === 0 && ROOT_RESERVED_META_NAMES.has(seg)));
}

export function safeName(value) {
  return typeof value === 'string' && !!value && !value.includes('/') && !unsafeSegmentEcho(value);
}

export const RUN = /^\d+-\d+$/;
export const OP = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const SESSION_OK = (v) => safeName(v) && v.length <= 64;
// The caller-facing answer of a stored/observed outcome: present only when it
// is a usable string. Backend session ids, prompts, and error prose never pass.
export function callerAnswer(value) {
  return typeof value === 'string' && value ? { answer: value } : {};
}

// --- #47 area return --------------------------------------------------------
// One `area return` finding: codes, severities, safe addresses, validated run/operation
// ids, session names, counts, relative note paths and bounded detail strings pass.
const RETURN_FINDING_CODES = ['specialist_missing', 'parent_missing', 'not_direct_parent', 'unsafe_path', 'note_missing', 'note_changed', 'note_conflict', 'duplicate_destination', 'active_tasks', 'unassigned_children', 'open_handoff_operation', 'active_run', 'active_lock', 'pending_request', 'source_changed', 'map_conflict', 'operation_conflict'];
const RETURN_STATUSES = ['awaiting_approval', 'accepted', 'in_progress', 'rolling_back', 'complete', 'rejected', 'rolled_back', 'absent'];
const RETURN_NOTE_ACTIONS = ['copy', 'identical', 'conflict', 'skip', 'blocked'];
const HASH = /^[0-9a-f]{64}$/;
// A safe .agents-relative file path (return note paths): string, non-empty, no backslash,
// not absolute, no drive literal, no traversal segment, length-capped.
function safeRelativePath(value) {
  return typeof value === 'string' && value && !value.includes('\\') && !value.startsWith('/')
    && !/^[a-z]:/i.test(value) && !value.split('/').includes('..') && value.length <= 300;
}

export function projectReturnFinding(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !RETURN_FINDING_CODES.includes(row.code)) return null;
  const out = { code: row.code, severity: ['info', 'warn', 'error'].includes(row.severity) ? row.severity : 'warn' };
  for (const field of ['address', 'sender', 'recipient', 'ref', 'specialist', 'parent']) {
    if (safeAddress(row[field] ?? '')) out[field] = row[field];
  }
  if (RUN.test(row.run_id ?? '')) out.run_id = row.run_id;
  if (OP.test(row.operation_id ?? '')) out.operation_id = row.operation_id;
  if (SESSION_OK(row.session ?? '')) out.session = row.session;
  if (safeName(row.call ?? '')) out.call = row.call;
  if (Number.isInteger(row.count) && row.count > 0) out.count = row.count;
  if (safeRelativePath(row.note ?? '')) out.note = row.note;
  if (safeRelativePath(row.path ?? '')) out.path = row.path;
  if (typeof row.detail === 'string' && row.detail && row.detail.length <= 300) out.detail = row.detail;
  return out;
}

// One return note row: only safe relative paths pass; an invalid non-null destination is
// omitted, while an explicit null destination is preserved.
export function projectReturnNotes(notes) {
  const rows = Array.isArray(notes) ? notes : [];
  return rows.filter((note) => note && typeof note === 'object' && !Array.isArray(note) && safeRelativePath(note.path))
    .map((note) => ({
      path: note.path,
      ...(RETURN_NOTE_ACTIONS.includes(note.action) ? { action: note.action } : {}),
      ...(note.destination === null ? { destination: null }
        : safeRelativePath(note.destination) ? { destination: note.destination } : {}),
      ...(HASH.test(note.sha256 ?? '') ? { sha256: note.sha256 } : {}),
    }));
}

// The state-shaped projection of a return operation document (both the command return and
// the machine outcome fold through here).
function returnStateResult(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return undefined;
  const operationId = OP.test(document.operation_id ?? '') ? document.operation_id : undefined;
  if (!operationId) return undefined;
  const result = { operation_id: operationId };
  if (RETURN_STATUSES.includes(document.status)) result.status = document.status;
  if (document.progress && typeof document.progress === 'object' && !Array.isArray(document.progress)) {
    result.progress = Object.fromEntries(Object.entries(document.progress).filter(([, v]) => typeof v === 'boolean'));
  }
  if (safeAddress(document.specialist ?? '')) result.specialist = document.specialist;
  if (safeAddress(document.parent ?? '')) result.parent = document.parent;
  if (Array.isArray(document.notes)) result.notes = projectReturnNotes(document.notes);
  if (typeof document.created === 'boolean') result.created = document.created;
  if (typeof document.applied === 'boolean') result.applied = document.applied;
  if (Number.isInteger(document.reversed) && document.reversed >= 0) result.reversed = document.reversed;
  if (Array.isArray(document.findings)) result.findings = document.findings.map(projectReturnFinding).filter((row) => row !== null);
  return result;
}

// Machine-outcome projection for the area return verbs: the preview reason codes expose the
// scope, the state verbs fold through returnStateResult, and findings pass the finding
// allowlist in both shapes.
function returnMachineResult(machine) {
  const findings = Array.isArray(machine.findings) ? machine.findings.map(projectReturnFinding).filter((row) => row !== null) : [];
  const state = returnStateResult({ operation_id: machine.ids?.operation_id, status: machine.status, progress: machine.progress,
    specialist: machine.specialist, parent: machine.parent, notes: machine.notes, created: machine.created, applied: machine.applied, reversed: machine.reversed });
  const preview = machine.reason_code === 'area_return_preview_blockers_present' || machine.reason_code === 'area_return_preview_ok';
  const out = {
    ...(preview ? { scope: safeAddress(machine.ids?.address ?? '') ? machine.ids.address : null } : {}),
    ...(state ?? {}),
    ...(safeAddress(machine.specialist ?? '') ? { specialist: machine.specialist } : {}),
    ...(safeAddress(machine.parent ?? '') ? { parent: machine.parent } : {}),
    ...(Array.isArray(machine.notes) ? { notes: projectReturnNotes(machine.notes) } : {}),
    ...(findings.length ? { findings } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

// Result projection when only the machine outcome document is available
// (the command died after emitting it): recovery reads the stored answer; a
// pending area request exposes its address and validated operation id.
export function machineResult(command, machine) {
  if (command === 'integrity check' || command === 'doctor') return machine?.result ? projectIntegrityResult(command === 'doctor' ? 'doctor' : 'check', machine.result) : undefined;
  if (command === 'knowledge impact') return machine?.result ? projectKnowledgeImpactResult(machine.result) : undefined;
  if (['knowledge save', 'knowledge link', 'knowledge archive', 'decision record', 'knowledge move'].includes(command)) return machine?.result ? (command === 'knowledge move' ? projectKnowledgeMoveResult(machine.result) : projectKnowledgePublicationResult(machine.result)) : undefined;
  if (command === 'runs wait' || command === 'runs result') {
    if (machine.outcome === 'success') return { status: 'finished', exit: machine.exit_code, ...callerAnswer(machine.answer) };
    // A failed run that did paid work may carry a saved (partial) answer: the projection exposes only status/exit/answer.
    const answer = callerAnswer(machine.answer);
    if (machine.outcome === 'failure_after_work' && answer.answer) {
      return { status: 'failed', exit: machine.exit_code, ...answer };
    }
    return undefined;
  }
  // `area return` dies with its observed outcome on any reason_code it emits; the
  // projection re-applies the same allowlists the success path uses.
  if (command === 'area return' && typeof machine?.reason_code === 'string' && machine.reason_code.startsWith('area_return_')) {
    return returnMachineResult(machine);
  }
  if (command === 'delegate area' && machine.reason_code === 'area_request_pending'
    && safeAddress(machine.ids?.address ?? '')) {
    return {
      address: machine.ids.address,
      status: 'pending',
      ...(OP.test(machine.ids?.operation_id ?? '') ? { operation_id: machine.ids.operation_id } : {}),
    };
  }
  // `area handoff diagnose` dies with its observed findings when any exist; the projection
  // re-applies the same per-finding allowlist the success path uses.
  if (command === 'area handoff' && machine.reason_code === 'diagnostics_findings_present'
    && Array.isArray(machine.findings)) {
    const findings = machine.findings.map(projectFinding).filter((row) => row !== null);
    return { scope: safeAddress(machine.ids?.address ?? '') ? machine.ids.address : null, findings };
  }
  // `move preview` dies with its observed findings when blockers exist; the projection keeps
  // the target, the (UUID-keyed) moves map and the rollback plan the caller already saw in the
  // schema-1 document, re-applying the same per-finding allowlist the success path uses.
  if (command === 'move preview' && machine.reason_code === 'move_preview_blockers_present'
    && Array.isArray(machine.findings)) {
    const findings = machine.findings.map(projectMoveFinding).filter((row) => row !== null);
    const moves = Array.isArray(machine.moves)
      ? machine.moves
        .filter((m) => m && OP.test(m.id ?? '') && safeAddress(m.old ?? '') && safeAddress(m.new ?? ''))
        .map(({ id, old, new: to }) => ({ id, old, new: to }))
      : [];
    return {
      // scope mirrors the success path: the validated src address from the machine ids.
      ...(safeAddress(machine.ids?.address ?? '') ? { scope: machine.ids.address } : {}),
      src: safeAddress(machine.ids?.address ?? '') ? machine.ids.address : null,
      ...(safeAddress(machine.target ?? '') ? { target: machine.target } : {}),
      ...(moves.length ? { moves } : {}),
      findings,
    };
  }
  // `move apply` dies with its observed findings when blockers exist (before any mutation);
  // the projection keeps the target, the UUID-keyed moves map and the findings the caller
  // already saw, re-applying the same per-finding allowlist the preview uses. The other
  // exit-4 outcomes expose only the safe identity fields: the source, the run UUID and (for
  // a mid-run failure) the move count so far.
  if (command === 'move apply' && machine.reason_code === 'move_apply_blockers_present'
    && Array.isArray(machine.findings)) {
    const findings = machine.findings.map(projectMoveFinding).filter((row) => row !== null);
    const moves = Array.isArray(machine.moves)
      ? machine.moves
        .filter((m) => m && OP.test(m.id ?? '') && safeAddress(m.old ?? '') && safeAddress(m.new ?? ''))
        .map(({ id, old, new: to }) => ({ id, old, new: to }))
      : [];
    return {
      ...(safeAddress(machine.ids?.address ?? '') ? { src: machine.ids.address } : {}),
      ...(safeAddress(machine.target ?? '') ? { target: machine.target } : {}),
      ...(moves.length ? { moves } : {}),
      findings,
    };
  }
  // Every `move apply` / `move rollback` exit-4 refusal outcome now carries the observation
  // the caller already saw (target, the UUID-keyed moves map, findings — see emitOutcome's
  // `extra` in move-apply-run.js / move-apply.js); this projection re-applies the same
  // allowlists so the json-v2 result loses nothing the schema-1 document showed. `already_resolved`
  // (a resumed run that was rolled back) is part of the set since the #46 rework.
  if (command === 'move apply' && ['move_apply_locked', 'move_apply_interrupted', 'move_apply_conflict',
    'move_apply_already_done', 'move_apply_already_resolved', 'move_apply_step_failed',
    'move_apply_blockers_present'].includes(machine.reason_code)) {
    return moveRefusalResult(machine);
  }
  if (command === 'move rollback' && ['move_rollback_no_run', 'move_rollback_completed_refused',
    'move_rollback_already_done', 'move_apply_locked', 'move_apply_conflict', 'move_apply_step_failed']
    .includes(machine.reason_code)) {
    return moveRefusalResult(machine);
  }
  return undefined;
}

// Shared refusal projection for the move verbs: safe identity fields plus, when the machine
// outcome observed them, the target, the validated moves map and the per-finding allowlisted
// findings. Nothing the caller already saw is dropped.
function moveRefusalResult(machine) {
  const findings = Array.isArray(machine.findings)
    ? machine.findings.map(projectMoveFinding).filter((row) => row !== null) : [];
  const moves = Array.isArray(machine.moves)
    ? machine.moves
      .filter((m) => m && OP.test(m.id ?? '') && safeAddress(m.old ?? '') && safeAddress(m.new ?? ''))
      .map(({ id, old, new: to }) => ({ id, old, new: to }))
    : [];
  return {
    ...(safeAddress(machine.ids?.address ?? '') ? { src: machine.ids.address } : {}),
    ...(OP.test(machine.ids?.move_run_id ?? '') ? { move_run_id: machine.ids.move_run_id } : {}),
    ...(safeAddress(machine.target ?? '') ? { target: machine.target } : {}),
    ...(moves.length ? { moves } : {}),
    ...(findings.length ? { findings } : {}),
  };
}

// --- result projections (per-command allowlists) ----------------------------

// One `move preview` finding: codes, severities, safe addresses, validated UUID stable IDs,
// run/operation IDs, handoff link direction, lock call and session names/backends and
// .agents-relative paths pass; note/charter content never does.
const MOVE_FINDING_CODES = ['source_missing', 'target_missing', 'target_inside_subtree',
  'address_collision', 'child_limit_exceeded', 'depth_limit_exceeded', 'node_identity_missing',
  'node_id_conflict', 'unsafe_path', 'open_handoff_operation', 'active_run', 'active_lock',
  'pending_request', 'external_parent_ref', 'external_child_ref', 'external_contact_ref',
  'contact_ref', 'completed_handoff_link', 'handoff_map_link', 'cwd_bound_session', 'rollback_plan'];

export function projectMoveFinding(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !MOVE_FINDING_CODES.includes(row.code)) return null;
  const out = { code: row.code, severity: ['info', 'warn', 'error'].includes(row.severity) ? row.severity : 'warn' };
  for (const field of ['address', 'sender', 'recipient', 'ref', 'parent']) {
    if (safeAddress(row[field] ?? '')) out[field] = row[field];
  }
  if (row.direction === 'incoming' || row.direction === 'outgoing') out.direction = row.direction;
  if (safeName(row.call ?? '')) out.call = row.call;
  if (RUN.test(row.run_id ?? '')) out.run_id = row.run_id;
  if (OP.test(row.operation_id ?? '')) out.operation_id = row.operation_id;
  if (SESSION_OK(row.session ?? '')) out.session = row.session;
  if (safeName(row.backend ?? '')) out.backend = row.backend;
  if (Number.isInteger(row.count) && row.count > 0) out.count = row.count;
  if (typeof row.path === 'string' && row.path && !row.path.includes('\\') && !row.path.startsWith('/')
    && !/^[a-z]:/i.test(row.path) // drive-literal paths (a Windows host path) never pass
    && !row.path.split('/').includes('..') && row.path.length <= 300) out.path = row.path;
  if (row.code === 'unsafe_path' && Array.isArray(row.causes)) {
    out.causes = row.causes.filter((v) => typeof v === 'string' && v.length > 0 && v.length <= 300);
  }
  if (typeof row.detail === 'string' && row.detail && row.detail.length <= 300) out.detail = row.detail;
  return out;
}

// One `area handoff diagnose` finding: only codes, severities, safe addresses, validated
// operation IDs and .agents-relative paths pass; topic/overview/boundary/note text and
// rejection reasons never reach the envelope. `operation_id` is an array only when several
// IDs share one finding (competing_owners).
const FINDING_CODES = ['competing_owners', 'handoff_copy_missing', 'handoff_incomplete',
  'owner_specialist_missing', 'private_state_absent', 'source_hash_mismatch', 'unsafe_path',
  'return_incomplete', 'return_map_missing', 'return_notes_missing'];

export function projectFinding(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !FINDING_CODES.includes(row.code)) return null;
  const out = { code: row.code, severity: ['info', 'warn', 'error'].includes(row.severity) ? row.severity : 'warn' };
  if (safeAddress(row.sender ?? '')) out.sender = row.sender;
  if (safeAddress(row.recipient ?? '')) out.recipient = row.recipient;
  else if (Array.isArray(row.recipient)) {
    // competing_owners carries one recipient per operation ID; every entry must pass the same
    // safe-address gate, and a single survivor flattens back to the scalar shape.
    const recipients = row.recipient.filter((v) => safeAddress(v ?? ''));
    if (recipients.length === row.recipient.length && recipients.length === 1) out.recipient = recipients[0];
    else if (recipients.length === row.recipient.length && recipients.length > 1) out.recipient = recipients;
  }
  // #47: return findings carry specialist/parent addresses through the same allowlist.
  if (safeAddress(row.specialist ?? '')) out.specialist = row.specialist;
  if (safeAddress(row.parent ?? '')) out.parent = row.parent;
  const ids = Array.isArray(row.operation_id) ? row.operation_id.filter((v) => OP.test(v ?? ''))
    : OP.test(row.operation_id ?? '') ? [row.operation_id] : [];
  if (ids.length === 1) out.operation_id = ids[0]; else if (ids.length > 1) out.operation_id = ids;
  if (typeof row.path === 'string' && row.path && !row.path.includes('\\') && !row.path.startsWith('/')
    && !/^[a-z]:/i.test(row.path) // drive-literal paths (a Windows host path) never pass
    && !row.path.split('/').includes('..') && row.path.length <= 300) out.path = row.path;
  if (typeof row.detail === 'string' && row.detail && row.detail.length <= 300) out.detail = row.detail;
  return out;
}

function profileReportResult(report, includeSource) {
  const nodes = Array.isArray(report.nodes)
    ? report.nodes
      .filter((n) => n && safeAddress(n.address ?? '') && /^[a-z-]+$/.test(n.status ?? ''))
      .map(({ address, status }) => ({ address, status }))
    : [];
  const source = Number.isInteger(report.source_format) || report.source_format === null
    ? { source_format: report.source_format }
    : {};
  return { ...(includeSource ? source : {}), dry_run: report.dry_run === true, nodes };
}

function sessionListResult(document) {
  const fields = (s) => Object.fromEntries([
    ['agent', s.agent],
    ['session', s.session],
    ['title', typeof s.title === 'string' ? s.title : undefined],
    ['state', typeof s.state === 'string' ? s.state : undefined],
    ['backend', typeof s.backend === 'string' ? s.backend : undefined],
    ['calls', Number.isInteger(s.calls) ? s.calls : undefined],
    ['cost_usd', typeof s.cost_usd === 'number' && Number.isFinite(s.cost_usd) ? s.cost_usd : undefined],
    ['last_used', typeof s.last_used === 'string' ? s.last_used : undefined],
    ['forked_from', safeName(s.forked_from ?? '') ? s.forked_from : undefined],
    // Lock row carries liveness only — no process or run call handles.
    ['lock', s.lock && typeof s.lock === 'object' ? { live: s.lock.live === true, stale: s.lock.stale === true } : undefined],
  ].filter(([, v]) => v !== undefined));
  const sessions = Array.isArray(document?.sessions)
    ? document.sessions.filter((s) => s && safeAddress(s.agent ?? '') && safeName(s.session ?? '')).map(fields)
    : [];
  return { ...(safeAddress(document?.scope ?? '') ? { scope: document.scope } : { scope: null }), sessions };
}

function statusResult(document) {
  const result = {};
  if (safeAddress(document.address ?? '')) result.address = document.address;
  if (typeof document.state === 'string') result.state = document.state;
  if (document.busy === true || document.busy === false) result.busy = document.busy;
  return result;
}

// `events` page read: every row is re-projected through the journal's own
// allowlist (lib/events/schema.js), so no field outside the per-kind
// allowlist — no prompt text, session id, or raw error prose — can reach the
// envelope even if a future writer regresses. The cursor is passed through
// only when it matches the shape the reader emits (opaque, HMAC-signed).
function eventsResult(document) {
  if (typeof document !== 'object' || document === null || !Array.isArray(document.events)) return undefined;
  const events = document.events
    .filter((row) => row && typeof row === 'object' && !Array.isArray(row) && /^evt-\d+-[0-9a-f]{8}$/.test(row.id ?? ''))
    .map((row) => projectEventRow(row))
    .filter((row) => row !== null);
  // Nullable end-of-page semantics: no cursor (or a malformed one) is emitted
  // explicitly as null, never omitted.
  const cursor = typeof document.next_cursor === 'string' && /^[\w-]+\.[0-9a-f]{32}$/.test(document.next_cursor)
    ? { next_cursor: document.next_cursor } : { next_cursor: null };
  return {
    scope: safeAddress(document.scope ?? '') ? document.scope : null,
    count: events.length,
    has_more: document.has_more === true,
    ...cursor,
    events,
  };
}

const HANDOFF_STATUSES = ['awaiting_approval', 'awaiting_receipt', 'accepted', 'rejected', 'complete', 'task_uncertain', 'copy_pending', 'ready_to_task', 'birth_uncertain', 'born'];

function handoffResult(document) {
  const id = OP.test(document.operation_id ?? '') ? document.operation_id : undefined;
  const status = HANDOFF_STATUSES.includes(document.status) ? document.status : undefined;
  const progress = Object.fromEntries(Object.entries(document.progress ?? {})
    .filter(([, v]) => typeof v === 'boolean'));
  return { ...(id ? { operation_id: id } : {}), ...(status ? { status } : {}), progress };
}

const TREE_NODE_FIELDS = ['address', 'parent', 'children', 'role', 'state', 'busy', 'cost_usd', 'calls', 'unknown_cost_calls',
  'orphan_unknown_cost_calls', 'failed_birth_calls', 'failed_birth_cost_usd', 'depth', 'sessions', 'open_briefs',
  'pending_limit_requests', 'pending_area_requests'];

function treeResult(document) {
  if (!Array.isArray(document?.nodes)) return undefined;
  return {
    nodes: document.nodes
      .filter((n) => n && safeAddress(n.address ?? ''))
      .map((n) => Object.fromEntries(TREE_NODE_FIELDS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]]))),
  };
}

// send / up / relay / delegate task: the designated caller-facing answer is
// public to the invoking caller; the backend session id, prompt text, full
// dialog, and internal error prose stay out.
function sendFamilyResult(command, result, parsedArgs) {
  if (typeof result !== 'object' || result === null) return undefined;
  if (parsedArgs.detach === true || result.status === 'started') {
    return {
      ...(RUN.test(result.run_id ?? '') ? { run_id: result.run_id } : {}),
      ...(safeAddress(result.address ?? '') ? { address: result.address } : {}),
      status: 'started',
    };
  }
  const answer = typeof result.result === 'string' && result.result && !result.isError
    ? { answer: result.result } : {};
  const projection = { status: result.isError ? 'failed' : 'completed', ...answer };
  const address = result.address ?? (command === 'delegate task' ? parsedArgs._?.[1] : parsedArgs._?.[0]);
  if (safeAddress(address ?? '')) projection.address = address;
  const session = parsedArgs.session ?? 'main';
  if (typeof session === 'string' && SESSION_OK(session)) projection.session = session;
  const cost = result.costUsd ?? result.cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) projection.cost_usd = cost;
  return projection;
}

// Command return -> result projection (success path).
export function projectResult(command, result, parsedArgs) {
  if (typeof result !== 'object' || result === null) return undefined;
  if (command === 'profile restore') return profileReportResult(result, false);
  if (command === 'profile export') return profileReportResult(result, true);
  if (command === 'session list') return sessionListResult(result);
  if (command === 'status') return statusResult(result);
  // `area return --json`: a preview document (no operation id) carries findings plus the copied note plan; state documents — including a request that surfaces visible own-work findings — fold through returnStateResult.
  if (command === 'area return' && typeof result.operation_id !== 'string' && Array.isArray(result?.findings)) {
    return {
      scope: safeAddress(result.scope ?? '') ? result.scope : null,
      ...(safeAddress(result.specialist ?? '') ? { specialist: result.specialist } : {}),
      parent: safeAddress(result.parent ?? '') ? result.parent : null,
      notes: projectReturnNotes(result.notes),
      findings: result.findings.map(projectReturnFinding).filter((row) => row !== null),
    };
  }
  if (command === 'area return') return returnStateResult(result);
  if (command === 'move preview' && Array.isArray(result?.findings)) {
    return {
      ...(safeAddress(result.scope ?? '') ? { scope: result.scope } : {}),
      ...(safeAddress(result.src ?? '') ? { src: result.src } : {}),
      ...(safeAddress(result.target ?? '') ? { target: result.target } : {}),
      moves: (Array.isArray(result.moves) ? result.moves : [])
        .filter((m) => m && OP.test(m.id ?? '') && safeAddress(m.old ?? '') && safeAddress(m.new ?? ''))
        .map(({ id, old, new: to }) => ({ id, old, new: to })),
      findings: result.findings.map(projectMoveFinding).filter((row) => row !== null),
    };
  }
  // `move apply` / `move rollback`: safe addresses, the validated run UUID and the move /
  // reversed-step counts only — never plan internals, journal lines or paths.
  if (command === 'move apply' && typeof result.move_run_id === 'string') {
    return {
      ...(safeAddress(result.src ?? '') ? { src: result.src } : {}),
      ...(safeAddress(result.target ?? '') ? { target: result.target } : {}),
      ...(OP.test(result.move_run_id) ? { move_run_id: result.move_run_id } : {}),
      ...(Number.isInteger(result.moved) ? { moved: result.moved } : {}),
    };
  }
  if (command === 'move rollback' && typeof result.move_run_id === 'string') {
    return {
      ...(safeAddress(result.src ?? '') ? { src: result.src } : {}),
      ...(OP.test(result.move_run_id) ? { move_run_id: result.move_run_id } : {}),
      ...(Number.isInteger(result.reversed) ? { reversed: result.reversed } : {}),
    };
  }
  if (command === 'area handoff' && Array.isArray(result?.findings)) {
    return { scope: safeAddress(result.scope ?? '') ? result.scope : null,
      findings: result.findings.map(projectFinding).filter((row) => row !== null) };
  }
  if (command === 'area handoff') return handoffResult(result);
  if (command === 'send' || command === 'up' || command === 'relay' || command === 'delegate task') {
    return sendFamilyResult(command, result, parsedArgs);
  }
  if (command === 'specialist search') {
    return {
      scope: safeAddress(result?.scope ?? '') ? result.scope : null,
      status: ['ambiguous', 'one_match', 'no_match'].includes(result?.status) ? result.status : 'no_match',
      selected: null,
      matches: (Array.isArray(result?.matches) ? result.matches : [])
        .filter((row) => row && safeAddress(row.address ?? '') && row.explanation && typeof row.explanation === 'object')
        .map((row) => ({ address: row.address, explanation: {
          role: row.explanation.role === true,
          competencies: Array.isArray(row.explanation.competencies) ? row.explanation.competencies.filter((index) => Number.isInteger(index) && index > 0) : [],
          boundaries: Array.isArray(row.explanation.boundaries) ? row.explanation.boundaries.filter((index) => Number.isInteger(index) && index > 0) : [],
        } })),
    };
  }
  if (command === 'tree' || command === 'subtree') return treeResult(result);
  if (command === 'events') return eventsResult(result);
  if (command === 'integrity check' || command === 'integrity repair' || command === 'doctor') return projectIntegrityResult(command === 'doctor' ? 'doctor' : command === 'integrity check' ? 'check' : 'repair', result);
  if (command === 'index sync' || command === 'index rebuild') return projectIndexResult(result);
  if (command === 'knowledge impact') return projectKnowledgeImpactResult(result);
  if (command === 'knowledge save' || command === 'knowledge link' || command === 'knowledge archive' || command === 'decision record' || command === 'knowledge move') return command === 'knowledge move' ? projectKnowledgeMoveResult(result) : projectKnowledgePublicationResult(result);
  return undefined;
}
