// Low-level safe filesystem helpers for the settings layer: regular-file
// checks, symlink refusals, hashing, and atomic writes with unique temp
// files. Every write refuses a symlink/non-regular target BEFORE touching it.
import { lstatSync, readFileSync, openSync, writeFileSync, closeSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { die } from '../lib/foundation/state/errors.js';

const DEFAULT_WRITE_OPS = { lstatSync, openSync, writeFileSync, closeSync, renameSync, unlinkSync };
const TEMP_ATTEMPTS = 5;

// Accepts a string (UTF-8) or Buffer; lowercase hex digest.
export function sha256(value) {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return createHash('sha256').update(data).digest('hex');
}

// Stats or null ONLY for clean absence; any other error is rethrown so a
// permission problem is never mistaken for "not there".
export function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Absent is fine (returns null); a symlink or non-regular existing target is
// refused before any read or write reaches it.
export function assertRegularTarget(path, what) {
  const info = lstatOrNull(path);
  if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
    die(`Refused: ${what} at ${path} is a symbolic link or not a regular file; no files changed.`, 1);
  }
  return info;
}

export function assertPlainDir(path, what) {
  const info = lstatOrNull(path);
  if (info !== null && (info.isSymbolicLink() || !info.isDirectory())) {
    die(`Refused: ${what} at ${path} is a symbolic link or not a directory; no files changed.`, 1);
  }
  return info;
}

// UTF-8 text of a proven-regular file, or null when absent.
export function readRegularText(path, what, readImpl = readFileSync) {
  if (lstatOrNull(path) === null) return null;
  assertRegularTarget(path, what);
  try {
    return readImpl(path, 'utf8');
  } catch (error) {
    return die(`Refused: ${what} at ${path} could not be read: ${error.message}`, 1);
  }
}

// Atomic write via a UNIQUE sibling temp file created exclusively ('wx'),
// then renamed over the target. The caller ensures the parent directory
// exists. `deps` is a test seam; the defaults are the real fs functions.
export function writeTextAtomicSafe(filePath, text, { mode = 0o600, deps } = {}) {
  if (typeof text !== 'string') throw new TypeError('writeTextAtomicSafe requires a string');
  const ops = deps || DEFAULT_WRITE_OPS;
  const info = lstatOrNull(filePath);
  if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
    die(`Refused: the write target at ${filePath} is a symbolic link or not a regular file; no files changed.`, 1);
  }
  let fd = null;
  let tempPath = '';
  let created = false;
  try {
    for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
      tempPath = `${filePath}.${process.pid}.${attempt}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        fd = ops.openSync(tempPath, 'wx', mode);
        created = true;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (!created) {
      return die(`Refused: could not create a unique temporary file for ${filePath}.`, 1);
    }
    ops.writeFileSync(fd, text, 'utf8');
    ops.closeSync(fd);
    fd = null;
    ops.renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== null) { try { ops.closeSync(fd); } catch { /* already closed */ } }
    if (created) { try { ops.unlinkSync(tempPath); } catch { /* best effort */ } }
    throw error;
  }
}

// Remove a proven-regular file; absent returns false, existing symlink or
// non-file is refused (never unlinked through).
export function removeRegularFile(path, what) {
  const info = lstatOrNull(path);
  if (info === null) return false;
  assertRegularTarget(path, what);
  unlinkSync(path);
  return true;
}
