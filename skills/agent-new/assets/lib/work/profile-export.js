// Portable versioned node profile; no passport-only/private fields are exported.
import { lstatSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync, readdirSync } from 'node:fs';
import { join, resolve, dirname, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import { args, die, assertValidAddress, existingAddressCollision, TREE_KTAV_FORMAT } from '../foundation/state.js';
import { readKtavTreeAt } from '../../settings/store.js';
import {
  NODE_PROFILE_SCHEMA_VERSION, LEGACY_NODE_PROFILE_SCHEMA_VERSION, PROFILE_ID_PATTERN,
  portableFieldsFor, readPortableProfile,
} from './profiles/profile-schema.js';

const SCHEMA_VERSION = NODE_PROFILE_SCHEMA_VERSION;
const LEGACY_SCHEMA_VERSION = LEGACY_NODE_PROFILE_SCHEMA_VERSION;
const ID = PROFILE_ID_PATTERN;

function pathStat(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function safeRegularFile(path) {
  const stat = pathStat(path);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) die(`Refused linked or non-file profile path: ${path}`, 1);
  return true;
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

function readProfile(path, address) {
  if (!safeRegularFile(path)) return null;
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return die(`Unparseable node.json at ${address}; no files changed.`, 1); }
  return readPortableProfile(data, address);
}

function storedIdAt(address, passport, current) {
  // The passport is authoritative for identity; current (node.json) is only used
  // for conflict detection, never as the stored ID (legacy passports may omit it).
  const id = passport.node_id ?? passport.id ?? null;
  if (id === null) return null;
  if (typeof id !== 'string' || !ID.test(id)) die(`Passport for ${address} has an invalid portable identity; no files changed.`, 1);
  if (passport.node_id !== undefined && passport.id !== undefined && passport.node_id.toLowerCase() !== passport.id.toLowerCase()) {
    die(`Passport for ${address} has conflicting portable identities; no files changed.`, 1);
  }
  return id;
}


function assertNoLinkedRoot(root) {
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

function assertNoLinkedPath(root, address) {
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

export function writeNodeProfile(address, passport, { root, lifecycle = false, createOnly = false, updateContent = false } = {}) {
  assertValidAddress(address);
  if (!root) die('Node profile creation requires an explicit agents root.', 1);
  const cell = join(root, ...address.split('/'));
  assertNoLinkedPath(root, address);
  const path = join(cell, 'node.json');
  if (safeRegularFile(path)) {
    if (createOnly) die(`node.json already exists at ${address}; refusing to assign it to a new node.`, 1);
    const originalStat = lstatSync(path);
    const originalBytes = readFileSync(path);
    const existing = readProfile(path, address);
    const readStat = lstatSync(path);
    if (originalStat.dev !== readStat.dev || originalStat.ino !== readStat.ino
      || !originalBytes.equals(readFileSync(path))) die(`node.json changed while being read at ${address}; refusing to write.`, 1);
    const next = profileFor(address, passport, existing, { usePassportFields: updateContent });
    if (!next || next.id.toLowerCase() !== existing.id.toLowerCase() || next.role !== existing.role || (!lifecycle && next.state !== existing.state)
      || (!lifecycle && !updateContent && JSON.stringify(next) !== JSON.stringify(existing))) {
      die(`node.json conflicts with passport for ${address}; refusing to overwrite it.`, 1);
    }
    const profileChanged = JSON.stringify(next) !== JSON.stringify(existing);
    if (lifecycle && next.state === existing.state && !updateContent) return existing;
    if (profileChanged && ((lifecycle && next.state !== existing.state) || updateContent)) {
      const temp = `${path}.tmp-${randomUUID()}`;
      const backup = `${path}.bak-${randomUUID()}`;
      let backedUp = false;
      try {
        assertNoLinkedPath(root, address);
        writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
        assertNoLinkedPath(root, address);
        linkSync(path, backup);
        backedUp = true;
        const backupStat = lstatSync(backup);
        const currentStat = lstatSync(path);
        if (backupStat.dev !== originalStat.dev || backupStat.ino !== originalStat.ino
          || currentStat.dev !== originalStat.dev || currentStat.ino !== originalStat.ino
          || !readFileSync(backup).equals(originalBytes) || !readFileSync(path).equals(originalBytes)) { /* node:coverage ignore next 2 */ // file swapped between two reads: a race
          throw new Error(`node.json changed before lifecycle replacement at ${address}; refusing to unlink it.`);
        }
        unlinkSync(path);
        // Hard-link publication is atomic and fails with EEXIST; unlike rename,
        // it cannot replace a path created by another process in the gap.
        linkSync(temp, path);
        unlinkSync(backup);
      } catch (error) { /* node:coverage ignore next 34 */ // rollback after a failed replacement: needs an OS write failure
        const expected = `${JSON.stringify(next, null, 2)}\n`;
        try {
          assertNoLinkedPath(root, address);
          const currentPathStat = pathStat(path);
          if (currentPathStat) {
            const tempStat = pathStat(temp);
            if (currentPathStat.dev === tempStat?.dev && currentPathStat.ino === tempStat?.ino
              && readFileSync(path).toString('utf8') === expected) unlinkSync(path);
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
  const profile = profileFor(address, passport);
  if (!profile) die(`Passport for ${address} lacks known role/state; owner confirmation is required.`, 1);
  const cellStat = pathStat(cell);
  if (cellStat && !cellStat.isDirectory()) die(`Refused non-directory cell path: ${cell}`, 1);
  mkdirSync(cell, { recursive: true });
  assertNoLinkedPath(root, address);
  if (safeRegularFile(path) || pathStat(path)) die(`node.json appeared while creating profile at ${address}; refusing to continue.`, 1);
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(profile, null, 2)}\n`, { flag: 'wx' });
    assertNoLinkedPath(root, address);
    if (pathStat(path)) die(`node.json appeared while creating profile at ${address}; refusing to continue.`, 1);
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

export function captureNodeProfile(address, { root } = {}) {
  if (!root) die('Node profile capture requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const path = join(root, ...address.split('/'), 'node.json');
  if (!safeRegularFile(path)) return { exists: false };
  const stat = lstatSync(path);
  const bytes = readFileSync(path);
  const after = lstatSync(path);
  if (stat.dev !== after.dev || stat.ino !== after.ino || !bytes.equals(readFileSync(path))) { /* node:coverage ignore next 2 */ // file swapped between two reads: a race
    die(`node.json changed while being captured at ${address}; refusing lifecycle change.`, 1);
  }
  return { exists: true, bytes, dev: stat.dev, ino: stat.ino, profile: readProfile(path, address) };
}

export function rollbackNodeProfile(address, expected, prior, publishedState, { root, publishLink = linkSync } = {}) {
  if (!root) die('Node profile rollback requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const path = join(root, ...address.split('/'), 'node.json');
  if (!safeRegularFile(path)) return false;
  const published = lstatSync(path);
  const expectedBytes = Buffer.from(`${JSON.stringify(expected, null, 2)}\n`);
  if (prior.exists && published.dev === prior.dev && published.ino === prior.ino && readFileSync(path).equals(prior.bytes)) return true;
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

export function removeNodeProfile(address, expected, { root } = {}) {
  if (!root) die('Node profile removal requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  const path = join(root, ...address.split('/'), 'node.json');
  if (!safeRegularFile(path)) return false;
  const before = lstatSync(path);
  const bytes = readFileSync(path);
  if (bytes.toString('utf8') !== `${JSON.stringify(expected, null, 2)}\n`) return false;
  const current = lstatSync(path);
  if (before.dev !== current.dev || before.ino !== current.ino || !bytes.equals(readFileSync(path))) return false;
  // Fail closed on observed replacement; portable filesystems still provide
  // no compare-and-unlink primitive, so a replacement can race this unlink.
  unlinkSync(path);
  return true;
}

function targetRoot(parsedArgs) {
  const requested = parsedArgs['agents-root'];
  if (!requested) die('profile export requires an explicit --agents-root; no default tree is selected.', 1);
  return resolve(String(requested));
}

function walkPassportPaths(metaRoot) {
  const found = [];
  const visit = (directory, prefix = '') => {
    const stat = pathStat(directory);
    if (stat?.isSymbolicLink()) die(`Refused linked metadata path: ${directory}`, 1);
    if (!stat) return;
    if (!stat.isDirectory()) die(`Refused non-directory metadata path: ${directory}`, 1);
    if (prefix && safeRegularFile(join(directory, 'passport.json'))) found.push(prefix);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name);
      const childStat = pathStat(child);
      if (entry.isSymbolicLink() || childStat?.isSymbolicLink()) die(`Refused linked metadata path: ${child}`, 1);
      if (childStat?.isDirectory()) visit(child, prefix ? `${prefix}/${entry.name}` : entry.name);
    }
  };
  visit(metaRoot);
  return found.sort();
}

function readPassport(path, address) {
  if (!safeRegularFile(path)) die(`Missing passport for ${address}; role/state cannot be inferred.`, 1);
  try {
    const passport = JSON.parse(readFileSync(path, 'utf8'));
    if (!passport || typeof passport !== 'object' || Array.isArray(passport)) die(`Unreadable passport for ${address}; no files changed.`, 1);
    return passport;
  }
  catch { return die(`Unreadable passport for ${address}; no files changed.`, 1); }
}

function inspect(root) {
  assertNoLinkedRoot(root);
  const metaRoot = join(root, '_meta');
  const metaStat = pathStat(metaRoot);
  if (metaStat?.isSymbolicLink()) die(`Refused linked tree path: ${metaRoot}`, 1);
  if (metaStat && !metaStat.isDirectory()) die(`Refused non-directory tree path: ${metaRoot}`, 1);
  const configPath = join(metaRoot, 'config.json');
  // Ktav trees are validated by the settings store (fence, local.ktav,
  // symlinks); legacy trees are read directly and restricted to formats 5/6.
  const ktavTree = readKtavTreeAt(root, { formatOnly: true });
  let config = null;
  let sourceFormat = null;
  if (ktavTree) {
    if (ktavTree.format !== TREE_KTAV_FORMAT) die(`Profile export supports source formats 5, 6 and ${TREE_KTAV_FORMAT} only; found ${ktavTree.format}.`, 1);
    readKtavTreeAt(root); // Full validation of the settings pair before reading passports.
    sourceFormat = ktavTree.format;
  } else if (safeRegularFile(configPath)) {
    try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
    catch { return die(`Unparseable tree config at ${configPath}; no files changed.`, 1); }
    if (![5, 6].includes(config?.format_version)) die(`Profile export supports source formats 5, 6 and ${TREE_KTAV_FORMAT} only; found ${JSON.stringify(config?.format_version)}.`, 1);
    sourceFormat = config.format_version;
  }
  const rows = [];
  for (const address of walkPassportPaths(metaRoot)) {
    assertValidAddress(address);
    const collision = existingAddressCollision(address);
    if (collision) die(`Passport address "${address}" collides with reserved path "${collision.reserved}" at "${collision.parent ? `${collision.parent}/` : ''}${collision.segment}"; no files changed.`, 1);
    const passportPath = join(metaRoot, ...address.split('/'), 'passport.json');
    assertNoLinkedPath(metaRoot, address);
    const passport = readPassport(passportPath, address);
    if (passport.address !== undefined && passport.address !== address) die(`Passport address does not match ${address}; no files changed.`, 1);
    const cell = join(root, ...address.split('/'));
    assertNoLinkedPath(root, address);
    const cellStat = pathStat(cell);
    if (!cellStat) { rows.push({ address, status: 'owner-confirmation-required' }); continue; }
    if (!cellStat.isDirectory()) die(`Refused non-directory cell path: ${cell}`, 1);
    const path = join(cell, 'node.json');
    const current = readProfile(path, address);
    const storedId = storedIdAt(address, passport, current);
    // Fail closed: a stored portable ID without node.json must not cause export
    // to invent or recreate profile data.
    if (!current && storedId !== null) die(`Passport for ${address} stores portable identity ${storedId} but node.json is missing; refusing to recreate profile data.`, 1);
    if (current && storedId !== null && storedId.toLowerCase() !== current.id.toLowerCase()) die(`Passport and node.json identities conflict for ${address}; no files changed.`, 1);
    const profile = profileFor(address, passport, current, { usePassportFields: false });
    if (!profile) { rows.push({ address, status: 'owner-confirmation-required' }); continue; }
    if (passport.role !== profile.role || passport.state !== (profile.state === 'retired' ? 'retired' : 'live')
      || (passport.node_id && passport.node_id.toLowerCase() !== profile.id.toLowerCase())
      || JSON.stringify(passport.competencies ?? []) !== JSON.stringify(profile.competencies ?? [])
      || JSON.stringify(passport.boundaries ?? []) !== JSON.stringify(profile.boundaries ?? [])) {
      die(`Passport fields conflict with node.json for ${address}; no files changed.`, 1);
    }
    const competencies = profile.competencies ?? [];
    const boundaries = profile.boundaries ?? [];
    if (current && (current.id.toLowerCase() !== profile.id.toLowerCase() || current.role !== profile.role || current.state !== profile.state
      || JSON.stringify(current.competencies ?? []) !== JSON.stringify(competencies)
      || JSON.stringify(current.boundaries ?? []) !== JSON.stringify(boundaries))) die(`node.json conflicts with passport for ${address}; no files changed.`, 1);
    rows.push({ address, status: current ? 'unchanged' : 'would-create', profile });
  }
  const ids = new Map();
  for (const row of rows) {
    if (!row.profile) continue;
    const idKey = row.profile.id.toLowerCase();
    const previous = ids.get(idKey);
    if (previous) die(`Duplicate node.json identity shared by ${previous} and ${row.address}; no files changed.`, 1);
    ids.set(idKey, row.address);
  }
  const known = new Set(rows.map((row) => row.address));
  const visitCells = (directory, address = '') => {
    const directoryStat = pathStat(directory);
    if (directoryStat?.isSymbolicLink()) die(`Refused linked cell path: ${directory}`, 1);
    if (!directoryStat) return;
    if (!directoryStat.isDirectory()) die(`Refused non-directory cell path: ${directory}`, 1);
    if (address && safeRegularFile(join(directory, 'node.json'))) {
      const found = readProfile(join(directory, 'node.json'), address);
      if (found) {
        const prior = ids.get(found.id.toLowerCase());
        if (prior && prior !== address) die(`Duplicate node.json identity shared by ${prior} and ${address}; no files changed.`, 1);
        ids.set(found.id.toLowerCase(), address);
      }
    }
    if (address && safeRegularFile(join(directory, 'charter.md')) && !known.has(address)) {
      assertValidAddress(address);
      rows.push({ address, status: 'owner-confirmation-required' });
    } else if (address && !known.has(address) && !pathStat(join(directory, 'charter.md'))
      && !pathStat(join(directory, 'node.json')) && pathStat(join(metaRoot, ...address.split('/'), 'passport.json'))) { /* node:coverage ignore next 3 */ // unreachable: every regular passport.json is already a row
      assertValidAddress(address);
      rows.push({ address, status: 'owner-confirmation-required' });
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const childStat = pathStat(join(directory, entry.name));
      if (entry.isSymbolicLink() || childStat?.isSymbolicLink()) die(`Refused linked cell path: ${join(directory, entry.name)}`, 1);
      if (address && ['notes', 'tasks', 'prompts', 'prompt-journal'].includes(entry.name)) continue;
      if (!childStat?.isDirectory() || (!address && entry.name === '_meta')) continue;
      visitCells(join(directory, entry.name), address ? `${address}/${entry.name}` : entry.name);
    }
  };
  visitCells(root);
  return { config, sourceFormat, rows: rows.sort((left, right) => left.address.localeCompare(right.address)) };
}

export function cmdProfile({ parsedArgs = args, output = (value) => console.log(value), publishLink = linkSync } = {}) {
  if (parsedArgs._[0] !== 'export') die('Usage: profile export [--dry-run | --apply --confirm-root <absolute-path>] --agents-root <tree>', 1);
  const root = targetRoot(parsedArgs);
  const { sourceFormat, rows } = inspect(root);
  const apply = parsedArgs.apply === true;
  if (apply) {
    if (parsedArgs['agents-root'] !== root) die('--apply requires an absolute --agents-root path.', 1);
    if (String(parsedArgs['confirm-root'] ?? '') !== root) die('--apply requires --confirm-root to exactly match the absolute --agents-root path.', 1);
    if (parsedArgs['dry-run'] === true) die('--dry-run and --apply are mutually exclusive.', 1);
    if (rows.some((row) => row.status === 'owner-confirmation-required')) die('Export stopped: passports missing known role/state; owner-supplied values and confirmation are required.', 1);
    const created = [];
    try {
      for (const row of rows) if (row.status === 'would-create') {
        const cell = join(root, ...row.address.split('/'));
        assertNoLinkedPath(root, row.address);
        const path = join(cell, 'node.json');
        const destinationStat = pathStat(path);
        if (destinationStat) die(`node.json appeared during export at ${row.address}; refusing to continue.`, 1);
        const cellStat = pathStat(cell);
        if (cellStat && !cellStat.isDirectory()) die(`Refused non-directory cell path: ${cell}`, 1);
        mkdirSync(cell, { recursive: true });
        assertNoLinkedPath(root, row.address);
        if (pathStat(path)) die(`node.json appeared during export at ${row.address}; refusing to continue.`, 1);
        const temp = `${path}.tmp-${randomUUID()}`;
        try {
          writeFileSync(temp, `${JSON.stringify(row.profile, null, 2)}\n`, { flag: 'wx' });
          assertNoLinkedPath(root, row.address);
          if (pathStat(path)) die(`node.json appeared during export at ${row.address}; refusing to continue.`, 1);
          publishLink(temp, path);
          const publishedStat = lstatSync(path);
          if (!publishedStat.isFile() || publishedStat.isSymbolicLink()) {
            throw new Error(`Published profile path changed during export at ${row.address}; refusing to continue.`);
          }
          created.push({ path, dev: publishedStat.dev, ino: publishedStat.ino });
          try { unlinkSync(temp); } catch {}
        } catch (error) {
          try { assertNoLinkedPath(root, row.address); if (pathStat(temp)) unlinkSync(temp); } catch (cleanupError) { error.cleanupError = cleanupError; }
          throw error;
        }
      }
    } catch (error) {
      for (const createdFile of created.reverse()) {
        const { path, dev, ino } = createdFile;
        try {
          const row = rows.find((candidate) => join(root, ...candidate.address.split('/'), 'node.json') === path);
          if (!row) throw new Error(`Refused to roll back unknown profile path: ${path}`);
          assertNoLinkedPath(root, row.address);
          const expected = `${JSON.stringify(row.profile, null, 2)}\n`;
          if (!safeRegularFile(path)) throw new Error(`Refused to roll back changed profile path: ${path}`);
          const current = lstatSync(path);
          if (current.dev !== dev || current.ino !== ino || readFileSync(path, 'utf8') !== expected) {
            throw new Error(`Refused to roll back changed profile path: ${path}`);
          }
          // No portable compare-and-unlink primitive; a concurrent replacement can race.
          unlinkSync(path);
        } catch (rollbackError) { error.rollbackError ??= rollbackError; }
      }
      throw error;
    }
  }
  const outputMetaRoot = join(root, '_meta');
  const outputMetaStat = pathStat(outputMetaRoot);
  if (outputMetaStat?.isSymbolicLink() || (outputMetaStat && !outputMetaStat.isDirectory())) die(`Refused linked or non-directory metadata path: ${outputMetaRoot}`, 1);
  const outputConfigPath = join(outputMetaRoot, 'config.json');
  if (pathStat(outputConfigPath) && !safeRegularFile(outputConfigPath)) die(`Refused linked config path: ${outputConfigPath}`, 1);
  output(JSON.stringify({ root, source_format: sourceFormat, dry_run: !apply, nodes: rows }, null, 2));
  // Schema-2 consumers get a portable projection only: per-node address and
  // status; the absolute root and raw profiles never enter the structured result.
  return {
    source_format: sourceFormat,
    dry_run: !apply,
    nodes: rows.map(({ address, status }) => ({ address, status })),
  };
}

export function assertPortableNodeProfilePath(root, address) { assertNoLinkedPath(root, address); }
export function readPortableNodeProfileFile(path, address) { return readProfile(path, address); }

export function readNodeProfile(address, { root } = {}) {
  if (!root) die('Node profile read requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  return readProfile(join(root, ...address.split('/'), 'node.json'), address);
}

export { SCHEMA_VERSION as NODE_PROFILE_SCHEMA_VERSION, LEGACY_SCHEMA_VERSION as LEGACY_NODE_PROFILE_SCHEMA_VERSION };
