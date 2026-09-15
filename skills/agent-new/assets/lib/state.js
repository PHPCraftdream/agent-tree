// state.js — zero-dependency foundation: backend registry, constants, error
// classes, arg-parsing, address/name/path helpers. Everything else in lib/
// depends on this, directly or transitively; this depends on none of them
// (only Node builtins + the claude backend).
//
// command/sub/args live here, not agent-tree.js: read as free vars from 150+
// call sites, not just the dispatch switch — ES modules are singleton per
// process, so every importer sees the identical parsed object.
//
// backendReturnedMalformed/backendMalformedRaw live here, not journal.js
// (their natural spot next to journalSettleFromOut): journalSettleFromOut
// (journal.js) and isOrphanSuspectResult (locks-core.js) both read them; callBackend
// (backend-call.js) and replayPendingSettlements (journal.js) both write them.
// journal.js also needs locks-core.js's withMutexAt, so hosting the flags in
// journal.js would force a real circular import. Writers must go through
// setBackendMalformed/clearBackendMalformed — an imported `let` is read-only
// outside its own module.

import { existsSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname, resolve as pathResolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as claudeBackend from '../backends/claude.js';

// Backend modules (plan §19): a file in backends/ exporting name/
// permissionModel/call, selected PER SESSION with --backend. Full contract:
// backends/README.md.
//
// DISCOVERED from the directory, never hardcoded: this file is overwritten on
// every skill update, so a hand-added registry entry would vanish at the next
// one; a sibling file in backends/ is unmanaged and survives. `claude` stays a
// static import — it's the default and must exist, and failing to find your
// own default by scanning a directory is worse than missing an optional extra.
const BACKENDS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'backends');
const BACKENDS = { claude: claudeBackend };
// backends/README.md's contract: exactly these three write-containment
// classes exist; permissionModel must self-report one of them.
const PERMISSION_MODELS = ['path-scoped', 'sandbox', 'tool-scoped'];
// Load failures are recorded, not thrown: one malformed third-party file must
// not break tree/cost/send on another backend — surfaced only if THAT backend
// is asked for.
const BACKEND_ERRORS = {};

// command/sub read here, ahead of their COMMAND_FLAGS-adjacent home below,
// so the import gate right after can use them instead of re-slicing
// process.argv.
export const command = process.argv[2];
export const sub = process.argv[3]; // used only by `config <get|set>`, `limits approve`, `session <list|new|close>`, `contacts <add|remove|list>`

// Only for commands that can wake something — a cold read has no reason to
// import third-party code. `session` alone is not a safe proxy for that:
// `session list` is a COLD read (see display.js's sessionList) and `session
// close` is a local metadata/lock operation — neither ever reaches a
// backend. Only `session new` does.
if ((['new', 'send', 'up', 'relay', 'compact'].includes(command) || (command === 'session' && sub === 'new')) && existsSync(BACKENDS_DIR)) {
  for (const file of readdirSync(BACKENDS_DIR)) {
    if (!file.endsWith('.js') || file === 'claude.js') continue;
    const name = file.slice(0, -'.js'.length);
    try {
      const mod = await import(pathToFileURL(join(BACKENDS_DIR, file)).href);
      // Checked here, not at the call site: a missing export would otherwise
      // fail deep inside a dispatch, after the brief was written and the lock
      // taken. README declares name/permissionModel/call all required, but
      // only call() was ever verified — a backend missing the other two
      // loaded silently and showed "undefined" wherever displayed.
      if (typeof mod.call !== 'function') {
        BACKEND_ERRORS[name] = `backends/${file} exports no call() function — see backends/README.md for the contract.`;
        continue;
      }
      if (typeof mod.name !== 'string' || !mod.name) {
        BACKEND_ERRORS[name] = `backends/${file} exports no (or empty) 'name' string — see backends/README.md for the contract.`;
        continue;
      }
      // --backend <name> selects by FILENAME (the registry key), not the
      // exported string — a mismatch is worth catching at load time, not as a
      // standing surprise.
      if (mod.name !== name) {
        BACKEND_ERRORS[name] = `backends/${file} exports name '${mod.name}', but is selected as '${name}' (its filename) — rename the file or the export to match.`;
        continue;
      }
      if (typeof mod.permissionModel !== 'string' || !mod.permissionModel) {
        BACKEND_ERRORS[name] = `backends/${file} exports no (or empty) 'permissionModel' string — see backends/README.md for the contract.`;
        continue;
      }
      if (!PERMISSION_MODELS.includes(mod.permissionModel)) {
        BACKEND_ERRORS[name] = `backends/${file} exports permissionModel '${mod.permissionModel}', not one of ${PERMISSION_MODELS.join(', ')} — see backends/README.md for the contract.`;
        continue;
      }
      BACKENDS[name] = mod;
    } catch (e) {
      BACKEND_ERRORS[name] = `backends/${file} failed to load: ${e.message}`;
    }
  }
}

export const MODEL_DEFAULT = 'claude-haiku-4-5';
export const EFFORT_DEFAULT = 'low';
// Grace on top of a call's own timeout before its lock counts abandoned: by
// then the wrapper must have died uncleanly (killed job, lost power). No
// cross-platform PID check from here — age is the only signal.
export const LOCK_STALE_GRACE_MS = 5 * 60 * 1000;
// Fallback for locks written without a timeout (pre-upgrade, or a backend
// that doesn't declare one): shipped default ceiling + the same grace.
export const LOCK_STALE_MS = 20 * 60 * 1000 + LOCK_STALE_GRACE_MS;
// withCellMutex guards ms-scale sections (passport rewrite, git commit) — far
// below LOCK_STALE_MS: 30s exceeds any real holder's need, 2min idle can only
// be a corpse. AT_MUTEX_WAIT_MS is a TEST SEAM (like claimReclaimedPath's
// AT_RECLAIM_PAUSE_MS): deadline tests need a seconds-scale wait, not the full
// 30s default, or they run slow and flaky under load. Unset outside tests ->
// exactly the shipped 30s.
export const CELL_MUTEX_WAIT_MS = (() => {
  const v = Number(process.env.AT_MUTEX_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : 30 * 1000;
})();
export const CELL_MUTEX_STALE_MS = 2 * 60 * 1000;
// hand_worker: NOT a tree node — the router's convention for mechanical work
// with no domain owner (rename a file, reformat JSON), spun up ad hoc via the
// Agent tool under this alias, always clean-slate, never through new/send.
// Keeps busywork out of a real node's dialog.md — no ledger, address, limits.
//
// budget_usd defaults null = OFF. depth_max/fanout_max are always enforced;
// the spend cap is opt-in (`config set --budget N`, or `--budget N` on `new`).
// null means "no cap" everywhere it's read — never treat as 0 (refuses every
// call).
export const CONFIG_DEFAULTS = { depth_max: 4, fanout_max: 6, budget_usd: null, hand_worker: 'hl' };
export const LIMIT_FIELDS = ['depth_max', 'fanout_max', 'budget_usd'];

export class EngineDie extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function die(msg, code = 1) {
  throw new EngineDie(msg, code);
}

// withMutexAt fail-closed timeout, TYPED: same message/exit code 7 as before
// (every `instanceof EngineDie` unchanged), but callers can now tell a mutex
// deadline from acquireLock/sessionBusyDie's busy refusal without string
// matching. First consumers: consultPeer's PARTIAL classification, wake's
// post-call retry (round 13).
export class MutexTimeoutError extends EngineDie {
  // guardPath: a `<mutex>.reclaim` guard present at give-up — the explanation
  // and the one artifact a human can clear.
  constructor(label, guardPath = null) {
    super(`Refused: a concurrent section is still holding the mutex after ${CELL_MUTEX_WAIT_MS}ms (${label}) — proceeding without it risks a lost update. This is transient: retry once the holder finishes.`
      + (guardPath ? ` A stranded reclaim guard is also on the path: ${guardPath} — it refused every reclaim attempt this wait made; once the process that wrote it is confirmed gone, clear it (see \`locks list\`) and retry.` : ''), 7);
    this.name = 'MutexTimeoutError';
    this.guardPath = guardPath;
  }
}

// Thrown AFTER the backend already answered (passport write, cell commit) —
// never a pre-call refusal. consultPeer converts EngineDie admission codes
// {2,3,6,7,8} into a PARTIAL result claiming nothing was billed; true only
// PRE-call, so a post-call failure needs a type that blocks that conversion
// even sharing code 7 with a genuine refusal (round 13 defect 1: a paid
// answer reported as never having happened).
export class PostCallBookkeepingError extends EngineDie {
  constructor(cause) {
    super(cause && cause.message ? cause.message : String(cause), cause && typeof cause.code === 'number' ? cause.code : 1);
    this.name = 'PostCallBookkeepingError';
    this.postCall = true;
    this.cause = cause;
  }
}

// Round 16 (compact orphan-lock): orphan-suspect classification of a failed
// backend outcome, handed from wake() to the caller owning the session lock
// via externalLock (currently only cmdCompact) — wake() must not decide
// release-or-mark itself there, since the lock belongs to the caller across
// its whole wake() sequence, and the caller can't see the failed `out`
// (normal error path dies before returning; cmdCompact's outer releaseLock()
// would blindly release a possibly-still-running writer's lock). An ordinary
// EngineDie (same message, exit 4, every instanceof consumer unchanged) that
// also carries the raw outcome, so the owner's finally can run the one shared
// releaseLockOrMarkSuspectedOrphan decision instead of releasing cleanly.
// Thrown only when externalLock is set AND the outcome classifies
// orphan-suspect; every other wake() failure keeps the plain die.
export class OrphanSuspectWakeError extends EngineDie {
  constructor(message, out) {
    super(message, 4);
    this.name = 'OrphanSuspectWakeError';
    this.out = out;
  }
}

// Number('abc') is NaN, and NaN fails every >/>= check silently (fails open)
// — reject loudly instead.
export function parseNumberArg(raw, label) {
  // A forgotten value parses as bare `true`, and Number(true) === 1: `config
  // set --budget` once silently capped the tree at $1 (every later wake
  // refused "budget exhausted"), and `new x --depth-max` pinned depth_max:1
  // and billed the birth. `true` (non-string/non-number) is MISSING, not 1.
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    die(`${label} requires a value: ${label} <N>.`, 1);
  }
  // Number('') === 0 and Number('   ') === 0 — blank/whitespace would
  // otherwise become a legal zero limit instead of "no value given".
  if (typeof raw === 'string' && raw.trim() === '') {
    die(`${label} requires a value: ${label} <N>.`, 1);
  }
  const n = Number(raw);
  if (Number.isNaN(n)) die(`Invalid value for ${label}: "${raw}" is not a number.`, 1);
  if (!Number.isFinite(n)) die(`Invalid value for ${label}: "${raw}" must be a finite number (not Infinity).`, 1);
  return n;
}

// budget_usd is the one limit allowed to be OFF: a number, or off/none/
// unlimited meaning null.
export function parseBudgetArg(raw) {
  if (typeof raw === 'string' && ['off', 'none', 'unlimited'].includes(raw.toLowerCase())) return null;
  const n = parseNumberArg(raw, '--budget');
  if (n < 0) die(`Invalid value for --budget: "${raw}" must be a non-negative dollar amount.`, 1);
  return n;
}

// One validator per LIMIT_FIELDS entry, shared by every writer: new, config
// set, request-limit, limits approve. Before this only new/config set
// enforced non-negative-integer depth_max/fanout_max — the other two called
// bare parseNumberArg, so a router could approve depth_max=-1 or
// fanout_max=2.5 (not cosmetic: a fractional fanout genuinely changes the
// count the same `<` comparison allows).
export function parseLimitFieldValue(field, raw, label) {
  if (field === 'budget_usd') return parseBudgetArg(raw);
  const n = parseNumberArg(raw, label);
  if (n < 0 || !Number.isInteger(n)) die(`${label} must be a non-negative integer.`, 1);
  return n;
}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

export const args = parseArgs(process.argv.slice(3));

// Known flags per command, checked ONCE before anything runs. parseArgs
// accepts any --key and each consumer reads only what it knows, so a typo'd
// flag used to vanish silently: `new x --rolle "text"` was born with role
// "(role not specified)" and a billed call, no error anywhere. Repeatable
// --backend-opt/--task-var bypass parseArgs (raw-argv readers) but are listed
// here so a misspelled NAME still dies. Global flags every command may carry:
// --cwd/--agents-root (tree location); --json only where implemented.
// Commands with subcommands map each to its own flag list (config: { get:
// [], set: [...] }); commands without one keep a flat list. A '' key means
// the command is also valid with no subcommand (cost's bare summary form). A
// new subcommand = one more key; a new plain command = one more flat list.
export const COMMAND_FLAGS = {
  new: ['role', 'model', 'effort', 'backend', 'backend-opt', 'from', 'depth-max', 'fanout-max', 'budget'],
  send: ['task', 'task-resume', 'task-file', 'task-var', 'reason', 'session'],
  up: ['session'],
  relay: ['to', 'session'],
  tree: [],
  status: [],
  log: ['n'],
  cost: { '': [], unresolved: ['json'], acknowledge: ['cost', 'unknown-accepted'] },
  config: {
    get: [],
    set: ['depth-max', 'fanout-max', 'budget', 'hand-worker'],
  },
  contacts: {
    add: ['name', 'peer'],
    remove: ['name'],
    list: ['json'],
  },
  'request-limit': ['field', 'value', 'reason'],
  limits: {
    approve: ['field', 'value'],
  },
  locks: {
    list: ['json'],
    release: ['force'],
    'clear-git-orphan': ['force'],
  },
  retire: [],
  compact: ['session', 'backend-opt'],
  session: {
    list: ['json'],
    new: ['from', 'title', 'backend', 'backend-opt'],
    close: [],
  },
  task: {
    list: ['json'],
    open: ['slug', 'task-var'],
    resolve: [],
    done: [],
  },
  runs: ['n', 'json'],
};
export const GLOBAL_FLAGS = ['cwd', 'agents-root'];

// Resolved at each USE, not at load: backend is a PER-SESSION property, so
// one address may run different sessions on different backends in one
// invocation; the node itself stays backend-independent.
/// Backend-declared ceiling for a call under these opts, or null if unset.
/// Only affects lock staleness — the backend enforces the real timeout
/// itself. Both exports optional by contract; a minimal backend falls back
/// to the default staleness rule.
export function backendTimeoutMs(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.timeoutMs !== 'function') return null;
  try {
    const ms = backend.timeoutMs(backendOpts || {});
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    // A malformed option is the backend's to report at call time (or at
    // validateOpts time, before anything is billed) — not a reason to fail a
    // lock we can still take with the conservative default.
    return null;
  }
}

/// Called BEFORE anything is billed, so a typo'd --backend-opt dies at the
/// command line, not after a paid call. Optional by contract: a backend
/// without it accepts whatever it's given.
export function validateBackendOpts(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.validateOpts !== 'function') return;
  try {
    backend.validateOpts(backendOpts || {});
  } catch (e) {
    die(`Backend "${backendName}" rejected --backend-opt: ${e.message}`, 1);
  }
}

export function resolveBackendModule(name) {
  const backend = BACKENDS[name];
  // A file that's there but didn't load is a different problem from one never
  // installed — "not available" would send someone hunting a file right there.
  if (!backend && BACKEND_ERRORS[name]) die(BACKEND_ERRORS[name], 1);
  if (!backend) die(`Unknown backend "${name}". Available: ${Object.keys(BACKENDS).join(', ')}`, 1);
  return backend;
}

// REPEATABLE, but parseArgs() keeps only the LAST value of a repeated flag —
// routing through there would silently drop every pair but one. Reads raw
// argv directly, leaving parseArgs' semantics untouched elsewhere. An entry
// without "=" is a usage error, not a swallowed value.
export function parseBackendOpts(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--backend-opt') continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      die('--backend-opt requires a value: --backend-opt key=value', 1);
    }
    const eq = next.indexOf('=');
    if (eq === -1) die(`Invalid --backend-opt value "${next}": expected key=value.`, 1);
    out[next.slice(0, eq)] = next.slice(eq + 1);
    i++;
  }
  return out;
}

// Same repeatable key=value shape, same reason to bypass parseArgs. Feeds
// {{placeholder}} substitution in preamble.md (renderPreamble).
export function parseTaskVars(argv) {
  // Object.create(null): a plain {} inherits constructor/toString/valueOf/...,
  // so `key in vars` in renderPreamble below would treat those as "already
  // provided" with no --task-var at all. Null-prototype has no inherited
  // keys, so `in`/Object.keys() agree without renderPreamble special-casing
  // anything.
  const out = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--task-var') continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      die('--task-var requires a value: --task-var key=value', 1);
    }
    const eq = next.indexOf('=');
    if (eq === -1) die(`Invalid --task-var value "${next}": expected key=value.`, 1);
    const key = next.slice(0, eq);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) {
      die(`Invalid --task-var key "${key}": lowercase letters, digits, "_" and "-" only.`, 1);
    }
    out[key] = next.slice(eq + 1);
    i++;
  }
  return out;
}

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

export function toGlobPath(p) { return p.replace(/\\/g, '/'); }
export const AGENTS_ROOT_GLOB = toGlobPath(AGENTS_ROOT);

// path.join collapses "..", so "../../../etc/evil" resolves outside
// AGENTS_ROOT (verified). Not exploitable today — only the router supplies
// addresses and already has full disk access — but agents have Bash now and
// the deny on invoking this engine is best-effort; this is the hard
// guarantee for the day an agent calls `new` itself (plan §7.1) — validated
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
// cost-journal.jsonl, root_orphan_ledger.json, preamble.md). A FIRST segment
// matching one would make metaDir(address) BE that file — mkdirSync hits
// EEXIST/ENOTDIR mid-birth, after money was spent. Deeper segments
// (x/config.json) are just directories under _meta/x/ and never collide —
// first-segment-only check.
export const ROOT_RESERVED_META_NAMES = new Set(['config.json', 'cost-journal.jsonl', 'root_orphan_ledger.json', 'preamble.md']);
export function assertValidAddress(address) {
  const segs = address.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\')) {
      die(`Invalid address "${address}": empty/"."/".."/backslash segments are not allowed.`, 1);
    }
    assertSafeSegment(seg, 'address segment');
    // Any segment, not just the first: `new _meta/x` once initialized
    // .agents/_meta/x as a live cell INSIDE the service root — a paid birth,
    // its own git repo, and every later `git add -A` sweeping the tree's
    // passports into its history.
    if (seg === '_meta') {
      die(`Invalid address "${address}": segment "_meta" is reserved — .agents/_meta/ is the engine's service directory (passports, locks, config).`, 1);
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
  renameSync(tmp, p);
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
