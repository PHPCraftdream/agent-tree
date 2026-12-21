// events/capture.js — best-effort append of SAFE tree events to the local
// journal `_meta/events.jsonl`, plus the tree-local mutex the append and the
// cold page read (`read.js`) share. Never throws, never retries the producing
// operation: at-most-once capture, at-least-once nothing (see events.md).
//
// Symlink/no-follow discipline (issue #41 review): the journal path and the
// `_meta` parent are NEVER deliberately followed through a substituted link.
// Every open is bracketed `lstat -> open -> fstat`: the path-level lstat
// refuses a symlink or a non-regular file outright, and the fd-level fstat
// must re-identify that same file before anything is written. Where the
// platform offers it (POSIX), `O_NOFOLLOW` is added to the open flags so the
// KERNEL closes the lstat->open race, and a passing fstat.isFile() is then
// sufficient. HONEST BOUNDARY: on platforms without O_NOFOLLOW (Windows), the
// two-stat bracket is all Node can offer — it proves identity only when
// dev/ino are meaningful, so a DEGENERATE identity (dev and ino both 0) fails
// closed rather than silently trusting the bracket, and even a proven bracket
// cannot rule out a kernel-level same-inode swap that Node cannot observe.
// This is best-possible within Node's APIs, not absolute prevention. The
// append stays silent for the producer (best-effort drop) and for the product
// in general; an opt-in test seam can emit one marked failure-only diagnostic
// line on stderr (see setEventsAppendDiagnosticsForTests). The reader refuses
// diagnostically (`read.js`).
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, writeSync, readSync,
  constants as fsConstants,
} from 'node:fs';
import { join, dirname, resolve as pathResolve } from 'node:path';
import { META_ROOT, MutexTimeoutError } from '../foundation/state.js';
import { withRootMutex } from '../coordination/locks-core.js';
import { validateField, KIND_FIELDS, REQUIRED_FIELDS } from './schema.js';

export const EVENTS_PATH = join(META_ROOT, 'events.jsonl');
export const EVENTS_KEY_PATH = join(META_ROOT, 'events-key.json');

// --- tree-local mutex (one short hold for append and snapshot read) ----------
// A torn concurrent append would otherwise be counted/skipped by a page read
// and permanently missed after completion; serializing both sides closes that.
// Contention is retried a SMALL, bounded number of times — only lock
// acquisition timeouts (MutexTimeoutError, thrown BEFORE the callback ever
// runs) are retried, so a performed write or producer operation is never
// re-run. On exhaustion the append keeps its best-effort swallow (the event is
// dropped, the producer never learns) and the reader refuses loudly (exit 7)
// rather than reading an inconsistent snapshot. Any non-lock filesystem error
// reaches the caller unchanged: the append swallows it, the reader surfaces it.
const EVENTS_MUTEX = 'events-journal';
export const EVENTS_MUTEX_ATTEMPTS = 3;
let eventsMutexFn = (fn) => withRootMutex(EVENTS_MUTEX, fn);
export function setEventsMutexDepsForTests({ mutex } = {}) {
  const previous = eventsMutexFn;
  eventsMutexFn = mutex || ((fn) => withRootMutex(EVENTS_MUTEX, fn));
  return () => { eventsMutexFn = previous; };
}
// Runs `fn` under the events mutex. Retries ONLY lock-acquisition timeouts;
// `onExhausted(lastError)` decides the bounded-exhaustion outcome. The optional
// `onAttempt(n)` observer receives the 1-based attempt number for diagnostics.
export function runUnderEventsMutex(fn, onExhausted, onAttempt = null) {
  let lastError = null;
  for (let attempt = 0; attempt < EVENTS_MUTEX_ATTEMPTS; attempt++) {
    onAttempt?.(attempt + 1);
    try {
      return eventsMutexFn(fn);
    } catch (error) {
      if (!(error instanceof MutexTimeoutError)) throw error; // not a lock timeout: caller decides
      lastError = error; // thrown before fn ran — nothing was ever performed, retry is safe
    }
  }
  return onExhausted(lastError);
}

// --- journal path (test seam so regressions never touch a real .agents) ------
let eventsJournalPath = EVENTS_PATH;
export function setEventsJournalPathForTests(path) {
  const previous = eventsJournalPath;
  eventsJournalPath = path ?? EVENTS_PATH;
  return () => { eventsJournalPath = previous; };
}
// The journal's parent directory (in production: META_ROOT itself — the tree's
// service directory; in tests: the temp directory the seam points at).
function journalRoot() { return dirname(eventsJournalPath); }

// --- no-follow open helpers --------------------------------------------------
const O_NOFOLLOW = fsConstants?.O_NOFOLLOW;
// Flags for an append-mode open; O_NOFOLLOW closes the kernel-level
// lstat->open symlink race where the platform supports it.
const APPEND_FLAGS = O_NOFOLLOW !== undefined
  ? (fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW)
  : 'a';
const READ_FLAGS = O_NOFOLLOW !== undefined ? (fsConstants.O_RDONLY | O_NOFOLLOW) : 'r';
// Read-write open for in-place fixes (same no-follow bracketing).
const RDRW_FLAGS = O_NOFOLLOW !== undefined ? (fsConstants.O_RDWR | O_NOFOLLOW) : 'r+';

// Same-file identity, and whether it can be PROVEN. The shared no-follow
// decision helper for every open in this module (journal append, newline
// repair, snapshot read) and for key.js:
//   - kernel nofollow (O_NOFOLLOW): the open itself refused a symlink, so a
//     regular-file fstat is sufficient;
//   - otherwise the lstat/fstat pair must match on dev AND ino, and the pair
//     must be MEANINGFUL — a degenerate dev/ino (both 0, seen on some
//     platforms/filesystems) proves nothing, so the decision fails closed.
// Exported as a PURE test seam (`kernelNoFollow` injected) so the fail-closed
// decision for missing identity is pinned without touching a filesystem.
export function noFollowIdentityProven(before, after, kernelNoFollow) {
  if (kernelNoFollow) return after.isFile();
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && !(before.dev === 0 || before.ino === 0);
}
function identityProven(before, after) {
  return noFollowIdentityProven(before, after, O_NOFOLLOW !== undefined);
}

// Generic service-path verification, shared with key.js: the journal/key
// parent is never followed through a substituted link at ANY level — not just
// the `_meta` leaf. An ancestor chain (e.g. a symlinked AGENTS_ROOT or a
// linked `_meta`) that is not entirely real directories refuses.
// `verifyServiceParent(dir)` — true when every existing component of `dir`
// (volume root up to and including the leaf) is a REAL directory (lstat, no
// symlink), false when any existing component is a symlink / non-directory /
// unreadable, null when only the LEAF is missing (the caller may create it).
export function verifyServiceParent(dir) {
  const abs = pathResolve(dir);
  const chain = [];
  for (let p = abs; ; p = dirname(p)) { chain.push(p); if (dirname(p) === p) break; } // volume root terminates
  chain.reverse();
  for (let i = 0; i < chain.length; i++) {
    let st = null;
    try { st = lstatSync(chain[i]); } catch (error) {
      if (error.code !== 'ENOENT') return false; // unreadable ancestor: refused, not guessed
      return i === chain.length - 1 ? null : false; // missing leaf is creatable; a missing ancestor is not
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false; // refused: never follow
  }
  return true;
}

// `ensureServiceParent(dir)` — create a missing parent and re-verify it after
// creation (mkdirSync could resolve through a race); false when refused.
export function ensureServiceParent(dir) {
  const safe = verifyServiceParent(dir);
  if (safe === true) return true;
  if (safe === false) return false; // symlinked or non-directory parent: never follow
  try { mkdirSync(dir, { recursive: true }); } catch { return false; }
  return verifyServiceParent(dir) === true;
}

function journalRootSafe() {
  return verifyServiceParent(journalRoot());
}

function ensureJournalRoot() {
  return ensureServiceParent(journalRoot());
}

// Bracketed open of an EXISTING regular file (no symlink, no other kind).
// Returns the fd, or null when the path is missing (`missingOk`) or refused.
// The fstat after open is the TOCTOU boundary: it must still be a regular
// file AND re-identify the file the lstat saw (identityProven above — failing
// closed when no kernel nofollow exists and dev/ino cannot prove identity),
// else the fd is closed and refused.
function openRegularNoFollow(path, flags, { missingOk = true } = {}) {
  let before = null;
  // The catch below runs only when the file vanishes between the caller's own lstat and this one.
  try { before = lstatSync(path); } catch (error) { /* node:coverage ignore next 3 */
    if (error.code === 'ENOENT' && missingOk) return null;
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile()) return null; // refused: never follow
  const fd = openSync(path, flags);
  let after = null;
  try { after = fstatSync(fd); } catch (error) { try { closeSync(fd); } catch { /* already closed */ } throw error; }
  if (!identityProven(before, after)) { closeSync(fd); return null; }
  return fd;
}

// After a crash-torn unterminated tail, start the new record on a FRESH line:
// the bad tail is preserved and forever skipped by readers, never fused with
// later records. Best-effort: any refusal (including an unprovable identity —
// the same strict `identityProven` bracket as the append) leaves the tail
// as-is.
function ensureFileEndsInNewline() {
  let size = 0;
  try { size = lstatSync(eventsJournalPath).size; } catch { return; }
  if (!size) return;
  const fd = openRegularNoFollow(eventsJournalPath, RDRW_FLAGS);
  if (fd === null) return;
  try {
    const buf = Buffer.alloc(1);
    readSync(fd, buf, 0, 1, size - 1);
    if (buf[0] !== 0x0a) writeSync(fd, Buffer.from('\n'), 0, 1, size);
  } finally { closeSync(fd); }
}

function appendJournalRow(row, obs) {
  obs.stage = 'journal-root';
  if (!ensureJournalRoot()) return false; // symlinked/non-directory parent: drop, never follow
  obs.stage = 'journal-newline';
  ensureFileEndsInNewline();
  // Path-level refusal BEFORE the open (O_NOFOLLOW is not available on every
  // platform): an existing symlink or non-regular occupant of the journal
  // name — e.g. a legacy root node — is a silent drop, never followed. A
  // MISSING path falls through: openSync creates a regular file.
  obs.stage = 'journal-lstat';
  let existing = null;
  try { existing = lstatSync(eventsJournalPath); } catch (error) {
    if (error.code !== 'ENOENT') return false;
  }
  if (existing) {
    obs.stage = 'journal-existing';
    if (existing.isSymbolicLink() || !existing.isFile()) return false;
    // Without kernel nofollow, a DEGENERATE dev/ino on the existing file proves
    // nothing about what the open will resolve to: drop instead of trusting it.
    if (O_NOFOLLOW === undefined && (existing.dev === 0 || existing.ino === 0)) { obs.stage = 'journal-identity'; return false; }
  }
  obs.stage = 'journal-open';
  const fd = openSync(eventsJournalPath, APPEND_FLAGS);
  try {
    obs.stage = 'journal-fstat';
    const after = fstatSync(fd);
    if (existing) {
      // The opened fd must re-identify the file the lstat saw (a symlink swap
      // between lstat and open — possible where O_NOFOLLOW is unavailable —
      // fails this and is dropped, never written through).
      obs.stage = 'journal-identity';
      if (!identityProven(existing, after)) return false;
    } else {
      // Creation race: the path may have been created (or substituted) between
      // the ENOENT lstat and the open. Re-lstat the path NOW and require it to
      // re-identify the opened fd; a symlink or non-regular occupant, or any
      // unprovable identity, drops the event without writing.
      obs.stage = 'journal-created';
      let created = null;
      try { created = lstatSync(eventsJournalPath); } catch { return false; }
      if (created.isSymbolicLink() || !identityProven(created, after)) return false;
    }
    obs.stage = 'journal-write';
    writeSync(fd, Buffer.from(JSON.stringify(row) + '\n'));
    obs.stage = 'journal-close';
  } finally { closeSync(fd); }
  return true;
}

// --- failure-only append diagnostics (flake log) -----------------------------
// Opt-in only: the product append stays silent on every outcome. The
// concurrent-first-use contract test enables this seam in its worker process so
// a rare failure leaves ONE marked JSON line in the CI log. When enabled, cheap
// in-memory observations are collected for every valid append attempt and the
// line is written only when that attempt actually fails (a lock/journal error,
// a refusal inside the journal body, or mutex exhaustion). A successful append
// and a caller-contract drop (unknown kind, a missing/invalid/hostile field —
// nothing was attempted) stay silent. The report never carries paths, keys,
// error prose, or unvalidated caller text: stage/outcome come from closed sets,
// `code` must be in the closed SAFE_ERROR_CODES allowlist (anything else is
// reported as null), `run` is the already-validated rundash value, and the rest
// is platform/node/pid worker context.
let flakeDiagnosticsEnabled = false;
export function setEventsAppendDiagnosticsForTests(enabled = true) {
  const previous = flakeDiagnosticsEnabled;
  flakeDiagnosticsEnabled = enabled === true;
  return () => { flakeDiagnosticsEnabled = previous; };
}
const FLAKE_PREFIX = '[agent-tree] events-append-flake';
const SAFE_ERROR_CODES = new Set([
  'EACCES', 'EAGAIN', 'EBUSY', 'EEXIST', 'EINTR', 'EINVAL', 'EIO', 'EISDIR',
  'EMFILE', 'ENFILE', 'ENOENT', 'ENOMEM', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY',
  'EPERM', 'EROFS', 'ETIMEDOUT', 'EXDEV', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE',
]);
function msSince(since) {
  return Math.round(Number(process.hrtime.bigint() - since) / 1e4) / 100;
}
function safeErrorCode(error) {
  const code = error?.code;
  return typeof code === 'string' && SAFE_ERROR_CODES.has(code) ? code : null;
}
function reportAppendFailure(obs) {
  const report = {
    marker: 'events-append-flake',
    stage: obs.stage,
    outcome: obs.outcome,
    attempt: obs.attempt,
    body_entered: obs.bodyEntered,
    wait_ms: obs.bodyWaitMs,
    elapsed_ms: msSince(obs.started),
    code: obs.code,
    kind: obs.kind,
    run: obs.run,
    platform: process.platform,
    node: Number(process.versions.node.split('.')[0]),
    pid: process.pid,
  };
  try { console.error(`${FLAKE_PREFIX} ${JSON.stringify(report)}`); } catch { /* diagnostics never break the best-effort append */ }
}

// Best-effort append. NEVER throws, NEVER retries the producing operation:
// mutex contention is retried at the LOCK-ACQUISITION level only (the callback
// has not run on a MutexTimeoutError), and exhaustion or any other failure
// drops the event silently — the command that caused it must not learn about
// it, and nothing is ever re-run to recover a lost line. A journal path that
// exists as a directory/symlink/other non-regular file (e.g. a legacy root
// node of that name) is a silent drop, never followed. A failure after the
// schema gate stays silent unless the opt-in test seam enabled the one marked
// diagnostics line above (never a path).
export function appendEvent(kind, fields) {
  const allowed = KIND_FIELDS[kind];
  const required = REQUIRED_FIELDS[kind];
  if (!allowed || !required) return false;
  let row = null;
  try {
    row = { t: new Date().toISOString(), kind };
    for (const [name, type] of Object.entries(allowed)) {
      const value = validateField(type, fields?.[name]);
      if (value !== null) row[name] = value;
    }
    // Required address/result evidence: an event without it is not an event.
    if (!required.every((name) => row[name] !== undefined)) return false;
  } catch {
    return false; // caller-contract drop: silent as before, nothing was attempted
  }
  const obs = {
    kind,
    run: typeof row.run === 'string' ? row.run : null,
    stage: 'mutex',
    outcome: 'error',
    attempt: 0,
    bodyEntered: false,
    bodyWaitMs: null,
    code: null,
    started: process.hrtime.bigint(),
  };
  try {
    const appended = runUnderEventsMutex(
      () => {
        obs.bodyEntered = true;
        obs.bodyWaitMs = msSince(obs.started);
        return appendJournalRow(row, obs);
      },
      () => { obs.outcome = 'exhausted'; return false; }, // exhausted: drop, best-effort
      (attempt) => { obs.attempt = attempt; },
    );
    if (appended === true) return true;
    if (obs.bodyEntered) obs.outcome = 'refused';
    if (flakeDiagnosticsEnabled) reportAppendFailure(obs);
    return false;
  } catch (error) {
    obs.outcome = 'error';
    obs.code = safeErrorCode(error);
    if (flakeDiagnosticsEnabled) reportAppendFailure(obs);
    return false; // unwritable _meta — the command that caused the event must not learn about it
  }
}

// Snapshot of the journal's complete line list, used by the cold page read.
// Refuses (returns null) instead of following a symlinked or non-regular
// journal path — `read.js` turns that into a diagnostic refusal; an absent
// journal is an empty page, never a link traversal.
export function journalLines() {
  const safe = journalRootSafe();
  if (safe === false) return null; // the parent directory itself is a symlink/non-directory
  let st = null;
  try { st = lstatSync(eventsJournalPath); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null; // refused: never follow
  const fd = openRegularNoFollow(eventsJournalPath, READ_FLAGS, { missingOk: false });
  if (fd === null) return null; // relinked/raced between lstat and open: refuse
  try {
    const chunks = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text === '' ? [] : text.split('\n').filter((line, i, all) => !(i === all.length - 1 && line === ''));
  } finally { closeSync(fd); }
}
