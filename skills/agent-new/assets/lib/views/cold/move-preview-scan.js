// Read-only scan helpers for `move preview` (#45), split out of move-preview.js to keep
// both files under the structure limit. Every function here is a pure read: no file,
// lock, `.mutex`, journal or passport write, and nothing that could create one (the
// lock scan uses the read-only lockEntriesReadOnly variant, never lockEntries, which
// unlinks the legacy `lock.json`). Nothing follows a symbolic link or junction: every
// ancestor of every read is lstat'ed first, and link entries inside a scanned subtree
// are reported, never traversed or read through.
//
// Privacy: results carry only `.agents`-relative paths, addresses, operation IDs and
// portable UUID identities; note/charter/dialog content is never read or output.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { AGENTS_ROOT, die, EngineDie } from '../../foundation/state.js';
import { parentAddress, readConfig, readMeta, walkMeta } from '../../coordination/meta.js';
import { reservationLooksLive } from '../../coordination/locks-core.js';
import { cellGitOrphanFallbackPath } from '../../foundation/git/orphan.js';
import { readManifest, stateOf } from '../../lifecycle/area/handoff.js';
import { safeAddress } from '../../foundation/backend-call/result-projections.js';
import { readPortableIdAt } from '../../work/profiles/profile-store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function failRead(what, path) { die(`Refused: ${what} (${rel(path)}) could not be read; move preview stops rather than report partial evidence.`, 1); }
export function stat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; failRead('a move-relevant path', path); }
}
// The apply/rollback counterpart of `stat` for RECONCILIATION reads: null on ANY fs error
// (clean absence AND a transient/unreadable path) — the caller degrades to its absence or
// conflict decision instead of surfacing preview's exit-1 failRead refusal inside move
// apply/rollback. Never used by the preview scan itself: preview must never report partial
// evidence, so its reads keep the dying `stat` contract.
export function statQuiet(path) { try { return lstatSync(path); } catch { return null; } }
export function rel(path) { return relative(resolve(AGENTS_ROOT), resolve(path)).split(sep).join('/'); }

// diagnose.js semantics, copied compactly: every ancestor between `.agents` and the leaf is
// lstat'ed, so no symlink/junction in ANY ancestor is followed. null = all plain directories.
export function unsafeAncestor(parts) {
  let path = resolve(AGENTS_ROOT);
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]);
    const found = stat(path);
    if (!found) return null;
    if (found.isSymbolicLink() || (i < parts.length - 1 && !found.isDirectory())) return rel(path);
  }
  return null;
}

export function checkTreeRoot() {
  const chain = [];
  for (let dir = resolve(AGENTS_ROOT); dirname(dir) !== dir; dir = dirname(dir)) chain.unshift(dir);
  for (const dir of chain) {
    let found;
    try { found = lstatSync(dir, { throwIfNoEntry: false }); }
    catch { die('Refused: cannot inspect the tree root.', 1); }
    if (found === undefined) return; // a missing root (or ancestor) is plain absence, not corruption
    if (found.isSymbolicLink() || !found.isDirectory()) die('Refused: unsafe tree root.', 1);
  }
}

// `_meta/<address>` (passport hierarchy) and `<address>` (cell hierarchy, holding the
// portable node.json profile) for one address.
export function metaAt(address) { return join(AGENTS_ROOT, '_meta', ...address.split('/')); }
export function cellDir(address) { return join(AGENTS_ROOT, ...address.split('/')); }
export function passportAt(address) { return join(metaAt(address), 'passport.json'); }

// Safe passport read (src, target, inventory and external-node call sites go through
// THIS, never through readMeta directly; the pin chain and the limit chains go through
// safePassport/safeResolveLimit below, which prove the ancestors and then call this):
// the settings leaves (`_meta/config.json`, `_meta/local.ktav`, `config.ktav`) and the passport
// leaf itself are lstat'ed first, so a symlinked/junction settings file or `passport.json` is never read through. Ancestor chains must be proven safe by the caller (unsafeAncestor at the
// operands, walkMetaSafe's lstat-only walk for the inventory, walkMeta's link-refusing walk
// for outside nodes). Returns { meta, blocked } — NEVER a bare null: blocked=false with
// meta=null is plain, clean ABSENCE (a missing address, which the caller may report as
// source_missing/target_missing); blocked=true means an unsafe leaf, an existing-but-
// unreadable or non-object passport — an `unsafe_path` error has ALREADY been pushed via
// `push` (raw fs errors never escape the read; a torn passport keeps readMeta's own
// readable refusal) and the caller must NOT downgrade it to "missing": an unsafe passport
// is never equal to an absent one. Incomplete data (a parsed value that is not an object)
// blocks the same way — partial evidence is never returned as if it were a passport.
export function readPassport(push, address) {
  const settingsLeaf = ['_meta/config.json', '_meta/local.ktav', 'config.ktav'].find((relPath) => { const settingsInfo = stat(join(AGENTS_ROOT, ...relPath.split('/'))); return settingsInfo && (settingsInfo.isSymbolicLink() || !settingsInfo.isFile()); });
  if (settingsLeaf) { push('unsafe_path', { path: settingsLeaf }, 'the settings file is a symbolic link or not a plain file; it is not read.'); return { meta: null, blocked: true }; }
  const leaf = passportAt(address);
  const found = stat(leaf);
  if (!found) return { meta: null, blocked: false };
  if (found.isSymbolicLink() || !found.isFile()) {
    push('unsafe_path', { path: rel(leaf) }, 'the passport leaf itself is a symbolic link or not a plain file; it is not read.');
    return { meta: null, blocked: true };
  }
  let meta;
  try { meta = readMeta(address); }
  catch (error) {
    if (error instanceof EngineDie) failRead('a passport', leaf);
    push('unsafe_path', { path: rel(leaf) }, 'the passport exists but could not be read; move preview stops rather than report partial evidence.');
    return { meta: null, blocked: true };
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    push('unsafe_path', { path: rel(leaf) }, 'the passport exists but carries no usable object; move preview stops rather than report partial evidence.');
    return { meta: null, blocked: true };
  }
  return { meta, blocked: false };
}

// One passport read with BOTH proofs done here: the `_meta/<addr>` ancestor chain
// (lstat only, unsafeAncestor) AND the passport leaf. Returns { meta, blocked }:
// blocked=true means an unsafe ancestor, a leaf symlink/non-file, or an existing
// but unreadable/non-object passport — an `unsafe_path` blocker has ALREADY been
// pushed and the caller must NOT treat this as "no passport" (an unsafe passport
// is never equal to an absent one: it blocks). meta is null on blocked AND on
// plain, clean absence (blocked=false), which the caller may treat as "missing".
export function safePassport(push, address) {
  const bad = unsafeAncestor(['_meta', ...address.split('/')]);
  if (bad) { /* node:coverage ignore next 3 */ // symlinked passport ancestor
    push('unsafe_path', { path: bad }, 'unsafe or symlinked passport path ancestor; the passport is not read.');
    return { meta: null, blocked: true };
  }
  const leaf = stat(passportAt(address));
  if (leaf && (leaf.isSymbolicLink() || !leaf.isFile())) {
    push('unsafe_path', { path: rel(passportAt(address)) }, 'the passport leaf itself is a symbolic link or not a plain file; it is not read.');
    return { meta: null, blocked: true };
  }
  if (!leaf) return { meta: null, blocked: false };
  const { meta, blocked } = readPassport(push, address);
  return { meta, blocked };
}

// resolveLimit's walk (coordination/meta/impl.js: nearest ancestor passport that
// explicitly set `field`, else the config default), made safe: EVERY step re-proves
// its `_meta/<cur>` chain and passport leaf through safePassport before readMeta is
// reached. An unsafe/unreadable passport ANYWHERE on the chain returns
// { blocked: true } with NO value: the caller must skip the limit comparison (the
// pushed unsafe_path blocker already refuses the move) — an unsafe passport is never
// downgraded to "no limit" and never silently skipped to the parent. A clean absence
// is the normal pinless step and walks on to the parent; an exhausted chain falls
// back to config[field] with scopeAddress null (impl.js semantics, unchanged).
export function safeResolveLimit(push, from, field, config) {
  let cur = from;
  while (cur !== null) {
    const { meta, blocked } = safePassport(push, cur);
    if (blocked) return { blocked: true };
    if (meta && meta.limits && Object.prototype.hasOwnProperty.call(meta.limits, field)) {
      return { value: meta.limits[field], scopeAddress: cur, blocked: false };
    }
    cur = parentAddress(cur);
  }
  return { value: config[field], scopeAddress: null, blocked: false };
}

// countLiveOrReservedChildren (lifecycle/birth/preflight.js) made safe: birth's
// version walks `_meta/<parent>` with existsSync/readdirSync and calls
// reservationLooksLive (which existsSync+readFileSync the child's `.reserving`)
// on UNVERIFIED paths. Here every entry is lstat'ed first: a symlinked/junction
// child entry, or a symlinked/non-file `passport.json` or `.reserving` inside
// one, is an unsafe_path blocker and the count is NOT taken (blocked=true —
// the fanout check must block, never collapse to "0 children"). For a
// proven-clean tree the count is exactly birth's (live passports plus
// reservationLooksLive verdicts, applied only to a lstat-proven plain
// `.reserving` file). A missing `_meta/<parent>` is a clean 0.
export function safeCountLiveOrReservedChildren(push, parent) {
  const dir = metaAt(parent);
  const root = stat(dir);
  if (!root) return { count: 0, blocked: false };
  if (root.isSymbolicLink() || !root.isDirectory()) { /* node:coverage ignore next 3 */ // symlinked passport directory
    push('unsafe_path', { address: parent, path: rel(dir) }, 'unsafe or symlinked new-parent passport directory; the fanout count cannot be taken safely.');
    return { count: 0, blocked: true };
  }
  let n = 0;
  for (const entry of listEntries(dir, 'the new parent passport directory')) {
    const childDir = join(dir, entry.name);
    const found = stat(childDir);
    if (!found) continue; // vanished between readdir and lstat: not a child
    if (found.isFile()) continue;
    if (found.isSymbolicLink() || !found.isDirectory()) {
      push('unsafe_path', { address: parent, path: rel(childDir) }, 'unsafe or symlinked child entry under the new parent; the fanout count cannot be taken safely.');
      return { count: 0, blocked: true };
    }
    const passport = stat(join(childDir, 'passport.json'));
    if (passport && (passport.isSymbolicLink() || !passport.isFile())) {
      push('unsafe_path', { address: parent, path: rel(join(childDir, 'passport.json')) }, 'unsafe or symlinked child passport leaf; the fanout count cannot be taken safely.');
      return { count: 0, blocked: true };
    }
    const reserving = stat(join(childDir, '.reserving'));
    if (reserving && (reserving.isSymbolicLink() || !reserving.isFile())) {
      push('unsafe_path', { address: parent, path: rel(join(childDir, '.reserving')) }, 'unsafe or symlinked birth-reservation marker; the fanout count cannot be taken safely.');
      return { count: 0, blocked: true };
    }
    if (passport?.isFile() || (reserving?.isFile() && reservationLooksLive(`${parent}/${entry.name}`))) n++;
  }
  return { count: n, blocked: false };
}

// Config read made safe: `_meta`, the settings leaves (`_meta/config.json`,
// `_meta/local.ktav`, `config.ktav`) are lstat'ed BEFORE readConfig
// (coordination/meta/impl.js) is called, because it reads those files with
// bare existsSync+readFileSync. A symlinked/non-file settings leaf (or an
// unsafe `_meta` itself) is an unsafe_path blocker and config is NOT read
// (null return — the caller skips every config-dependent check; the blocker
// already refuses the move). A MISSING config is the valid no-config path:
// defaults are returned unchanged.
export function safeConfig(push) {
  const bad = unsafeAncestor(['_meta']);
  if (bad) { /* node:coverage ignore next 3 */ // symlinked _meta root
    push('unsafe_path', { path: bad }, 'unsafe or symlinked _meta root; config.json is not read.');
    return null;
  }
  // Format 7: the settings layer spans three leaves (the tracked fence, the
  // private local layer, and the portable config.ktav); all are lstat'ed
  // before readConfig may touch any of them.
  const leaves = [
    ['_meta/config.json', join(AGENTS_ROOT, '_meta', 'config.json')],
    ['_meta/local.ktav', join(AGENTS_ROOT, '_meta', 'local.ktav')],
    ['config.ktav', join(AGENTS_ROOT, 'config.ktav')],
  ];
  for (const [leafRel, leafPath] of leaves) {
    const found = stat(leafPath);
    if (found && (found.isSymbolicLink() || !found.isFile())) {
      push('unsafe_path', { path: leafRel }, 'the settings file is a symbolic link or not a plain file; it is not read.');
      return null;
    }
  }
  try { return readConfig(); }
  catch { failRead('the configuration', join(AGENTS_ROOT, '_meta', 'config.json')); }
}

export function previewAddresses() {
  try { return walkMeta('').filter(safeAddress); }
  catch { failRead('the passport hierarchy', join(AGENTS_ROOT, '_meta')); }
}

// lockEntriesReadOnly (views/locks-display/core.js) reads — with bare
// existsSync/readdirSync/readFileSync and no error handling — the `locks/`
// directory and EVERY `*.json`, `*.reclaim` and `*.orphan-suspected` file inside
// it. This pre-check lstats the directory and each of those files (readdir errors
// use the shared failRead contract) BEFORE the read-only scan runs; the locks
// chain above the directory is proven separately by the caller's unsafeAncestor.
// Returns false when an unsafe entry was found (an unsafe_path blocker is pushed
// and lockEntriesReadOnly must NOT be called for this address — no read ever goes
// through a link); true when every file core.js will read is a proven plain file
// (or the locks dir is absent, so there is nothing to read).
export function safeLockFiles(push, address) {
  try {
    const marker = lstatSync(cellGitOrphanFallbackPath(address), { throwIfNoEntry: false });
    if (marker && !marker.isFile()) { /* node:coverage ignore next 3 */ // non-regular fallback git marker
      push('unsafe_path', { address }, 'The fallback Git lock marker is not a regular file.');
      return false;
    }
  } catch { die('Refused: cannot inspect the fallback Git lock marker.', 1); }
  const dir = join(AGENTS_ROOT, '_meta', ...address.split('/'), 'locks');
  const root = stat(dir);
  if (!root) return true; // no locks directory: lockEntriesReadOnly reads nothing
  if (root.isSymbolicLink() || !root.isDirectory()) {
    push('unsafe_path', { address, path: rel(dir) }, 'unsafe or symlinked locks directory; the lock scan is skipped for this node.');
    return false;
  }
  const names = listEntries(dir, 'the locks directory').map((entry) => entry.name);
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.reclaim') && !name.endsWith('.orphan-suspected')) continue;
    const full = join(dir, name);
    const found = stat(full);
    if (found?.isFile()) {
      try { readFileSync(full); } catch { failRead('a lock entry', full); }
    }
    if (found && (found.isSymbolicLink() || !found.isFile())) {
      push('unsafe_path', { address, path: rel(full) }, 'unsafe or symlinked lock entry; the lock scan is skipped for this node.');
      return false;
    }
  }
  return true;
}

// The portable UUID of a node: read from the cell's `node.json` or `agent.ktav`
// (never followed, never created). The WHOLE cell-path ancestor chain is lstat'ed
// first (readNodeId never reads through a link in any ancestor). Returns
// { id, problem } — problem null with `id` null when no profile file exists (the
// passport's own node_id may still cover it), 'unreadable' when a profile exists
// but its identity cannot be used, 'conflict' when BOTH node.json and agent.ktav
// exist (path carries the ktav leaf), 'unsafe' with `unsafe` carrying the
// offending `.agents`-relative ancestor when the path chain is not plain dirs.
// `path`/`kind` name the profile leaf actually inspected, when one exists.
export function readNodeId(address) {
  const parts = address.split('/');
  const bad = unsafeAncestor(parts);
  if (bad) return { id: null, problem: 'unsafe', unsafe: bad };
  let found;
  try { found = readPortableIdAt(address, { root: AGENTS_ROOT }); } catch (error) { if (error instanceof EngineDie) throw error; failRead('a move-relevant profile path', join(cellDir(address), 'node.json')); }
  if (found.problem === 'conflict') return { id: null, problem: 'conflict', path: found.path, kind: found.kind };
  return { id: found.id, problem: found.problem,
    ...(found.path ? { path: found.path } : {}), ...(found.kind ? { kind: found.kind } : {}) };
}

// The inventory of the moved subtree, walked with lstat-only directory entries. Unlike
// walkMeta (whose recursive isDirectory walk silently skips junction/symlink entries) this
// reports every link entry inside the subtree as an unsafe_path finding and never descends
// into or reads it, so a junction can never hide part of the inventory. Addresses come from
// directories holding a passport.json; every emitted address is additionally passed through
// the caller's safeAddress filter. Sorted, `src` itself included.
// readdir with the shared failRead contract. The only failure reachable in a
// single-threaded test is a path the OS refuses outright (an over-long path passed
// to walkMetaSafe directly), which is still a genuine refusal, never silence.
function listEntries(dir, what) {
  try { return readdirSync(dir, { withFileTypes: true }); }
  catch { return failRead(what, dir); }
}

export function walkMetaSafe(push, src) {
  const out = [src];
  const visit = (dir, prefix) => {
    const entries = listEntries(dir, 'a move-relevant directory');
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        push('unsafe_path', { path: rel(join(dir, entry.name)) },
          'a symbolic link or junction inside the moved passport hierarchy; its content is not read and it is not traversed.');
        continue;
      }
      if (!entry.isDirectory()) continue;
      const address = `${prefix}/${entry.name}`;
      // A symlinked/non-file passport LEAF is reported, never read and never inventoried:
      // without this the node would silently vanish from the moves map (no finding at all).
      const leaf = stat(join(dir, entry.name, 'passport.json'));
      if (leaf?.isSymbolicLink() || (leaf && !leaf.isFile())) {
        push('unsafe_path', { path: rel(join(dir, entry.name, 'passport.json')) },
          'a symbolic link or non-file posing as a passport leaf; it is not read and the node is not inventoried.');
      } else if (leaf?.isFile()) out.push(address);
      visit(join(dir, entry.name), address);
    }
  };
  visit(metaAt(src), src);
  return out.sort();
}

// The same junction sweep over the CELL hierarchy under a moved node (cells nest: a child
// address is a subdirectory of its parent's cell). walkMeta only inventories `_meta`, so a
// junction planted in the cell tree would otherwise be invisible until #46 renamed the
// directory. Links are reported, never read through.
export function scanCellLinks(push, address) {
  const visit = (dir) => {
    const entries = listEntries(dir, 'a move-relevant cell directory');
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        push('unsafe_path', { path: rel(join(dir, entry.name)) },
          'a symbolic link or junction inside the moved cell hierarchy; its content is not read and it is not traversed.');
        continue;
      }
      if (entry.isDirectory()) visit(join(dir, entry.name));
    }
  };
  const dir = cellDir(address);
  if (stat(dir)?.isDirectory()) visit(dir);
}

// Private handoff manifests, narrowed to what the move needs: participants, computed status
// and the direction of the moved side. A missing service directory is absence of evidence
// (a clean clone); an unsafe or unreadable manifest is an explicit unsafe_path error. No
// manifest content is output. Only entries touching the moved subtree are returned.
export function manifestStatuses(push, inMove) {
  const out = [];
  // `_meta` itself is already proven plain by the caller's unsafe(src/target) pass (a symlinked
  // or non-directory `_meta` makes every address unsafe and returns before this runs), so only
  // the private service directory needs its own check here. `dir` is the PATH; `root` is its
  // Stats — readdir/join/failRead always take the path, never the Stats.
  const dir = join(AGENTS_ROOT, '_meta', 'area-handoffs');
  const root = stat(dir);
  if (root?.isSymbolicLink() || (root && !root.isDirectory())) {
    push('unsafe_path', { path: '_meta/area-handoffs' }, 'private handoff service path is unsafe; manifest checks are skipped.');
    return out;
  }
  if (!root) return out;
  const entries = listEntries(dir, 'the private handoff service directory');
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) continue;
    const full = join(dir, entry.name);
    const found = stat(full); // single-threaded: a just-listed entry exists, so the null case shares the line below
    if (!found) continue; if (found.isSymbolicLink() || !found.isFile()) {
      push('unsafe_path', { path: rel(full) }, 'unsafe private handoff manifest path.');
      continue;
    }
    try {
      const stored = readManifest(entry.name.slice(0, -5)); if (!stored) continue;
      // A manifest whose sender AND recipient are outside the moved subtree never enters the
      // report: no stateOf read result of it is kept.
      if (!inMove(stored.sender) && !inMove(stored.recipient)) continue;
      const state = stateOf(stored);
      const status = state.status === 'accepted' && state.progress.owner_map_done ? 'complete' : state.status;
      out.push({ id: stored.operation_id, sender: stored.sender, recipient: stored.recipient, status,
        direction: inMove(stored.sender) ? 'outgoing' : 'incoming' });
    } catch {
      push('unsafe_path', { path: rel(full) }, 'private handoff state is unreadable, invalid, or changed while read.');
    }
  }
  return out;
}

// Portable owner maps in plain cells (`notes/area-handoffs/*.md`, marker
// `<!-- area-handoff:<id>:<plan_sha256> -->`, one `Specialist: [...](...)` link —
// diagnose.js semantics) survive a clean clone even when the private
// `_meta/area-handoffs` manifests do not, so the move scans them too,
// READ-ONLY: for every walked node, its own maps when the node is inside the
// moved subtree (outgoing) and, for outside nodes, only maps whose link
// points back into the subtree (incoming). A link is either `agent:<address>`
// or a relative directory link into `<recipient>/notes/.handoff/<id>/`; anything
// else is not a published owner-map shape and is ignored. Absence of maps (or
// of private manifests) is a clean clone, never a finding. No ancestor is ever
// read through a symlink.
const MAP_MARKER = /<!--\s*area-handoff:([0-9a-f-]{36}):([0-9a-f]{64})\s*-->/;
const SPECIALIST = /^Specialist:[ \t]*\[((?:\\.|[^\\\]\r\n])*)\][ \t]*\([ \t]*(<[^>\r\n]*>|[^)\s]+)/m;
function decodePart(part) { try { return decodeURIComponent(part); } catch { return null; } }

// One map file -> { id, ref, copy } | { id, ref: null } (marker only) | null (not a map).
// `ref` is the linked address (agent shape) or the copy's recipient address (copy shape);
// copy = true marks the copy directory as affected evidence.
function parseMapFile(bytes, sender) {
  const text = bytes.toString('utf8'), marker = text.match(MAP_MARKER);
  if (!marker || !UUID.test(marker[1])) return null;
  const link = text.match(SPECIALIST);
  if (!link) return { id: marker[1], ref: null, copy: false };
  const target = link[2].trim().replace(/^<|>$/g, '');
  if (target.startsWith('agent:')) {
    const segs = target.slice(6).split('/').map(decodePart);
    if (segs.some((p) => p === null)) return null; // a malformed percent-escape: not evidence
    const address = segs.join('/');
    return safeAddress(address) ? { id: marker[1], ref: address, copy: false } : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/') || target.includes('\\')) return null;
  const parts = target.replace(/\/+$/, '').split('/').map(decodePart);
  // `..` segments are allowed here (the published owner-map link is
  // `../../<recipient>/notes/.handoff/<id>/` relative to this map), but only the
  // resolution below decides: anything that lands outside `.agents` is refused.
  if (parts.some((p) => !p || p === '.' || p === null)) return null;
  const inside = relative(resolve(AGENTS_ROOT), resolve(AGENTS_ROOT, ...sender.split('/'), 'notes', 'area-handoffs', ...parts));
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`)) return null;
  const segs = inside.split(sep);
  if (segs.length >= 4 && segs[segs.length - 2] === '.handoff' && segs[segs.length - 3] === 'notes' && UUID.test(segs[segs.length - 1])) {
    const recipient = segs.slice(0, -3).join('/');
    // A copy-shaped link is only a published owner map when the marker's operation id IS
    // the copy directory's UUID: a disagreement is a damaged/incoherent map, not evidence
    // of a link — it is not a finding, just not one of the published shapes.
    if (segs[segs.length - 1].toLowerCase() !== marker[1].toLowerCase()) return null;
    return safeAddress(recipient) ? { id: segs[segs.length - 1], ref: recipient, copy: true } : null;
  }
  return null; // a foreign relative link: not one of the published owner-map shapes
}

// ... and the portable copy directories `notes/.handoff/<id>/` themselves: a copy
// dir under a moved cell is affected evidence even when NO owner map referencing
// that id survives in this clone; copy dirs of outside cells are only covered
// via the map links above. Lstat-only as everywhere.
export function handoffMapLinks(push, inMove) {
  const out = [];
  for (const address of previewAddresses()) {
    const senderIn = inMove(address);
    const parts = [...address.split('/'), 'notes', 'area-handoffs'];
    const bad = unsafeAncestor(parts);
    if (bad) { push('unsafe_path', { path: bad }, 'unsafe or symlinked owner-map path ancestor; traversal is refused.'); continue; }
    const dir = join(AGENTS_ROOT, ...parts);
    const found = stat(dir);
    if (found && (found.isSymbolicLink() || !found.isDirectory())) { /* node:coverage ignore next 1 */ // symlinked owner-map directory
      push('unsafe_path', { path: rel(dir) }, 'unsafe or symlinked owner-map directory.');
    } else if (found) { // no portable maps in this cell: a clean clone, not a finding
      for (const entry of listEntries(dir, 'an owner-map directory')) {
      if (!entry.name.endsWith('.md')) continue;
      const mapPath = join(dir, entry.name);
      const file = stat(mapPath);
      if (!file) continue; if (file.isSymbolicLink() || !file.isFile()) { push('unsafe_path', { path: rel(mapPath) }, 'unsafe or symlinked owner-map path.'); continue; }
      let parsed;
      try { parsed = parseMapFile(readFileSync(mapPath, 'utf8'), address); } catch {
        push('unsafe_path', { path: rel(mapPath) }, 'the owner-map file exists but could not be read.'); continue;
      }
      if (!parsed) continue;
      const touches = senderIn || (parsed.ref !== null && inMove(parsed.ref));
      if (!touches) continue;
      out.push({ address, id: parsed.id, ref: parsed.ref, copy: parsed.copy,
        direction: senderIn ? 'outgoing' : 'incoming' });
      }
    }
    // The copy directories themselves (see header): a moved cell's `notes/.handoff/<id>/`
    // is affected evidence regardless of any surviving map.
    const copyParts = [...address.split('/'), 'notes', '.handoff'];
    const copyBad = unsafeAncestor(copyParts);
    if (copyBad) { push('unsafe_path', { path: copyBad }, 'unsafe or symlinked handoff-copy path ancestor; traversal is refused.'); continue; }
    const copyDir = join(AGENTS_ROOT, ...copyParts);
    const copyRoot = stat(copyDir);
    if (copyRoot && (copyRoot.isSymbolicLink() || !copyRoot.isDirectory())) {
      push('unsafe_path', { path: rel(copyDir) }, 'unsafe or symlinked handoff-copy directory.'); continue;
    }
    if (!copyRoot || !inMove(address)) continue;
    for (const entry of listEntries(copyDir, 'a handoff copy directory')) {
      if (!UUID.test(entry.name)) continue;
      const copyPath = join(copyDir, entry.name);
      const copyStat = stat(copyPath);
      if (!copyStat) continue;
      if (copyStat.isSymbolicLink() || !copyStat.isDirectory()) {
        push('unsafe_path', { path: rel(copyPath) }, 'unsafe or symlinked handoff-copy path.'); continue;
      }
      if (out.some((row) => row.id === entry.name && row.ref === address && row.copy === true)) continue;
      out.push({ address, id: entry.name, ref: null, copy: true, direction: 'outgoing' });
    }
  }
  return out;
}
