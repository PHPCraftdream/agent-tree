// Portable versioned node profile; no passport-only/private fields are exported.
// File I/O for both profile kinds (node.json / agent.ktav) lives in
// ./profiles/profile-store.js; this module keeps the export command itself.
import { lstatSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { args, die, assertValidAddress, existingAddressCollision, TREE_KTAV_FORMAT } from '../foundation/state.js';
import { readKtavTreeAt } from '../../settings/store.js';
import { PROFILE_ID_PATTERN } from './profiles/profile-schema.js';
import { serializeProfileObject } from './profiles/profile-ktav.js';
import {
  profileFor, writeProfileFileAt, captureProfileAt, rollbackProfileAt, removeProfileAt,
  parseProfileText, readProfileFileAt, inspectProfile, profileKindLabel, profilePaths,
  pathStat, safeRegularFile, assertNoLinkedPath, assertNoLinkedRoot,
  PROFILE_FILE_NAMES,
} from './profiles/profile-store.js';

export { profileFor };
export const writeNodeProfile = writeProfileFileAt;
export const captureNodeProfile = captureProfileAt;
export const rollbackNodeProfile = rollbackProfileAt;
export const removeNodeProfile = removeProfileAt;
export {
  NODE_PROFILE_SCHEMA_VERSION, LEGACY_NODE_PROFILE_SCHEMA_VERSION,
} from './profiles/profile-schema.js';

const bothExistRefusal = (address) => die(`Both node.json and agent.ktav exist at ${address}; refusing to choose a winner; no files changed.`, 1);

function storedIdAt(address, passport, current) {
  // The passport is authoritative for identity; current (the profile file) is only used
  // for conflict detection, never as the stored ID (legacy passports may omit it).
  const id = passport.node_id ?? passport.id ?? null;
  if (id === null) return null;
  if (typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id)) die(`Passport for ${address} has an invalid portable identity; no files changed.`, 1);
  if (passport.node_id !== undefined && passport.id !== undefined && passport.node_id.toLowerCase() !== passport.id.toLowerCase()) {
    die(`Passport for ${address} has conflicting portable identities; no files changed.`, 1);
  }
  return id;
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
    const seen = inspectProfile(address, { root, read: false });
    if (seen.state === 'conflict') bothExistRefusal(address);
    if (seen.state === 'unsafe') die(`Refused linked or non-file ${profileKindLabel(seen.kind)}: ${seen.path}; no files changed.`, 1);
    let current = null;
    let label = 'node.json';
    if (seen.state === 'present') {
      if (seen.kind === 'ktav' && sourceFormat !== TREE_KTAV_FORMAT) die(`agent.ktav is not supported on a legacy format ${sourceFormat} tree at ${address}; no files changed.`, 1);
      current = readProfileFileAt(address, { root }).profile;
      label = profileKindLabel(seen.kind);
    }
    const storedId = storedIdAt(address, passport, current);
    // Fail closed: a stored portable ID without a profile file must not cause export
    // to invent or recreate profile data.
    if (!current && storedId !== null) die(`Passport for ${address} stores portable identity ${storedId} but node.json is missing; refusing to recreate profile data.`, 1);
    if (current && storedId !== null && storedId.toLowerCase() !== current.id.toLowerCase()) die(`Passport and ${label} identities conflict for ${address}; no files changed.`, 1);
    const profile = profileFor(address, passport, current, { usePassportFields: false });
    if (!profile) { rows.push({ address, status: 'owner-confirmation-required' }); continue; }
    if (passport.role !== profile.role || passport.state !== (profile.state === 'retired' ? 'retired' : 'live')
      || (passport.node_id && passport.node_id.toLowerCase() !== profile.id.toLowerCase())
      || JSON.stringify(passport.competencies ?? []) !== JSON.stringify(profile.competencies ?? [])
      || JSON.stringify(passport.boundaries ?? []) !== JSON.stringify(profile.boundaries ?? [])) {
      die(`Passport fields conflict with ${label} for ${address}; no files changed.`, 1);
    }
    const competencies = profile.competencies ?? [];
    const boundaries = profile.boundaries ?? [];
    if (current && (current.id.toLowerCase() !== profile.id.toLowerCase() || current.role !== profile.role || current.state !== profile.state
      || JSON.stringify(current.competencies ?? []) !== JSON.stringify(competencies)
      || JSON.stringify(current.boundaries ?? []) !== JSON.stringify(boundaries))) die(`${label} conflicts with passport for ${address}; no files changed.`, 1);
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
  // One profile file per cell, of either kind; both at once is a refusal.
  const profileInCell = (directory, address) => {
    const legacyStat = pathStat(join(directory, PROFILE_FILE_NAMES.legacy));
    const ktavStat = pathStat(join(directory, PROFILE_FILE_NAMES.ktav));
    if (legacyStat && ktavStat) bothExistRefusal(address);
    if (!legacyStat && !ktavStat) return null;
    const kind = legacyStat ? 'legacy' : 'ktav';
    const path = join(directory, PROFILE_FILE_NAMES[kind]);
    if (legacyStat?.isSymbolicLink() || ktavStat?.isSymbolicLink()
      || !(legacyStat ?? ktavStat).isFile()) die(`Refused linked or non-file ${profileKindLabel(kind)}: ${path}`, 1);
    return { profile: parseProfileText(readFileSync(path, 'utf8'), kind, address), kind };
  };
  const visitCells = (directory, address = '') => {
    const directoryStat = pathStat(directory);
    if (directoryStat?.isSymbolicLink()) die(`Refused linked cell path: ${directory}`, 1);
    if (!directoryStat) return;
    if (!directoryStat.isDirectory()) die(`Refused non-directory cell path: ${directory}`, 1);
    if (address) {
      const found = profileInCell(directory, address);
      if (found) {
        const idKey = found.profile.id.toLowerCase();
        const prior = ids.get(idKey);
        if (prior && prior !== address) die(`Duplicate ${profileKindLabel(found.kind)} identity shared by ${prior} and ${address}; no files changed.`, 1);
        ids.set(idKey, address);
      }
    }
    if (address && safeRegularFile(join(directory, 'charter.md')) && !known.has(address)) {
      assertValidAddress(address);
      rows.push({ address, status: 'owner-confirmation-required' });
    } else if (address && !known.has(address) && !pathStat(join(directory, 'charter.md'))
      && !pathStat(join(directory, PROFILE_FILE_NAMES.legacy)) && !pathStat(join(directory, PROFILE_FILE_NAMES.ktav))
      && pathStat(join(metaRoot, ...address.split('/'), 'passport.json'))) { /* node:coverage ignore next 3 */ // unreachable: every regular passport.json is already a row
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
    const ktavCreate = sourceFormat === TREE_KTAV_FORMAT; // format 7 -> agent.ktav; legacy 5/6 -> node.json
    const created = [];
    try {
      for (const row of rows) if (row.status === 'would-create') {
        const kind = ktavCreate ? 'ktav' : 'legacy';
        const label = profileKindLabel(kind);
        const { cell, legacy, ktav } = profilePaths(row.address, root);
        const path = kind === 'ktav' ? ktav : legacy;
        assertNoLinkedPath(root, row.address);
        if (pathStat(legacy) || pathStat(ktav)) die(`${label} appeared during export at ${row.address}; refusing to continue.`, 1);
        const cellStat = pathStat(cell);
        if (cellStat && !cellStat.isDirectory()) die(`Refused non-directory cell path: ${cell}`, 1);
        mkdirSync(cell, { recursive: true });
        assertNoLinkedPath(root, row.address);
        if (pathStat(legacy) || pathStat(ktav)) die(`${label} appeared during export at ${row.address}; refusing to continue.`, 1);
        const temp = `${path}.tmp-${randomUUID()}`;
        const text = kind === 'ktav'
          ? serializeProfileObject(row.profile, `agent.ktav at ${row.address}`)
          : `${JSON.stringify(row.profile, null, 2)}\n`;
        try {
          writeFileSync(temp, text, { flag: 'wx' });
          assertNoLinkedPath(root, row.address);
          if (pathStat(legacy) || pathStat(ktav)) die(`${label} appeared during export at ${row.address}; refusing to continue.`, 1);
          publishLink(temp, path);
          const publishedStat = lstatSync(path);
          if (!publishedStat.isFile() || publishedStat.isSymbolicLink()) {
            throw new Error(`Published profile path changed during export at ${row.address}; refusing to continue.`);
          }
          created.push({ path, address: row.address, text, dev: publishedStat.dev, ino: publishedStat.ino });
          try { unlinkSync(temp); } catch {}
        } catch (error) {
          try { assertNoLinkedPath(root, row.address); if (pathStat(temp)) unlinkSync(temp); } catch (cleanupError) { error.cleanupError = cleanupError; }
          throw error;
        }
      }
    } catch (error) {
      for (const createdFile of created.reverse()) {
        const { path, address, text, dev, ino } = createdFile;
        try {
          assertNoLinkedPath(root, address);
          const expected = text;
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

export function readPortableNodeProfileFile(path, address) {
  if (!safeRegularFile(path)) return null;
  const text = readFileSync(path, 'utf8');
  const kind = path.split(/[\\/]/).pop() === PROFILE_FILE_NAMES.ktav ? 'ktav' : 'legacy';
  return parseProfileText(text, kind, address);
}

export function readNodeProfile(address, { root } = {}) {
  if (!root) die('Node profile read requires an explicit agents root.', 1);
  assertNoLinkedPath(root, address);
  return readProfileFileAt(address, { root })?.profile ?? null;
}
