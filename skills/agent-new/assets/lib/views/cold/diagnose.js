// `area handoff diagnose [address] [--json | --output-format json-v2]`: read-only knowledge
// diagnostics of area handoff records, run before an area handoff to check what still refers
// where. It reports
// observations only — a human specialist judges them; there is no model call, no daemon and
// no auto-fix, and it never creates a file, lock or `.mutex`. This view lives beside the other
// cold reads (specialist search) because lifecycle/area/ is already at the structure checker's
// 7-entry limit (dev/scripts/structure.js). Reuses the lifecycle's own manifest reader and
// state machine (readManifest/stateOf) so the computed status cannot drift from `area handoff status`.
//
// Privacy: findings carry only addresses, operation IDs, and paths relative to `.agents`.
// Topic text, overview, boundaries, note contents and rejection reasons are never output;
// topics are only used internally (casefolded) to group competing owners.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { AGENTS_ROOT, args, die, dieBeforeWork, EngineDie, inSubtree } from '../../foundation/state.js';
import { readMeta, walkMeta } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../json.js';
import { readManifest, stateOf } from '../../lifecycle/area/handoff.js';
import { safeAddress } from '../../foundation/backend-call/result-projections.js';
import { parseReturnMap } from '../../area-return/model.js';
import { scanReturnEvidence } from '../../area-return/diagnose.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const MARKER = /<!--\s*area-handoff:([0-9a-f-]{36}):([0-9a-f]{64})\s*-->/;
// Only the link inside the `Specialist: [...](...)` line is the specialist link; a markdown
// link in the `# Area owner: <topic>` heading (topic text is free-form) never substitutes.
const SPECIALIST = /^Specialist:[ \t]*\[((?:\\.|[^\\\]\r\n])*)\]\([ \t]*(<[^>\r\n]*>|[^)\s]+)/m;
const CODES = ['competing_owners', 'handoff_copy_missing', 'handoff_incomplete', 'owner_specialist_missing', 'private_state_absent', 'source_hash_mismatch', 'unsafe_path', 'return_incomplete', 'return_map_missing', 'return_notes_missing'];
const SEVERITY = { unsafe_path: 'error', private_state_absent: 'info' };
const TERMINAL = ['complete', 'rejected'];
const ABSENT_DETAIL = 'No private handoff state is available for this operation (for example in a clean clone); absence of private state is not evidence of staleness.';

// #44 phase 4 (2b): no raw fs error ever reaches the user. An unexpected failure (EBUSY,
// EPERM, ...) would otherwise surface an absolute host path inside error.message; it becomes
// a generic refusal naming at most the `.agents`-relative path, mirroring how handoff.js and
// `events` phrase generic refusals. /* node:coverage ignore next 1 */ // generic refusal for an unexpected OS read failure
function failRead(what, path) { die(`Refused: ${what} (${rel(path)}) could not be read; diagnose stops rather than report partial evidence.`, 1); }
function stat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; failRead('a handoff-relevant path', path); }
}
function hashOf(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function rel(path) { return relative(resolve(AGENTS_ROOT), resolve(path)).split(sep).join('/'); }
function decodePart(part) { try { return decodeURIComponent(part); } catch { return null; } }
function passport(address) {
  if (!safeAddress(address)) die('Invalid diagnostic address.', 1);
  const parts = ['_meta', ...address.split('/'), 'passport.json'];
  if (unsafeAncestor(parts)) die('Refused: unsafe passport path.', 1);
  try { return readMeta(address); } catch { failRead('a passport', join(AGENTS_ROOT, ...parts)); }
}
function isLive(address) { return passport(address)?.state === 'live'; }

function checkTreeRoot() {
  const chain = [];
  for (let dir = resolve(AGENTS_ROOT); dirname(dir) !== dir; dir = dirname(dir)) chain.unshift(dir);
  for (const dir of chain) {
    let found;
    try { found = lstatSync(dir); } catch (error) { /* node:coverage ignore next 3 */ // unreadable tree root: an OS failure
      if (error.code === 'ENOENT') return;
      die('Refused: cannot inspect the tree root.', 1);
    }
    if (found.isSymbolicLink() || !found.isDirectory()) die('Refused: unsafe tree root.', 1);
  }
}

// handoff.js checkedPath semantics for reads: every ancestor between `.agents` and the leaf
// is lstat'ed before anything is read, so no symlink/junction in ANY ancestor is followed.
// Returns the `.agents`-relative path of the offending ancestor, or null when every existing
// ancestor is a plain directory (a missing ancestor ends the walk: absence is not unsafe).
function unsafeAncestor(parts) {
  let path = resolve(AGENTS_ROOT);
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]);
    const found = stat(path);
    if (!found) return null;
    if (found.isSymbolicLink() || (i < parts.length - 1 && !found.isDirectory())) return rel(path);
  }
  return null;
}

// The handoff.js readJson stability pattern: lstat/read/lstat plus a double content compare.
// null = vanished, undefined = unsafe (symlink, non-file) or changed while reading.
function stableFile(path) {
  const before = stat(path); if (!before) return null;
  if (before.isSymbolicLink() || !before.isFile()) return undefined;
  let bytes, after;
  try { bytes = readFileSync(path); after = stat(path); } catch { failRead('a handoff-relevant file', path); }
  if (!after || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) return undefined;
  try { if (!bytes.equals(readFileSync(path))) return undefined; } catch { failRead('a handoff-relevant file', path); }
  return bytes;
}

// true = has readable files, false = missing or empty, 'symlink' = refused traversal.
function scanCopyDir(dir, depth = 0) {
  const found = stat(dir);
  if (!found) return false;
  if (found.isSymbolicLink() || (depth === 0 && !found.isDirectory())) return 'symlink';
  if (!found.isDirectory() || depth > 8) return false;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { failRead('a handoff copy directory', dir); }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return 'symlink';
    if (entry.isFile()) return true;
    if (entry.isDirectory()) {
      const nested = scanCopyDir(join(dir, entry.name), depth + 1);
      if (nested !== false) return nested; // a nested 'symlink' refusal propagates
    }
  }
  return false;
}

// sha256 of the sender's original note, null when missing, 'unsafe' when symlinked/unreadable.
function sourceHash(sender, notePath) {
  const parts = [...sender.split('/'), 'notes', ...notePath.split('/')];
  if (unsafeAncestor(parts)) return 'unsafe';
  const full = resolve(AGENTS_ROOT, ...parts);
  const inside = relative(resolve(AGENTS_ROOT), full);
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`)) return 'unsafe';
  const found = stat(full);
  if (!found) return null;
  if (found.isSymbolicLink() || !found.isFile()) return 'unsafe';
  const bytes = stableFile(full);
  return bytes === undefined ? 'unsafe' : bytes === null ? null : hashOf(bytes);
}

// The owner map's marker comment and its first markdown link, or null when the file is not one.
function parseMap(bytes) {
  const text = bytes.toString('utf8'), marker = text.match(MARKER);
  if (!marker || !UUID.test(marker[1]) || !HASH.test(marker[2])) return null;
  const link = text.match(SPECIALIST);
  return link ? { id: marker[1], target: link[2].trim().replace(/^<|>$/g, '') } : null;
}

// Owner-map links come in exactly two published shapes (handoff-owner-map.js): `agent:<address>`
// with percent-encoded segments, or a relative directory link to the recipient's copy directory.
function analyzeLink(map) {
  const target = map.target;
  if (target.startsWith('agent:')) {
    const parts = target.slice(6).split('/').map(decodePart);
    if (parts.some((p) => p === null)) return { kind: 'unsafe' };
    const address = parts.join('/');
    return safeAddress(address) ? { kind: 'agent', address } : { kind: 'unsafe' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/') || target.includes('\\')) return null;
  const parts = target.replace(/\/+$/, '').split('/').map(decodePart);
  // `..` segments are allowed here (the published owner-map link is
  // `../../<recipient>/notes/.handoff/<id>/` relative to this map), but only
  // resolution below decides: anything that lands outside `.agents` is refused,
  // so no decoded traversal can escape.
  if (parts.some((p) => !p || p === '.' || p === null)) return { kind: 'unsafe' };
  const inside = relative(resolve(AGENTS_ROOT), resolve(AGENTS_ROOT, ...map.sender.split('/'), 'notes', 'area-handoffs', ...parts));
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`)) return { kind: 'unsafe' };
  const segs = inside.split(sep);
  // shape: <recipient>/notes/.handoff/<operation-id>/
  if (segs.length >= 4 && segs[segs.length - 2] === '.handoff' && segs[segs.length - 3] === 'notes' && UUID.test(segs[segs.length - 1])) {
    // `id` is the operation-id segment the link ITSELF names; the map loop cross-checks it
    // against the map marker's ID (2e) so a map can never borrow another map's copy evidence.
    const recipient = segs.slice(0, -3).join('/');
    if (!safeAddress(recipient)) return { kind: 'unsafe' };
    return { kind: 'copy', id: segs.at(-1), recipient, dir: resolve(AGENTS_ROOT, ...segs), path: `${segs.join('/')}/` };
  }
  return null; // a foreign relative link: not one of the published owner-map shapes
}

// Private manifests, with handoff.js service() safety semantics: a missing directory is absence
// of evidence (a clean clone), an unsafe/symlinked service path is an error. A manifest that
// fails the lifecycle's own integrity validation is reported as an unsafe private path.
// Ordering (2a): `_meta` itself is proven safe BEFORE `_meta/area-handoffs` is stat'ed, and
// nothing deeper is ever read through an unverified ancestor.
// Scope discipline (2c): a manifest whose sender AND recipient are both out of the caller's
// scope is skipped entirely — `stateOf` (which reads phase markers and receipts, i.e. foreign
// material) never runs for it, and no entry, finding or operation ID is kept. When exactly one
// participant is in scope, the caller's loop redacts the out-of-scope address.
// Absent vs invalid (2d): a genuinely missing manifest never enters here (absence is derived);
// an INVALID manifest is reported as an explicit unsafe_path error, but for a scoped caller
// only when it can be attributed (an in-scope owner map carries the same operation ID) — an
// unattributable one says nothing, since its ownership is unknowable without trusting it.
function manifestStates(push, scope, maps, invalidIds, inScope) {
  const meta = stat(join(AGENTS_ROOT, '_meta'));
  if (meta?.isSymbolicLink() || (meta && !meta.isDirectory())) {
    push('unsafe_path', { path: '_meta/area-handoffs' }, 'private handoff service path is missing or unsafe; manifest checks are skipped.');
    return new Map();
  }
  const rootPath = join(AGENTS_ROOT, '_meta', 'area-handoffs');
  const root = stat(rootPath);
  if (root?.isSymbolicLink() || (root && !root.isDirectory())) {
    push('unsafe_path', { path: '_meta/area-handoffs' }, 'private handoff service path is missing or unsafe; manifest checks are skipped.');
    return new Map();
  }
  const states = new Map();
  if (!root) return states;
  let entries;
  try { entries = readdirSync(rootPath, { withFileTypes: true }); } catch { failRead('the private handoff service directory', rootPath); }
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) continue;
    const id = entry.name.slice(0, -5), full = join(rootPath, entry.name), found = stat(full);
    if (!found) continue;
    const attributed = maps.some((map) => map.id === id); // in-scope by construction: maps come from in-scope senders only
    if (found.isSymbolicLink() || !found.isFile()) {
      if (!scope || attributed) push('unsafe_path', { path: rel(full) }, 'unsafe private handoff manifest path.');
      invalidIds.add(id);
      continue;
    }
    try {
      const stored = readManifest(id); // integrity-checked by the lifecycle itself
      if (!stored) continue;
      // (2c) both participants foreign: keep nothing at all — no stateOf read, no entry.
      if (scope && !inScope(stored.sender) && !inScope(stored.recipient)) continue;
      const state = stateOf(stored);
      if (state.status === 'accepted' && state.progress.owner_map_done) state.status = 'complete';
      states.set(stored.operation_id, state);
    } catch (error) {
      // (2b) an unexpected fs failure never surfaces a raw message with absolute paths.
      if (!(error instanceof EngineDie)) failRead('a private handoff manifest', full);
      if (!scope || attributed) push('unsafe_path', { path: rel(full) }, 'private handoff state is unreadable, invalid, or changed while read.');
      invalidIds.add(id);
    }
  }
  return states;
}

export function cmdHandoffDiagnose({ caller } = {}) {
  const agent = caller?.agent ?? null, address = args._[2];
  if (agent && address && !inSubtree(agent, address)) {
    dieBeforeWork('outside_reach', `Refused: "${address}" is outside your subtree. "${agent}" is an agent and may diagnose only itself and its descendants ("${agent}" and "${agent}/...").`, 1);
  }
  checkTreeRoot();
  const scope = address ?? agent ?? null, findings = [];
  const meta = stat(join(AGENTS_ROOT, '_meta'));
  const unsafeMeta = meta && (meta.isSymbolicLink() || !meta.isDirectory());
  if (!unsafeMeta && scope && !passport(scope)) die(`Agent "${scope}" not found.`, 3);
  const push = (code, fields, detail) => findings.push({ code, severity: SEVERITY[code] ?? 'warn', ...fields, detail });
  const inScope = (value) => !scope || inSubtree(scope, value);
  let nodes = [];
  if (!unsafeMeta) {
    try { nodes = walkMeta(scope ?? '').filter(safeAddress); }
    catch { failRead('the agent directory', join(AGENTS_ROOT, '_meta')); }
  }
  const maps = [], competing = new Map(), returnMaps = [];

  // Owner maps live under the sender's portable notes; only senders in scope are read.
  // Ordering (2a): every ancestor (including the leaf, so a linked map directory is caught
  // with its own path) is proven safe BEFORE the deeper path is stat'ed or read.
  for (const sender of nodes) {
    const parts = [...sender.split('/'), 'notes', 'area-handoffs'], dir = join(AGENTS_ROOT, ...parts);
    const bad = unsafeAncestor(parts);
    if (bad) { push('unsafe_path', { path: bad }, 'unsafe or symlinked owner-map path ancestor; traversal is refused.'); continue; }
    const found = stat(dir);
    if (!found) continue;
    if (found.isSymbolicLink() || !found.isDirectory()) { push('unsafe_path', { path: rel(dir) }, 'unsafe or symlinked owner-map directory.'); continue; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { failRead('an owner-map directory', dir); }
    for (const entry of entries) {
      if (!entry.name.endsWith('.md')) continue;
      const mapPath = join(dir, entry.name), bytes = stableFile(mapPath);
      if (bytes === undefined) { push('unsafe_path', { path: rel(mapPath) }, 'unsafe or symlinked owner-map path, or it changed while read.'); continue; }
      const parsed = bytes && parseMap(bytes);
      if (parsed) maps.push({ sender, path: rel(mapPath), ...parsed });
      // #47: a portable area-return owner map beside the handoff map. An invalid or
      // escaping map is not evidence; a valid one must belong to its own cell (sender).
      const returnMap = bytes && parseReturnMap(bytes);
      if (returnMap) {
        if (returnMap.invalid) push('unsafe_path', { path: rel(mapPath) }, 'malformed or escaping area-return owner map; it is not evidence.');
        else if (returnMap.parent !== sender) push('unsafe_path', { path: rel(mapPath) }, 'area-return owner map names a different owner than its cell sender.');
        else returnMaps.push({ sender, path: rel(mapPath), ...returnMap });
      }
    }
  }

  // Manifests are loaded after the maps so an invalid manifest can be attributed to an
  // in-scope owner map (2d) and foreign ones can be skipped before any phase read (2c).
  const invalidIds = new Set();
  const states = manifestStates(push, scope, maps, invalidIds, inScope);
  const returned = scanReturnEvidence({ scope, inScope, returnMaps, push });

  for (const map of maps) {
    const stored = states.get(map.id);
    if (!stored) {
      // (2d) absence of private state stays informational; an INVALID manifest for this map
      // was already reported as an explicit unsafe_path error and never becomes "absent".
      if (!invalidIds.has(map.id)) push('private_state_absent', { sender: map.sender, operation_id: map.id, path: map.path }, ABSENT_DETAIL);
    }
    const link = analyzeLink(map);
    // (2e) the recipient the map's OWN link names — null unless the map is self-consistent.
    let linkOwner = null;
    if (link?.kind === 'unsafe') push('unsafe_path', { sender: map.sender, operation_id: map.id, path: map.path }, 'malformed or escaping owner-map link; traversal is refused.');
    else if (link?.kind === 'agent') {
      // Scope discipline: a specialist link out of the caller's subtree is neither followed nor judged.
      if (inScope(link.address)) {
        linkOwner = link.address;
        if (!isLive(link.address) && !returned.has(`${map.sender}\u0000${link.address}`)) {
          push('owner_specialist_missing', { sender: map.sender, recipient: link.address, operation_id: map.id, path: map.path }, 'The owner map specialist link points to an address that is no longer a live node.');
        }
      }
    } else if (link?.kind === 'copy' && inScope(link.recipient)) {
      if (link.id !== map.id) {
        // (2e) The map is not consistent with its own evidence: its marker names one
        // operation while its link targets another's copy directory. Reported via the
        // existing `unsafe_path` code (the projection allowlist is closed, and this IS a
        // refused/unsafe evidence mismatch), with the map's path ONLY — no sender,
        // recipient or operation ID, and never counted as a competing owner below.
        push('unsafe_path', { path: map.path }, 'owner map is inconsistent with its own evidence: the copy link targets a different operation ID than the map marker; it is not evidence for this map.');
      } else {
        linkOwner = link.recipient;
        // Same refusal for the copy-shape link: every ancestor (recipient cell, notes/,
        // .handoff, the copy directory) is checked before anything is read.
        const bad = unsafeAncestor([...link.recipient.split('/'), 'notes', '.handoff', link.id]);
        if (bad) push('unsafe_path', { path: bad }, 'unsafe or symlinked handoff copy path ancestor.');
        else {
          const copies = scanCopyDir(link.dir);
          if (copies === 'symlink') push('unsafe_path', { sender: map.sender, recipient: link.recipient, operation_id: map.id, path: link.path }, 'unsafe or symlinked handoff copy path.');
          else if (!copies) push('handoff_copy_missing', { sender: map.sender, recipient: link.recipient, operation_id: map.id, path: link.path }, 'The owner map directory link targets handoff copies that are missing or empty (transferred materials lost).');
        }
        // The copy-shape link also names its recipient by path: a recipient that is no longer
        // live is reported exactly like a dead `agent:<address>` link.
        if (!isLive(link.recipient) && !returned.has(`${map.sender}\u0000${link.recipient}`)) {
          push('owner_specialist_missing', { sender: map.sender, recipient: link.recipient, operation_id: map.id, path: map.path }, 'The owner map specialist link points to an address that is no longer a live node.');
        }
      }
    }
    // (2e) Cross-check participants: a complete manifest whose sender/recipient differ from
    // the map's own link/paths is not evidence that this map's group has that owner.
    const ownerEvidence = stored?.status === 'complete' && stored.sender === map.sender && linkOwner !== null && linkOwner === stored.recipient;
    if (stored?.status === 'complete' && linkOwner !== null && !ownerEvidence) {
      push('unsafe_path', { path: map.path }, 'owner map is inconsistent with its own evidence: the private manifest names different participants than the map link.');
    }
    if (ownerEvidence && inScope(stored.recipient) && isLive(stored.recipient)) {
      // Competing ACTIVE owners: only live recipients of complete maps of one sender group by
      // casefolded topic, and each entry keeps the (recipient, map id) pair together so the
      // finding's id and recipient arrays always correspond to the same maps.
      const key = `${stored.sender}\u0000${stored.topic.normalize('NFC').toLowerCase()}`;
      const group = competing.get(key) ?? { sender: stored.sender, owners: new Map() };
      if (!group.owners.has(stored.recipient)) group.owners.set(stored.recipient, map.id);
      competing.set(key, group);
    }
  }

  for (const [id, stored] of states) {
    if (!inScope(stored.sender) && !inScope(stored.recipient)) continue;
    // (2c) With a limited scope exactly ONE participant may be in scope: the out-of-scope
    // address is redacted (the field is omitted) so no foreign address leaks, in text or JSON.
    const names = { ...(inScope(stored.sender) ? { sender: stored.sender } : {}), ...(inScope(stored.recipient) ? { recipient: stored.recipient } : {}) };
    if (!TERMINAL.includes(stored.status)) {
      push('handoff_incomplete', { ...names, operation_id: id }, `Handoff operation is not terminal (status: ${stored.status}).`);
    }
    if (stored.status !== 'complete') continue;
    if (inScope(stored.recipient)) for (const note of stored.selected_notes ?? []) {
      if (!note || typeof note.path !== 'string') continue;
      const copyParts = [...stored.recipient.split('/'), 'notes', '.handoff', id, ...note.path.split('/')];
      const badAncestor = unsafeAncestor(copyParts);
      if (badAncestor) { push('unsafe_path', { path: badAncestor }, 'unsafe or symlinked handoff copy path ancestor.'); continue; }
      const copy = join(AGENTS_ROOT, ...copyParts);
      const found = stat(copy);
      if (found?.isSymbolicLink()) push('unsafe_path', { path: rel(copy) }, 'unsafe or symlinked handoff copy path.');
      else if (!found || !found.isFile()) push('handoff_copy_missing', { ...(inScope(stored.sender) ? { sender: stored.sender } : {}), recipient: stored.recipient, operation_id: id, path: `${rel(dirname(copy))}/` }, 'A recorded selected copy under the recipient notes .handoff directory is missing.');
    }
    // Source-hash divergence is only decidable where the sender's originals are in scope.
    if (inScope(stored.sender)) for (const note of stored.selected_notes ?? []) {
      if (!note || typeof note.path !== 'string' || !HASH.test(note.sha256 ?? '')) continue;
      const notePath = `${stored.sender}/notes/${note.path}`;
      const badNote = unsafeAncestor([...stored.sender.split('/'), 'notes', ...note.path.split('/')]);
      if (badNote) push('unsafe_path', { sender: stored.sender, operation_id: id, path: badNote }, 'unsafe or symlinked sender note path ancestor.');
      else {
        const result = sourceHash(stored.sender, note.path);
        if (result === 'unsafe') push('unsafe_path', { sender: stored.sender, operation_id: id, path: notePath }, 'unsafe or symlinked sender note path.');
        else if (typeof result !== 'string' || result !== note.sha256) push('source_hash_mismatch', { sender: stored.sender, operation_id: id, path: notePath }, 'The sender original note is missing or its sha256 no longer matches the recorded manifest hash.');
      }
    }
  }

  // Portable copy directories without a manifest: evidence exists, private state does not.
  // Ordering (2a): the ancestor check runs before the deeper stat.
  for (const recipient of nodes) {
    const parts = [...recipient.split('/'), 'notes', '.handoff'], dir = join(AGENTS_ROOT, ...parts);
    const bad = unsafeAncestor(parts);
    if (bad) { push('unsafe_path', { path: bad }, 'unsafe or symlinked handoff copy directory ancestor.'); continue; }
    const found = stat(dir);
    if (!found) continue;
    if (found.isSymbolicLink() || !found.isDirectory()) { push('unsafe_path', { path: rel(dir) }, 'unsafe or symlinked handoff copy directory.'); continue; }
    let copyEntries;
    try { copyEntries = readdirSync(dir, { withFileTypes: true }); } catch { failRead('a handoff copy directory', dir); }
    for (const entry of copyEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !UUID.test(entry.name)) continue;
      if (!states.has(entry.name) && !invalidIds.has(entry.name)) push('private_state_absent', { recipient, operation_id: entry.name, path: `${rel(join(dir, entry.name))}/` }, ABSENT_DETAIL);
    }
  }

  for (const group of competing.values()) {
    if (group.owners.size < 2) continue;
    const recipients = [...group.owners.keys()];
    // Pairwise by construction: recipients[i] and operation_id[i] come from the same map.
    push('competing_owners', { sender: group.sender, recipient: recipients, operation_id: recipients.map((r) => group.owners.get(r)) },
      'Two or more complete owner maps under one sender name different specialists for the same area; a human decides the active owner.');
  }

  findings.sort((a, b) => CODES.indexOf(a.code) - CODES.indexOf(b.code) || String(a.path ?? '').localeCompare(String(b.path ?? '')));
  const ids = safeAddress(scope ?? '') ? { address: scope } : {};
  const result = { scope, findings };
  if (jsonRequested(args)) emitJson(result);
  else {
    if (!findings.length) console.log(scope ? `No handoff findings for "${scope}" or its descendants.` : 'No handoff findings.');
    else for (const f of findings) {
      const fields = [f.sender && `sender=${f.sender}`, f.recipient && `recipient=${f.recipient}`,
        f.specialist && `specialist=${f.specialist}`, f.parent && `parent=${f.parent}`,
        f.operation_id && `operation=${Array.isArray(f.operation_id) ? f.operation_id.join(',') : f.operation_id}`,
        f.path && `path=${f.path}`].filter(Boolean).join(' ');
      console.log(`${f.code} (${f.severity}): ${f.detail}${fields ? ` [${fields}]` : ''}`);
    }
    const counts = CODES.map((code) => [code, findings.filter((f) => f.code === code).length]).filter(([, n]) => n)
      .map(([code, n]) => `${code}=${n}`).join(', ');
    console.log(`diagnose: ${findings.length} finding(s)${counts ? `: ${counts}` : ''}.`);
  }
  // #41 convention: an explicit machine outcome; findings keep the process exit nonzero (4).
  observeOutcome({ type: 'machine_outcome', document: { outcome: 'success', reason_code: findings.length ? 'diagnostics_findings_present' : 'diagnostics_ok',
    exit_code: findings.length ? 4 : 0, work_started: false, partial: false, paid_stage: 'not_started', ids,
    ...(findings.length ? { findings } : {}), safe_next_action: findings.length ? 'review_findings_no_automatic_fix' : 'none' } });
  if (findings.length) die('', 4);
  return result;
}
