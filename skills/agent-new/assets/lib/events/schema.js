// events/schema.js — the one allowlist and the two row validators for the
// safe-event journal (`events` command, issue #41). Pure data + pure functions:
// no filesystem, no mutex, no key. `capture.js` uses validateField at write
// time (fields not in the allowlist of their kind never reach the file);
// `read.js` re-runs projectJournalRow on every journal line, and
// `../../foundation/backend-call/result-projections.js` re-runs projectEventRow
// on every row it is handed, so a row whose fields fail validation is never
// exposed — a writer regression cannot leak through a reader.
//
// Privacy rules, enforced structurally (a field not in the allowlist of its
// kind cannot reach the file, and a row whose fields fail validation cannot
// reach a reader):
//   - no prompt text, no dialog/reason/role prose, no backend session ids, no
//     pids, no raw internal error text (run_end's `error` field is dropped);
//   - every event presents a bounded status/result word, never freeform text;
//   - every address-shaped field must pass the READ address rules (traversal,
//     `_meta`, root reserved names, Windows/prototype hazards all rejected);
//   - each row carries at most 7 fields (id, kind, t, and <=4 payload).
import { unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../foundation/state.js';
import { hmacHex } from './cursor.js';

// One allowlist: kind -> field -> type, with per-kind REQUIRED evidence.
// Anything a capture site hands in beyond this is dropped before the line is
// written; anything a journal line carries beyond this is dropped before a
// row is returned; a row missing its kind's required fields is never exposed.
export const KIND_FIELDS = Object.freeze({
  area_request: Object.freeze({ requester: 'address', address: 'address', status: 'enum:status' }),
  area_decision: Object.freeze({ requester: 'address', address: 'address', decision: 'enum:decision' }),
  area_handoff: Object.freeze({ operation_id: 'uuid', sender: 'address', recipient: 'address', status: 'enum:handoff' }),
  // #47: area return journal rows — parent is optional evidence (a top-level return names
  // no parent address).
  area_return: Object.freeze({ operation_id: 'uuid', specialist: 'address', parent: 'address', status: 'enum:return' }),
  task_assigned: Object.freeze({ from: 'address', to: 'address', brief: 'path', status: 'enum:status' }),
  run_started: Object.freeze({ agent: 'address', run: 'rundash', call: 'word', status: 'enum:status' }),
  run_ended: Object.freeze({ agent: 'address', run: 'rundash', outcome: 'enum:outcome', cost_usd: 'number' }),
});
export const REQUIRED_FIELDS = Object.freeze({
  area_request: ['requester', 'address', 'status'],
  // requester is OPTIONAL: a top-level requester has no parent (parentAddress
  // is null), and the address alone is the scope evidence for the decision.
  area_decision: ['address', 'decision'],
  area_handoff: ['operation_id', 'sender', 'status'],
  area_return: ['operation_id', 'specialist', 'status'],
  task_assigned: ['to', 'brief', 'status'],
  run_started: ['agent', 'run', 'status'],
  run_ended: ['agent', 'run', 'outcome'],
});
// Bounded status/result vocabularies — a row can never carry freeform state.
const ENUMS = Object.freeze({
  status: ['pending', 'assigned', 'started'],
  decision: ['approved', 'refused'],
  handoff: ['requested', 'prepared', 'birth_intent', 'born', 'copy_intent', 'copied',
    'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done', 'accepted', 'rejected'],
  return: ['requested', 'accepted', 'rejected', 'copied', 'map_published', 'retired', 'complete', 'rolled_back'],
  outcome: ['ok', 'error', 'threw', 'rejected', 'cancelled', 'launch-failed'],
});
export { ENUMS };

// One validator per allowlisted type. Each returns the cleaned value or null
// (the field is dropped, never guessed at).
export function validateField(type, value) {
  if (value === undefined || value === null) return null;
  switch (type) {
    case 'address': {
      // The safe READ address rules, exactly aligned with json-v2's
      // safeAddress(): every segment nonempty, no traversal, no backslash or
      // control characters, never `_meta`, and the FIRST segment never a root
      // reserved metadata name — while preserving valid case/Unicode names
      // (no case folding here).
      if (typeof value !== 'string' || !value || value.includes('\\')) return null;
      if (/[\0-\x1f]/.test(value)) return null;
      const segs = value.split('/');
      return segs.every((seg, i) => seg && seg !== '.' && seg !== '..' && seg !== '_meta'
        && !(i === 0 && ROOT_RESERVED_META_NAMES.has(seg))
        && unsafeSegmentReason(seg) === null) ? value : null;
    }
    case 'word':
      return typeof value === 'string' && /^[a-z][a-z_-]{0,31}$/.test(value) ? value : null;
    case 'uuid':
      return typeof value === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null;
    case 'rundash':
      return typeof value === 'string' && /^\d+-\d+$/.test(value) ? value : null;
    case 'path': {
      // A cell-relative file path (task briefs): letters/digits/slashes, no
      // traversal, no backslash, single-line, length-capped.
      if (typeof value !== 'string' || !/^[\w][\w /.-]{0,199}$/.test(value)) return null;
      return value.includes('..') || value.includes('\\') ? null : value;
    }
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    default: {
      // enum:<name> — a bounded status/result vocabulary (see ENUMS).
      const allowed = ENUMS[type.slice('enum:'.length)];
      return allowed && typeof value === 'string' && allowed.includes(value) ? value : null;
    }
  }
}

// One journal line -> one allowlisted, scope-checked row, or null. `index` is
// the line's position in the file; the event id is derived from the position
// and the line's HMAC, so the same row carries the same durable id across
// processes and restarts. Pure — no filesystem.
export function projectJournalRow(line, index, key, scope) {
  let raw = null;
  try { raw = JSON.parse(line); } catch { return null; } // torn final line after a hard kill
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !KIND_FIELDS[raw.kind]) return null;
  const row = { id: `evt-${index + 1}-${hmacHex(key.key, line, 8)}`, kind: raw.kind };
  if (typeof raw.t === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw.t)) row.t = raw.t;
  let addresses = [];
  for (const [name, type] of Object.entries(KIND_FIELDS[raw.kind])) {
    const value = validateField(type, raw[name]);
    if (value === null) continue;
    row[name] = value;
    if (type === 'address') addresses.push(value);
  }
  // Required address/result evidence, and the <=7-fields bound, hold at read
  // time too: a row that lost a required field is dropped, never partially exposed.
  if (!REQUIRED_FIELDS[raw.kind].every((name) => row[name] !== undefined)) return null;
  if (Object.keys(row).length > 7) return null;
  // Scope confinement at READ time (defense in depth — the appenders already
  // scope-check nothing; the reader is the gate). A row is exposed only when
  // it has address evidence and every address it names lies in the scope.
  if (!addresses.length) return null;
  if (scope && addresses.some((a) => a !== scope && !a.startsWith(`${scope}/`))) return null;
  return row;
}

// Schema-2 envelope projection for one row (the envelope re-runs this on every
// row it is handed, so the reader and the envelope cannot drift apart). A row
// that fails validation is dropped, never partially exposed. Pure.
export function projectEventRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !KIND_FIELDS[row.kind]) return null;
  if (typeof row.id !== 'string' || !/^evt-\d+-[0-9a-f]{8}$/.test(row.id)) return null;
  const out = { id: row.id, kind: row.kind };
  if (typeof row.t === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(row.t)) out.t = row.t;
  for (const [name, type] of Object.entries(KIND_FIELDS[row.kind])) {
    const value = validateField(type, row[name]);
    if (value === null) continue;
    out[name] = value;
  }
  if (!REQUIRED_FIELDS[row.kind].every((name) => out[name] !== undefined)) return null;
  return out;
}
