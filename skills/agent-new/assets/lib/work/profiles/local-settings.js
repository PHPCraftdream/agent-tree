// Local.ktav address sections and the passport overlay: read, extract,
// strip, apply, merge, edit (comment-preserving), and write per-address
// private settings. Section edits splice the source text; a section key is
// any non-tree top-level key of local.ktav.
import { join } from 'node:path';
import { AGENTS_ROOT, TREE_KTAV_FORMAT, assertValidAddress } from '../../foundation/state.js';
import { die } from '../../foundation/state/errors.js';
import { readKtavTreeAt } from '../../../settings/store.js';
import { parseLocalKtav, serializeLocalObject, LOCAL_KTAV_SCHEMA, LOCAL_TREE_KEYS } from '../../../settings/schema.js';
import { writeKtavFile, setKtavValue } from '../../../ktav/index.js';

export { LOCAL_TREE_KEYS };

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function canonicalJson(value) {
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return JSON.stringify(out);
}

export function isKtavSettingsTree(root = AGENTS_ROOT) {
  const tree = readKtavTreeAt(root, { formatOnly: true });
  if (!tree) return false;
  if (tree.format > TREE_KTAV_FORMAT) readKtavTreeAt(root); // dies: newer tree
  return tree.format === TREE_KTAV_FORMAT;
}

export function assertLocalSectionAddress(address) {
  assertValidAddress(address);
  if (LOCAL_TREE_KEYS.includes(address)) {
    die(`Refused: address "${address}" collides with a tree setting name in local.ktav; refusing to store a local section.`, 1);
  }
  return address;
}

export function readLocalSection(address, { root = AGENTS_ROOT } = {}) {
  // Normal reads fail closed: readKtavTreeAt refuses a symlinked/non-file
  // root, `_meta`, settings leaf or fence, and an incomplete settings layout,
  // so an unsafe configuration is never read as an absent local section. The
  // move-preview diagnostic path lstats the same leaves itself and reports an
  // unsafe_path blocker without calling this (move-preview-scan.js).
  const tree = readKtavTreeAt(root);
  if (!tree) return null;
  if (LOCAL_TREE_KEYS.includes(address)) return null;
  return has(tree.local, address) ? tree.local[address] : null;
}

const MOVED_SCALARS = ['model', 'effort', 'restored_from_profile', 'restored_portable_state'];
const MOVED_OBJECTS = ['limits', 'policy', 'local_activation'];

// Extract the moved §1 fields from a passport-shaped meta object as a local
// section (canonical snake_case sessions). Returns null when nothing moved.
export function extractLocalSection(meta) {
  if (!plain(meta)) return null;
  const section = {};
  let moved = false;
  for (const key of MOVED_SCALARS) {
    if (has(meta, key)) { section[key] = meta[key]; moved = true; }
  }
  for (const key of MOVED_OBJECTS) {
    if (has(meta, key)) { section[key] = { ...meta[key] }; moved = true; }
  }
  const sessionNames = Object.keys(meta.sessions ?? {}).filter((name) => has(meta.sessions[name], 'backend') || has(meta.sessions[name], 'backendOpts'));
  if (sessionNames.length > 0) {
    const sessions = {};
    for (const name of sessionNames) {
      const ses = meta.sessions[name];
      const entry = {};
      if (has(ses, 'backend')) entry.backend = ses.backend;
      if (has(ses, 'backendOpts')) entry.backend_opts = { ...ses.backendOpts };
      sessions[name] = entry;
    }
    section.sessions = sessions;
    moved = true;
  }
  return moved ? section : null;
}

// Shallow clone of meta without the moved fields; sessions are cloned with
// backend/backendOpts removed, other session fields stay untouched.
export function stripLocalSection(meta) {
  const out = { ...meta };
  for (const key of [...MOVED_SCALARS, ...MOVED_OBJECTS]) delete out[key];
  if (has(meta, 'sessions')) {
    const sessions = {};
    for (const name of Object.keys(meta.sessions)) {
      const entry = { ...meta.sessions[name] };
      delete entry.backend;
      delete entry.backendOpts;
      sessions[name] = entry;
    }
    out.sessions = sessions;
  }
  return out;
}

function refuseConflict(address, key) {
  die(`Refused: local.ktav and passport disagree for ${address} on ${key}; refusing to choose a winner.`, 1);
}

function mergeKeyedGroup(meta, section, key, address) {
  if (!has(section, key)) return;
  if (!plain(section[key])) refuseConflict(address, key);
  const existing = has(meta, key) ? meta[key] : {};
  if (!plain(existing)) refuseConflict(address, key);
  for (const sub of Object.keys(section[key])) {
    if (has(existing, sub) && !Object.is(existing[sub], section[key][sub])) refuseConflict(address, `${key}.${sub}`);
  }
  meta[key] = { ...existing, ...section[key] };
}

// Overlay a local section onto a passport-shaped meta object in place,
// failing closed on any disagreement with fields already present.
export function applyLocalSection(meta, section, address) {
  for (const key of MOVED_SCALARS) {
    if (!has(section, key)) continue;
    if (has(meta, key) && !Object.is(meta[key], section[key])) refuseConflict(address, key);
    meta[key] = section[key];
  }
  mergeKeyedGroup(meta, section, 'limits', address);
  mergeKeyedGroup(meta, section, 'policy', address);
  if (has(section, 'local_activation')) {
    if (!plain(section.local_activation)) refuseConflict(address, 'local_activation');
    if (has(meta, 'local_activation')) {
      if (!plain(meta.local_activation) || canonicalJson(meta.local_activation) !== canonicalJson(section.local_activation)) {
        refuseConflict(address, 'local_activation');
      }
    }
    meta.local_activation = { ...section.local_activation };
  }
  for (const [name, ses] of Object.entries(section.sessions ?? {})) {
    if (!plain(meta.sessions) || !plain(has(meta.sessions, name) ? meta.sessions[name] : null)) {
      die(`Refused: local.ktav session "${name}" for ${address} has no local session runtime; refusing to apply it.`, 1);
    }
    const target = meta.sessions[name];
    if (has(ses, 'backend')) {
      if (has(target, 'backend') && !Object.is(target.backend, ses.backend)) refuseConflict(address, `sessions.${name}.backend`);
      target.backend = ses.backend;
    }
    const optsValue = has(ses, 'backend_opts') ? ses.backend_opts : ses.backendOpts;
    if (has(ses, 'backend_opts') || has(ses, 'backendOpts')) {
      if (has(target, 'backendOpts')) {
        const existing = plain(target.backendOpts) ? target.backendOpts : { backendOpts: target.backendOpts };
        if (canonicalJson(existing) !== canonicalJson(optsValue)) refuseConflict(address, `sessions.${name}.backendOpts`);
      }
      target.backendOpts = { ...optsValue };
    }
  }
  return meta;
}

// Non-mutating merge of two local sections (patch wins). Used by the writer.
export function mergeLocalSections(base, patch) {
  const out = { ...base };
  for (const key of MOVED_SCALARS) {
    if (has(patch, key)) out[key] = patch[key];
  }
  for (const key of MOVED_OBJECTS) {
    if (!has(patch, key)) continue;
    out[key] = { ...(has(base, key) && plain(base[key]) ? base[key] : {}), ...patch[key] };
  }
  if (has(patch, 'sessions')) {
    const sessions = { ...(plain(base.sessions) ? base.sessions : {}) };
    for (const [name, ses] of Object.entries(patch.sessions)) {
      sessions[name] = { ...(has(sessions, name) && plain(sessions[name]) ? sessions[name] : {}), ...ses };
    }
    out.sessions = sessions;
  }
  return out;
}

// Pure text edit of local.ktav source for one address section, preserving
// comments: missing address inserts whole, existing address splices leaves.
export function applyLocalSectionEdit(source, address, section) {
  assertLocalSectionAddress(address);
  if (source === null) return serializeLocalObject({ [address]: section });
  const current = parseLocalKtav(source, 'local.ktav');
  if (!has(current, address)) {
    return setKtavValue(source, [address], section, { strict: true, schema: LOCAL_KTAV_SCHEMA });
  }
  const merged = mergeLocalSections(current[address], section);
  let result = source;
  const set = (segments, value) => {
    result = setKtavValue(result, segments, value, { strict: true, schema: LOCAL_KTAV_SCHEMA });
  };
  for (const key of MOVED_SCALARS) {
    if (has(merged, key)) set([address, key], merged[key]);
  }
  for (const key of MOVED_OBJECTS) {
    if (!has(merged, key) || !plain(merged[key])) continue;
    const existingKeys = has(current[address], key) && plain(current[address][key]) ? Object.keys(current[address][key]) : [];
    if (existingKeys.length === 0) {
      if (!has(current[address], key) || Object.keys(merged[key]).length > 0 || has(section, key)) {
        set([address, key], { ...merged[key] }); // insert whole branch once
      }
      continue;
    }
    for (const sub of Object.keys(merged[key])) set([address, key, sub], merged[key][sub]);
  }
  // Sessions: insert whole groups where the target parent is missing, so no
  // leaf ever targets a parent that does not exist yet; per-leaf sets are used
  // only inside an already-present session to preserve its comments.
  const existingSessions = plain(current[address]?.sessions) ? current[address].sessions : null;
  if (!existingSessions) {
    if (has(merged, 'sessions')) set([address, 'sessions'], { ...merged.sessions });
  } else {
    for (const [name, ses] of Object.entries(merged.sessions ?? {})) {
      const existingSession = has(existingSessions, name) ? existingSessions[name] : null;
      if (!plain(existingSession)) { set([address, 'sessions', name], { ...ses }); continue; }
      if (has(ses, 'backend')) set([address, 'sessions', name, 'backend'], ses.backend);
      if (has(ses, 'backend_opts')) {
        if (!has(existingSession, 'backend_opts') || Object.keys(ses.backend_opts).length === 0) {
          set([address, 'sessions', name, 'backend_opts'], { ...ses.backend_opts });
        } else {
          for (const optKey of Object.keys(ses.backend_opts)) {
            set([address, 'sessions', name, 'backend_opts', optKey], ses.backend_opts[optKey]);
          }
        }
      }
    }
  }
  parseLocalKtav(result, 'local.ktav');
  return result;
}

export function writeLocalSection(address, section, { root = AGENTS_ROOT, writeFile = writeKtavFile } = {}) {
  const tree = readKtavTreeAt(root);
  if (!tree) die('Refused: no Ktav tree configuration exists; run migrate or create the tree first.', 1);
  const path = join(root, '_meta', 'local.ktav');
  const nextSource = applyLocalSectionEdit(tree.localSource, address, section);
  parseLocalKtav(nextSource, 'local.ktav');
  writeFile(path, nextSource, { strict: true, schema: LOCAL_KTAV_SCHEMA });
  return nextSource;
}
