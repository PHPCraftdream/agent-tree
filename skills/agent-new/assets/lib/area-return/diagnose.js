// Read-only evidence scan for area returns (#47), consumed by `area handoff diagnose`
// (views/cold/diagnose.js). It verifies portable area-return owner maps and the private
// `_meta/area-returns` state they correspond to, and reports findings through the
// caller's `push` (severity stays diagnose.js's decision). Like every diagnostic read
// here it never creates a directory, file, lock or `.mutex`, and never follows a
// symbolic link: every ancestor is lstat'ed first via the shared move-preview-scan
// helpers. Absence of private state (a clean clone) is not evidence of staleness or
// corruption — it is informational only.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AGENTS_ROOT } from '../../foundation/state.js';
import { stat, rel, unsafeAncestor } from '../views/cold/move-preview-scan.js';
import { readReturnManifest, stateOf } from './store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ABSENT_RETURN = 'No private area-return state is available for this operation (for example in a clean clone); absence of private state is not evidence of staleness or corruption.';

// `returnMaps` are valid parsed portable maps from the caller: { id, planSha256,
// parent, specialist, notes: [{path, sha256}], sender, path } — sender === parent and
// `path` is the `.agents`-relative map path. Returns the Set of `parent\0specialist`
// pairs a valid map proves returned (used to suppress handoff owner_specialist_missing).
export function scanReturnEvidence({ scope, inScope, returnMaps, push }) {
  const returned = new Set(returnMaps.map((map) => `${map.parent}\u0000${map.specialist}`));

  // Each map's recorded notes must exist under the parent cell (`map.sender`) with the
  // recorded sha256. Every ancestor (including the leaf) is proven before the read.
  for (const map of returnMaps) {
    for (const note of map.notes) {
      const parts = [...map.sender.split('/'), 'notes', ...note.path.split('/')];
      const bad = unsafeAncestor(parts);
      if (bad) { push('unsafe_path', { path: bad }, 'unsafe or symlinked returned-note path ancestor; traversal is refused.'); continue; }
      const full = join(AGENTS_ROOT, ...parts);
      const found = stat(full);
      const names = { parent: map.parent, ...(inScope(map.specialist) ? { specialist: map.specialist } : {}), operation_id: map.id };
      if (!found) {
        push('return_notes_missing', { ...names, path: rel(full) }, 'A note recorded by the area-return owner map is missing.');
        continue;
      }
      if (!found.isFile()) {
        // unsafeAncestor already rejected a symlink leaf; a directory reaches this line.
        push('unsafe_path', { path: rel(full) }, 'a returned-note path exists but is not a regular file.');
        continue;
      }
      const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
      if (hash !== note.sha256) {
        push('return_notes_missing', { ...names, path: rel(full) }, 'A returned note no longer matches the sha256 recorded by the area-return owner map.');
      }
    }
  }

  // Private state under `_meta/area-returns`. `_meta` itself is proven first; when no
  // return maps were read an unsafe `_meta` stays silent so existing diagnose tests that
  // link `_meta` (expecting only `_meta/area-handoffs`) are unchanged.
  const metaRoot = join(AGENTS_ROOT, '_meta');
  const metaStat = stat(metaRoot);
  if (metaStat?.isSymbolicLink() || (metaStat && !metaStat.isDirectory())) {
    if (returnMaps.length) push('unsafe_path', { path: '_meta/area-returns' }, 'private area-return service path is missing or unsafe; manifest checks are skipped.');
    return returned;
  }
  const service = join(metaRoot, 'area-returns');
  const serviceStat = stat(service);
  if (serviceStat?.isSymbolicLink() || (serviceStat && !serviceStat.isDirectory())) {
    push('unsafe_path', { path: '_meta/area-returns' }, 'unsafe private area-return service path; manifest checks are skipped.');
    return returned;
  }
  if (!serviceStat) {
    // Clean absence of the whole service directory: informational per map only.
    for (const map of returnMaps) {
      push('private_state_absent', { ...(inScope(map.parent) ? { parent: map.parent } : {}), ...(inScope(map.specialist) ? { specialist: map.specialist } : {}), operation_id: map.id, path: map.path }, ABSENT_RETURN);
    }
    return returned;
  }

  // Read every manifest-shaped entry. Only `<uuid>.json` names are manifests; decision
  // (`<id>.decision.json`) and journal (`<id>.journal.jsonl`) names never match.
  const entries = readdirSync(service, { withFileTypes: true });
  const states = new Map();
  const invalidIds = new Set();
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!UUID.test(id)) continue;
    const full = join(service, entry.name);
    const found = stat(full);
    if (!found) continue;
    const attributed = returnMaps.some((map) => map.id === id);
    if (found.isSymbolicLink() || !found.isFile()) {
      if (!scope || attributed) push('unsafe_path', { path: rel(full) }, 'unsafe private area-return manifest path.');
      invalidIds.add(id);
      continue;
    }
    try {
      // readReturnManifest re-checks service safety itself; inside the try this is fine.
      const stored = readReturnManifest(id);
      // Scope discipline: a manifest whose parent AND specialist are both foreign to the
      // caller is skipped entirely — stateOf reads phase/journal material, never run for it.
      if (scope && !inScope(stored.parent) && !inScope(stored.specialist)) continue;
      states.set(stored.operation_id, stateOf(stored));
    } catch (error) {
      if (!scope || attributed) push('unsafe_path', { path: rel(full) }, 'private area-return state is unreadable, invalid, or changed while read.');
      invalidIds.add(id);
    }
  }

  // Owner maps must correspond to private state: a map for a non-applied operation, or
  // a map with no private state at all (absence is informational, invalid is not absent).
  for (const map of returnMaps) {
    const st = states.get(map.id);
    if (st && ['rejected', 'rolled_back'].includes(st.status)) {
      push('unsafe_path', { path: map.path }, 'area-return owner map exists for an operation that was not applied.');
      continue;
    }
    if (!st && !invalidIds.has(map.id)) {
      push('private_state_absent', { ...(inScope(map.parent) ? { parent: map.parent } : {}), ...(inScope(map.specialist) ? { specialist: map.specialist } : {}), operation_id: map.id, path: map.path }, ABSENT_RETURN);
    }
  }

  // And private state must correspond to portable maps: non-terminal operations, and
  // completed operations whose portable owner map no longer survives anywhere.
  for (const [id, st] of states) {
    if (st.status === 'complete') {
      if (!returnMaps.some((map) => map.id === id)) {
        push('return_map_missing', { ...(inScope(st.parent) ? { parent: st.parent } : {}), ...(inScope(st.specialist) ? { specialist: st.specialist } : {}), operation_id: id }, 'The completed private area-return state has no portable owner map.');
      }
      continue;
    }
    if (['rejected', 'rolled_back'].includes(st.status)) continue;
    push('return_incomplete', { ...(inScope(st.parent) ? { parent: st.parent } : {}), ...(inScope(st.specialist) ? { specialist: st.specialist } : {}), operation_id: id }, `Area return operation is not terminal (status: ${st.status}).`);
  }
  return returned;
}
