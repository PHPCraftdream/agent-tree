// Read-only planning for the reversible profile migration (task #81 §4):
// discovers legacy node.json profiles and passport-held local settings, and
// computes the deterministic Ktav plan (agent.ktav texts, stripped passports,
// merged local.ktav sections). No filesystem writes; every touched file is
// lstat-checked and refused when a symlink or not a regular file.
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import {
  AGENTS_ROOT, META_ROOT, LOCAL_KTAV_PATH, unsafeSegmentReason, ROOT_RESERVED_META_NAMES,
} from '../../foundation/state/paths.js';
import { die } from '../../foundation/state/errors.js';
import { walkMeta } from '../../coordination/meta.js';
import { readPortableProfile } from './profile-schema.js';
import { parseProfileKtav, serializeProfileObject } from './profile-ktav.js';
import {
  isKtavSettingsTree, extractLocalSection, stripLocalSection, mergeLocalSections, applyLocalSectionEdit,
  assertLocalSectionAddress,
} from './local-settings.js';
import { parseLocalKtav } from '../../../settings/schema.js';
import { sha256, lstatOrNull, readRegularText } from '../../../settings/files.js';

export const PROFILE_SNAPSHOT_VERSION = 1;
// Memory/bookkeeping directories that are never cells; skipped during the walk.
const SKIP_CELL_DIRS = new Set(['notes', 'tasks', 'prompts', 'prompt-journal']);

export const canonicalJson = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
};

// Same admission rules as assertValidAddress, without dying: legacy collided
// or unreadable addresses are skipped from planning, never guessed.
function addressReadable(address) {
  const segs = String(address).split('/');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\')) return false;
    if (unsafeSegmentReason(seg)) return false;
    if (seg === '_meta') return false;
    if (i === 0 && ROOT_RESERVED_META_NAMES.has(seg)) return false;
  }
  return true;
}

export function profilePaths(address) {
  return {
    node: join(AGENTS_ROOT, ...address.split('/'), 'node.json'),
    agent: join(AGENTS_ROOT, ...address.split('/'), 'agent.ktav'),
    passport: join(META_ROOT, ...address.split('/'), 'passport.json'),
  };
}

// Cell addresses holding node.json or agent.ktav, walked under AGENTS_ROOT
// without ever descending into the root _meta service directory, memory
// directories, or symlinks (a symlink cell candidate is refused outright).
function walkCellAddresses() {
  const found = [];
  const walk = (dir, prefix) => {
    let entries;
    try { /* node:coverage ignore next 4 */ // a cell directory vanishing between the walk and readdir is an OS race
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return die(`Refused: could not read cell directory ${dir}: ${error.message}; no files changed.`, 1);
    }
    for (const entry of entries) {
      // Refuse symlinked directories BEFORE the directory check: a dirent
      // symlink is not a directory, so skipping on !isDirectory would hide it.
      if (entry.isSymbolicLink()) {
        die(`Refused: symbolic link directory at ${join(dir, entry.name)}; refusing to plan a profile migration over it.`, 1);
      }
      if (!entry.isDirectory()) continue; // root-level stray files (export, node.json) are ignored
      // The root _meta service directory is never walked as cells; memory
      // directories are skipped only INSIDE a cell — root nodes named
      // notes/tasks/prompts/prompt-journal are valid root cells.
      if (!prefix && entry.name === '_meta') continue;
      if (prefix && SKIP_CELL_DIRS.has(entry.name)) continue;
      const address = prefix ? `${prefix}/${entry.name}` : entry.name;
      const cell = join(dir, entry.name);
      for (const name of ['node.json', 'agent.ktav']) {
        const info = lstatOrNull(join(cell, name));
        if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
          die(`Refused: ${name} at ${address} is a symbolic link or not a regular file; refusing to plan a profile migration over it.`, 1);
        }
      }
      if (lstatOrNull(join(cell, 'node.json')) !== null || lstatOrNull(join(cell, 'agent.ktav')) !== null) {
        found.push(address);
      }
      walk(cell, address);
    }
  };
  walk(AGENTS_ROOT, '');
  return found;
}

function parseJsonObject(text, what) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    die(`Refused: ${what} is corrupt and cannot be parsed: ${error.message}; no files changed.`, 1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    die(`Refused: ${what} is not a JSON object; no files changed.`, 1);
  }
  return parsed;
}

// Overlapping fields between an existing local section and the passport's
// section must agree; any disagreement is a fail-closed conflict.
function checkSectionCompatibility(existing, section, address) {
  if (!existing) return;
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);
  const refuse = (field) => die(`Refused: local.ktav and the passport disagree for ${address} on ${field}; refusing to choose a winner.`, 1);
  for (const key of ['model', 'effort', 'restored_from_profile', 'restored_portable_state']) {
    if (has(existing, key) && has(section, key) && !Object.is(existing[key], section[key])) refuse(key);
  }
  for (const key of ['limits', 'policy', 'local_activation']) {
    if (!has(existing, key) || !has(section, key)) continue;
    if (canonicalJson(existing[key]) !== canonicalJson(section[key])) refuse(key);
  }
  for (const [name, ses] of Object.entries(section.sessions ?? {})) {
    const other = has(existing.sessions ?? {}, name) ? existing.sessions[name] : null;
    if (!other) continue;
    if (has(ses, 'backend') && has(other, 'backend') && ses.backend !== other.backend) refuse(`sessions.${name}.backend`);
    const opts = has(ses, 'backend_opts') ? ses.backend_opts : null;
    const otherOpts = has(other, 'backend_opts') ? other.backend_opts : has(other, 'backendOpts') ? other.backendOpts : null;
    if (opts !== null && otherOpts !== null && canonicalJson(opts) !== canonicalJson(otherOpts)) refuse(`sessions.${name}.backend_opts`);
  }
}

// Planned fields for one entry, recomputed deterministically from the
// originals — this is the function that makes snapshot recomputation produce
// the identical plan (and hash) as a fresh plan.
function plannedForEntry(entry) {
  const agentText = entry.node_text === null ? null : (() => {
    const data = parseJsonObject(entry.node_text, `node.json at ${entry.address}`);
    readPortableProfile(data, entry.address, 'node.json');
    const text = serializeProfileObject(data, `agent.ktav at ${entry.address}`);
    const back = parseProfileKtav(text, `agent.ktav at ${entry.address}`);
    /* node:coverage ignore next 2 */ // defensive: serializeProfileObject already round-trips the profile
    if (canonicalJson(back) !== canonicalJson(data)) {
      die(`Refused: converting node.json at ${entry.address} to agent.ktav does not round-trip; no files changed.`, 1);
    }
    return text;
  })();
  let plannedPassport = null;
  let section = null;
  if (entry.passport_text !== null) {
    const passport = parseJsonObject(entry.passport_text, `passport.json at ${entry.address}`);
    section = extractLocalSection(passport);
    if (section !== null) {
      const stripped = stripLocalSection(passport);
      plannedPassport = JSON.stringify(stripped, null, 2) + '\n';
      const back = parseJsonObject(plannedPassport, `the stripped passport at ${entry.address}`);
      /* node:coverage ignore next 2 */ // defensive: stripLocalSection output always parses back and re-extracts to null
      if (canonicalJson(back) !== canonicalJson(stripped) || extractLocalSection(back) !== null) {
        die(`Refused: stripping local settings from the passport at ${entry.address} does not round-trip; no files changed.`, 1);
      }
    }
  }
  return { agentText, plannedPassport, section };
}

// The single planning core: from original texts to the deterministic plan.
// `snapshotEntries` carry only the ORIGINAL texts (+ already-computed
// planned agent/passport strings, which are re-derived and compared).
function planCore(entries, originalLocalText) {
  let localSource = originalLocalText;
  const currentLocal = originalLocalText === null ? {} : parseLocalKtav(originalLocalText, 'local.ktav');
  const agentTexts = {};
  const passportTexts = {};
  for (const entry of entries) {
    const { agentText, plannedPassport, section } = plannedForEntry(entry);
    if (agentText !== null && agentText !== entry.agent_text) {
      die('Refused: the recorded profile migration plan no longer matches the snapshot; refusing to continue.', 1);
    }
    if (plannedPassport !== null && plannedPassport !== entry.planned_passport_text) {
      die('Refused: the recorded profile migration plan no longer matches the snapshot; refusing to continue.', 1);
    }
    if (agentText !== null) agentTexts[entry.address] = agentText;
    if (plannedPassport !== null) passportTexts[entry.address] = plannedPassport;
    if (section !== null) {
      assertLocalSectionAddress(entry.address);
      checkSectionCompatibility(has(currentLocal, entry.address) ? currentLocal[entry.address] : null, section, entry.address);
      const merged = mergeLocalSections(has(currentLocal, entry.address) ? currentLocal[entry.address] : {}, section);
      localSource = applyLocalSectionEdit(localSource, entry.address, merged);
    }
  }
  const planSha = sha256(canonicalJson({ agent: agentTexts, passport: passportTexts, local: localSource }));
  return { agentTexts, passportTexts, plannedLocalText: localSource, planSha };
}

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);

// FRESH read-only plan from the live tree. Requires a format-7 Ktav tree.
export function buildFreshPlan() {
  if (!isKtavSettingsTree(AGENTS_ROOT)) {
    die('Refused: profile migration requires a format-7 Ktav tree; run tree migration first.', 1);
  }
  const addresses = new Set([...walkMeta('', 'passport.json'), ...walkCellAddresses()]
    .filter(addressReadable));
  const originalLocalText = readRegularText(LOCAL_KTAV_PATH, 'local.ktav');
  const currentLocal = originalLocalText === null ? {} : parseLocalKtav(originalLocalText, 'local.ktav');
  const entries = [];
  for (const address of [...addresses].sort()) {
    const { node, agent, passport } = profilePaths(address);
    const nodeText = readRegularText(node, `node.json at ${address}`);
    const agentText = readRegularText(agent, `agent.ktav at ${address}`);
    if (nodeText !== null && agentText !== null) {
      die(`Refused: both node.json and agent.ktav exist at ${address}; no winner.`, 1);
    }
    const passportText = readRegularText(passport, `passport.json at ${address}`);
    let section = null;
    if (passportText !== null) {
      const passport = parseJsonObject(passportText, `passport.json at ${address}`);
      section = extractLocalSection(passport);
      if (section !== null) {
        assertLocalSectionAddress(address);
        checkSectionCompatibility(has(currentLocal, address) ? currentLocal[address] : null, section, address);
      }
    }
    if (nodeText === null && section === null) continue; // nothing to migrate here
    const { agentText: plannedAgent, plannedPassport } = plannedForEntry({
      address, node_text: nodeText, passport_text: passportText, agent_text: null, planned_passport_text: null,
    });
    entries.push({
      address, node_text: nodeText, passport_text: passportText,
      agent_text: plannedAgent, planned_passport_text: section === null ? null : plannedPassport,
    });
  }
  const snapshot = { version: PROFILE_SNAPSHOT_VERSION, entries, local_text: originalLocalText };
  const snapshotText = JSON.stringify(snapshot, null, 2) + '\n';
  const planned = planCore(entries.map((e) => ({ ...e })), originalLocalText);
  const needed = entries.length > 0 || planned.plannedLocalText !== originalLocalText;
  return {
    needed, snapshotText, snapshotSha: sha256(snapshotText), planSha: planned.planSha,
    agentTexts: planned.agentTexts, passportTexts: planned.passportTexts,
    plannedLocalText: planned.plannedLocalText, originalLocalText,
    addresses: entries.map((e) => e.address),
  };
}

// Recompute the deterministic plan from a snapshot text; verifies the
// snapshot's own shape and returns its hashes alongside the planned fields.
export function planFromSnapshot(snapshotText) {
  const snapshot = parseJsonObject(snapshotText, 'the profile migration snapshot');
  const ok = snapshot && snapshot.version === PROFILE_SNAPSHOT_VERSION && Array.isArray(snapshot.entries)
    && (snapshot.local_text === null || typeof snapshot.local_text === 'string')
    && snapshot.entries.every((e) => e
      && typeof e.address === 'string' && addressReadable(e.address)
      && (e.node_text === null || typeof e.node_text === 'string')
      && (e.passport_text === null || typeof e.passport_text === 'string')
      && (e.agent_text === null || typeof e.agent_text === 'string')
      && (e.planned_passport_text === null || typeof e.planned_passport_text === 'string'));
  if (!ok) {
    die('Refused: the profile migration snapshot at _meta/settings-migration/original-profiles.json has an invalid shape; '
      + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
  }
  for (const entry of snapshot.entries) {
    if (entry.node_text === null && entry.passport_text === null) {
      die('Refused: a profile migration snapshot entry has neither node.json nor passport text; '
        + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
    }
  }
  const planned = planCore(snapshot.entries.map((e) => ({ ...e })), snapshot.local_text);
  return {
    snapshot, snapshotSha: sha256(snapshotText), planSha: planned.planSha,
    agentTexts: planned.agentTexts, passportTexts: planned.passportTexts,
    plannedLocalText: planned.plannedLocalText, originalLocalText: snapshot.local_text,
    addresses: snapshot.entries.map((e) => e.address),
  };
}
