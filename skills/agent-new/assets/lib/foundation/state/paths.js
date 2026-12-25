// Address, filesystem, and malformed-backend state helpers.
import { join, resolve as pathResolve } from 'node:path';
import { writeFileSync, renameSync, statSync } from 'node:fs';
import { args, die } from './args.js';

// projectDir: where domain work happens — via --add-dir, NOT cwd.
// AGENTS_ROOT defaults to <projectDir>/.agents, a sibling of .claude/;
// --agents-root exists only for sandboxed testing.
// Both resolve ABSOLUTE: a relative --cwd (e.g. "." — plausible from an
// automated router) used to stay relative downstream — the backend's
// --add-dir arg, and the _meta deny glob
// (Read(${AGENTS_ROOT_GLOB}/_meta/**), built in backends/claude.js from
// AGENTS_ROOT_GLOB) then resolved against the AGENT CELL's own cwd instead of
// the caller's, pointing --add-dir nowhere useful and silently voiding the
// one deny rule protecting _meta/ (passports, locks, cost journal).
export const projectDir = args.cwd ? pathResolve(String(args.cwd)) : process.cwd();
export const AGENTS_ROOT = args['agents-root'] ? pathResolve(String(args['agents-root'])) : join(projectDir, '.agents');
export const META_ROOT = join(AGENTS_ROOT, '_meta');
export const CONFIG_PATH = join(META_ROOT, 'config.json');
// Format 7 settings layout: portable tracked config.ktav at the root, private
// (ignored) local.ktav under _meta, and _meta/settings-migration/ for the
// reversible migration record + original-config snapshot.
export const CONFIG_KTAV_PATH = join(AGENTS_ROOT, 'config.ktav');
export const LOCAL_KTAV_PATH = join(META_ROOT, 'local.ktav');
export const SETTINGS_MIGRATION_DIR = join(META_ROOT, 'settings-migration');

export function toGlobPath(p) { return p.replace(/\\/g, '/'); }
export const AGENTS_ROOT_GLOB = toGlobPath(AGENTS_ROOT);

// path.join collapses "..", so "../../../etc/evil" resolves outside
// AGENTS_ROOT (verified). Not exploitable today — only the router supplies
// addresses and already has full disk access — but agents have Bash now and
// the deny on invoking this engine is best-effort; this is the hard
// guarantee for the day an agent calls `new` itself (dev/docs/design/plan-agent-tree.md §7.1) — validated
// once here, not trusted to every call site.
// Rules a name (filename or ASK(...) target) must obey beyond traversal, so
// address segments, session names and contact aliases can't drift apart.
// Returns a short reason `value` is unsafe as one segment, or null. Pure —
// never dies, never touches disk — so a caller with an UNTRUSTED value (e.g.
// a name parsed from a model's reply) can decide what's safe BEFORE handing
// it to something that dies on a bad one.
export function unsafeSegmentReason(value) {
  // Session/contact maps are plain objects keyed by this value
  // (meta.sessions[name]): a name colliding with an inherited Object.prototype
  // property (__proto__, constructor, toString, valueOf, hasOwnProperty, ...)
  // makes meta.sessions[name] return the inherited value instead of undefined
  // — `if (!sess)` then silently passes for a session never created. Checked
  // against Object.prototype's own names, not a hardcoded list, so it stays
  // correct as Node's prototype grows.
  if (Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
    return 'collides with a built-in JavaScript object property and could be used to bypass existence checks on the underlying map';
  }
  // up() resolves ASK_SIBLING(parent): as "ask my real parent" before checking
  // children/contacts — a node literally named "parent" would be permanently
  // unreachable via ASK(parent):, shadowed by the special direction.
  if (value === 'parent') return 'this name is reserved — ASK(parent): always means "ask my parent", so a name of that value could never be reached';
  // The ASK parser captures everything between parens as the target name:
  // /^ASK(?:_SIBLING)?\(([^)]+)\):\s*(.+)$/gm — either character breaks it.
  if (/[()]/.test(value)) return '"(" and ")" are not allowed — they are the ASK(...): protocol delimiters';
  // Windows refuses these outright (case-insensitive, reserved with ANY
  // extension too — "CON.txt"/"COM1.md" blocked same as the bare name; only
  // longer words like "console" stay legal). Forbidden everywhere for
  // cross-OS parity.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(value)) return 'reserved Windows device name';
  // Windows silently strips trailing dots/spaces, so the on-disk name stops
  // matching the passport's.
  if (value.endsWith('.') || value.endsWith(' ')) return 'must not end with "." or a space (Windows strips them silently)';
  if (/[:*?"<>|]/.test(value)) return '":" "*" "?" "\\"" "<" ">" "|" are not allowed — invalid in Windows filenames';
  return null;
}

export function assertSafeSegment(value, what) {
  const reason = unsafeSegmentReason(value);
  if (reason) die(`Invalid ${what} "${value}": ${reason}.`, 1);
}

// True iff `value` is safe as ONE address segment from a parsed reply (no
// traversal, no reserved/prototype-colliding name). For untrusted model-reply
// values (ASK/ASK_SIBLING targets) — must degrade gracefully on a bad value
// (fall back to "no such target", keep the paid-for reply), never die(),
// which would abort the command and discard that reply.
export function isSafeShortName(value) {
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) return false;
  return unsafeSegmentReason(value) === null;
}
// The engine also writes real FILES under _meta/ directly (config.json,
// cost-journal.jsonl, root_orphan_ledger.json and preamble.md). A FIRST segment
// matching one would make metaDir(address) BE that file — mkdirSync hits
// EEXIST/ENOTDIR mid-birth, after money was spent. Deeper segments
// (x/config.json) are just directories under _meta/x/ and never collide —
// first-segment-only check.
export const ROOT_RESERVED_META_NAMES = new Set(['config.json', 'config.ktav', 'local.ktav', 'cost-journal.jsonl', 'root_orphan_ledger.json', 'preamble.md']);
// The events journal and its cursor-signing key (#41) are engine service files
// too, but they are NEW reservations: pre-#41 trees could legitimately hold a
// root cell named `events.jsonl`/`events-key.json` (or a Windows-folded
// alias), and #33 compatibility keeps those legacy nodes READABLE. So the
// exact-name READ reservation above (assertValidAddress) is left unchanged,
// and the two names are enforced only at ADMISSION (assertValidBirthAddress,
// hence every new birth and every profile restore) and in the folded map
// below — case folding and Windows trailing dot/space included.
export const ROOT_RESERVED_META_NAMES_NEW = new Set([...ROOT_RESERVED_META_NAMES, 'events.jsonl', 'events-key.json']);
export function assertValidAddress(address) {
  const segs = address.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\')) {
      die(`Invalid address "${address}": empty/"."/".."/backslash segments are not allowed.`, 1);
    }
    assertSafeSegment(seg, 'address segment');
    // Any segment, not just the first: `new _meta/x` once initialized
    // .agents/_meta/x as a live cell INSIDE the service root — a paid birth,
    // and every later `git add -A` sweeping the tree's passports into the
    // project's history.
    // Read/path helpers call this function too, so keep it case-sensitive and
    // exact here: pre-existing POSIX cells named CONFIG.JSON, _META or .GIT
    // must remain readable. New-birth admission applies the case-folded rule
    // in assertValidBirthAddress below.
    if (seg === '_meta') {
      die(`Invalid address "${address}": segment "${seg}" is reserved — .agents/_meta/ is the engine's service directory (passports, locks, config).`, 1);
    }
    if (seg === segs[0] && ROOT_RESERVED_META_NAMES.has(seg)) {
      die(`Invalid address "${address}": first segment "${seg}" is reserved — .agents/_meta/${seg} is an engine service file; a cell there would collide with it.`, 1);
    }
  }
}

// A session name becomes a filename (locks/<name>.json) and a passport key;
// a contact alias becomes a systemPrompt line and an ASK(...)/relay --to key.
// Both obey the address-segment rule, enforced once here.
export function assertValidName(name, what = 'session name') {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    die(`Invalid ${what} "${name}": must be non-empty, with no "/", "\\", "." or "..".`, 1);
  }
  assertSafeSegment(name, what);
}

// NTFS (primary target) resolves filenames case-insensitively, and a session
// name IS a filename while meta.sessions is a case-sensitive JS object:
// `main`/`Main` coexist in the passport but share one lock file — while one
// is in flight, the other is wrongly refused busy (exit 7) though logically
// free. Names are unique case-INSENSITIVELY; each creation site runs this
// beside its exact-match twin (compares only — the passport stays at the
// call site, keeping assertValidName pure).
export function caseInsensitiveNameClash(existingNames, name) {
  const lower = String(name).toLowerCase();
  for (const existing of existingNames) {
    if (String(existing).toLowerCase() === lower) return existing;
  }
  return null;
}

/// The value of a flag that MUST carry one, or undefined if not passed.
///
/// Two ways to pass no value; only one used to be caught. A bare --task
/// parses as true (rejected); --task "" parses as empty string, FALSY — the
/// `=== true` guard let it through and `if (args.task)` skipped the branch.
/// The call still went out and was billed, no brief written, nothing said —
/// the router believes it has a durable brief. Same shape silently
/// downgraded --backend "" to the default. Whitespace counts as empty too.
export function requireFlagValue(key, usage) {
  const v = args[key];
  if (v === undefined) return undefined;
  if (v === true || String(v).trim() === '') die(usage, 1);
  return String(v);
}

// Shared by send/up/relay/compact. undefined -> 'main' (flagless calls
// unchanged); a literal `true` is a bare --session — a usage error, not an
// implicit main, since naming a session "true" would poison the passport.
export function resolveSessionFlag() {
  if (args.session === undefined) return 'main';
  if (args.session === true) die('--session requires a name: --session <name>', 1);
  return String(args.session);
}

export function cellDir(address) { assertValidAddress(address); return join(AGENTS_ROOT, ...address.split('/')); }
export function charterPath(address) { return join(cellDir(address), 'charter.md'); }
export function notesDir(address) { return join(cellDir(address), 'notes'); }
export function tasksDir(address) { return join(cellDir(address), 'tasks'); }
export function tasksDoneDir(address) { return join(tasksDir(address), 'done'); }

/// Date+time prefix so tasks/ sorts chronologically with no manifest. TIME is
/// in the name because one slug can legitimately dispatch twice a day (a
/// retry, a second round) — date-only silently overwrote the first.
// ONE normalization for brief slugs, shared by the filename and the clash
// check — they must agree, and didn't: assertNoOpenSlugClash matched the RAW
// input against filenames taskFileName had lowercased/mangled, so `--slug
// MY-FIX` sailed past an open ...-my-fix.md and opened a second brief for the
// same task; the later --task-resume my-fix then died "ambiguous" — wedged by
// its own guard.
export function normalizeSlug(slug) {
  return String(slug).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}
export function taskFileName(slug) {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const hhmm = now.slice(11, 16).replace(':', '');
  const safe = normalizeSlug(slug);
  if (!safe) die('--task slug must contain at least one letter or digit', 2);
  return `${day}-${hhmm}-${safe}.md`;
}

// Blocking pause (Atomics.wait parks the thread, no spin — fine for a CLI):
// retries need REAL gaps for a sibling holding index.lock to finish (git
// commit retries) or a same-parent sibling's marker-create critical section
// to clear (acquireLifecycleMutexForBirth). Third arg is the EXPECTED value
// at element 0 (zero-init) — must be 0 or wait returns 'not-equal'
// immediately. Zero deps, hosted here (not git.js, its first caller) since
// locks-core.js's acquireLifecycleMutex needs it too and locks-core.js extracts before
// git.js.
export function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Atomic persist: write a sibling temp file, then rename over the target. A
// process killed mid-writeFileSync left a TRUNCATED passport.json — every
// cold read (tree/cost/status/session list/any budgeted send) then died on a
// raw JSON SyntaxError. Temp file lives in the SAME dir for an atomic
// same-volume rename (renameSync over an existing file works on Windows),
// named with the pid so two processes writing different files (or
// config.json, which has no cell mutex) never collide on the temp file. Zero
// deps, hosted here (not meta.js, its first caller) since locks-core.js's
// markLockSuspectedOrphan needs it too and locks-core.js extracts before meta.js.
export function writeJsonAtomic(p, text) {
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  replaceFile(tmp, p);
}
export const replaceDeps = { renameSync, statSync, sleepMs, platform: process.platform };
const REPLACE_REFUSED = new Set(['EPERM', 'EACCES', 'EBUSY']);
const REPLACE_RETRIES = 100;
const REPLACE_STEP_MS = 20;
function writableFile(p) {
  try {
    const info = replaceDeps.statSync(p);
    return info.isFile() && (info.mode & 0o200) !== 0;
  } catch { return false; }
}
// Windows refuses to replace a file while another process has it open, even to read. Readers
// close it at once, so wait up to 2 s; a directory or read-only target fails immediately.
function replaceFile(tmp, p) {
  for (let left = REPLACE_RETRIES; ; left -= 1) {
    try { return replaceDeps.renameSync(tmp, p); } catch (error) {
      if (left === 0 || replaceDeps.platform !== 'win32' || !REPLACE_REFUSED.has(error.code) || !writableFile(p)) throw error;
    }
    replaceDeps.sleepMs(REPLACE_STEP_MS);
  }
}

// Zero deps, hosted here (not meta.js, alongside its natural siblings
// parentAddress/segCount) since locks-core.js's birthInFlightPath needs it
// too and locks-core.js extracts before meta.js.
export function shortName(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? address : address.slice(i + 1);
}

export function metaDir(address) { assertValidAddress(address); return join(META_ROOT, ...address.split('/')); }
export function passportPath(address) { return join(metaDir(address), 'passport.json'); }
export function dialogPath(address) { return join(metaDir(address), 'dialog.md'); }
export function lockPath(address, session) { return join(metaDir(address), 'locks', `${session}.json`); }

export let backendReturnedMalformed = false;
// Read by isOrphanSuspectResult on the undefined-out path: the raw response
// behind the flag above — set ONLY by callBackend's shape-check rejection,
// cleared wherever the flag is cleared, so a malformed response carrying a
// typed orphanPossible:true still flags the session lock suspectedOrphan
// (the caller's catch/finally sees only out === undefined).
export let backendMalformedRaw = null;

// The only way to WRITE the two flags above from outside this module — an
// imported `let` is read-only to importers, so callBackend (backend-call.js)
// and replayPendingSettlements (journal.js) must call these instead of
// assigning directly.
export function setBackendMalformed(raw) {
  backendReturnedMalformed = true;
  backendMalformedRaw = raw;
}
export function clearBackendMalformed() {
  backendReturnedMalformed = false;
  backendMalformedRaw = null;
}
// Narrow case for replayPendingSettlements: a pending-settlement sidecar
// carries only the boolean malformedReturn marking, never the raw response —
// restoring sets the flag to whatever the sidecar says (true OR false) while
// raw always stays null, unlike setBackendMalformed (always true + a real
// raw object).
export function restoreBackendMalformedFlag(flag) {
  backendReturnedMalformed = flag === true;
  backendMalformedRaw = null;
}

// Child-node names live physically inside the parent's cell directory
// (.agents/<parent>/<child>/). A child named one of these would share the
// parent cell's memory or bookkeeping path instead of owning a separate
// folder: charter.md, preamble.md, notes/, tasks/, prompts/, prompt-journal/
// (the private prompt-journal directory in _meta/<parent>/), the future
// node.json, and Git paths (.git, .gitignore). Compared after Unicode
// normalization, Windows' trailing dot/space stripping and case folding,
// because NTFS resolves NOTES and notes to the same directory. First
// segments (root node names) are deliberately not checked here: .agents/notes
// is a separate root cell; root .git and the root service files are enforced
// separately by assertValidBirthAddress (root .git would be ignored as Git
// metadata; a root service file would collide with .agents/_meta/).
export const CHILD_RESERVED_PATHS = Object.freeze([
  'charter.md', 'notes', 'tasks', 'prompts', 'preamble.md', 'node.json', '.git', '.gitignore', 'prompt-journal', 'agent.ktav',
]);
function foldPathName(value) {
  return String(value).normalize('NFC').replace(/[. ]+$/g, '').toLowerCase();
}
const CHILD_RESERVED_FOLDED = new Map(CHILD_RESERVED_PATHS.map((name) => [foldPathName(name), name]));
// Admission-time folded reservation: the classic service files plus the two
// #41 event service files. Existing-node diagnosis (existingAddressCollision,
// reservedRootPathName) deliberately stays on the classic set so legacy
// POSIX-exact or case-aliased event-named cells keep reading.
const ROOT_RESERVED_FOLDED = new Map([...ROOT_RESERVED_META_NAMES, '.git'].map((name) => [foldPathName(name), name]));
const ROOT_BIRTH_RESERVED_FOLDED = new Map([...ROOT_RESERVED_META_NAMES_NEW, '.git'].map((name) => [foldPathName(name), name]));
// A root segment that would collide with an engine service file at ADMISSION
// time (case-insensitive; Windows trailing dot/space stripped): the classic
// set, the #41 event service files, or `.git`.
export function reservedRootServiceName(segment) {
  return ROOT_BIRTH_RESERVED_FOLDED.get(foldPathName(segment)) ?? null;
}
export function reservedChildPathName(segment) {
  return CHILD_RESERVED_FOLDED.get(foldPathName(segment)) ?? null;
}
export function reservedRootPathName(segment) {
  return ROOT_RESERVED_FOLDED.get(foldPathName(segment)) ?? null;
}
// Any non-root segment colliding with its immediate parent cell's reserved
// physical path, or null. A deeper requested address is not admissible if an
// ancestor segment would itself occupy its parent's reserved path: e.g.
// legacy/notes/worker would place legacy/notes inside legacy's notes directory.
// Root names remain separate cells and are handled by root-name checks.
export function childPathCollision(address) {
  const segments = String(address).split('/');
  for (let index = 1; index < segments.length; index++) {
    const reserved = reservedChildPathName(segments[index]);
    if (!reserved) continue;
    return {
      index,
      parent: segments.slice(0, index).join('/'),
      segment: segments[index],
      reserved,
    };
  }
  return null;
}
// New-birth admission: stricter than assertValidAddress. Read/path helpers
// keep using assertValidAddress so pre-existing POSIX case-sensitive root
// cells (CONFIG.JSON, _META, .GIT) and legacy collided nodes stay readable;
// every birth path (new, delegate area, area approve) goes through the shared
// preflight and refuses any genuinely colliding new address: any non-root
// segment colliding with its parent's reserved physical path (including an
// ancestor segment), as well as reserved root/service names.
export function assertValidBirthAddress(address) {
  assertValidAddress(address);
  const segs = address.split('/');
  for (const seg of segs) {
    if (foldPathName(seg) === '_meta') {
      die(`Invalid address "${address}": segment "${seg}" is reserved — .agents/_meta/ is the engine's service directory (passports, locks, config).`, 1);
    }
  }
  const rootReserved = reservedRootServiceName(segs[0]);
  if (rootReserved === '.git') {
    die(`Invalid address "${address}": first segment "${segs[0]}" is reserved — .agents/.git is Git metadata and would be ignored by the project repository; choose another root name.`, 1);
  }
  if (ROOT_RESERVED_META_NAMES.has(rootReserved ?? '')) {
    die(`Invalid address "${address}": first segment "${segs[0]}" is reserved — .agents/_meta/${rootReserved} is an engine service file; a cell there would collide with it.`, 1);
  }
  if (rootReserved) {
    // The #41 event service files (events.jsonl, events-key.json), in any
    // Windows-folded spelling — new creation refuses, legacy reads stay exact.
    die(`Refused: root name "${segs[0]}" collides with the engine's events service file .agents/_meta/${rootReserved} (case-insensitive; Windows-aware). Choose another root name.`, 1);
  }
  const collision = childPathCollision(address);
  if (collision) {
    die(`Refused: child name "${collision.segment}" under "${collision.parent}" collides with the parent cell's reserved path "${collision.reserved}" (case-insensitive; Windows-aware). Choose another name.`, 1);
  }
}
// Any segment that collides with a reserved root/service path or a parent
// cell's reserved path, for read-only diagnosis of node addresses already in
// the tree (root aliases such as CONFIG.JSON/_META/.GIT included, and nested
// paths, including those below a legacy collided ancestor).
export function existingAddressCollision(address) {
  const segments = String(address).split('/');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    let reserved = null;
    if (foldPathName(segment) === '_meta') reserved = '_meta';
    else if (i === 0) reserved = reservedRootPathName(segment);
    else reserved = reservedChildPathName(segment);
    if (reserved) {
      return {
        index: i,
        parent: i === 0 ? '' : segments.slice(0, i).join('/'),
        segment,
        reserved,
      };
    }
  }
  return null;
}
