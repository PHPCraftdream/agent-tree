// events/key.js — creation and cold load of the tree-local cursor key stored
// at `_meta/events-key.json`. The key authenticates every events cursor, so
// this file is trusted material: it is NEVER read or written through a
// substituted symlink or other non-regular file, and its parent service
// directory (`_meta`) is verified as a REAL directory before every read and
// create — fail closed with a generic diagnostic instead of following any
// link (issue #41 review). Concurrent first use is resolved by exclusive
// publication (hard-link of a `wx` temp file, the same primitive
// `publishExclusive` uses): the losing creator adopts the winner's already
// published key, so cursors issued by either process stay valid. True
// corruption fails closed.
import { closeSync, constants as fsConstants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { EngineDie, die } from '../foundation/state.js';
import { EVENTS_KEY_PATH, ensureServiceParent, verifyServiceParent, noFollowIdentityProven } from './capture.js';

// Kernel-level no-follow where the platform offers it; on platforms without
// O_NOFOLLOW the lstat/fstat identity bracket is the boundary — and where
// even that cannot prove identity (dev/ino both 0), the open fails closed.
const O_NOFOLLOW = fsConstants?.O_NOFOLLOW;
const KEY_READ_FLAGS = O_NOFOLLOW !== undefined ? (fsConstants.O_RDONLY | O_NOFOLLOW) : 'r';

// Re-exported so a regression can point the key at a temp directory without a
// real `.agents`; the default is the production path.
let eventsKeyPath = EVENTS_KEY_PATH;

// Exclusive publication of the tree-local key, seam-injectable for tests:
// `keyPath` is the published file, `publish(temp, keyPath)` returns true when
// THIS process won publication and false when another creator's key was
// already published (EEXIST) — the losing creator must then adopt the winner.
export function linkPublish(temp, keyPath) {
  try {
    linkSync(temp, keyPath); // exclusive create — same primitive as publishExclusive
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
    return false; // someone else won (or the name is occupied by a directory): adopt/verify, never overwrite
  }
}
let eventsKeyDeps = { keyPath: EVENTS_KEY_PATH, publish: linkPublish };
export function setEventsKeyDepsForTests({ keyPath, publish } = {}) {
  const previous = eventsKeyDeps;
  eventsKeyPath = keyPath ?? EVENTS_KEY_PATH;
  eventsKeyDeps = { keyPath: eventsKeyPath, publish: publish ?? previous.publish };
  return () => { eventsKeyDeps = previous; eventsKeyPath = EVENTS_KEY_PATH; };
}

function refuseUnprobeable() {
  // The key path's availability could not even be determined (EACCES or other
  // I/O error on the probe). That is not "first use": fail closed generically
  // rather than guessing the key is missing and creating over it.
  die('Refused: the state of _meta/events-key.json could not be determined (the service path was not readable) — '
    + 'the key is never created or replaced on an uncertain probe. Check the _meta service directory and retry.', 2);
}

function refuseParent() {
  // Generic: no absolute path, no raw filesystem error prose.
  die('Refused: the events key\'s service directory (_meta) is missing, not a real directory, or a substituted link — '
    + 'the key is never read or created through it. Restore the _meta service directory.', 2);
}

// The TOCTOU boundary: lstat refuses any symlink/non-regular BEFORE the open
// (O_NOFOLLOW closes the kernel-level race where supported), and fstat
// confirms the opened fd is still a regular file. Identity is PROVEN only
// when the kernel refused links at open, or dev/ino match and are
// meaningful; a platform where dev/ino degenerate to 0 and O_NOFOLLOW is
// unavailable cannot prove no-follow and fails closed.
function identityProven(before, after) {
  return noFollowIdentityProven(before, after, O_NOFOLLOW !== undefined); // shared decision with capture.js
}

function openKeyRegular(path) {
  let before = null;
  try { before = lstatSync(path); } catch { return null; } // ENOENT and unreadable paths alike: no trusted key here
  if (before.isSymbolicLink() || !before.isFile()) return null; // refused: never follow
  const fd = openSync(path, KEY_READ_FLAGS);
  try {
    const after = fstatSync(fd);
    if (!identityProven(before, after)) { closeSync(fd); return null; }
    const chunks = [];
    const buf = Buffer.alloc(4096);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { closeSync(fd); }
}

function readEventsKey(path) {
  let stored = null;
  const text = openKeyRegular(path);
  if (text !== null) { try { stored = JSON.parse(text); } catch { /* fall through */ } }
  if (stored && /^[0-9a-f]{32}$/.test(stored.tree_id ?? '') && /^[0-9a-f]{64}$/.test(stored.key ?? '')) {
    return stored;
  }
  // Fail closed: without a trusted key no cursor can be authenticated. A
  // symlinked or non-regular key file is refused exactly like a corrupt one —
  // its content is never followed. Generic diagnostic: no absolute path, no
  // raw filesystem error prose.
  die('Refused: _meta/events-key.json is unreadable or not a valid events key — cursors cannot be authenticated. '
    + 'Restore the file, or delete it (that invalidates every existing cursor).', 2);
}

// Creates or loads the tree key. The key's parent service directory is
// verified BEFORE any lstat/open through it. Concurrent first use is resolved
// by the exclusive publication: the losing creator loads the winner's already
// published key, so cursors issued by either process stay valid. True
// corruption fails closed. Exported as a test seam.
export function loadEventsKey() {
  const { keyPath, publish } = eventsKeyDeps;
  // The parent comes first: a symlinked or non-directory `_meta` is refused
  // generically before any path component beneath it is touched.
  const parent = dirnameOf(keyPath);
  if (verifyServiceParent(parent) === false) refuseParent();
  // An EXISTING key occupant — regular file, symlink, directory, anything —
  // goes straight through readEventsKey: a real regular file is validated and
  // loaded; a symlink or other non-regular file fails closed without being
  // followed. ONLY an ENOENT probe means first use: any other probe error
  // (EACCES, ...) is fail-closed generically, never converted into a creation
  // that could overwrite an unreadable key.
  let present = true;
  try { lstatSync(keyPath); } catch (error) {
    if (error.code !== 'ENOENT') refuseUnprobeable();
    present = false;
  }
  if (present) return readEventsKey(keyPath);
  const key = { tree_id: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex') };
  try {
    if (!ensureServiceParent(parent)) refuseParent();
    const temp = `${keyPath}.${randomUUID()}.tmp`;
    let owned = false;
    try {
      writeFileSync(temp, JSON.stringify(key) + '\n', { flag: 'wx' });
      owned = true;
      if (publish(temp, keyPath)) return key; // this process won publication
      // The winning creator's key is the tree's key — but only if it is a
      // real regular file; a directory/symlink occupant is refused, never followed.
      return readEventsKey(keyPath);
    } finally {
      if (owned) try { unlinkSync(temp); } catch { /* already unlinked or never linked */ }
    }
  } catch (error) {
    if (error instanceof EngineDie) throw error; // the fail-closed refusals above
    // Generic diagnostic: no absolute service path, no raw filesystem error prose.
    die('Refused: the events key could not be created under _meta (the tree\'s service directory was not writable). '
      + 'Check the _meta directory, or delete _meta/events-key.json if present and retry.', 2);
  }
}

function dirnameOf(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i === -1 ? '.' : p.slice(0, i);
}
