// Dual-source portable profile store: legacy `.agents/<addr>/node.json` (JSON
// schema 1/2) and portable Ktav `.agents/<addr>/agent.ktav` (6-field schema).
// Both kinds are readable everywhere; when both exist for one address the
// conflict is refused (no winner). Updates preserve the existing file kind.
import { lstatSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AGENTS_ROOT, die, assertValidAddress } from '../../foundation/state.js';
import {
  NODE_PROFILE_SCHEMA_VERSION, LEGACY_NODE_PROFILE_SCHEMA_VERSION, PROFILE_ID_PATTERN,
  portableFieldsFor, readPortableProfile,
} from './profile-schema.js';
import { parseProfileKtav, serializeProfileObject } from './profile-ktav.js';
import { isKtavSettingsTree } from './local-settings.js';

const SCHEMA_VERSION = NODE_PROFILE_SCHEMA_VERSION;
const LEGACY_SCHEMA_VERSION = LEGACY_NODE_PROFILE_SCHEMA_VERSION;
const ID = PROFILE_ID_PATTERN;

export const PROFILE_FILE_NAMES = Object.freeze({ legacy: 'node.json', ktav: 'agent.ktav' });

export function profileKindLabel(kind) { return kind === 'ktav' ? PROFILE_FILE_NAMES.ktav : PROFILE_FILE_NAMES.legacy; }

export function profilePaths(address, root) {
  const cell = join(root, ...address.split('/'));
  return { cell, legacy: join(cell, PROFILE_FILE_NAMES.legacy), ktav: join(cell, PROFILE_FILE_NAMES.ktav) };
}

export function pathStat(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function safeRegularFile(path) {
  const stat = pathStat(path);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) die(`Refused linked or non-file profile path: ${path}`, 1);
  return true;
}

export function assertNoLinkedRoot(root) {
  const absoluteRoot = resolve(root);
  const rootPath = parse(absoluteRoot).root;
  let ancestor = absoluteRoot;
  while (ancestor !== rootPath) {
    const stat = pathStat(ancestor);
    if (stat?.isSymbolicLink()) die(`Refused linked tree path: ${ancestor}`, 1);
    ancestor = dirname(ancestor);
  }
  if (pathStat(rootPath)?.isSymbolicLink()) die(`Refused linked tree path: ${rootPath}`, 1);
}

export function assertNoLinkedPath(root, address) {
  assertValidAddress(address);
  const absoluteRoot = resolve(root);
  assertNoLinkedRoot(absoluteRoot);
  let current = absoluteRoot;
  const segments = address.split('/');
  const rootStat = pathStat(current);
  if (rootStat?.isSymbolicLink()) die(`Refused linked tree path: ${current}`, 1);
  if (rootStat && !rootStat.isDirectory()) die(`Refused non-directory tree path: ${current}`, 1);
  for (const segment of segments) {
    current = join(current, segment);
    const stat = pathStat(current);
    if (stat?.isSymbolicLink()) die(`Refused linked cell path: ${current}`, 1);
    if (stat && segment !== segments.at(-1) && !stat.isDirectory()) die(`Refused non-directory cell path: ${current}`, 1);
  }
}

const conflictRefusal = (address) => die(`Both node.json and agent.ktav exist at ${address}; refusing to choose a winner; no files changed.`, 1);

// lstat-only inspection of both candidate profile paths for one address.
// No ancestor checks here (callers do them for move/specialist).
export function inspectProfile(address, { root = AGENTS_ROOT, read = true } = {}) {
  const paths = profilePaths(address, root);
  const legacy = pathStat(paths.legacy);
  const ktav = pathStat(paths.ktav);
  if (!legacy && !ktav) return { state: 'missing' };
  if (legacy && ktav) return { state: 'conflict', paths: { legacy: paths.legacy, ktav: paths.ktav } };
  const kind = legacy ? 'legacy' : 'ktav';
  const path = legacy ? paths.legacy : paths.ktav;
  const info = legacy ?? ktav;
  if (info.isSymbolicLink() || !info.isFile()) return { state: 'unsafe', kind, path, info };
  const found = { state: 'present', kind, path, info };
  if (read) found.text = readFileSync(path, 'utf8');
  return found;
}

export function parseProfileText(text, kind, address) {
  if (kind === 'ktav') return parseProfileKtav(text, `agent.ktav at ${address}`);
  let data;
  try { data = JSON.parse(text); }
  catch { return die(`Unparseable node.json at ${address}; no files changed.`, 1); }
  return readPortableProfile(data, address, 'node.json');
}

export function serializeProfileText(profile, kind) {
  return kind === 'ktav' ? serializeProfileObject(profile) : `${JSON.stringify(profile, null, 2)}\n`;
}

function readStrict(legacyPath, ktavPath, address) {
  const legacy = pathStat(legacyPath);
  const ktav = pathStat(ktavPath);
  if (!legacy && !ktav) return null;
  if (legacy && ktav) conflictRefusal(address);
  const kind = legacy ? 'legacy' : 'ktav';
  const path = legacy ? legacyPath : ktavPath;
  const info = legacy ?? ktav;
  if (info.isSymbolicLink() || !info.isFile()) die(`Refused linked or non-file ${profileKindLabel(kind)}: ${path}`, 1);
  const text = readFileSync(path, 'utf8');
  return { profile: parseProfileText(text, kind, address), kind, path, text, info };
}

export function readProfileFileAt(address, { root = AGENTS_ROOT } = {}) {
  assertNoLinkedPath(root, address);
  const paths = profilePaths(address, root);
  return readStrict(paths.legacy, paths.ktav, address);
}

export function readProfileAtDirectory(directory, address) {
  return readStrict(join(directory, PROFILE_FILE_NAMES.legacy), join(directory, PROFILE_FILE_NAMES.ktav), address);
}

// Move-scanner identity probe: never dies for a missing/unreadable/conflicting
// leaf; ancestors are proven by the caller. `problem` is null (absent or a
// usable id), 'unreadable' (unsafe leaf, read/parse failure, invalid id) or
// 'conflict' (both profile kinds exist — no winner).
export function readPortableIdAt(address, { root = AGENTS_ROOT } = {}) {
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'missing') return { id: null, problem: null, path: null, kind: null };
  if (seen.state === 'unsafe') return { id: null, problem: 'unreadable', path: seen.path, kind: seen.kind };
  if (seen.state === 'conflict') return { id: null, problem: 'conflict', path: seen.paths.ktav, kind: 'ktav', conflict: true };
  const { path, kind } = seen;
  try {
    const text = readFileSync(path, 'utf8');
    // Legacy node.json: pre-#81 move identity only required JSON.parse + a
    // valid id, so minimal profiles without role/schema stay readable here.
    if (kind !== 'ktav') {
      let data;
      try { data = JSON.parse(text); }
      catch { return { id: null, problem: 'unreadable', path, kind }; }
      if (typeof data?.id !== 'string' || !ID.test(data.id)) {
        return { id: null, problem: 'unreadable', path, kind };
      }
      return { id: data.id, problem: null, path, kind };
    }
    const profile = parseProfileText(text, kind, address);
    if (typeof profile?.id !== 'string' || !ID.test(profile.id)) {
      return { id: null, problem: 'unreadable', path, kind };
    }
    return { id: profile.id, problem: null, path, kind };
  } catch {
    return { id: null, problem: 'unreadable', path, kind };
  }
}

export function profileKindForCreate(root = AGENTS_ROOT) {
  if (isKtavSettingsTree(root)) return 'ktav';
  if (!pathStat(join(root, '_meta', 'config.json')) && !pathStat(join(root, 'config.ktav'))) return 'ktav';
  return 'legacy';
}

export function profileFor(address, passport, current = null, { usePassportFields = false } = {}) {
  if (!passport || typeof passport.role !== 'string' || !passport.role.trim()) return null;
  if (passport.state !== 'retired' && passport.state !== 'live') return null;
  const state = passport.state === 'retired' ? 'retired' : 'active';
  if (passport.address !== undefined && passport.address !== address) die(`Passport address does not match ${address}; owner confirmation is required.`, 1);
  const id = current?.id ?? passport.node_id ?? passport.id ?? randomUUID();
  if (typeof id !== 'string' || !ID.test(id)) die(`Unknown or invalid node.json identity at ${address}; refusing to overwrite it.`, 1);
  const portableState = state === 'retired' ? 'retired' : 'active';
  const fields = portableFieldsFor(passport, current, usePassportFields);
  return fields.version === LEGACY_SCHEMA_VERSION
    ? { schema_version: LEGACY_SCHEMA_VERSION, id, role: passport.role, state: portableState }
    : { schema_version: SCHEMA_VERSION, id, role: passport.role, state: portableState, competencies: fields.competencies, boundaries: fields.boundaries };
}

export function writeProfileFileAt(address, passport, { root, lifecycle = false, createOnly = false, updateContent = false } = {}) {
  assertValidAddress(address);
  if (!root) die('Node profile creation requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'conflict') conflictRefusal(address);
  if (seen.state === 'unsafe') die(`Refused linked or non-file ${profileKindLabel(seen.kind)}: ${seen.path}`, 1);
  if (seen.state === 'present') {
    const { path, kind } = seen;
    const label = profileKindLabel(kind);
    if (createOnly) die(`${label} already exists at ${address}; refusing to assign it to a new node.`, 1);
    const originalStat = lstatSync(path);
    const originalBytes = readFileSync(path);
    const existing = parseProfileText(readFileSync(path, 'utf8'), kind, address);
    const readStat = lstatSync(path);
    if (originalStat.dev !== readStat.dev || originalStat.ino !== readStat.ino
      || !originalBytes.equals(readFileSync(path))) die(`${label} changed while being read at ${address}; refusing to write.`, 1);
    const next = profileFor(address, passport, existing, { usePassportFields: updateContent });
    if (!next || next.id.toLowerCase() !== existing.id.toLowerCase() || next.role !== existing.role || (!lifecycle && next.state !== existing.state)
      || (!lifecycle && !updateContent && JSON.stringify(next) !== JSON.stringify(existing))) {
      die(`${label} conflicts with passport for ${address}; refusing to overwrite it.`, 1);
    }
    const profileChanged = JSON.stringify(next) !== JSON.stringify(existing);
    if (lifecycle && next.state === existing.state && !updateContent) return existing;
    if (profileChanged && ((lifecycle && next.state !== existing.state) || updateContent)) {
      const expectedText = serializeProfileText(next, kind);
      const temp = `${path}.tmp-${randomUUID()}`;
      const backup = `${path}.bak-${randomUUID()}`;
      let backedUp = false;
      try {
        assertNoLinkedPath(root, address);
        writeFileSync(temp, expectedText, { flag: 'wx' });
        assertNoLinkedPath(root, address);
        linkSync(path, backup);
        backedUp = true;
        const backupStat = lstatSync(backup);
        const currentStat = lstatSync(path);
        if (backupStat.dev !== originalStat.dev || backupStat.ino !== originalStat.ino
          || currentStat.dev !== originalStat.dev || currentStat.ino !== originalStat.ino
          || !readFileSync(backup).equals(originalBytes) || !readFileSync(path).equals(originalBytes)) { /* node:coverage ignore next 2 */ // file swapped between two reads: a race
          throw new Error(`${label} changed before lifecycle replacement at ${address}; refusing to unlink it.`);
        }
        unlinkSync(path);
        // Hard-link publication is atomic and fails with EEXIST; unlike rename,
        // it cannot replace a path created by another process in the gap.
        linkSync(temp, path);
        unlinkSync(backup);
      } catch (error) { /* node:coverage ignore next 34 */ // rollback after a failed replacement: needs an OS write failure
        try {
          assertNoLinkedPath(root, address);
          const currentPathStat = pathStat(path);
          if (currentPathStat) {
            const tempStat = pathStat(temp);
            if (currentPathStat.dev === tempStat?.dev && currentPathStat.ino === tempStat?.ino
              && readFileSync(path).toString('utf8') === expectedText) unlinkSync(path);
            else throw new Error(`Refused to roll back changed profile path: ${path}`);
          }
        } catch (rollbackError) { error.rollbackError = rollbackError; }
        if (backedUp) {
          try {
            assertNoLinkedPath(root, address);
            const currentPathStat = pathStat(path);
            if (currentPathStat) {
              const backupStat = pathStat(backup);
              if (currentPathStat.dev === originalStat.dev && currentPathStat.ino === originalStat.ino
                && backupStat?.dev === originalStat.dev && backupStat.ino === originalStat.ino
                && readFileSync(path).equals(originalBytes) && readFileSync(backup).equals(originalBytes)) unlinkSync(backup);
              else throw new Error(`Refused to restore profile backup over occupied path: ${path}`);
            } else {
              if (!safeRegularFile(backup) || !readFileSync(backup).equals(originalBytes)) throw new Error(`Profile backup changed or disappeared: ${backup}`);
              linkSync(backup, path);
              unlinkSync(backup);
            }
          } catch (rollbackError) { error.rollbackError = rollbackError; }
        }
        try {
          assertNoLinkedPath(root, address);
          if (pathStat(temp)) unlinkSync(temp);
        } catch (rollbackError) { error.rollbackError = rollbackError; }
        throw error;
      }
      return next;
    }
    return existing;
  }
  const kind = profileKindForCreate(root);
  const paths = profilePaths(address, root);
  const path = kind === 'ktav' ? paths.ktav : paths.legacy;
  const other = kind === 'ktav' ? paths.legacy : paths.ktav;
  const label = profileKindLabel(kind);
  const profile = profileFor(address, passport);
  if (!profile) die(`Passport for ${address} lacks known role/state; owner confirmation is required.`, 1);
  const cellStat = pathStat(paths.cell);
  if (cellStat && !cellStat.isDirectory()) die(`Refused non-directory cell path: ${paths.cell}`, 1);
  mkdirSync(paths.cell, { recursive: true });
  assertNoLinkedPath(root, address);
  /* node:coverage ignore next 4 */ // creation race: inspectProfile already proved both kinds absent; no single-threaded test can create one in the gap
  if (safeRegularFile(path) || pathStat(path) || pathStat(other)) {
    die(pathStat(other)
      ? `Both node.json and agent.ktav exist at ${address}; refusing to choose a winner.`
      : `${label} appeared while creating profile at ${address}; refusing to continue.`, 1);
  }
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, serializeProfileText(profile, kind), { flag: 'wx' });
    assertNoLinkedPath(root, address);
    if (pathStat(path) || pathStat(other)) die(`${label} appeared while creating profile at ${address}; refusing to continue.`, 1);
    linkSync(temp, path);
    try { unlinkSync(temp); } catch {}
  } catch (error) { /* node:coverage ignore next 6 */ // cleanup after a failed publish: needs an OS write failure
    try {
      assertNoLinkedPath(root, address);
      if (pathStat(temp)) unlinkSync(temp);
    } catch {}
    throw error;
  }
  return profile;
}

export function captureProfileAt(address, { root } = {}) {
  if (!root) die('Node profile capture requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'conflict') conflictRefusal(address);
  if (seen.state === 'missing') return { exists: false };
  const { path, kind } = seen;
  safeRegularFile(path);
  const stat = lstatSync(path);
  const bytes = readFileSync(path);
  const after = lstatSync(path);
  if (stat.dev !== after.dev || stat.ino !== after.ino || !bytes.equals(readFileSync(path))) { /* node:coverage ignore next 2 */ // file swapped between two reads: a race
    die(`${profileKindLabel(kind)} changed while being captured at ${address}; refusing lifecycle change.`, 1);
  }
  return { exists: true, bytes, dev: stat.dev, ino: stat.ino, profile: parseProfileText(bytes.toString('utf8'), kind, address), kind, path };
}

export function rollbackProfileAt(address, expected, prior, publishedState, { root, publishLink = linkSync } = {}) {
  if (!root) die('Node profile rollback requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'conflict') conflictRefusal(address);
  let path = null;
  let kind = 'legacy';
  if (prior?.exists && prior.path) { path = prior.path; kind = prior.kind ?? kind; }
  else if (publishedState?.path) { path = publishedState.path; kind = publishedState.kind ?? kind; }
  else if (seen.state === 'present') { path = seen.path; kind = seen.kind; }
  if (!path || seen.state === 'missing') return false;
  if (!safeRegularFile(path)) return false;
  const published = lstatSync(path);
  const expectedBytes = Buffer.from(serializeProfileText(expected, kind));
  if (prior.exists && (!prior.path || prior.path === path) && published.dev === prior.dev && published.ino === prior.ino
    && readFileSync(path).equals(prior.bytes)) return true;
  if (published.dev !== publishedState.dev || published.ino !== publishedState.ino
    || !readFileSync(path).equals(expectedBytes) || !readFileSync(path).equals(publishedState.bytes)) return false;
  if (!prior.exists) {
    unlinkSync(path);
    return true;
  }
  const temp = `${path}.restore-${randomUUID()}`;
  const backup = `${path}.prior-${randomUUID()}`;
  writeFileSync(temp, prior.bytes, { flag: 'wx' });
  let backedUp = false;
  let restored = false;
  try {
    assertNoLinkedPath(root, address);
    const current = lstatSync(path);
    if (current.dev !== published.dev || current.ino !== published.ino || !readFileSync(path).equals(expectedBytes)
      || !readFileSync(path).equals(publishedState.bytes)) return false;
    // Keep the exact prior bytes reachable until the old path has been restored.
    linkSync(temp, backup);
    backedUp = true;
    const backupStat = lstatSync(backup);
    const tempStat = lstatSync(temp);
    if (backupStat.dev !== tempStat.dev || backupStat.ino !== tempStat.ino
      || !readFileSync(backup).equals(prior.bytes) || !readFileSync(temp).equals(prior.bytes)) return false;
    unlinkSync(path);
    publishLink(temp, path);
    const restoredStat = lstatSync(path);
    if (restoredStat.dev !== tempStat.dev || restoredStat.ino !== tempStat.ino
      || !readFileSync(path).equals(prior.bytes)) throw new Error(`Refused to accept changed restored profile path: ${path}`);
    restored = true;
    unlinkSync(backup);
    return true;
  } finally {
    if (restored && backedUp) { try { unlinkSync(backup); } catch {} }
    // If restoring failed, retain the prior-data backup for manual recovery.
    try { unlinkSync(temp); } catch {}
  }
}

export function removeProfileAt(address, expected, { root } = {}) {
  if (!root) die('Node profile removal requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'conflict') conflictRefusal(address);
  if (seen.state === 'missing') return false;
  const { path, kind } = seen;
  if (!safeRegularFile(path)) return false;
  const before = lstatSync(path);
  const bytes = readFileSync(path);
  if (bytes.toString('utf8') !== serializeProfileText(expected, kind)) return false;
  const current = lstatSync(path);
  if (before.dev !== current.dev || before.ino !== current.ino || !bytes.equals(readFileSync(path))) return false;
  // Fail closed on observed replacement; portable filesystems still provide
  // no compare-and-unlink primitive, so a replacement can race this unlink.
  unlinkSync(path);
  return true;
}
