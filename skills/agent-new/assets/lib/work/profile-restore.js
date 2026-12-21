// Safe, local-only import of portable identities. Portable retired state is
// permanent; active identities need a separate owner-selected local activation.
import { lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, linkSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import { die, assertValidAddress, assertValidBirthAddress, existingAddressCollision, TREE_KTAV_FORMAT } from '../foundation/state.js';
import { readPortableProfile, validatePortableFields } from './profiles/profile-schema.js';
import { parseProfileKtav } from './profiles/profile-ktav.js';
import { readKtavTreeAt } from '../../settings/store.js';
import { serializeConfigObject, serializeLocalObject } from '../../settings/schema.js';
import { fenceText } from '../../settings/fence.js';

const stat = (p) => { try { return lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
function noLinks(root, address = '') {
  const abs = resolve(root), volume = parse(abs).root;
  const rootStat = stat(abs);
  if (rootStat && !rootStat.isDirectory()) die(`Refused non-directory tree path: ${abs}`, 1);
  for (let p = abs; p !== volume; p = dirname(p)) if (stat(p)?.isSymbolicLink()) die(`Refused linked tree path: ${p}`, 1);
  if (stat(volume)?.isSymbolicLink()) die(`Refused linked tree path: ${volume}`, 1);
  let p = abs;
  for (const part of address ? address.split('/') : []) {
    p = join(p, part); const s = stat(p);
    if (s?.isSymbolicLink()) die(`Refused linked candidate path: ${p}`, 1);
    if (s && !s.isDirectory()) die(`Refused non-directory candidate path: ${p}`, 1);
  }
}
function profile(file, address) {
  const label = file.split(/[\\/]/).pop();
  const s = stat(file);
  if (!s) return null;
  if (s.isSymbolicLink() || !s.isFile()) die(`Refused linked or non-file ${label}: ${file}`, 1);
  const text = readFileSync(file, 'utf8');
  let d;
  if (label === 'agent.ktav') d = parseProfileKtav(text, `agent.ktav at ${address}`);
  else {
    try { d = JSON.parse(text); } catch { die(`Invalid node.json at ${address}; no files changed.`, 1); }
    d = readPortableProfile(d, address);
  }
  assertValidAddress(address);
  const collision = existingAddressCollision(address);
  if (collision) die(`Invalid/reserved profile path at ${address}; no files changed.`, 1);
  return d;
}
function inspectServiceProfiles(localRoot) {
  const rootStat = stat(localRoot);
  if (!rootStat) return;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) die(`Refused invalid local metadata path: ${localRoot}`, 1);
  const visit = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name), s = stat(path);
      if (ent.isSymbolicLink() || s?.isSymbolicLink()) die(`Refused linked metadata path: ${path}`, 1);
      if (ent.name === 'node.json' || ent.name === 'agent.ktav') die(`Invalid portable node profile in service storage: ${path}; no files changed.`, 1);
      if (s?.isDirectory()) visit(path);
    }
  };
  visit(localRoot);
}
function walk(root) {
  const rows = [];
  const visit = (dir, address = '') => {
    const ds = stat(dir); if (!ds) return;
    if (ds.isSymbolicLink() || !ds.isDirectory()) die(`Refused linked or non-directory tree path: ${dir}`, 1);
    if (address) {
      const legacyPath = join(dir, 'node.json'), ktavPath = join(dir, 'agent.ktav');
      const legacyStat = stat(legacyPath), ktavStat = stat(ktavPath);
      if (legacyStat && ktavStat) die(`Both node.json and agent.ktav exist at ${address}; refusing to choose a winner.`, 1);
      const p = profile(legacyStat ? legacyPath : ktavPath, address);
      if (p) rows.push({ address, profile: p });
    }
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, ent.name), cs = stat(child);
      if (ent.isSymbolicLink() || cs?.isSymbolicLink()) die(`Refused linked candidate path: ${child}`, 1);
      if (!address && ent.name !== '_meta' && !cs?.isDirectory() && (ent.name === 'node.json' || ent.name === 'agent.ktav')) die(`${ent.name} must be inside a cell directory: ${child}`, 1);
      if (address && ['notes', 'tasks', 'prompts', 'prompt-journal'].includes(ent.name)) continue;
      if (!cs?.isDirectory() || (!address && ent.name === '_meta')) continue;
      visit(child, address ? `${address}/${ent.name}` : ent.name);
    }
  };
  visit(root); return rows;
}
// Stable, validated shape of a restored passport. `state` mirrors the local
// lifecycle vocabulary (live|retired — see profileFor), never the portable
// 'active'; the portable marker stays in restored_portable_state. `children`
// lists the node's direct child short names from the validated profile set.
function restoredPassportMeta(row, childNames) {
  const responsibility = row.profile.schema_version === 2
    ? validatePortableFields(row.profile.competencies, row.profile.boundaries) : {};
  return { address: row.address, node_id: row.profile.id, role: row.profile.role, ...responsibility, model: null, effort: null, parent: row.address.includes('/') ? row.address.slice(0, row.address.lastIndexOf('/')) : null,
    born: null, born_from: 'profile-restore', children: childNames, contacts: [], sessions: {}, limits: {}, pending_requests: [], ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, state: row.profile.state === 'retired' ? 'retired' : 'live', restored_from_profile: true, restored_portable_state: row.profile.state };
}

function publishPassport(root, row, expected, publishLink) {
  const dest = join(root, '_meta', ...row.address.split('/'), 'passport.json');
  noLinks(root);
  noLinks(join(root, '_meta'), row.address);
  if (stat(dest)) die(`Local passport appeared for ${row.address}; refusing to overwrite it.`, 1);
  mkdirSync(dirname(dest), { recursive: true });
  const temp = `${dest}.restore-${randomUUID()}`, expectedBytes = `${JSON.stringify(expected, null, 2)}\n`;
  try {
    writeFileSync(temp, expectedBytes, { flag: 'wx' });
    if (stat(dest)) die(`Local passport appeared for ${row.address}; refusing to overwrite it.`, 1);
    publishLink(temp, dest);
  } finally { try { unlinkSync(temp); } catch {} }
}

function assertLocalParent(localRoot, address, profileAddresses) {
  if (!address.includes('/')) return;
  const parent = address.slice(0, address.lastIndexOf('/'));
  if (profileAddresses.has(parent)) return;
  const file = join(localRoot, ...parent.split('/'), 'passport.json');
  const s = stat(file);
  if (!s || s.isSymbolicLink() || !s.isFile()) die(`Missing valid local parent passport for ${address}; no files changed.`, 1);
  let meta; try { meta = JSON.parse(readFileSync(file, 'utf8')); } catch { die(`Invalid local parent passport for ${address}; no files changed.`, 1); }
  if (!meta || meta.address !== parent || typeof meta.role !== 'string' || !meta.role.trim()
    || (meta.state === 'retired' && meta.restored_from_profile === true && !meta.node_id)) die(`Invalid local parent passport for ${address}; no files changed.`, 1);
}

export function cmdProfileRestore(parsedArgs, output = (v) => console.log(v), { publishLink = linkSync } = {}) {
  const requested = parsedArgs['agents-root'];
  if (!requested) die('profile restore requires an explicit --agents-root.', 1);
  if (typeof requested !== 'string' || requested.trim() === '') die('--agents-root requires a path.', 1);
  const root = resolve(requested); noLinks(root);
  const rows = walk(root);
  const apply = parsedArgs.apply === true;
  if (parsedArgs.check !== undefined && parsedArgs.check !== true) die('--check takes no value.', 1);
  if (parsedArgs.apply !== undefined && parsedArgs.apply !== true) die('--apply takes no value.', 1);
  if (parsedArgs.check === true && apply) die('--check and --apply are mutually exclusive.', 1);
  if (parsedArgs['dry-run'] !== undefined) die('--dry-run is only valid for profile export.', 1);
  if (parsedArgs['confirm-root'] !== undefined && typeof parsedArgs['confirm-root'] !== 'string') die('--confirm-root requires the exact absolute root path.', 1);
  if (apply && (parsedArgs['agents-root'] !== root || String(parsedArgs['confirm-root'] ?? '') !== root)) die('--apply requires an absolute --agents-root and exact --confirm-root.', 1);
  if (!apply && parsedArgs['confirm-root'] !== undefined) die('--confirm-root is only valid with --apply.', 1);
  const ids = new Map();
  for (const row of rows) {
    const id = row.profile.id.toLowerCase();
    const prior = ids.get(id);
    if (prior) die(`Duplicate profile ID shared by ${prior} and ${row.address}; no files changed.`, 1);
    ids.set(id, row.address);
    assertValidBirthAddress(row.address);
  }
  const localRoot = join(root, '_meta');
  inspectServiceProfiles(localRoot);
  const localStat = stat(localRoot);
  if (localStat && (localStat.isSymbolicLink() || !localStat.isDirectory())) die(`Refused invalid local metadata path: ${localRoot}`, 1);
  let configBootstrap = null;
  const ktavTree = readKtavTreeAt(root, { formatOnly: true });
  if (ktavTree) {
    if (ktavTree.format !== TREE_KTAV_FORMAT) die(`Restore supports local formats 6 and ${TREE_KTAV_FORMAT} only; found ${ktavTree.format}.`, 1);
    readKtavTreeAt(root); // Full validation: local.ktav schema, fence, no symlinked leaves.
  } else {
  const configPath = join(localRoot, 'config.json');
  const cfg = stat(configPath);
  if (cfg && (cfg.isSymbolicLink() || !cfg.isFile())) die(`Refused invalid local config path: ${configPath}`, 1);
  if (cfg) {
    let config; try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch { die('Invalid local tree configuration; no files changed.', 1); }
    if (!config || typeof config !== 'object' || Array.isArray(config)) die('Invalid local tree configuration; no files changed.', 1);
    if (!Number.isInteger(config.format_version) || config.format_version < 6) {
      die(`Refused: the local config has format ${JSON.stringify(config?.format_version)} (or none); restore never upgrades a tree. Run "migrate --check", then "migrate" explicitly; no files changed.`, 1);
    }
    if (config.format_version !== 6) die(`Restore supports local formats 6 and ${TREE_KTAV_FORMAT} only; found ${config.format_version}.`, 1);
  } else {
    if (localStat && readdirSync(localRoot).length > 0) {
      die(`Refused: ${configPath} is missing but ${localRoot} already holds local metadata; restore cannot prove this is an empty local state and never stamps a format onto it. Inspect the tree and run "migrate" explicitly; no files changed.`, 1);
    }
    configBootstrap = { format_version: TREE_KTAV_FORMAT, prompt_retention: 'local' };
  }
  }
  const existing = new Set();
  const localIds = new Map();
  const scan = (dir, prefix = '') => {
    if (!stat(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name), s = stat(p);
      if (ent.isSymbolicLink() || s?.isSymbolicLink()) die(`Refused linked metadata path: ${p}`, 1);
      if (s?.isDirectory()) scan(p, prefix ? `${prefix}/${ent.name}` : ent.name);
      else if (ent.name === 'passport.json' && prefix) {
        if (!s?.isFile()) die(`Invalid local passport path: ${p}; no files changed.`, 1);
        existing.add(prefix);
        let passport;
        try { passport = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; } // Unrelated legacy passport may be malformed.
        const identity = passport?.node_id ?? passport?.id;
        if (typeof passport?.node_id === 'string' && typeof passport?.id === 'string'
          && passport.node_id.toLowerCase() !== passport.id.toLowerCase()) die(`Conflicting local passport identities at ${prefix}; no files changed.`, 1);
        if (typeof identity === 'string') {
          const normalized = identity.toLowerCase();
          const prior = localIds.get(normalized);
          if (prior && prior !== prefix) die(`Duplicate local passport identity shared by ${prior} and ${prefix}; no files changed.`, 1);
          localIds.set(normalized, prefix);
        }
      }
    }
  };
  if (localStat) scan(localRoot);
  if (!rows.length) { const report = { root, dry_run: true, nodes: [], message: 'No portable profiles found.' }; output(JSON.stringify(report, null, 2)); return report; }
  const candidates = rows.filter((r) => !existing.has(r.address));
  for (const row of rows) {
    const localPrior = localIds.get(row.profile.id.toLowerCase());
    if (localPrior && localPrior !== row.address) die(`Duplicate profile ID shared by ${localPrior} and ${row.address}; no files changed.`, 1);
  }
  for (const row of rows) {
    let p = localRoot;
    for (const part of row.address.split('/')) {
      p = join(p, part);
      const ps = stat(p);
      if (ps?.isSymbolicLink()) die(`Refused linked metadata path: ${p}`, 1);
      if (ps && !ps.isDirectory()) die(`Invalid metadata directory collision: ${p}; no files changed.`, 1);
    }
    const passportFile = join(localRoot, ...row.address.split('/'), 'passport.json');
    const passportStat = stat(passportFile);
    if (passportStat && (passportStat.isSymbolicLink() || !passportStat.isFile())) die(`Invalid local passport path: ${passportFile}; no files changed.`, 1);
    if (passportStat) {
      let local; try { local = JSON.parse(readFileSync(passportFile, 'utf8')); } catch { die(`Invalid local passport for ${row.address}; no files changed.`, 1); }
      if (!local || local.address !== row.address || typeof local.role !== 'string' || !local.role.trim() || local.role !== row.profile.role
        || (local.node_id !== undefined && (typeof local.node_id !== 'string' || local.node_id.toLowerCase() !== row.profile.id.toLowerCase()))
        || (local.id !== undefined && (typeof local.id !== 'string' || local.id.toLowerCase() !== row.profile.id.toLowerCase()))) die(`Conflicting local passport for ${row.address}; no files changed.`, 1);
      const competencies = row.profile.competencies ?? [];
      const boundaries = row.profile.boundaries ?? [];
      if ((local.competencies ?? []).length !== competencies.length
        || (local.boundaries ?? []).length !== boundaries.length
        || (local.competencies ?? []).some((value, index) => value !== competencies[index])
        || (local.boundaries ?? []).some((value, index) => value !== boundaries[index])) die(`Conflicting local passport for ${row.address}; no files changed.`, 1);
      if (row.profile.state === 'retired' && local.state !== 'retired') die(`Conflicting local passport for ${row.address}; no files changed.`, 1);
      if (local.state === 'retired' && local.restored_from_profile === true && (typeof local.node_id !== 'string' || local.node_id.toLowerCase() !== row.profile.id.toLowerCase())) die(`Conflicting restored passport for ${row.address}; no files changed.`, 1);
    }
  }
  const profileAddresses = new Set(rows.map((row) => row.address));
  for (const row of rows) assertLocalParent(localRoot, row.address, profileAddresses);
  // Direct child short names of an address, from the validated profile set;
  // sorted for a stable on-disk order.
  const childNames = (address) => rows.filter((row) => row.address.startsWith(`${address}/`)
    && !row.address.slice(address.length + 1).includes('/'))
    .map((row) => row.address.slice(address.length + 1)).sort();
  if (apply && configBootstrap) {
    // Race-overwrite safe: exclusive temps + hard-link publish; linkSync fails
    // with EEXIST if a config appeared in the gap, and existing files are
    // never rewritten. root and _meta are revalidated (lstat type, no links)
    // before any mkdir/temp, and no destination is ever followed: a late
    // symlink or non-file there refuses the bootstrap instead of being read
    // or replaced. A failure removes only the files this block published.
    noLinks(root);
    const metaNow = stat(localRoot);
    if (metaNow && (metaNow.isSymbolicLink() || !metaNow.isDirectory())) die(`Refused invalid local metadata path: ${localRoot}`, 1);
    noLinks(localRoot);
    mkdirSync(localRoot, { recursive: true });
    const files = [
      [join(root, 'config.ktav'), serializeConfigObject({ format_version: TREE_KTAV_FORMAT })],
      [join(localRoot, 'local.ktav'), serializeLocalObject({ prompt_retention: 'local' })],
      [join(localRoot, 'config.json'), fenceText(TREE_KTAV_FORMAT)],
    ];
    const publishedPaths = [];
    const temps = [];
    try {
      for (const [dest, content] of files) {
        const s = stat(dest);
        if (s && (s.isSymbolicLink() || !s.isFile())) die(`Refused invalid local config path: ${dest}`, 1);
        if (s) die(`Local config appeared at ${dest}; refusing to overwrite it.`, 1);
        const temp = `${dest}.restore-${randomUUID()}`;
        temps.push(temp);
        writeFileSync(temp, content, { flag: 'wx' });
        noLinks(localRoot);
        const now = stat(dest);
        if (now && (now.isSymbolicLink() || !now.isFile())) die(`Refused invalid local config path: ${dest}`, 1);
        if (now) die(`Local config appeared at ${dest}; refusing to overwrite it.`, 1);
        publishLink(temp, dest);
        publishedPaths.push(dest);
      }
    } catch (error) {
      for (const p of publishedPaths.reverse()) {
        try { const s = stat(p); if (s && !s.isSymbolicLink() && s.isFile()) unlinkSync(p); } catch {}
      }
      throw error;
    } finally {
      for (const t of temps) { try { unlinkSync(t); } catch {} }
    }
  }
  const published = new Set();
  if (apply) for (const row of candidates) {
    const dest = join(root, '_meta', ...row.address.split('/'), 'passport.json');
    noLinks(root);
    noLinks(join(root, '_meta'), row.address);
    const expected = restoredPassportMeta(row, childNames(row.address));
    const destStat = stat(dest);
    if (destStat) { /* node:coverage ignore next 10 */ // a passport appearing between preflight and publish: a race
      // Revalidate an externally appeared passport with lstat only — a symlink
      // or non-file destination is refused before any read or follow; only the
      // intended byte-identical passport may stand, anything else fails closed.
      if (destStat.isSymbolicLink() || !destStat.isFile()) die(`Invalid local passport path: ${dest}; refusing to read or overwrite it.`, 1);
      let current; try { current = JSON.parse(readFileSync(dest, 'utf8')); } catch { die(`Invalid local passport for ${row.address}; refusing to overwrite it.`, 1); }
      if (`${JSON.stringify(current, null, 2)}\n` !== `${JSON.stringify(expected, null, 2)}\n`) {
        die(`Conflicting local passport for ${row.address}; a foreign or changed passport appeared since preflight and will not be overwritten.`, 1);
      }
      continue; // proven identical: report unchanged, never restored-*
    }
    publishPassport(root, row, expected, publishLink);
    published.add(row.address);
  }
  const report = {
    root,
    dry_run: !apply,
    ...(configBootstrap ? { config_bootstrap: { ...configBootstrap, status: apply ? 'created' : 'planned' } } : {}),
    nodes: rows.map((r) => ({ address: r.address, id: r.profile.id, status: existing.has(r.address) || (apply && !published.has(r.address)) ? 'unchanged'
      : apply ? `restored-${r.profile.state}` : `would-restore-${r.profile.state}` })),
  };
  output(JSON.stringify(report, null, 2)); return report;
}
