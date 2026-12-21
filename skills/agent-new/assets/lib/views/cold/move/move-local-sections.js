// §4 review fix: `_meta/local.ktav` address sections travel WITH a moved subtree.
// Fresh plans snapshot each moved address's private section into the plan row
// (`local_section`, omitted when absent); apply moves it under the tree-wide config
// mutex AFTER the two root renames and BEFORE restitch/updateMeta; rollback returns
// the CURRENT destination section (fresh edits preserved). Every verdict is a pure
// comparison against the snapshot — a destination that already holds a section, a
// changed snapshot, or a lost original is a fail-closed refusal, never a guess.
// Lock discipline: moveLocalSection acquires withConfigMutex ITSELF and never calls
// updateMeta/writeMeta/readMeta inside it (no nested config-mutex acquisition).
import { join } from 'node:path';
import { AGENTS_ROOT } from '../../../foundation/state.js';
import { withConfigMutex } from '../../../coordination/locks-core.js';
import { LOCAL_TREE_KEYS } from '../../../work/profiles/local-settings.js';
import { readKtavTreeAt } from '../../../../settings/store.js';
import { LOCAL_KTAV_SCHEMA } from '../../../../settings/schema.js';
import { lstatOrNull } from '../../../../settings/files.js';
import { setKtavValue, removeKtavValue, writeKtavFile } from '../../../../ktav/index.js';
import { stepDone } from './move-apply-out.js';

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Deep canonical JSON: object keys sorted recursively so key order never fakes a
// difference. Sections hold primitives/objects only — never arrays.
function canonicalJson(value) {
  if (plain(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJson(value[key]);
    return JSON.stringify(out);
  }
  return JSON.stringify(value ?? null);
}

// The local layer, or null when `_meta/local.ktav` does not exist (no layer). A
// PRESENT layer is read through the validated tree read — fence/schema/symlink
// disagreements die fail-closed instead of reading a corrupt file.
export function readLocalTree() {
  const path = join(AGENTS_ROOT, '_meta', 'local.ktav');
  if (lstatOrNull(path) === null) return null;
  const tree = readKtavTreeAt(AGENTS_ROOT);
  return tree === null || tree.localSource === null
    ? null : { path, source: tree.localSource, local: tree.local };
}

// A section for `address` is only a non-tree top-level key; tree keys are never sections.
export function sectionAt(local, address) {
  if (LOCAL_TREE_KEYS.includes(address) || !has(local, address)) return null;
  return local[address];
}

// Pure forward verdict: 'none' — nothing to move; 'pending' — snapshot still at old;
// 'landed' — snapshot already at new; else 'conflict' (fail closed).
export function applyLocalAction(snapshot, atOld, atNew) {
  if (snapshot === null) return atOld === null && atNew === null ? 'none' : 'conflict';
  if (atNew !== null && atOld === null && canonicalJson(atNew) === canonicalJson(snapshot)) return 'landed';
  if (atOld !== null && atNew === null && canonicalJson(atOld) === canonicalJson(snapshot)) return 'pending';
  return 'conflict';
}

// Pure reverse verdict: both present is a conflict; present at old needs nothing (fresh
// edits at old stay); present only at new moves back (fresh edits preserved); a lost
// original with an empty layer is a conflict, an empty snapshot with an empty layer is none.
export function rollbackLocalAction(snapshot, atOld, atNew) {
  if (atOld !== null && atNew !== null) return 'conflict';
  if (atOld !== null) return 'none';
  if (atNew !== null) return 'pending';
  return snapshot === null ? 'none' : 'conflict';
}

// Fresh-plan snapshot: one entry per row (null for no-op rows and missing sections);
// a section ALREADY at a destination is a conflict — a stale destination section must
// never be applied to a moved node.
export function snapshotLocalSections(moves) {
  const tree = readLocalTree();
  const local = tree ? tree.local : {};
  const snapshots = [];
  for (const row of moves) {
    if (row.old === row.new) { snapshots.push(null); continue; }
    if (sectionAt(local, row.new) !== null) {
      return { snapshots: null, conflict: `local.ktav already has a section for ${row.new}; refusing to move ${row.old} over it` };
    }
    snapshots.push(sectionAt(local, row.old));
  }
  return { snapshots, conflict: null };
}

// Current sections for every MOVED row, against the plan's per-row snapshot.
export function currentEntries(plan) {
  const tree = readLocalTree();
  const local = tree ? tree.local : {};
  return plan.moves.filter((row) => row.old !== row.new).map((row) => ({
    row, atOld: sectionAt(local, row.old), atNew: sectionAt(local, row.new),
    snapshot: row.local_section ?? null,
  }));
}

export function precheckApplyLocalSections(plan) {
  for (const e of currentEntries(plan)) {
    if (applyLocalAction(e.snapshot, e.atOld, e.atNew) === 'conflict') {
      return `local.ktav holds a conflicting section for ${e.row.old} -> ${e.row.new}; refusing to choose a winner`;
    }
  }
  return null;
}

export function precheckRollbackLocalSections(plan) {
  for (const e of currentEntries(plan)) {
    if (rollbackLocalAction(e.snapshot, e.atOld, e.atNew) === 'conflict') {
      return `local.ktav holds a conflicting section for ${e.row.old} -> ${e.row.new}; refusing to overwrite`;
    }
  }
  return null;
}

// ONE atomic file write under the config mutex: destination added and source removed
// together; tree-level keys and comments elsewhere are preserved by the ktav edit
// primitives. Rollback calls with expectedFrom = null so a fresh destination edit is
// moved back, never compared against the stale snapshot. All reads/verifies/writes
// happen inside this single acquisition; no updateMeta here.
export function moveLocalSection(from, to, expectedFrom) {
  withConfigMutex(() => {
    const tree = readLocalTree();
    const section = tree ? sectionAt(tree.local, from) : null;
    if (section === null || sectionAt(tree.local, to) !== null
      || (expectedFrom !== null && canonicalJson(section) !== canonicalJson(expectedFrom))) {
      throw new Error(`local.ktav section move ${from} -> ${to} refused: missing, conflicting, or drifted section`);
    }
    let next = setKtavValue(tree.source, [to], section, { strict: true, schema: LOCAL_KTAV_SCHEMA });
    next = removeKtavValue(next, [from], { strict: true, schema: LOCAL_KTAV_SCHEMA });
    writeKtavFile(tree.path, next, { strict: true, schema: LOCAL_KTAV_SCHEMA });
  });
}

// Forward transfer, run after the root renames and before restitch/updateMeta. No
// local layer → returns immediately (zero journal lines). 'landed' rows get a
// bare done only when the journal lacks one (a lost done is re-appended, never
// duplicated); 'conflict' throws (a race past the precheck).
export function applyLocalSectionTransfers({ plan, rowsNow, jw, step }) {
  if (!readLocalTree()) return;
  for (const e of currentEntries(plan)) {
    const v = applyLocalAction(e.snapshot, e.atOld, e.atNew);
    if (v === 'none') continue;
    if (v === 'pending') { step('move_local', e.row, null, () => moveLocalSection(e.row.old, e.row.new, e.snapshot)); continue; }
    if (v === 'landed') {
      if (!stepDone(rowsNow(), 'move_local', e.row.old)) jw('move_local', 'done', { address: e.row.old, note: 'already_moved' });
      continue;
    }
    throw new Error(`local.ktav changed during move apply for ${e.row.old} -> ${e.row.new}`);
  }
}

// Reverse transfer, run after both reverse renames and before `rolled_back`. Same
// no-layer short-circuit; the CURRENT destination section moves back untouched.
export function rollbackLocalSectionTransfers({ plan, step }) {
  if (!readLocalTree()) return;
  for (const e of currentEntries(plan)) {
    const v = rollbackLocalAction(e.snapshot, e.atOld, e.atNew);
    if (v === 'none') continue;
    if (v === 'pending') { step('rollback_move_local', e.row, null, () => moveLocalSection(e.row.new, e.row.old, null)); continue; }
    throw new Error(`local.ktav changed during move rollback for ${e.row.old} -> ${e.row.new}`);
  }
}
