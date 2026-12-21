// markdown/snapshot-fs.js — the no-follow filesystem primitives behind the
// Markdown snapshot store (issue #78 review). Every fs/identity call goes
// through the mutable `snapshotFsDeps` seam at call time so regressions can
// inject deterministic failures; production bindings are the real node:fs
// functions and the shared `noFollowIdentityProven` decision helper.
//
// Discipline (mirrors events/capture.js): a target is read only through an
// opened descriptor AFTER identity is proven; target/temp/parent identities
// are re-verified before a rename; the temp file is created exclusively and
// privately (O_EXCL, mode 0o600, O_NOFOLLOW where the kernel offers it) and
// is cleaned up only when its identity still proves it is OURS.
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { noFollowIdentityProven } from '../lib/events/capture.js';

export class MarkdownSnapshotError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'MarkdownSnapshotError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// Test seam: every fs/identity call resolves through this object AT CALL TIME.
export const snapshotFsDeps = {
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  openSync,
  fstatSync,
  closeSync,
  identityProven: noFollowIdentityProven,
};

const O_NOFOLLOW = fsConstants?.O_NOFOLLOW;
// Kernel-level no-follow where the platform offers it; without O_NOFOLLOW the
// lstat/fstat identity bracket is the boundary (fails closed on degenerate
// dev/ino — see noFollowIdentityProven).
const KERNEL_NO_FOLLOW = O_NOFOLLOW !== undefined;
const READ_FLAGS = KERNEL_NO_FOLLOW ? (fsConstants.O_RDONLY | O_NOFOLLOW) : 'r';
// Private exclusive temp create: O_EXCL refuses an existing occupant (so we
// never clobber a foreign file), mode 0o600 keeps it private, and O_NOFOLLOW
// closes the kernel-level symlink race where supported.
const TEMP_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
  | (KERNEL_NO_FOLLOW ? O_NOFOLLOW : 0);

export function unsafePath(message) {
  return new MarkdownSnapshotError('unsafe_path', message);
}

export function isMissingError(error) {
  return error !== null && typeof error === 'object' && error.code === 'ENOENT';
}

// lstat (never stat — following a link is never acceptable here). ENOENT
// means "absent"; every other probe failure is surfaced, never guessed.
export function statEntry(path) {
  try {
    return snapshotFsDeps.lstatSync(path);
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

// The path must be a REAL directory if it exists at all; missing is the
// caller's decision (null), a symlink or other kind is refused outright.
export function requireDirectory(path, what) {
  const entry = statEntry(path);
  if (entry === null) return null;
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw unsafePath(`${what} exists but is a symlink or not a directory`);
  }
  return entry;
}

export function requireRegularFile(path, what) {
  const entry = statEntry(path);
  if (entry === null) return null;
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw unsafePath(`${what} exists but is a symlink or not a regular file`);
  }
  return entry;
}

// Same-directory identity, failing closed: both sides must be real
// directories with matching, MEANINGFUL dev/ino (a degenerate identity
// proves nothing and is never accepted — same convention as capture.js).
export function sameDirectoryIdentity(left, right) {
  return left !== null && right !== null
    && left.isDirectory() && right.isDirectory()
    && !left.isSymbolicLink() && !right.isSymbolicLink()
    && left.dev === right.dev && left.ino === right.ino
    && left.dev !== 0 && left.ino !== 0;
}

// Re-verify a set of directory identities before a rename: entries is an
// array of `[path, expectedEntry, what]`; each must still be the SAME real
// directory, or the publication is refused without touching anything.
export function assertSameDirectories(entries) {
  for (const [path, expectedEntry, what] of entries) {
    const current = requireDirectory(path, what);
    if (!sameDirectoryIdentity(expectedEntry, current)) {
      throw unsafePath('snapshot directory path changed');
    }
  }
}

// Read a regular file with the full no-follow bracket, NEVER through the
// path itself:
//   1. lstat refuses any symlink/non-regular file up front;
//   2. open (O_NOFOLLOW where available) — an ELOOP means the path became a
//      symlink between lstat and open and is refused, never followed;
//   3. fstat on the fd must re-identify the lstat BEFORE anything is read;
//   4. the caller-supplied `verifyPath()` recheck (parent directory
//      identity) runs BEFORE the read;
//   5. the path is re-lstat'd and must re-identify the opened fd — with
//      kernelNoFollow=false so matching dev/ino are demanded even on POSIX
//      for this path-vs-fd same-file comparison;
//   6. only then is the fd read (`readFileSync(fd)` descriptor overload).
export function readRegularFileNoFollow(file, what, verifyPath) {
  const before = requireRegularFile(file, what);
  if (before === null) return null;
  let fd;
  try {
    fd = snapshotFsDeps.openSync(file, READ_FLAGS);
  } catch (error) {
    if (error && error.code === 'ELOOP') throw unsafePath(`${what} became a symbolic link`);
    throw error;
  }
  try {
    const opened = snapshotFsDeps.fstatSync(fd);
    if (!snapshotFsDeps.identityProven(before, opened, KERNEL_NO_FOLLOW)) {
      throw unsafePath(`${what} changed before it could be read`);
    }
    verifyPath(); // parent directory identity recheck, BEFORE the read
    const current = requireRegularFile(file, what);
    if (current === null || !snapshotFsDeps.identityProven(opened, current, false)) {
      throw unsafePath(`${what} changed before it could be read`);
    }
    const bytes = snapshotFsDeps.readFileSync(fd);
    return { bytes, identity: opened };
  } finally {
    snapshotFsDeps.closeSync(fd);
  }
}

// Create (if absent) and verify a publication directory. Only EEXIST is
// tolerated from mkdir (another creator won the race); ENOENT/EACCES and
// every other error propagate untouched — a missing parent is never silently
// "created" by stepping over the failure. The result must re-verify as a
// REAL directory.
export function ensurePublicationDirectory(path, parents) {
  try {
    snapshotFsDeps.mkdirSync(path, parents ? { recursive: true } : undefined);
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
  }
  const entry = requireDirectory(path, 'a snapshot directory');
  if (entry === null) throw unsafePath('snapshot directory is missing after creation');
  return entry;
}

// Remove a temp file ONLY when its current identity still proves it is ours:
// a null/non-file identity (the fd was never fstat'd) is skipped, and so is
// any path whose occupant was replaced, is a symlink, or is a directory.
// Best-effort by design — cleanup must never mask the original failure.
export function cleanupOwnedTemp(temp, identity) {
  if (identity === null || !identity.isFile()) return;
  try {
    const current = statEntry(temp);
    if (current !== null && snapshotFsDeps.identityProven(identity, current, false)) {
      snapshotFsDeps.unlinkSync(temp);
    }
  } catch {
    // best effort: already gone, or the path could not be probed — never mask the failure
  }
}

// Write bytes to a PRIVATE EXCLUSIVE temp file. The exclusive open is the
// ownership boundary: either we created the path (and only we know its
// identity) or the open fails and nothing was created. The write goes
// through the descriptor (never the path); the post-write fstat must
// re-identify the opened file AND match the byte length, or the write is
// refused. On any failure the fd is closed FIRST (Windows cannot unlink an
// open file) and OUR partial temp is removed by identity — a foreign or
// replaced path is never unlinked, and an unknown identity (fstat failed)
// skips cleanup safely.
export function writePrivateTemp(temp, bytes) {
  const fd = snapshotFsDeps.openSync(temp, TEMP_FLAGS, 0o600);
  let identity = null;
  let result = null;
  let failure = null;
  try {
    identity = snapshotFsDeps.fstatSync(fd);
    if (!identity.isFile()) throw unsafePath('temporary snapshot is not a regular file');
    snapshotFsDeps.writeFileSync(fd, bytes);
    const after = snapshotFsDeps.fstatSync(fd);
    if (!snapshotFsDeps.identityProven(identity, after, false) || after.size !== bytes.length) {
      throw unsafePath('temporary snapshot changed while it was being written');
    }
    result = after;
  } catch (error) {
    failure = error;
  } finally {
    snapshotFsDeps.closeSync(fd);
  }
  if (failure !== null) {
    cleanupOwnedTemp(temp, identity);
    throw failure;
  }
  return result;
}

// The rename-time boundary for the temp file: it must STILL be the same
// regular file we wrote (same identity, same size) immediately before
// publication, or the rename is refused without touching the target.
export function assertTemporarySnapshot(temp, identity, size) {
  const current = requireRegularFile(temp, 'temporary snapshot');
  if (current === null || current.size !== size || !snapshotFsDeps.identityProven(identity, current, false)) {
    throw unsafePath('temporary snapshot path changed before publication');
  }
}
