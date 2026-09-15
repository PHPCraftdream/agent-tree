#!/usr/bin/env node
// agent-tree.js — persistent, cache-cheap sub-agent tree, backend-agnostic
// (docs/plan-agent-tree.md §19). Prototype: keliya.js in the Neshama project.
//
// Design: docs/plan-agent-tree.md (repo `agents`, not this one) — architecture,
// invariants, and the reasoning behind every boundary below.
//
// Scope: agents DO have Bash — they need it to build, test and record their own
// work. The measured permission model is in backends/claude.js; what actually
// holds is that the subprocess cwd IS the cell and _meta/ is denied there. Two
// actions stay the router's: invoking this engine, and `git push` (backend guard
// rails plus system-prompt policy). Every command below is router-issued.
// Recursive self-spawning of nodes (plan §7.1) is out of scope.
//
// Layout — two directories under one root, deliberately not merged:
//   <project>/.agents/<address>/charter.md        agent-writable contract + children map
//   <project>/.agents/<address>/notes/            agent-writable working notes
//   <project>/.agents/<address>/preamble.md       standing dispatch rules mixed into every new brief (falls back to _meta/preamble.md)
//   <project>/.agents/<address>/tasks/            open briefs written FOR the agent (send --task, grown by --task-resume), read-only to it
//   <project>/.agents/<address>/tasks/done/       closed briefs plus their reports (task done), same read-only rule
//   <project>/.agents/_meta/<address>/passport.json   sessions map, model, limits, contacts, ledger
//   <project>/.agents/_meta/<address>/dialog.md       append-only log
//   <project>/.agents/_meta/<address>/runs.jsonl      append-only start/end ledger of backend calls (`runs`)
//   <project>/.agents/_meta/<address>/locks/<session>.json   transient, per-session — engine-written while a call is in flight
//   <project>/.agents/_meta/config.json                session-wide default limits
//
// The root is per-project — a sibling of the project's .claude/ — not a global
// registry. Global (~/.agents) was tried and reverted: the name was already an
// unrelated skill's asset directory. A per-project root can't collide.
//
// The subprocess cwd is ALWAYS the cell (.agents/<address>/), never the whole
// tree: that makes the write boundary a DIRECTORY boundary (portable across
// backends, plan §18-19) rather than a per-file glob only claude supports.
// dialog.md/passport sit under _meta/, outside that view whatever the backend.
// Real project work happens via --add-dir, kept separate from cwd so the split
// stays clean.

import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, readdirSync, unlinkSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as claudeBackend from './backends/claude.js';

// Backend modules (plan §19): a file in backends/ exporting name/
// permissionModel/call, selected PER SESSION with --backend. Full contract and
// due-diligence checklist: backends/README.md.
//
// DISCOVERED from the directory, never hardcoded here — this file is overwritten
// on every skill update, so a hand-added registry entry would vanish at the next
// one, taking every session pinned to that backend with it. A sibling file in
// backends/ is unmanaged and keeps working. `claude` stays a static import: it's
// the default and must exist, and failing to find your own default by scanning a
// directory is a far worse failure than missing an optional extra.
const BACKENDS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'backends');
const BACKENDS = { claude: claudeBackend };
// Load failures are recorded, not thrown: one malformed third-party file must
// not break `tree`, `cost`, or a send on another backend. Surfaced only if THAT
// backend is the one asked for.
const BACKEND_ERRORS = {};

// Only for commands that can wake something — a cold read has no reason to
// import third-party code.
if (['new', 'send', 'up', 'relay', 'compact', 'session'].includes(process.argv[2]) && existsSync(BACKENDS_DIR)) {
  for (const file of readdirSync(BACKENDS_DIR)) {
    if (!file.endsWith('.js') || file === 'claude.js') continue;
    const name = file.slice(0, -'.js'.length);
    try {
      const mod = await import(pathToFileURL(join(BACKENDS_DIR, file)).href);
      // Checked here, not at the call site: a module missing a required export
      // would otherwise fail deep inside a dispatch, after the brief was
      // written and the lock taken. README.md declares name/permissionModel/
      // call all required, but only call() was ever actually verified — a
      // backend without the other two loaded silently and reported
      // "undefined" wherever they're displayed.
      if (typeof mod.call !== 'function') {
        BACKEND_ERRORS[name] = `backends/${file} exports no call() function — see backends/README.md for the contract.`;
        continue;
      }
      if (typeof mod.name !== 'string' || !mod.name) {
        BACKEND_ERRORS[name] = `backends/${file} exports no (or empty) 'name' string — see backends/README.md for the contract.`;
        continue;
      }
      if (typeof mod.permissionModel !== 'string' || !mod.permissionModel) {
        BACKEND_ERRORS[name] = `backends/${file} exports no (or empty) 'permissionModel' string — see backends/README.md for the contract.`;
        continue;
      }
      BACKENDS[name] = mod;
    } catch (e) {
      BACKEND_ERRORS[name] = `backends/${file} failed to load: ${e.message}`;
    }
  }
}

const MODEL_DEFAULT = 'claude-haiku-4-5';
const EFFORT_DEFAULT = 'low';
// Grace on top of a call's OWN timeout before its lock counts as abandoned: by
// then the wrapper must have died uncleanly (killed Bash job, lost power). No
// cross-platform-safe way to check a PID from here — age is the only signal.
const LOCK_STALE_GRACE_MS = 5 * 60 * 1000;
// Fallback for locks written without a timeout (pre-upgrade, or a backend that
// doesn't declare one): the shipped default ceiling plus the same grace.
const LOCK_STALE_MS = 20 * 60 * 1000 + LOCK_STALE_GRACE_MS;
// withCellMutex guards millisecond-scale sections (a passport rewrite, a git
// commit), hence numbers far below LOCK_STALE_MS: 30s is longer than any real
// holder needs, and 2 minutes without progress can only be a corpse.
const CELL_MUTEX_WAIT_MS = 30 * 1000;
const CELL_MUTEX_STALE_MS = 2 * 60 * 1000;
// hand_worker: NOT a tree node — the router's convention for mechanical work
// with no domain owner (rename a file, reformat JSON), spun up ad hoc via the
// Agent tool under this alias, always clean-slate, never through new/send. It
// keeps busywork out of a real node's dialog.md; no ledger, address or limits.
//
// budget_usd defaults to null = OFF. depth_max/fanout_max are always enforced;
// the spend cap is opt-in (`config set --budget N`, or `--budget N` on `new`).
// null means "no cap" everywhere it's read — never treat it as 0, which would
// refuse every call.
const CONFIG_DEFAULTS = { depth_max: 4, fanout_max: 6, budget_usd: null, hand_worker: 'hl' };
const LIMIT_FIELDS = ['depth_max', 'fanout_max', 'budget_usd'];

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// Number('abc') is NaN, and NaN in any `>`/`>=` is false — a typo'd limit would
// fail OPEN, silently disabling the check. Reject loudly.
function parseNumberArg(raw, label) {
  // A forgotten value parses as the bare flag `true`, and Number(true) === 1:
  // `config set --budget` once silently capped the whole tree at $1 (every
  // later wake refused "budget exhausted") and `new x --depth-max` pinned
  // depth_max: 1 and billed the birth. `true` — any non-string/non-number — is
  // a MISSING value, not a value of one.
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    die(`${label} requires a value: ${label} <N>.`, 1);
  }
  const n = Number(raw);
  if (Number.isNaN(n)) die(`Invalid value for ${label}: "${raw}" is not a number.`, 1);
  return n;
}

// budget_usd is the one limit allowed to be OFF: a number, or off/none/
// unlimited meaning null. Only where a human types --budget (config set, new);
// request-limit/limits approve stay numeric.
function parseBudgetArg(raw) {
  if (typeof raw === 'string' && ['off', 'none', 'unlimited'].includes(raw.toLowerCase())) return null;
  return parseNumberArg(raw, '--budget');
}

function parseArgs(argv) {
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

const command = process.argv[2];
const sub = process.argv[3]; // used only by `config <get|set>`, `limits approve`, `session <list|new|close>`, `contacts <add|remove|list>`
const args = parseArgs(process.argv.slice(3));

// Known flags per command, checked ONCE before anything runs. parseArgs
// accepts any --key, and each consumer reads only the flags it knows, so a
// typo'd flag used to vanish silently: `new x --rolle "text"` was born with
// role "(role not specified)" and a billed call, and nothing anywhere said the
// flag was never understood. Repeatable --backend-opt/--task-var bypass
// parseArgs (raw-argv readers) and are listed so a misspelled NAME still dies
// here. Global flags every command may carry: --cwd/--agents-root (tree
// location); --json only where a command actually implements it.
const COMMAND_FLAGS = {
  new: ['role', 'model', 'effort', 'backend', 'backend-opt', 'from', 'depth-max', 'fanout-max', 'budget'],
  send: ['task', 'task-resume', 'task-file', 'task-var', 'reason', 'session'],
  up: ['session'],
  relay: ['to', 'session'],
  tree: [],
  status: [],
  log: ['n'],
  cost: [],
  config: ['depth-max', 'fanout-max', 'budget', 'hand-worker'],
  contacts: ['name', 'peer', 'json'],
  'request-limit': ['field', 'value', 'reason'],
  limits: ['field', 'value'],
  retire: [],
  compact: ['session', 'backend-opt'],
  session: ['from', 'title', 'backend', 'backend-opt', 'json'],
  task: ['slug', 'task-var', 'json'],
  runs: ['n', 'json'],
};
const GLOBAL_FLAGS = ['cwd', 'agents-root'];
if (COMMAND_FLAGS[command]) {
  const allowed = [...COMMAND_FLAGS[command], ...GLOBAL_FLAGS];
  const unknown = Object.keys(args).filter((k) => k !== '_' && !allowed.includes(k));
  if (unknown.length) {
    die(`Unknown flag${unknown.length > 1 ? 's' : ''} ${unknown.map((f) => `--${f}`).join(', ')} for "${command}".`
      + ` Allowed: ${allowed.map((f) => `--${f}`).join(', ')}.`, 1);
  }
}

// Resolved at each point of USE, not at load: the backend is a PER-SESSION
// property, so one address may run different sessions on different backends in
// a single invocation. The node itself stays backend-independent.
/// Backend-declared ceiling for a call under these opts, or null if the backend
/// doesn't say. Only used for lock staleness — the backend still enforces the
/// real timeout itself. Both exports are optional by contract, so a minimal
/// backend keeps working and simply falls back to the default staleness rule.
function backendTimeoutMs(backendName, backendOpts) {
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
/// command line rather than after a paid call. Optional by contract: a backend
/// without it simply accepts whatever it is given.
function validateBackendOpts(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.validateOpts !== 'function') return;
  try {
    backend.validateOpts(backendOpts || {});
  } catch (e) {
    die(`Backend "${backendName}" rejected --backend-opt: ${e.message}`, 1);
  }
}

function resolveBackendModule(name) {
  const backend = BACKENDS[name];
  // A file that's there but didn't load is a different problem from one never
  // installed — "not available" would send someone hunting a file right there.
  if (!backend && BACKEND_ERRORS[name]) die(BACKEND_ERRORS[name], 1);
  if (!backend) die(`Unknown backend "${name}". Available: ${Object.keys(BACKENDS).join(', ')}`, 1);
  return backend;
}

// REPEATABLE, but parseArgs() keeps only the LAST value of a repeated flag —
// routing it through there would silently drop every pair but one. So it reads
// the raw argv directly, leaving parseArgs' semantics untouched for every other
// flag. An entry without "=" is a usage error, not a swallowed value.
function parseBackendOpts(argv) {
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

// Same repeatable key=value shape, same reason for bypassing parseArgs. Feeds
// the {{placeholder}} substitution in preamble.md (see renderPreamble).
function parseTaskVars(argv) {
  const out = {};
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

// projectDir: where a node's domain work happens — reached via --add-dir, NOT
// cwd. AGENTS_ROOT defaults to <projectDir>/.agents, a sibling of its .claude/;
// --agents-root exists only for sandboxed testing.
const projectDir = args.cwd ? String(args.cwd) : process.cwd();
const AGENTS_ROOT = args['agents-root'] ? String(args['agents-root']) : join(projectDir, '.agents');
const META_ROOT = join(AGENTS_ROOT, '_meta');
const CONFIG_PATH = join(META_ROOT, 'config.json');

function toGlobPath(p) { return p.replace(/\\/g, '/'); }
const AGENTS_ROOT_GLOB = toGlobPath(AGENTS_ROOT);

// path.join collapses "..", so "../../../etc/evil" resolves clean OUTSIDE
// AGENTS_ROOT (verified). Not exploitable today — only the router supplies
// addresses, and it has full disk access anyway — but agents have Bash now and
// the deny on invoking this engine is best-effort. This is the hard guarantee
// for the day an agent calls `new` itself (plan §7.1): validated once here
// rather than trusted to every call site.
function assertValidAddress(address) {
  const segs = address.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\')) {
      die(`Invalid address "${address}": empty/"."/".."/backslash segments are not allowed.`, 1);
    }
    // Any segment, not just the first: `new _meta/x` once initialized
    // .agents/_meta/x as a live cell INSIDE the service root — a paid birth,
    // its own git repo, and every later `git add -A` of that cell sweeping the
    // tree's passports into its history.
    if (seg === '_meta') {
      die(`Invalid address "${address}": segment "_meta" is reserved — .agents/_meta/ is the engine's service directory (passports, locks, config).`, 1);
    }
  }
}

// A session name becomes a filename (locks/<name>.json) and a passport key; a
// contact alias becomes a systemPrompt line and an ASK(...)/relay --to key. Both
// obey the address-segment rule, enforced once at this choke point.
function assertValidName(name, what = 'session name') {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    die(`Invalid ${what} "${name}": must be non-empty, with no "/", "\\", "." or "..".`, 1);
  }
}

/// The value of a flag that MUST carry one, or undefined if it wasn't passed.
///
/// Two ways to pass no value, and only one of them used to be caught. A bare
/// `--task` parses as `true` and was rejected; `--task ""` parses as the empty
/// string, which is FALSY — so the guard (`=== true`) let it through and the
/// branch that acts on it (`if (args.task)`) skipped it. The call still went out
/// and was still billed, and no brief was written, with nothing said either way:
/// the router walks away believing it has a durable brief. Same shape silently
/// downgraded `--backend ""` to the default. Whitespace counts as empty for the
/// same reason a bare flag does.
function requireFlagValue(key, usage) {
  const v = args[key];
  if (v === undefined) return undefined;
  if (v === true || String(v).trim() === '') die(usage, 1);
  return String(v);
}

// Shared by send/up/relay/compact. undefined -> 'main', so flagless calls are
// unchanged; a literal `true` is a bare `--session` — a usage error, not an
// implicit main, since naming a session "true" would poison the passport.
function resolveSessionFlag() {
  if (args.session === undefined) return 'main';
  if (args.session === true) die('--session requires a name: --session <name>', 1);
  return String(args.session);
}

function cellDir(address) { assertValidAddress(address); return join(AGENTS_ROOT, ...address.split('/')); }
function charterPath(address) { return join(cellDir(address), 'charter.md'); }
function notesDir(address) { return join(cellDir(address), 'notes'); }
function tasksDir(address) { return join(cellDir(address), 'tasks'); }
function tasksDoneDir(address) { return join(tasksDir(address), 'done'); }

/// Date+time prefix so tasks/ sorts chronologically without a manifest. The
/// TIME is in the name because one slug is legitimately dispatched twice a day
/// (a retry, a second round) — a date-only name silently overwrote the first.
// ONE normalization for brief slugs, shared by the filename and the clash
// check — they must agree, and didn't: assertNoOpenSlugClash matched the RAW
// input against filenames taskFileName had lowercased and mangled, so
// `--slug MY-FIX` sailed past an open `...-my-fix.md` and created a second
// open brief for the same task; the later --task-resume my-fix then died
// "ambiguous" — the task's lifecycle wedged by its own guard.
function normalizeSlug(slug) {
  return String(slug).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}
function taskFileName(slug) {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const hhmm = now.slice(11, 16).replace(':', '');
  const safe = normalizeSlug(slug);
  if (!safe) die('--task slug must contain at least one letter or digit', 2);
  return `${day}-${hhmm}-${safe}.md`;
}

/// Writes the brief into the agent's OWN cell as a file it can reread. The
/// message still goes over the wire in full — this is the durable copy: a
/// compacted session loses the conversation, not the file, and since the agent's
/// cwd IS the cell, `tasks/<name>` is a plain relative read for it.
function writeTaskBrief(address, slug, body) {
  mkdirSync(tasksDir(address), { recursive: true });
  const name = taskFileName(slug);
  const path = join(tasksDir(address), name);
  // Two dispatches of one slug in the same MINUTE collide (the name is HHMM,
  // not seconds). Rare, but a silent overwrite destroys the first brief.
  if (existsSync(path)) die(`${address}/tasks/${name} already exists — pick a different slug, or continue that brief with --task-resume`, 2);
  writeFileSync(path, body.endsWith('\n') ? body : `${body}\n`);
  return `tasks/${name}`;
}

/// Standing "rules of the game" text, mixed into every NEW brief but not into
/// follow-ups (round 1 carries it; repeating would bury the actual message).
/// Two levels, resolved like limits: this cell's file, else the tree-wide one.
///
/// The MECHANISM is universal, the CONTENT never is — "stay in your own scope",
/// "every bugfix needs a regression test", "don't merge or push" have the same
/// shape everywhere and different wording each time. The engine supplies the
/// slot; the text belongs to whoever runs the tree. Router-owned like tasks/.
function preambleText(address) {
  for (const p of [join(cellDir(address), 'preamble.md'), join(META_ROOT, 'preamble.md')]) {
    if (existsSync(p)) {
      const text = readFileSync(p, 'utf8').trim();
      if (text) return text;
    }
  }
  return '';
}

/// Fills `{{name}}` placeholders in a preamble from --task-var pairs.
///
/// A static preamble could not hold the rules it exists for: which working copy
/// this task owns, who else is running and in what scope, which suffix keeps
/// fixtures from colliding with a sibling's — all computed at dispatch. A file
/// that can't express that gets bypassed for a hand-written brief generator,
/// which is exactly what happened. The router computes the values (it is already
/// a program), the engine only substitutes: interpolation, not a hook.
///
/// Both directions are hard errors: a placeholder with no value would ship a
/// literal "{{worktree}}" that reads as a rule nobody wrote, and a value with no
/// placeholder is a misspelled key — the dispatch then goes out silently MISSING
/// a rule the router believed it attached, failing quietly here and loudly hours
/// later in someone else's files.
function renderPreamble(text, vars) {
  const used = new Set();
  const rendered = text.replace(/\{\{([a-z0-9][a-z0-9_-]*)\}\}/g, (_, key) => {
    if (!(key in vars)) {
      die(`preamble.md references {{${key}}}, but no --task-var ${key}=... was given.`, 2);
    }
    used.add(key);
    return vars[key];
  });
  const unused = Object.keys(vars).filter((k) => !used.has(k));
  if (unused.length) {
    die(`--task-var ${unused.join(', ')} passed, but the preamble has no {{${unused[0]}}} placeholder `
      + '— a typo here silently drops a standing rule from the dispatch.', 2);
  }
  return rendered;
}

/// The brief body as it is written to disk AND sent: the router's message,
/// then the rendered preamble. One function so `send --task` and `task open`
/// cannot drift into composing it differently.
function composeBrief(address, message, vars) {
  const preamble = preambleText(address);
  if (!preamble) {
    if (Object.keys(vars).length) {
      die(`--task-var was passed, but ${address} has no preamble.md (nor a tree-wide _meta/preamble.md) to substitute into.`, 2);
    }
    return message;
  }
  return `${message}\n\n---\n\n${renderPreamble(preamble, vars)}`;
}

/// Appends a round to an EXISTING open brief instead of starting a new file.
/// The middle of a task's life — dispatched, nudged/corrected N times, closed —
/// is where the record is most easily lost: the follow-up ends up in an ad-hoc
/// scratch path, or nowhere. One growing file per task beats a scatter nobody
/// correlates later. N is counted from the file, so it survives out-of-band
/// appends.
function appendTaskFollowup(address, name, body, reason) {
  const path = join(tasksDir(address), name);
  const existing = readFileSync(path, 'utf8');
  const n = (existing.match(/^## Follow-up \d+/gm) || []).length + 1;
  const head = `## Follow-up ${n} (${stamp()})${reason ? ` — ${reason}` : ''}`;
  writeFileSync(path, `${existing.replace(/\s+$/, '')}\n\n---\n\n${head}\n\n${body}\n`);
  return { rel: `tasks/${name}`, round: n };
}

/// Cold read of a cell's briefs — open at the top level, closed under done/.
/// "What is this agent working on" should be one command, like every other piece
/// of node state; without it, callers reimplement the directory walk and the
/// resolve-by-substring rule in whatever language their orchestration uses.
function listTaskBriefs(address) {
  const read = (dir, state) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => {
        const body = readFileSync(join(dir, e.name), 'utf8');
        return {
          agent: address,
          brief: e.name,
          state,
          followups: (body.match(/^## Follow-up \d+/gm) || []).length,
        };
      })
      .sort((a, b) => (a.brief < b.brief ? -1 : a.brief > b.brief ? 1 : 0));
  };
  return [...read(tasksDir(address), 'open'), ...read(tasksDoneDir(address), 'done')];
}

function metaDir(address) { assertValidAddress(address); return join(META_ROOT, ...address.split('/')); }
function passportPath(address) { return join(metaDir(address), 'passport.json'); }
function dialogPath(address) { return join(metaDir(address), 'dialog.md'); }
function lockPath(address, session) { return join(metaDir(address), 'locks', `${session}.json`); }

function readMeta(address) {
  const p = passportPath(address);
  if (!existsSync(p)) return null;
  // A torn passport (written by a pre-atomic-write engine, or any hard kill)
  // must fail ONE readable line naming the file — not a raw SyntaxError stack
  // from every cold read.
  let m;
  try {
    m = JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    die(`Passport for "${address}" is unreadable — ${p} is damaged (most likely a torn write: the writer died mid-file).\n`
      + `A previous version should be recoverable from git history: git log -- "${p}".`, 1);
  }
  // MIGRATION — pre-sessions passports held one flat session_id. Synthesize
  // sessions.main so every reader sees one shape; idempotent, so mixed-version
  // trees stay safe. The old id must SURVIVE as sessions.main.id (resumes key
  // on it). created/last_used are unknowable retroactively — m.born is the
  // honest stand-in. NOT written back here: readMeta runs on cold paths that
  // must not touch disk, and the next writeMeta persists the migrated shape.
  if (m && !m.sessions) {
    m.sessions = {
      main: {
        id: m.session_id,
        title: 'main',
        created: m.born,
        last_used: m.born,
        calls: m.ledger?.calls || 0,
        cost_usd: m.ledger?.cost_usd || 0,
        last_cache_read_tokens: m.ledger?.last_cache_read_tokens || 0,
        failed_calls: m.ledger?.failed_calls || 0,
        history: m.session_history || [],
        state: 'open',
      },
    };
    delete m.session_history;
  }
  return m;
}

// Atomic persist: write a sibling temp file, then rename over the target. A
// process killed mid-writeFileSync left a TRUNCATED passport.json, after which
// every cold read of the tree (tree/cost/status/session list/any budgeted
// send) died on a raw JSON SyntaxError. The temp file lives in the SAME
// directory so the rename is an atomic same-volume move (renameSync over an
// existing file works on Windows), and carries the pid so two processes
// writing different files (or config.json, which has no cell mutex) never
// take each other's temp file.
function writeJsonAtomic(p, text) {
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, p);
}

function writeMeta(address, meta) {
  // LEGACY MIRROR, deliberate — do not "clean up": an older copy of this
  // engine pointed at a migrated tree reads meta.session_id and thereby
  // degrades to "only sees main" instead of hard-failing on undefined.
  if (meta.sessions && meta.sessions.main) meta.session_id = meta.sessions.main.id;
  const p = passportPath(address);
  mkdirSync(dirname(p), { recursive: true });
  writeJsonAtomic(p, JSON.stringify(meta, null, 2) + '\n');
}

// The ONLY safe way to change a passport from a path that ran a backend call.
//
// The per-session lock doesn't cover this: sessions are the unit of
// conversation, but passport.json is one file PER CELL, and parallel sessions of
// one address are a supported pattern. A plain readMeta -> mutate -> writeMeta
// therefore spans the whole call with a snapshot taken before it, and the last
// writer wins. Observed, not theorized: three concurrent `session new` on one
// address left ONE of the three entries in sessions{}.
//
// Re-reading INSIDE the mutex is the point: passing the pre-call `meta` in would
// reintroduce the very overwrite this exists to stop. The mutator gets the fresh
// object and must express its change as a delta against it.
function updateMeta(address, mutate) {
  return withCellMutex(address, 'passport', () => {
    const fresh = readMeta(address);
    if (!fresh) die(`Agent "${address}" disappeared while a call was in flight.`, 1);
    mutate(fresh);
    writeMeta(address, fresh);
    return fresh;
  });
}

// Node ledger = derived aggregate over sessions (the source of truth).
// RECOMPUTED as sums, never incremented: two write sites can drift, one
// recompute cannot. Every counter change lands on a session entry first and
// flows through here — no call site bumps ledger counters directly.
// last_cache_read_tokens is NOT summed: it is the latest observation, tracking
// whichever session ran last (set explicitly by wake()/cmdSessionNew).
function recomputeLedger(meta) {
  let calls = 0, costUsd = 0, failedCalls = 0, unknownCostCalls = 0;
  for (const s of Object.values(meta.sessions)) {
    calls += s.calls || 0;
    costUsd += s.cost_usd || 0;
    failedCalls += s.failed_calls || 0;
    unknownCostCalls += s.unknown_cost_calls || 0;
  }
  meta.ledger.calls = calls;
  meta.ledger.cost_usd = costUsd;
  meta.ledger.failed_calls = failedCalls;
  // A backend that can report a structural 0 (flat-rate/subscription tiers)
  // sets costAvailable: false rather than costUsd: 0 — this is how many of
  // those zeros are hiding in the total above, so cost_usd isn't silently
  // read as "that's really all it cost" when it isn't.
  meta.ledger.unknown_cost_calls = unknownCostCalls;
}

function readConfig() {
  if (!existsSync(CONFIG_PATH)) return { ...CONFIG_DEFAULTS };
  // Same guard as readMeta, for the same reason: an unparseable file must name
  // itself rather than surface as a raw SyntaxError from whichever command
  // happened to read it. Atomic writes make this rare, not impossible — the
  // file predates them, and nothing stops a human from editing it by hand.
  try {
    return { ...CONFIG_DEFAULTS, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) };
  } catch (e) {
    return die(`Config file is corrupt and cannot be parsed: ${CONFIG_PATH}\n  ${e.message}\n`
      + '  Delete it to fall back to session defaults, or restore it from your project history.', 1);
  }
}

function writeConfig(cfg) {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeJsonAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

function parentAddress(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? null : address.slice(0, i);
}

function segCount(address) { return address ? address.split('/').length : 0; }

function shortName(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? address : address.slice(i + 1);
}

// Walk up to the root for the nearest node that EXPLICITLY set `field`, else
// fall back to session config. This is what makes an override at one node shield
// its whole subtree from later `config set` changes, while nodes that never set
// it track the session default live (plan §8.3).
function resolveLimit(fromAddress, field, config) {
  let cur = fromAddress;
  while (cur !== null) {
    const m = readMeta(cur);
    if (m && m.limits && Object.prototype.hasOwnProperty.call(m.limits, field)) {
      return { value: m.limits[field], scopeAddress: cur };
    }
    cur = parentAddress(cur);
  }
  return { value: config[field], scopeAddress: null };
}

// Every address directory under _meta/ holds a passport.json plus a
// subdirectory per child — no collision with config.json, which sits directly in
// META_ROOT and is never a directory.
//
// `marker` exists for one caller: a birth that FAILED leaves a runs.jsonl and no
// passport, so the ledger of the one call class where money was spent and no
// node exists would be unreachable from a passport-keyed walk (`runs` — see
// cmdRuns).
function walkMeta(prefix = '', marker = 'passport.json') {
  const dir = prefix ? join(META_ROOT, ...prefix.split('/')) : META_ROOT;
  if (!existsSync(dir)) return [];
  let out = [];
  if (prefix && existsSync(join(dir, marker))) out.push(prefix);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out = out.concat(walkMeta(prefix ? `${prefix}/${entry.name}` : entry.name, marker));
    }
  }
  return out.sort();
}

function subtreeCost(scopeAddress) {
  const all = walkMeta().filter((a) => !scopeAddress || a === scopeAddress || a.startsWith(scopeAddress + '/'));
  return all.reduce((sum, a) => sum + (readMeta(a)?.ledger?.cost_usd || 0), 0);
}

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 16);
}

function appendDialog(address, from, to, message, reply) {
  const t = stamp();
  mkdirSync(metaDir(address), { recursive: true });
  appendFileSync(dialogPath(address),
    `\n---\n\n**[${t}] ${from} -> ${to}:**\n\n${message}\n\n**[${t}] ${address}:**\n\n${reply}\n`);
}

/// Append-only ledger of BACKEND CALLS: a line when one starts, another when it
/// ends. Two lines, not one on completion, because the value is in the asymmetry
/// — a start with no end is the state that must never read as "finished".
///
/// Nothing else records it: passport.json reflects only COMPLETED calls, the
/// `[TURN FAILED]` dialog entry is written by the engine (so a SIGKILLed wrapper
/// writes neither), and the session lock — the one artifact a dead process
/// leaves — is reclaimed by the next call on that name, disappearing exactly
/// when someone asks what happened. Callers built their own receipt files
/// outside the tree for want of this.
///
/// NOT authoritative about the executor: the engine books only what its own
/// process saw. A missing end line means "this wrapper didn't live to write
/// one" — the agent may well have finished and committed. That is what `runs`
/// prints.
function runsPath(address) { return join(metaDir(address), 'runs.jsonl'); }

function runsAppend(address, entry) {
  mkdirSync(metaDir(address), { recursive: true });
  // Best-effort: a call must never fail because its own bookkeeping couldn't be
  // written. A lost line degrades `runs` to "unknown" — the same conservative
  // direction the mechanism already leans.
  try { appendFileSync(runsPath(address), JSON.stringify(entry) + '\n'); } catch { /* unwritable meta dir */ }
}

function runStart(address, { call, session, brief }) {
  // pid + start instant: unique, since the engine is one call per process, and
  // readable by a human matching a line against a shell job.
  const id = `${process.pid}-${Date.now()}`;
  runsAppend(address, { run: id, ev: 'start', t: new Date().toISOString(), call, session, brief: brief || null, pid: process.pid });
  return id;
}

function runEnd(address, id, out) {
  const outcome = !out ? 'threw'
    : out.rejected ? 'rejected'
      : out.launchFailed ? 'launch-failed'
        : out.isError ? 'error'
          : 'ok';
  runsAppend(address, {
    run: id,
    ev: 'end',
    t: new Date().toISOString(),
    outcome,
    cost_usd: (out && out.costUsd) || 0,
    error: out && out.isError ? String(out.result).slice(0, 300) : undefined,
  });
}

/// Pairs start/end lines back up. A start with no end is reported as `unknown`
/// — the case the whole file exists for. `limit` 0 = everything; cmdRuns passes
/// 0 and slices AFTER merging agents, since a per-agent slice can't answer "what
/// ran last" across a tree.
function readRuns(address, limit) {
  const p = runsPath(address);
  if (!existsSync(p)) return [];
  const byId = new Map();
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e = null;
    try { e = JSON.parse(line); } catch { continue; } // torn final line after a hard kill
    if (!e || !e.run) continue;
    const cur = byId.get(e.run) || { run: e.run, agent: address };
    if (e.ev === 'start') Object.assign(cur, { started: e.t, call: e.call, session: e.session, brief: e.brief, pid: e.pid });
    if (e.ev === 'end') Object.assign(cur, { ended: e.t, outcome: e.outcome, cost_usd: e.cost_usd, error: e.error });
    byId.set(e.run, cur);
  }
  const rows = [...byId.values()].map((r) => ({ ...r, outcome: r.outcome || 'unknown' }));
  rows.sort((a, b) => String(a.started || '').localeCompare(String(b.started || '')));
  return limit > 0 ? rows.slice(-limit) : rows;
}

/// The brief a `send` is dispatching, so runStart can name it without threading
/// a parameter through cmdSend -> wake -> callBackend — three layers, only one
/// of which ever has a brief (up/relay/compact never do).
let dispatchedBrief = null;

// PER SESSION, not per address: two sessions of one agent may legally run in
// parallel, and an address-wide lock would serialize away the concurrency the
// sessions map exists for. Engine-written only — a liveness signal for cold
// reads ("a call is in flight on this session"), which passport.json can't give
// since it reflects only the last COMPLETED call.
// A lock records the ceiling its own call runs under, because staleness has to
// be judged against THAT, not against a constant. With a fixed 25-minute rule a
// 90-minute call (--backend-opt timeout=90m) would be declared dead at 25 and
// another process could take its session mid-flight — the exact race the
// exclusive create exists to prevent.
function lockStaleMs(lock) {
  const t = lock && Number(lock.timeout_ms);
  return Number.isFinite(t) && t > 0 ? t + LOCK_STALE_GRACE_MS : LOCK_STALE_MS;
}

function acquireLock(address, session, call, timeoutMs = null) {
  mkdirSync(join(metaDir(address), 'locks'), { recursive: true });
  const p = lockPath(address, session);
  const body = JSON.stringify({ started_at: new Date().toISOString(), call, session, timeout_ms: timeoutMs || undefined }) + '\n';
  // Exclusive create ('wx') is THE point: a plain write lets two engine
  // processes both believe they hold the same session — hit in production, and
  // one process had to be killed by hand.
  try {
    writeFileSync(p, body, { flag: 'wx' });
    return;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  // Lost the create: a live sibling holds this session, or a dead one left a
  // corpse. Unreadable (torn write under a hard kill) or past its own ceiling
  // => reclaimable: unlink and retry the exclusive create ONCE. Still EEXIST =>
  // another reclaimer won; fresh => genuinely live. Busy, exit 7.
  //
  // Unreadable is AMBIGUOUS, so re-read before believing it — the same window
  // withCellMutex documents: `wx` creates the file and writes its content in two
  // steps, so a loser can read it empty microseconds after the winner created
  // it. Treating that as a corpse deletes a LIVE session lock and lets two
  // processes drive one conversation — precisely the race this exclusive create
  // exists to prevent. A real hard-kill remnant never becomes parseable.
  let existing = null;
  for (let waited = 0; waited <= 200 && !existing; waited += 20) {
    if (waited) sleepMs(20);
    try { existing = JSON.parse(readFileSync(p, 'utf8')); } catch { /* not parseable yet, or a corpse */ }
  }
  const startedMs = existing ? Date.parse(existing.started_at) : NaN;
  const staleOrTorn = Number.isNaN(startedMs) || (Date.now() - startedMs) > lockStaleMs(existing);
  if (!staleOrTorn) sessionBusyDie(address, session, call);
  try { unlinkSync(p); } catch { /* raced away — the exclusive create below decides atomically */ }
  try {
    writeFileSync(p, body, { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') sessionBusyDie(address, session, call); // lost the re-claim race
    throw e;
  }
}

// Exit 8, distinct from exit 3: the ADDRESS exists but this particular session
// NAME on it doesn't — a materially different fact than "no such agent" for a
// script deciding what to do next (a missing agent is unrecoverable from here;
// a missing session is exactly the case for creating one). Before this split,
// both cases died with the same code and a caller had to grep stderr text to
// tell them apart — the same reasoning that already gives busy (7), retired (6)
// and a pending limit ask (5) their own codes instead of overloading exit 1.
function dieNoSession(address, session) {
  die(`Agent "${address}" has no session "${session}" — see: node agent-tree.js session list ${address}`, 8);
}

// Exit 7 is neither 2 nor 6 on purpose: 2 is a LIMIT refusal (the router answers
// it with request-limit, meaningless here) and 6 is retired — permanent. Busy is
// TRANSIENT, and a calling script must be able to tell it from both.
function sessionBusyDie(address, session, call) {
  let startedMs = NaN;
  try { startedMs = Date.parse(JSON.parse(readFileSync(lockPath(address, session), 'utf8')).started_at); } catch { /* torn */ }
  const mins = Number.isNaN(startedMs) ? '?' : Math.max(0, Math.floor((Date.now() - startedMs) / 60000));
  die(`Session "${session}" of "${address}" is busy (${call}, started ${mins}m ago) — wait for the in-flight call to finish before waking the same session again.`, 7);
}

function releaseLock(address, session) {
  try { unlinkSync(lockPath(address, session)); } catch { /* ENOENT: already gone — fine */ }
}

function budgetMutexPath(scopeAddress) {
  return scopeAddress ? join(metaDir(scopeAddress), 'locks', '_budget.mutex') : join(META_ROOT, 'locks', '_budget.mutex');
}

// Held for the WHOLE budget-checked call, not a millisecond section like
// withCellMutex: the real cost isn't known until the call returns, so the only
// thing an atomic check can reserve is exclusive progress against the scope,
// not a dollar figure — checking "spent < budget" and then calling without
// holding anything let two parallel calls both pass the same stale snapshot
// and land over budget together (reproduced: cap $0.02, two parallel $0.01
// calls landed at $0.04). Unlike withCellMutex this never gives up and
// proceeds unguarded — an abandoned wait here IS the overshoot this exists to
// prevent — and staleness uses the holder's OWN declared timeout
// (lockStaleMs), because the section it guards is a real backend call that
// can legitimately run minutes, not milliseconds.
function acquireBudgetMutex(scopeAddress, timeoutMsForThisCall) {
  const p = budgetMutexPath(scopeAddress);
  mkdirSync(dirname(p), { recursive: true });
  const body = JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid, timeout_ms: timeoutMsForThisCall || undefined }) + '\n';
  for (;;) {
    try { writeFileSync(p, body, { flag: 'wx' }); return; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let holder = null;
    for (let waited = 0; waited < 200 && !holder; waited += 20) {
      if (waited) sleepMs(20);
      try { holder = JSON.parse(readFileSync(p, 'utf8')); } catch { /* not parseable yet, or a corpse */ }
    }
    const startedMs = holder ? Date.parse(holder.started_at) : NaN;
    if (Number.isNaN(startedMs) || Date.now() - startedMs > lockStaleMs(holder)) {
      try { unlinkSync(p); } catch { /* raced away — the next exclusive create decides */ }
      continue;
    }
    sleepMs(500); // a real gap: this section runs as long as the call it guards
  }
}

function releaseBudgetMutex(scopeAddress) {
  try { unlinkSync(budgetMutexPath(scopeAddress)); } catch { /* ENOENT: already gone — fine */ }
}

// Short mutex over the cell's SHARED state — passport.json and the cell's git
// repo — as opposed to acquireLock, which guards ONE session's conversation.
//
// Conflating the two granularities is what broke: parallel sessions hold
// different session locks (correctly — different conversations) and then both
// mutate one passport and run `git add -A && git commit` in one repository.
// Observed in one evening: lost session entries, and `git commit FAILED after
// retries` when two turns of a cell committed at once.
//
// WAITS instead of refusing, unlike sessionBusyDie: concurrent sessions are
// supported, not a user error, and these sections are milliseconds long.
//
// `.mutex`, NOT `.json`: it shares a directory with `<session>.json` locks, and
// the namespaces must not touch. Under a `.json` name this file was BOTH a
// phantom session in lockEntries() ("[busy: ?/_cell]") AND on a collision course
// with a session legitimately named `_cell` — a sibling's mutex would judge that
// live lock stale after CELL_MUTEX_STALE_MS and DELETE it, disarming
// sessionBusyDie for a call still in flight (both reproduced). lockEntries()
// already skips non-`.json` files.
//
// Factored out of withCellMutex so a mutex can also be taken at a path with no
// address of its own (root-level births share no cell to lock) — the
// algorithm doesn't care what it's protecting, only withCellMutex does.
function withMutexAt(mutexPath, label, fn) {
  mkdirSync(dirname(mutexPath), { recursive: true });
  const body = JSON.stringify({ started_at: new Date().toISOString(), what: label, pid: process.pid }) + '\n';
  const deadline = Date.now() + CELL_MUTEX_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(mutexPath, body, { flag: 'wx' }); // exclusive create — same primitive as acquireLock
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let holder = null;
    try { holder = JSON.parse(readFileSync(mutexPath, 'utf8')); } catch { /* not parseable YET, or a corpse */ }
    // An unreadable file is AMBIGUOUS, not necessarily a corpse: the wx create
    // above is a plain write, so a waiter can read it in the window between
    // the holder's create and its content landing — calling that "stale"
    // deleted a LIVE mutex and let two processes into the section (observed:
    // six parallel births, 1 round in 10, a child registered nowhere — its
    // passport written, the parent's children[] update lost to the double
    // entry). Re-read briefly before declaring a corpse: a live holder's
    // content lands in microseconds, a real hard-kill remnant never becomes
    // parseable and is reclaimed below exactly as before.
    if (!holder) {
      for (let waited = 0; waited < 200 && !holder; waited += 20) {
        sleepMs(20);
        try { holder = JSON.parse(readFileSync(mutexPath, 'utf8')); } catch { /* still not parseable */ }
      }
    }
    const startedMs = holder ? Date.parse(holder.started_at) : NaN;
    // A corpse would otherwise block this cell forever; the window is huge
    // relative to the real (millisecond) sections, so a live holder is safe.
    if (Number.isNaN(startedMs) || Date.now() - startedMs > CELL_MUTEX_STALE_MS) {
      try { unlinkSync(mutexPath); } catch { /* raced away — the next exclusive create decides */ }
      continue;
    }
    if (Date.now() > deadline) {
      // Give up on the LOCK, not the WORK: proceeding unserialized risks a lost
      // update, but failing here discards a backend call already paid for. Say
      // so loudly rather than silently doing either.
      console.error(`[agent-tree] withMutexAt(${label}): waited ${CELL_MUTEX_WAIT_MS}ms, proceeding WITHOUT the lock — concurrent writes may be lost.`);
      return fn();
    }
    sleepMs(50);
  }
  try { return fn(); } finally {
    try { unlinkSync(mutexPath); } catch { /* ENOENT: already gone — fine */ }
  }
}

function withCellMutex(address, what, fn) {
  return withMutexAt(join(metaDir(address), 'locks', '_cell.mutex'), `${address}, ${what}`, fn);
}

// Root-level births (no parent) share no cell to lock, but the same
// check-then-reserve step they need (reserveChildSlot) still has to be
// atomic against each other. One fixed file under META_ROOT plays that role.
function withRootMutex(what, fn) {
  return withMutexAt(join(META_ROOT, 'locks', '_root.mutex'), `(root), ${what}`, fn);
}

// Scan ALL per-session locks of an address (cold read). Also disposes the
// pre-sessions `_meta/<address>/lock.json`, which locked the whole ADDRESS and
// serialized away the concurrency sessions exist for: no writer recreates it
// after an upgrade, so unlink on sight and ignore its content.
function lockEntries(address) {
  const legacy = join(metaDir(address), 'lock.json');
  if (existsSync(legacy)) { try { unlinkSync(legacy); } catch { /* raced gone */ } }
  const dir = join(metaDir(address), 'locks');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let lock = null;
    try { lock = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { /* torn write under a hard kill */ }
    const startedMs = lock ? Date.parse(lock.started_at) : NaN;
    const unreadable = Number.isNaN(startedMs);
    out.push({
      session: f.slice(0, -'.json'.length),
      call: (lock && lock.call) || '?',
      ageMin: unreadable ? '?' : Math.max(0, Math.floor((Date.now() - startedMs) / 60000)),
      stale: unreadable || (Date.now() - startedMs) > lockStaleMs(lock),
    });
  }
  return out;
}

// Node annotation for tree/status: ALL in-flight sessions in ONE bracket, e.g.
// ' [busy: send/main, started 2m ago; up/task-a, started 1m ago]'.
function busyLabel(address) {
  const parts = lockEntries(address).map((e) => e.stale
    ? `stale lock: ${e.call}/${e.session}, started ${e.ageMin}m ago — process likely died, safe to ignore`
    : `${e.call}/${e.session}, started ${e.ageMin}m ago`);
  return parts.length ? ` [busy: ${parts.join('; ')}]` : '';
}

// True only while THIS session holds a parseable, not-stale lock — gates
// `session close` and `session new --from`, where racing a running call's
// completion write (or copying a mid-append transcript) must be refused.
function sessionLockLive(address, session) {
  return lockEntries(address).some((e) => e.session === session && !e.stale);
}

// Per-session counterpart of busyLabel for `session list` rows.
function sessionBusyLabel(address, session) {
  const e = lockEntries(address).find((x) => x.session === session);
  if (!e) return '';
  return e.stale
    ? ` [stale lock: ${e.call}, started ${e.ageMin}m ago — process likely died, safe to ignore]`
    : ` [busy: ${e.call}, started ${e.ageMin}m ago]`;
}

// Version history of an agent's own memory (charter.md/notes/), kept by the
// ENGINE — the GUARANTEED history. The agent is also taught (systemPrompt) to
// commit at real checkpoints so the log carries its own words; this commit is
// the unconditional safety net over whatever that left uncommitted, including
// an agent that never bothers. `git push` is denied to it, so the repo stays
// local. "Nothing changed" is normal — commitCell detects an empty index
// explicitly rather than swallowing a non-zero exit.
function gitCell(address, args) {
  return spawnSync('git', args, { cwd: cellDir(address), encoding: 'utf8' });
}

// Idempotent, and called from commitCell rather than only from cmdNew: cells
// born on an older engine build have no repo of their own, and `git` with cwd
// inside such a cell walks UP to the enclosing PROJECT repo. Every turn of every
// pre-existing agent was therefore committing `git add -A` against the project's
// own branch, sweeping in whatever was dirty, under messages like
// "turn 22 [task-57]". Retrofitting on the next commitCell closes that with no
// migration step.
//
// The project's own .gitignore must exclude the nested .git (else it registers
// as an embedded-repo gitlink) and the transient lock files under _meta. Left to
// be remembered by hand, it was missed twice — both entries added after the
// symptom showed up. The engine owns the requirement, so it maintains the file:
// idempotent by marker, append-only, never reordering what a human wrote.
const PROJECT_GITIGNORE_MARKER = '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)';

// Local runtime/session-state directories of coding CLIs an agent might invoke
// from inside a cell — researched, not guessed: rush (rush.db/locks/logs at
// cwd), Codex (project .codex/config.toml), Gemini (.gemini/storage/ session
// data), OpenCode (.opencode/opencode.db). `.crush/` and `.dsh/` are mostly
// global XDG dirs today, listed defensively — ignoring a directory that is never
// created costs nothing. This is NOT the backend contract (backends/README.md),
// which stays generic and names no tool: this is the opposite kind of list —
// concrete, named, growing as tools are observed, like any language's own
// .gitignore template naming node_modules/.
//
// `.claude/` is deliberately absent: it is meant to be COMMITTED (settings.json,
// skills/), and conversation history lives in ~/.claude/projects/, not here.
// Ignoring it would discard memory, not clutter.
const KNOWN_TRANSIENT_TOOL_DIRS = ['.rush/', '.crush/', '.codex/', '.gemini/', '.opencode/', '.dsh/'];

function ensureProjectGitignore() {
  const path = join(projectDir, '.gitignore');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (existing.includes(PROJECT_GITIGNORE_MARKER)) return;
  const relAgentsRoot = AGENTS_ROOT.startsWith(projectDir)
    ? AGENTS_ROOT.slice(projectDir.length).replace(/^[\\/]+/, '').split('\\').join('/')
    : '.agents';
  const block = [
    '',
    PROJECT_GITIGNORE_MARKER,
    `${relAgentsRoot}/**/.git/`,
    `${relAgentsRoot}/_meta/**/locks/`,
    ...KNOWN_TRANSIENT_TOOL_DIRS,
    '',
  ].join('\n');
  writeFileSync(path, existing.replace(/\n*$/, '\n') + block);
}

// The same list seeds the CELL's own .gitignore: a cell is its own repo, so a
// tool run from inside it would otherwise commit its runtime state into the
// cell's history too. Never overwrites an existing .gitignore — a human or a
// backend may have written a more specific one.
//
// Git identity is the ADDRESS, not a shared "agent-tree" name: `git log` inside
// a cell is already scoped to that agent, but commits travel between cells
// (up/fork/rebirth), and the identity should travel with the content.
//
// isBirth is an explicit signal, not inferred from disk: cmdNew writes the
// starter charter.md BEFORE calling this, so existsSync(charterPath()) would be
// true every time and report every real birth as an "adopt".
// Loud, not fatal, same posture as commitCell's own retry loop: a birth
// already paid for a backend call, and failing the whole command over a git
// hiccup would discard that. But a silently swallowed `git init`/`config`
// failure used to surface much later as an unexplained "commit FAILED after
// retries" somewhere else entirely — name the actual failing step here.
function gitCellChecked(address, cmdArgs, label) {
  const res = gitCell(address, cmdArgs);
  if (res.status !== 0) {
    console.error(`[agent-tree] git ${cmdArgs[0]} failed while ${label} for "${address}" (status=${res.status}): ${(res.stderr || '').trim()}`);
  }
  return res;
}

function initCellGit(address, { isBirth = false } = {}) {
  if (existsSync(join(cellDir(address), '.git'))) return;
  ensureProjectGitignore();
  gitCellChecked(address, ['init', '-q'], 'initializing the cell repo');
  gitCellChecked(address, ['config', 'user.name', address], 'setting git identity');
  gitCellChecked(address, ['config', 'user.email', `${address.replace(/\//g, '.')}@agent-tree.local`], 'setting git identity');
  const ignore = join(cellDir(address), '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, KNOWN_TRANSIENT_TOOL_DIRS.join('\n') + '\n');
  gitCellChecked(address, ['add', '-A'], 'staging the initial commit');
  gitCellChecked(address, ['commit', '-q', '-m', isBirth ? 'birth: initial charter' : 'adopt: existing cell state'], 'creating the initial commit');
}

// Blocking pause (Atomics.wait parks the thread without spinning — fine for a
// CLI): retries need REAL gaps so a sibling holding index.lock can finish. The
// third arg is the EXPECTED value at element 0 (zero-initialized) — it must be
// 0, or wait returns 'not-equal' immediately without sleeping.
function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Serialized per cell by withCellMutex: two turns of one address race on a
// single index (observed: "git commit FAILED after retries" from two of three
// parallel dispatches), and worse, each `add -A` stages whatever the other turn
// has half-written. The retry loop stays as the second line of defence against
// an index.lock held from outside. A still-failing commit is reported loudly but
// is NOT fatal — the turn's answer must still reach its caller.
function commitCell(address, message) {
  withCellMutex(address, 'git', () => {
    initCellGit(address);
    gitCell(address, ['add', '-A']);
    // Ordinary nothing-to-commit case detected WITHOUT running a doomed
    // commit: `diff --cached --quiet` exits 0 iff nothing is staged.
    if (gitCell(address, ['diff', '--cached', '--quiet']).status === 0) return;
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) sleepMs(attempt === 1 ? 300 : 900);
      res = gitCell(address, ['commit', '-q', '-m', message]);
      if (res.status === 0) return;
    }
    console.error(`[agent-tree] commitCell("${address}"): git commit FAILED after retries; git says: ${(res.stderr || '').trim()}`);
  });
}

// Must return a SINGLE LINE — see backends/claude.js for why (cmd.exe/shell:true
// mangles multi-line args; the lesson generalizes, so every backend gets a
// flattened prompt regardless of whether it would strictly need it).
function systemPrompt(meta) {
  const parent = meta.parent ? meta.parent : '(no parent — your "up" is addressed to the user directly)';
  const children = (meta.children || []).length ? meta.children.join(', ') : '(none yet)';
  const contactsLine = (meta.contacts || []).length ? meta.contacts.map((c) => `${c.name} (${c.address})`).join(', ') : '(none)';
  const text = `You are an agent for the layer "${meta.role}". Your address in the tree: ${meta.address}.
Your memory: charter.md (your contract and children map) and notes/ — both in
your working directory, both yours to write. Beside them, tasks/ holds dated
briefs written FOR you: read-only reference, and worth rereading, since a brief
outlives the conversation that delivered it. Your real project files are
reachable through your added directory — a separate place, not your memory.

Parent: ${parent}. Anything outside your layer goes to them.
Your children: ${children}. You have no direct channel to siblings (your parent's other children besides you).
Your contacts: ${contactsLine}. Contacts are agents the router named as reachable
for you, independent of tree position.

If your child X asks you for something belonging to a DIFFERENT child Y, and you
don't know the answer from memory or charter.md — reply with ONLY one line:
ASK_SIBLING(Y): <question for Y>, where Y is the short name of the OTHER child,
never the one who just wrote to you: naming the sender is a direction error. If
you do know the answer, just answer as plain text and wake nobody.

The same escape hatch exists when YOU are asked directly: if the answer lives
with one of your children, your parent, or a contact, and you don't know it
yourself, reply with a line ASK(<name>): <question>, where <name> is that child's
short name, the contact's alias, or the literal word "parent". A last resort
too — knowing the answer means answering it. Several ASK lines in one reply are
fine when you genuinely need them.

Hold onto three things: what your layer promises outward; your children's names
and promises (not their implementation); your own decisions and why. Write
conclusions, not raw material — raw material lives with whoever produced it.
Keep charter.md CURRENT rather than appended-to: when something there turns out
wrong, rewrite that part instead of leaving both claims side by side. Every
version is kept outside your view, so editing freely loses nothing.

At a real checkpoint, commit your own work: git add and git commit with a
message saying what and why. Not on every trivial edit — the engine commits
after each of your turns anyway, so nothing is lost if you skip it; your own
commits exist so the history carries your reasoning, not just timestamps.

You do not act on your own initiative: you respond to an incoming message and
then stop.`;
  return text.replace(/\s+/g, ' ').trim();
}

function budgetGuard(scopeLabel, spent, budget) {
  console.error(`Refused: branch budget for ${scopeLabel} exhausted ($${spent.toFixed(4)} / $${budget}).`);
}

// backendName defaults so a caller that doesn't care stays on the shipped
// default; backendOpts is the per-session --backend-opt bag, passed through
// untouched — interpreting (and validating) it is the backend's job, not
// ours.
function callBackend(meta, message, { resumeSessionId, fork = false, session = 'main', backendName = 'claude', backendOpts = {}, runId = null } = {}) {
  const backend = resolveBackendModule(backendName);
  mkdirSync(cellDir(meta.address), { recursive: true });
  // Backends throw (rather than returning isError) for input-shape problems
  // caught before ever touching the network — a newline or a literal "%" in
  // an arg (backends/claude.js). Catch here so that surfaces as a clean
  // die(), not a raw stack trace — the caller shouldn't have to know which
  // backend-internal invariant a throw vs. an isError result corresponds to.
  let out;
  try {
    out = backend.call({
      cwd: cellDir(meta.address),
      addDir: projectDir,
      agentsRootAbs: AGENTS_ROOT_GLOB,
      model: meta.model,
      effort: meta.effort,
      systemPrompt: systemPrompt(meta),
      resumeSessionId,
      fork,
      message,
      backendOpts,
    });
  } catch (e) {
    // die() exits, skipping wake()'s try/finally — drop the lock here or a
    // rejected arg leaks a live-looking one. `session` rides along in opts
    // solely so THIS release names the right per-session lock.
    releaseLock(meta.address, session);
    // Book the run TERMINAL before dying, or runs.jsonl keeps a start with no
    // end and `runs` prints UNKNOWN — "the executor may still have finished" —
    // for a call that never started, sending the router to dig through the
    // cell's git history on a false alarm. `rejected`: the backend refused the
    // call itself; nothing ran, so cost is 0 and there is nothing to salvage.
    if (runId) runEnd(meta.address, runId, { rejected: true, costUsd: 0 });
    die(`Backend "${backendName}" rejected this call: ${e.message}`, 1);
  }
  // isError is RETURNED, not died on: the subprocess ran and may have written
  // memory files worth salvaging (killed calls land here, with empty or garbage
  // stdout). Salvage lives in wake(), not here, since cmdNew calls this too and
  // a failed birth has nothing prior to salvage.
  return out;
}

// Core "wake" primitive shared by send/up-relay/compact. Enforces session
// existence/state and the budget check (the one limit that gates a wake, not
// a birth) before ever touching the network; concurrent callers of the SAME
// session serialize on its lock.
function wake(address, meta, message, { resume = true, fork = false, callKind = 'send', session = 'main' } = {}) {
  // Form-check even though callers validate: wake builds locks/<session>.json,
  // so this is the last defense against a name escaping META_ROOT.
  assertValidName(session);
  // Session ENTRY first: a typo'd or closed --session must fail with "which
  // session did you mean", never as a budget refusal for a session that isn't
  // there.
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);
  // Like the retired refusal: closed is PERMANENT, so neither request-limit
  // advice (exit 2) nor busy-retry advice (exit 7) applies.
  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
  // The backend is the session's own property, fixed at creation. `|| 'claude'`
  // lazily covers entries written before the field existed — no forced
  // write-back, mirroring readMeta()'s cold migration.
  const backendName = sess.backend || 'claude';

  const config = readConfig();
  const { value: budget, scopeAddress } = resolveLimit(address, 'budget_usd', config);
  // null = no cap (the default) — skip the check AND the mutex entirely,
  // rather than comparing against it (spent >= null coerces to spent >= 0,
  // which would refuse every call). When a cap IS set, hold the scope's
  // budget mutex from the check through the cost being committed below: the
  // real cost isn't known until the call returns, so the only atomic thing to
  // reserve is exclusive progress against the scope, not a dollar figure — two
  // `send`s sharing one $-capped scope used to both pass the same stale
  // snapshot and land over budget together (reproduced: cap $0.02, two
  // parallel $0.01 calls landed at $0.04).
  const budgetHeld = budget !== null;
  if (budgetHeld) acquireBudgetMutex(scopeAddress, backendTimeoutMs(backendName, sess.backendOpts || {}));
  if (budgetHeld) {
    const spent = subtreeCost(scopeAddress);
    if (spent >= budget) {
      releaseBudgetMutex(scopeAddress);
      budgetGuard(scopeAddress || '(whole session)', spent, budget);
      console.error(`To ask for more: node agent-tree.js request-limit ${address} --field budget_usd --value <N> --reason "..."`);
      process.exit(2);
    }
  }

  const sessionOpts = sess.backendOpts || {};
  acquireLock(address, session, callKind, backendTimeoutMs(backendName, sessionOpts));
  const runId = runStart(address, { call: callKind, session, brief: dispatchedBrief });
  let out;
  try {
    out = callBackend(meta, message, {
      resumeSessionId: resume ? sess.id : undefined,
      fork,
      session,
      backendName,
      backendOpts: sessionOpts,
      runId,
    });
  } finally {
    releaseLock(address, session); // runs on success AND on the salvage/die failure path
    runEnd(address, runId, out);   // same reasoning: booked even when the turn failed
  }
  if (out.isError) {
    // launchFailed = the child NEVER STARTED (claude.js retried spawn
    // ETIMEDOUT/EAGAIN and gave up). Nothing ran, so nothing to salvage or book:
    // counting it would record a turn that never existed.
    if (out.launchFailed) {
      if (budgetHeld) releaseBudgetMutex(scopeAddress); // nothing spent — safe to release unconditionally
      die(`Backend "${backendName}" never launched a process: ${out.result}`, 4);
    }

    // SALVAGE — a turn that RAN for minutes and then died (e.g. the 20-minute
    // kill) may have written real content into charter.md/notes/. Commit what's
    // there and log the failure, so the turn leaves a trace.
    appendDialog(address, address, address, message, `[TURN FAILED: ${out.result}]`);
    commitCell(address, 'partial: failed turn');
    // Cost is NOT recorded: no JSON response came back, so there is no figure to
    // book and budget_usd under-counts afterwards. Accepted gap — never guess.
    updateMeta(address, (m) => {
      const s = m.sessions[session];
      s.failed_calls = (s.failed_calls || 0) + 1;
      recomputeLedger(m);
    });
    if (budgetHeld) releaseBudgetMutex(scopeAddress);
    die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
  }

  // Applied to a FRESHLY READ passport, not `meta`: that is a snapshot from
  // before a call that may have run twenty minutes, during which a sibling
  // session booked its own turn. Writing it back is what deleted siblings.
  const fresh = updateMeta(address, (m) => {
    const s = m.sessions[session];
    s.id = out.sessionId;
    s.calls++;
    s.cost_usd += (out.costUsd || 0);
    if (out.costAvailable === false) s.unknown_cost_calls = (s.unknown_cost_calls || 0) + 1;
    s.last_cache_read_tokens = out.cacheReadTokens || 0;
    s.last_used = new Date().toISOString();
    recomputeLedger(m);
    // Latest observation, NOT a sum (see recomputeLedger): the node value
    // tracks whichever session ran last.
    m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
  });
  // Session name in the message: sibling sessions commit into ONE cell git
  // repo, so their turns stay tellable apart in git log.
  commitCell(address, `turn ${fresh.ledger.calls} [${session}]: ${stamp()}`);
  // Only now — cost just spent is committed and visible to subtreeCost, so
  // the next waiter's check runs against a snapshot that includes THIS call.
  if (budgetHeld) releaseBudgetMutex(scopeAddress);
  return out;
}

function reservationPath(address) { return join(metaDir(address), '.reserving'); }

// `.reserving` is what a LATER arrival sees even after the mutex that created
// it is long released (reserveChildSlot below holds that mutex only for the
// check-and-mark, never for the birth call itself) — so it needs its own
// staleness rule, same shape as a session lock: a crashed birth's marker must
// eventually free the address for retry, but a live one (which can legitimately
// run as long as the backend's own timeout) must not be mistaken for a corpse.
function reservationLooksLive(address) {
  const p = reservationPath(address);
  if (!existsSync(p)) return false;
  let r = null;
  try { r = JSON.parse(readFileSync(p, 'utf8')); } catch { return true; } // torn write mid-create — ambiguous, not yet provably dead
  const startedMs = Date.parse(r.started_at);
  if (Number.isNaN(startedMs)) return false; // corrupt content — reclaim
  return (Date.now() - startedMs) <= lockStaleMs(r);
}

function releaseAddressReservation(address) {
  try { unlinkSync(reservationPath(address)); } catch { /* ENOENT: already gone — fine */ }
}

// Live children (have a passport) plus reserved-but-not-yet-born ones (have a
// live `.reserving` marker and nothing else) — a fanout check that only counted
// the former let every concurrent birth past the same stale count (reproduced:
// fanout_max=1, six parallel `new` under one parent all landed as children).
function countLiveOrReservedChildren(parent) {
  const dir = metaDir(parent);
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const childAddress = `${parent}/${entry.name}`;
    if (existsSync(join(dir, entry.name, 'passport.json')) || reservationLooksLive(childAddress)) n++;
  }
  return n;
}

// Atomically decides AND records "this address may be born" before any billed
// call — the fanout count and the address-dup check both race on state shared
// with siblings, so both are settled under one short mutex (never held across
// the call itself, only this check-and-mark). Returns an outcome instead of
// dying: a die()/process.exit() from inside a mutex's callback would skip that
// mutex's own cleanup (same reason callBackend's catch releases the SESSION
// lock by hand before dying) and strand `_cell.mutex`/`_root.mutex` for up to
// CELL_MUTEX_STALE_MS, blocking every other operation on that parent meanwhile.
function reserveChildSlot(address, parent, config) {
  const attempt = () => {
    if (readMeta(address) || reservationLooksLive(address)) return { ok: false, reason: 'dup' };
    if (parent) {
      const { value: fanoutMax } = resolveLimit(parent, 'fanout_max', config);
      const count = countLiveOrReservedChildren(parent);
      if (count >= fanoutMax) return { ok: false, reason: 'fanout', count, fanoutMax };
    }
    mkdirSync(metaDir(address), { recursive: true });
    writeFileSync(reservationPath(address), JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid }) + '\n', { flag: 'wx' });
    return { ok: true };
  };
  return parent ? withCellMutex(parent, 'reserve-child', attempt) : withRootMutex('reserve-child', attempt);
}

function cmdNew() {
  const address = args._[0];
  if (!address) die('Usage: new <address> --role "..." [--model M] [--effort E] [--backend <name>] [--backend-opt key=value] [--from <address>] [--depth-max N] [--fanout-max N] [--budget N|off]  (budget is off by default)', 1);
  if (readMeta(address)) die(`Agent "${address}" already exists.`, 1);

  const parent = parentAddress(address);
  if (parent && !readMeta(parent)) die(`Parent "${parent}" does not exist — create it first.`, 1);

  const config = readConfig();

  // depth: relative to the nearest ancestor (or session root) that pinned depth_max.
  const { value: depthMax, scopeAddress: depthScope } = resolveLimit(parent, 'depth_max', config);
  const relDepth = segCount(address) - segCount(depthScope);
  if (relDepth > depthMax) {
    console.error(`Refused: depth ${relDepth} exceeds depth_max=${depthMax} (bound at: ${depthScope || '(session)'}).`);
    console.error(`To ask for more: node agent-tree.js request-limit ${parent} --field depth_max --value <N> --reason "..."`);
    process.exit(2);
  }

  const role = args.role ? String(args.role) : '(role not specified)';
  // An empty value is a usage error rather than a silent fallback to the
  // default: `--model ""` reads as "I chose a model", and getting haiku instead
  // is a surprise nobody is told about.
  const model = requireFlagValue('model', '--model requires a name: --model <model>') || MODEL_DEFAULT;
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || EFFORT_DEFAULT;
  const forkFrom = requireFlagValue('from', '--from requires an address: --from <address>') || null;

  // Validated BEFORE the birth call: a typo must die here, not inside a billed
  // call.
  const backendName = requireFlagValue('backend', '--backend requires a name: --backend <name>') || 'claude';
  resolveBackendModule(backendName);
  const backendOpts = parseBackendOpts(process.argv.slice(3));
  validateBackendOpts(backendName, backendOpts);

  // Charter-injection fork, NOT a session resume. Claude Code keys a session to
  // the cwd it was created under, and this address gets its OWN cell — resuming
  // the source's id from here is structurally impossible, not a wording problem.
  // Injecting curated memory (charter.md) rather than a raw transcript is also
  // the right semantics for a NEW identity: a new address is a new agent, so it
  // inherits distilled decisions, not a conversation. Live continuity under the
  // SAME identity is the other, already-working path: `session new <address>
  // <name> --from <existing-session>` (same cell, real --resume).
  let forkCharter = '';
  if (forkFrom) {
    if (!readMeta(forkFrom)) die(`Cannot fork — "${forkFrom}" does not exist.`, 1);
    // The SOURCE's charter — the new address's own starter one doesn't exist
    // yet. An empty or still-template charter needs no special case: a fork of a
    // blank agent simply inherits little.
    forkCharter = existsSync(charterPath(forkFrom)) ? readFileSync(charterPath(forkFrom), 'utf8') : '';
  }

  const limits = {};
  if (args['depth-max']) limits.depth_max = parseNumberArg(args['depth-max'], '--depth-max');
  if (args['fanout-max']) limits.fanout_max = parseNumberArg(args['fanout-max'], '--fanout-max');
  if (args.budget) limits.budget_usd = parseBudgetArg(args.budget);

  const draftMeta = { address, role, parent, model, effort, children: [], contacts: [] };
  const birthMessage = forkFrom
    ? `You have just been born under address ${address}, role: ${role}. You are a fork of "${forkFrom}" — here is their charter.md, which you inherit as your starting context (write your OWN charter from here, don't just copy theirs verbatim): ${forkCharter.replace(/\s+/g, ' ').trim()}. Confirm you're awake with one short message.`
    : `You have just been born from a clean slate under address ${address}, role: ${role}. Confirm you're awake with one short message.`;

  // fanout + address-uniqueness: BOTH gate a count/identity shared with
  // siblings, so both are decided under one short mutex and recorded as a
  // durable `.reserving` marker BEFORE the billed call goes out — six parallel
  // `new` of one address, or six siblings under fanout_max=1, used to all pass
  // this check together and all get billed for it (reproduced).
  const reservation = reserveChildSlot(address, parent, config);
  if (!reservation.ok) {
    if (reservation.reason === 'dup') die(`Agent "${address}" already exists, or is being created by another process right now.`, 1);
    console.error(`Refused: "${parent}" already has ${reservation.count} children (live or in flight), fanout_max=${reservation.fanoutMax}.`);
    console.error(`To ask for more: node agent-tree.js request-limit ${parent} --field fanout_max --value <N> --reason "..."`);
    process.exit(2);
  }
  // A birth that dies from here on must give this address name back — a
  // failed birth has no cell, no git history, no passport, and must stay
  // retryable under the same name.
  const abandonReservation = () => releaseAddressReservation(address);

  // The birth call's budget check uses the parent/session scope: the new node
  // has no ledger yet, so check where its cost will land once it does. null =
  // no cap — skip entirely, same as before. When a cap IS set, the check and
  // the call it gates now run under an exclusive hold on that scope: the real
  // cost isn't known until the call returns, so the only thing an atomic check
  // can reserve is exclusive progress against the scope, not a dollar figure —
  // two births sharing one $-capped scope used to both pass the same stale
  // snapshot and land over budget together (reproduced: cap $0.02, two
  // parallel $0.01 calls landed at $0.04).
  const { value: budget, scopeAddress: budgetScope } = resolveLimit(parent, 'budget_usd', config);
  const budgetHeld = budget !== null;
  if (budgetHeld) acquireBudgetMutex(budgetScope, backendTimeoutMs(backendName, backendOpts));
  if (budgetHeld) {
    const spent = subtreeCost(budgetScope);
    if (spent >= budget) {
      releaseBudgetMutex(budgetScope);
      abandonReservation();
      budgetGuard(budgetScope || '(whole session)', spent, budget);
      console.error(`To ask for more: node agent-tree.js request-limit ${budgetScope || parent} --field budget_usd --value <N> --reason "..."`);
      console.error('Birth cancelled.');
      process.exit(2);
    }
  }

  acquireLock(address, 'main', 'birth', backendTimeoutMs(backendName, backendOpts));
  const runId = runStart(address, { call: 'birth', session: 'main' });
  let out;
  try {
    // Fresh session for BOTH paths — a fork differs only in its birth message,
    // never in how the backend is invoked: no --resume, no --fork-session.
    out = callBackend(draftMeta, birthMessage, { session: 'main', backendName, backendOpts, runId });
  } finally {
    releaseLock(address, 'main');
    runEnd(address, runId, out);
  }
  // Unlike wake(), NO salvage: a failed birth has no prior state worth
  // preserving — no cell, no git history, no passport existed before it.
  if (out.isError) {
    if (budgetHeld) releaseBudgetMutex(budgetScope);
    abandonReservation();
    die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
  }

  mkdirSync(notesDir(address), { recursive: true });
  mkdirSync(tasksDir(address), { recursive: true });
  if (!existsSync(charterPath(address))) {
    writeFileSync(charterPath(address), `# Contract: ${address}\n\nRole: ${role}\n\n## Promises outward\n\n(fill in)\n\n## Children\n\n(none yet)\n\n## Decisions\n\n(none yet)\n`);
  }
  initCellGit(address, { isBirth: true });

  // One cell = one agent = MANY named sessions; 'main' is what flagless commands
  // mean. The ledger stays an aggregate over them (see recomputeLedger).
  const now = new Date().toISOString();
  const meta = {
    address, role, model, effort,
    born: now,
    born_from: forkFrom ? `fork:${forkFrom}` : 'new',
    parent,
    children: [],
    contacts: [], // router-granted peers (contacts add) — deliberately empty at birth
    limits,
    pending_requests: [],
    sessions: {
      main: {
        id: out.sessionId,
        title: 'main',
        backend: backendName,
        created: now,
        last_used: now,
        calls: 1,
        cost_usd: out.costUsd || 0,
        unknown_cost_calls: out.costAvailable === false ? 1 : 0,
        last_cache_read_tokens: out.cacheReadTokens || 0,
        failed_calls: 0,
        history: [],
        state: 'open',
      },
    },
    ledger: {
      calls: 1,
      cost_usd: out.costUsd || 0,
      unknown_cost_calls: out.costAvailable === false ? 1 : 0,
      last_cache_read_tokens: out.cacheReadTokens || 0,
      failed_calls: 0,
    },
    state: 'live',
  };
  if (Object.keys(backendOpts).length > 0) meta.sessions.main.backendOpts = backendOpts;
  writeMeta(address, meta);
  // passport.json now IS the durable existence record — the reservation
  // marker's job is done. Release the budget hold only now, AFTER the cost
  // just spent is committed and visible to subtreeCost, or the next waiter's
  // check would run against the same stale snapshot this exists to fix.
  releaseAddressReservation(address);
  if (budgetHeld) releaseBudgetMutex(budgetScope);

  if (parent) {
    // Delta inside the cell mutex: parallel births under one parent raced this
    // naked read-modify-write and the last writer won — a born agent its own
    // parent never learned of (relay refused it, fanout_max counted low).
    updateMeta(parent, (m) => {
      if (!m.children.includes(shortName(address))) m.children.push(shortName(address));
    });
  }

  appendDialog(address, 'router', address, birthMessage, out.result);
  console.log(out.result);
  console.error(`\n[born: ${address} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)}]`);
  // One more line, same voice — a moved .agents/ once left a permanently
  // unwakeable address.
  console.error(`[cell fixed: ${cellDir(address)} — Claude Code keys sessions to this cwd; moving .agents/ from here on orphans every session in this tree]`);
}

// Pure send: wakes the node, returns the raw result. Does NOT log to dialog.md —
// the right "from" differs per caller (`send` logs 'router', `up` logs the
// relaying child), and logging here would double-log every `up` hop.
function cmdSend(addressOverride, messageOverride, callKind = 'send', session = 'main') {
  const address = addressOverride || args._[0];
  if (!address) die('Usage: send <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Not exit 2 (limit refusal, plan §9.2/§18.4): retirement is not a limit
  // problem, and 2 would prompt the router to suggest request-limit.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  // NAME FORM only — existence and state are wake()'s job (exit 3/6).
  assertValidName(session);

  const message = messageOverride !== undefined ? messageOverride : readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  return wake(address, meta, message, { callKind, session });
}

/// Preflight for the brief-writing branches of `send`: the same refusals
/// cmdSend/wake() make anyway, run BEFORE a brief file is created or appended
/// to, so a refusal can't strand a phantom brief in tasks/ that no dispatch
/// will ever close (a retired agent's brief sat open in `task list` forever;
/// a busy session's follow-up round was appended by a dispatch that never went
/// out). NOT the gate: between this cold read and wake()'s own checks another
/// process can retire the agent or take the lock — the exclusive create in
/// wake() remains the final arbiter.
function preflightSend(address, session) {
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);
  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
  if (sessionLockLive(address, session)) sessionBusyDie(address, session, 'send');
}

function printSendResult(out, address, meta, session = 'main') {
  console.log(out.result);
  console.error(`\n[${address} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)} | total for this node: $${meta.ledger.cost_usd.toFixed(4)}]`);
  if (out.costAvailable === false || meta.ledger.unknown_cost_calls > 0) {
    console.error(`Warning: this backend did not report a cost for ${meta.ledger.unknown_cost_calls} call(s) on this node — the totals above are a floor, not the real spend.`);
  }
  if (meta.ledger.last_cache_read_tokens > 60000) {
    // Name the session we JUST bloated: compacting a different one squeezes
    // nothing and bills a redundant call.
    const target = session === 'main' ? address : `${address} --session ${session}`;
    console.error(`Hint: cache_read_input_tokens=${meta.ledger.last_cache_read_tokens} — consider compact ${target}.`);
  }
}

// One consult hop, shared by `up`'s ASK_SIBLING auto-resolve and by `relay`, so
// the logic exists once: wake the target with an enveloped question (envelopes
// are stamped by the ENGINE, never by model text — plan §7), log both sides,
// feed the answer back to the asker, log that, return the final answer. `label`
// is what the asker knows the target by; dialog.md stays address-based.
function consultPeer(askerAddress, targetAddress, label, question, callKind, session = 'main') {
  const sQuestion = `[from: ${askerAddress} -> to: ${targetAddress}]\n${question}`;
  // The CONSULTED hop is pinned to 'main': --session names the session of
  // the node producing the FINAL answer (the asker); intermediate consults
  // are not that flag's addressee.
  const sOut = cmdSend(targetAddress, sQuestion, callKind, 'main');
  appendDialog(targetAddress, askerAddress, targetAddress, sQuestion, sOut.result);

  const followup = `Answer from ${label}: ${sOut.result}`;
  // This follow-up produces the final answer, so it runs in the ASKER's
  // chosen session.
  const out = cmdSend(askerAddress, followup, callKind, session);
  appendDialog(askerAddress, targetAddress, askerAddress, followup, out.result);
  return out;
}

// `up <address>`: relay the message to the parent in an engine-stamped envelope.
// If the reply carries ASK_SIBLING(name): question, wake that one sibling, feed
// the answer back, return the parent's final answer. One hop, no chains.
// Guard: a parent naming the ORIGINAL sender as the "sibling" (observed — it
// tried to relay its own answer through the marker) is not a real consult; treat
// that reply as final and wake nobody.
function cmdUp() {
  const address = args._[0];
  if (!address) die('Usage: up <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const message = readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  if (!meta.parent) {
    console.log(`[addressed to the user — "${address}" has no parent in the tree]\n${message}`);
    return;
  }

  // --session names the PARENT's session — that node produces the final
  // answer (and, on ASK_SIBLING auto-resolve, its own follow-up; the sibling
  // hop itself stays pinned to 'main').
  const session = resolveSessionFlag();
  const parent = meta.parent;
  const senderShort = shortName(address);
  const envelope = `[from: ${address} -> to: ${parent}]\n${message}`;
  let out = cmdSend(parent, envelope, 'up', session);
  appendDialog(parent, address, parent, envelope, out.result);

  // Anchored (^ + m): an unanchored match fired on an ASK_SIBLING merely
  // quoted/explained in prose; real replies carry it as the whole single line.
  const m = out.result.match(/^ASK_SIBLING\(([^)]+)\):\s*(.+)/m);
  if (m && m[1].trim() !== senderShort) {
    const siblingShort = m[1].trim();
    const question = m[2].trim();
    const siblingAddress = `${parent}/${siblingShort}`;
    if (!readMeta(siblingAddress)) {
      // The parent's reply was paid for and is all the answer there is —
      // dropping it (stdout empty, exit 0) left the router nothing to relay.
      // Full reply to stdout like the normal path; the explanation is a
      // stderr hint in the same voice as the engine's other notes.
      console.log(out.result);
      console.error(`[${parent} asked to consult a nonexistent sibling "${siblingShort}" — no such address; returning the reply as-is]`);
      return;
    }
    out = consultPeer(parent, siblingAddress, siblingShort, question, 'up', session);
  }

  console.log(out.result);
  console.error(`\n[up ${address} -> ${parent} | final answer above]`);
}

// relay <address> --to <name>: the asker's OWN child or one of its contacts.
// Deliberately no `--to parent` — that direction is `up`, and two names for one
// direction is confusion, not a feature. The engine attributes both hops.
function cmdRelay() {
  const address = args._[0];
  if (!address || !args.to || args.to === true) die('Usage: relay <address> --to <childShortName|contactAlias>   (question from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Mirrors cmdSend's retired check: without it a retired asker would waste a
  // billed target wake before dying at the second hop.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
  const toName = String(args.to);
  const contacts = meta.contacts || [];
  const asChild = (meta.children || []).includes(toName) ? `${address}/${toName}` : null;
  const asContact = (contacts.find((c) => c.name === toName) || {}).address || null;
  // A name that is BOTH a child and a contact alias is a collision only the
  // router can have created (usually two different agents) — refuse rather than
  // silently prefer a side; the router renames one and re-runs.
  if (asChild && asContact) {
    die(`"${toName}" names BOTH a child (${asChild}) and a contact (${asContact}) of "${address}" — rename one of them before relaying. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  if (!asChild && !asContact) {
    die(`"${toName}" is neither a child nor a contact of "${address}" — relay reaches own children and contacts only. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  const targetAddress = asChild || asContact;
  const question = readFileSync(0, 'utf8').trim();
  if (!question) die('No message (stdin was empty).', 1);
  // --session names the ASKER's session: the final answer comes from it after
  // the consulted hop feeds back (that hop stays pinned to 'main').
  const session = resolveSessionFlag();
  const out = consultPeer(address, targetAddress, toName, question, 'send', session);
  console.log(out.result);
  console.error(`\n[relay ${address} -> ${targetAddress} | final answer above]`);
}

function cmdTree() {
  const root = args._[0] || null;
  const all = walkMeta().filter((a) => !root || a === root || a.startsWith(root + '/'));
  if (all.length === 0) { console.log('(no agents yet)'); return; }
  for (const addr of all) {
    const meta = readMeta(addr);
    const depth = segCount(addr) - (root ? segCount(root) : 0);
    const indent = '  '.repeat(Math.max(depth - (root ? 0 : 1), 0));
    const unknownFlag = meta.ledger.unknown_cost_calls > 0 ? '+?' : '';
    console.log(`${indent}${addr}  [${meta.state}, $${meta.ledger.cost_usd.toFixed(4)}${unknownFlag}, ${meta.ledger.calls} calls]${busyLabel(addr)}`);
  }
}

function cmdStatus() {
  const address = args._[0];
  if (!address) die('Usage: status <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  console.log(JSON.stringify(meta, null, 2));
  const busy = busyLabel(address);
  if (busy) console.log('liveness:' + busy.trim());
  if (existsSync(dialogPath(address))) {
    const tail = readFileSync(dialogPath(address), 'utf8').slice(-1500);
    console.log('\n--- tail of dialog.md ---\n' + tail);
  }
}

// `--n` for every tail-style read (log, runs), in ONE place because the two had
// drifted: `--n 0` meant "everything" in one and silently 20 in the other (0 is
// falsy). 0 is "no limit" — what someone typing it actually intends.
function tailCount(fallback = 20) {
  if (args.n === undefined || args.n === true) return fallback;
  if (typeof args.n !== 'string' || args.n.trim() === '') die('--n requires a value: --n <N> (0 = no limit)', 1);
  const n = Number(args.n);
  if (!Number.isInteger(n) || n < 0) die('--n must be a non-negative whole number (0 = no limit)', 1);
  return n;
}

function cmdLog() {
  const address = args._[0];
  if (!address) die('Usage: log <address> [--n N]', 1);
  if (!existsSync(dialogPath(address))) die(`"${address}" has no dialog.md yet.`, 3);
  const n = tailCount();
  const entries = readFileSync(dialogPath(address), 'utf8').split(/\n---\n/).filter(Boolean);
  console.log(n === 0 ? entries.join('\n---\n') : entries.slice(-n).join('\n---\n'));
}

function cmdCost() {
  const root = args._[0] || null;
  const all = walkMeta().filter((a) => !root || a === root || a.startsWith(root + '/'));
  let total = 0, calls = 0, unknownCostCalls = 0;
  for (const addr of all) {
    const meta = readMeta(addr);
    total += meta.ledger.cost_usd;
    calls += meta.ledger.calls;
    unknownCostCalls += meta.ledger.unknown_cost_calls || 0;
    const unknownFlag = meta.ledger.unknown_cost_calls > 0 ? ` (+${meta.ledger.unknown_cost_calls} unreported)` : '';
    console.log(`${addr}  $${meta.ledger.cost_usd.toFixed(4)}${unknownFlag}  (${meta.ledger.calls} calls)`);
  }
  console.log(`\ntotal: $${total.toFixed(4)}  (${calls} calls)`);
  if (unknownCostCalls > 0) {
    console.log(`Warning: ${unknownCostCalls} call(s) above reported no cost figure — this total is a floor, not the real spend.`);
  }
}

function cmdConfig() {
  if (sub === 'get') {
    console.log(JSON.stringify(readConfig(), null, 2));
    return;
  }
  if (sub === 'set') {
    // A bare positional value (`config set fanout_max 1`, forgetting the
    // `--`) matches none of these four flags and used to fall through to a
    // silent rewrite-unchanged-and-print-success — indistinguishable from a
    // config that really did apply. At least one recognized flag is required.
    if (!args['depth-max'] && !args['fanout-max'] && !args.budget && !args['hand-worker']) {
      die('config set requires at least one of: --depth-max N, --fanout-max N, --budget N|off, --hand-worker <alias>', 1);
    }
    const cfg = readConfig();
    if (args['depth-max']) cfg.depth_max = parseNumberArg(args['depth-max'], '--depth-max');
    if (args['fanout-max']) cfg.fanout_max = parseNumberArg(args['fanout-max'], '--fanout-max');
    if (args.budget) cfg.budget_usd = parseBudgetArg(args.budget);
    if (args['hand-worker']) cfg.hand_worker = String(args['hand-worker']);
    writeConfig(cfg);
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  die('Usage: config get | config set [--depth-max N] [--fanout-max N] [--budget N|off] [--hand-worker <alias>]  (budget is off by default)', 1);
}

// Does NOT change any limit. Only records the ask — a human (via the router)
// decides via `limits approve`. Exit code 5 signals "pending, relay upward"
// to whatever called this (plan §8.4).
function cmdRequestLimit() {
  const address = args._[0];
  const field = args.field;
  const value = args.value;
  const reason = args.reason || '(no reason given)';
  if (!address || !field || value === undefined) {
    die('Usage: request-limit <address> --field depth_max|fanout_max|budget_usd --value N --reason "..."', 1);
  }
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const request = { field, value: parseNumberArg(value, '--value'), reason, from: address, at: new Date().toISOString() };
  updateMeta(address, (m) => { m.pending_requests.push(request); });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** limit request: ${field}=${value} (${reason})\n`);

  const upTarget = meta.parent || 'the user (this is the tree root)';
  console.log(`Request recorded, limit NOT changed. Relay this to ${upTarget}: "${address} is asking for ${field}=${value}: ${reason}".`);
  process.exit(5);
}

// Agents HAVE Bash, but invoking THIS engine is denied twice over: a backend
// guard rail and system-prompt policy. Router-invoked in practice — a human
// decides every limit bump.
function cmdLimits() {
  if (sub !== 'approve') die('Usage: limits approve <address> --field F --value V', 1);
  const address = args._[1]; // args._[0] is the "approve" subcommand token itself
  const field = args.field;
  const value = args.value;
  if (!address || !field || value === undefined) die('Usage: limits approve <address> --field F --value V', 1);
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const approved = parseNumberArg(value, '--value');
  updateMeta(address, (m) => {
    m.limits[field] = approved;
    m.pending_requests = m.pending_requests.filter((r) => !(r.field === field));
  });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** user approved ${field}=${value}\n`);
  console.log(`Approved: ${address}.limits.${field} = ${value}`);
}

function cmdRetire() {
  const address = args._[0];
  if (!address) die('Usage: retire <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  updateMeta(address, (m) => { m.state = 'retired'; });
  console.log(`${address} is now retired — cannot be woken, memory and logs remain readable.`);
}

// `session` — manage an agent's named sessions. Subcommand is process.argv[3]
// (== `sub`, like config/limits); operands land in args._[1]/args._[2], since
// args._[0] is the subcommand token itself.
function cmdSession() {
  if (sub === 'list') return sessionList();
  if (sub === 'new') return sessionNew();
  if (sub === 'close') return sessionClose();
  die('Usage: session list [address] | session new <address> <name> [--from <existing-session>] [--title "..."] [--backend <name>] [--backend-opt key=value] | session close <address> <name>', 1);
}

// COLD read — zero backend calls; the ONLY mutation allowed here is
// lockEntries()' legacy single-lock disposal.
function sessionList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr); // migration-on-read only; nothing persisted here
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const name of Object.keys(meta.sessions)) {
      const s = meta.sessions[name];
      const le = lockEntries(addr).find((x) => x.session === name);
      rows.push({
        agent: addr,
        session: name,
        title: s.title || '',
        state: s.state || 'open',
        backend: s.backend || 'claude',
        calls: s.calls || 0,
        cost_usd: s.cost_usd || 0,
        last_used: s.last_used || '',
        forked_from: s.forked_from,
        lock: le ? (le.stale ? { stale: true, call: le.call } : { live: true, call: le.call }) : null,
        _label: sessionBusyLabel(addr, name),
      });
    }
  }
  // Deterministic: agent asc; 'main' first within an agent; then name asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    if ((a.session === 'main') !== (b.session === 'main')) return a.session === 'main' ? -1 : 1;
    return a.session < b.session ? -1 : a.session > b.session ? 1 : 0;
  });
  if (args.json) {
    // Built field-by-field so forked_from stays OMITTED when absent.
    console.log(JSON.stringify(rows.map((r) => {
      const o = {
        agent: r.agent, session: r.session, title: r.title, state: r.state,
        backend: r.backend,
        calls: r.calls, cost_usd: r.cost_usd, last_used: r.last_used,
      };
      if (r.forked_from) o.forked_from = r.forked_from;
      o.lock = r.lock;
      return o;
    }), null, 2));
    return;
  }
  if (rows.length === 0) { console.log('(no agents yet)'); return; }
  const fmtLastUsed = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '(never)');
  const head = ['agent', 'session', 'state', 'backend', 'calls', 'cost', 'last used'];
  const cells = rows.map((r) => [
    r.agent, r.session, r.state, r.backend, String(r.calls), `$${r.cost_usd.toFixed(4)}`, fmtLastUsed(r.last_used),
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  rows.forEach((r, i) => console.log(cells[i].map((v, j) => v.padEnd(w[j])).join('  ') + r._label));
}

function sessionNew() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name || args.from === true) { // bare --from parses as `true`
    die('Usage: session new <address> <name> [--from <existing-session>] [--title "..."] [--backend <name>] [--backend-opt key=value]', 1);
  }
  // A name becomes a filename (locks/<name>.json) — same rules as one
  // address segment.
  assertValidName(name);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6); // mirrors send
  // Names are unique FOREVER — closed sessions keep theirs, so their history
  // stays addressable; reuse would make old log lines lie about their context.
  if (meta.sessions[name]) die(`Session "${name}" already exists on "${address}" — names are unique forever, even after close.`, 1);

  // Same fail-fast contract as cmdNew: a typo'd backend dies before the billed
  // call, not inside it.
  const backendName = requireFlagValue('backend', '--backend requires a name: --backend <name>') || 'claude';
  resolveBackendModule(backendName);
  const backendOpts = parseBackendOpts(process.argv.slice(3));
  validateBackendOpts(backendName, backendOpts);

  let from = null;
  let src = null;
  if (args.from !== undefined) {
    from = String(args.from);
    assertValidName(from); // must reference a real (hence well-formed) name
    src = meta.sessions[from];
    if (!src) dieNoSession(address, from);
    if (sessionLockLive(address, from)) {
      // Forking MID-APPEND could copy a torn transcript — same transient
      // semantics as a busy wake: refuse now, retry later.
      die(`Source session "${from}" of "${address}" is busy — forking mid-call could copy a torn transcript; retry when the in-flight call finishes.`, 7);
    }
  }

  const config = readConfig();
  // This IS a real billed wake — a session is created by talking to the model,
  // like birth — so gate it like cmdNew's birth check, against the address's own
  // scope where the cost lands. null = no cap; skip entirely.
  const { value: budget, scopeAddress: budgetScope } = resolveLimit(address, 'budget_usd', config);
  if (budget !== null) {
    const spent = subtreeCost(budgetScope);
    if (spent >= budget) {
      budgetGuard(budgetScope || '(whole session)', spent, budget);
      console.error(`To ask for more: node agent-tree.js request-limit ${budgetScope || address} --field budget_usd --value <N> --reason "..."`);
      console.error('Session cancelled.');
      process.exit(2);
    }
  }

  // Single line each — backend args must not contain newlines (claude.js).
  const message = from
    ? `You have just been forked from your own session "${from}" into a new session "${name}" — same memory, separate path from this moment. Confirm with one short message.`
    : `You have just been woken in a brand-new session "${name}" (a fresh context, separate from your other sessions) under address ${address}, role: ${meta.role}. Confirm you're awake with one short message.`;

  acquireLock(address, name, 'session-new', backendTimeoutMs(backendName, backendOpts));
  const runId = runStart(address, { call: 'session-new', session: name });
  let out;
  try {
    // With --from: resume the SOURCE id with fork:true inside THIS cell.
    // Sessions live under the physical cwd, which made cross-cell forks 100%
    // broken — same-cell is exactly the case that works. Without: clean slate.
    out = callBackend(meta, message, { resumeSessionId: from ? src.id : undefined, fork: !!from, session: name, backendName, backendOpts, runId });
  } finally {
    releaseLock(address, name);
    runEnd(address, runId, out);
  }
  // Like cmdNew: NO salvage — nothing prior exists for a brand-new session.
  if (out.isError) die(`Backend "${backendName}" returned an error: ${out.result}`, 4);

  const now = new Date().toISOString();
  const sess = {
    id: out.sessionId,
    title: args.title ? String(args.title) : name,
    created: now,
    last_used: now,
    calls: 1,
    cost_usd: out.costUsd || 0,
    last_cache_read_tokens: out.cacheReadTokens || 0,
    failed_calls: 0,
    history: [],
    state: 'open',
  };
  if (from) sess.forked_from = from;
  sess.backend = backendName;
  if (Object.keys(backendOpts).length > 0) sess.backendOpts = backendOpts;
  // Same stale-snapshot hazard as wake(), and the site where it was observed:
  // three `session new` launched together each wrote back the passport read
  // before its own call, so only the last one's session survived.
  updateMeta(address, (m) => {
    m.sessions[name] = sess;
    recomputeLedger(m);
    // Latest observation, not a sum — this newest session ran last.
    m.ledger.last_cache_read_tokens = out.cacheReadTokens || 0;
  });
  commitCell(address, `session new: ${name}`);
  appendDialog(address, 'router', address, message, out.result);
  console.log(out.result);
  console.error(`[session new: ${address}/${name}${from ? ` (forked from ${from})` : ''} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)}]`);
}

function sessionClose() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name) die('Usage: session close <address> <name>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  const sess = meta.sessions[name];
  if (!sess) dieNoSession(address, name);
  if (sess.state === 'closed') die(`Session "${name}" of "${address}" is already closed.`, 1);
  // An agent must ALWAYS keep one open session: otherwise every wake refuses and
  // "which session IS the agent" has no answer.
  const openCount = Object.values(meta.sessions).filter((s) => s.state !== 'closed').length;
  if (openCount <= 1) {
    die(`Refusing: closing "${name}" would leave "${address}" with zero open sessions — an agent must always keep one open session.`, 1);
  }
  if (sessionLockLive(address, name)) {
    // The running call's completion would write its counters over the
    // just-closed state — transient refusal, like a busy wake.
    die(`Session "${name}" of "${address}" is busy — close it once the in-flight call finishes.`, 7);
  }
  updateMeta(address, (m) => { m.sessions[name].state = 'closed'; });
  console.log(`${address}/${name} is now closed — cannot be woken; stays readable in session list, log, status.`);
}

// `contacts` — the router-managed per-agent peer list. The tree is strictly
// parent/child, but real coordination graphs are many-to-many (two coordinators
// needing one specialist), which one parent per node cannot express. Contacts
// overlay that: an agent may ASK anyone the router named for it, regardless of
// tree position. Router-only, same posture as config set/limits approve — an
// agent must never grant itself reach. Directional on purpose: giving A a
// contact at B says nothing about B; mutual reach is two explicit adds.
function cmdContacts() {
  if (sub === 'add') return contactsAdd();
  if (sub === 'remove') return contactsRemove();
  if (sub === 'list') return contactsList();
  die('Usage: contacts add <address> --name <alias> --peer <peerAddress> | contacts remove <address> --name <alias> | contacts list [address] [--json]', 1);
}

// Plain metadata write: no call, no lock, no budget check. The peer must already
// exist — a contact pointing at an unborn address would strand every ASK
// suggestion at relay time.
function contactsAdd() {
  const address = args._[1];
  const name = args.name;
  const peer = args.peer;
  if (!address || typeof name !== 'string' || typeof peer !== 'string') {
    die('Usage: contacts add <address> --name <alias> --peer <peerAddress>', 1);
  }
  // Same segment rule as a session name, same choke point — the alias
  // becomes a systemPrompt line and an ASK(...)/relay --to resolution key.
  assertValidName(name, 'contact alias');
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (peer === address) die(`Cannot add "${address}" as a contact of itself — a contact is another agent.`, 1);
  if (!readMeta(peer)) die(`Cannot add contact — "${peer}" does not exist.`, 3);
  // Unique per agent, same reasoning as session names: a duplicate alias
  // would make ASK(<alias>) resolve to two different peers.
  if ((meta.contacts || []).some((c) => c.name === name)) {
    die(`Contact "${name}" already exists on "${address}" — aliases are unique per agent.`, 1);
  }
  updateMeta(address, (m) => {
    m.contacts = m.contacts || [];
    m.contacts.push({ name, address: peer });
  });
  console.log(`Contact added: ${address} knows "${name}" -> ${peer}`);
  console.error(`[directional: ${peer} gets no contact back — add the reverse yourself if reach should be mutual]`);
}

function contactsRemove() {
  const address = args._[1];
  const name = args.name;
  if (!address || typeof name !== 'string') die('Usage: contacts remove <address> --name <alias>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Preflight on the snapshot; the die stays outside the cell mutex on purpose
  // (see updateMeta). The delta itself lands on a fresh passport.
  if (!(meta.contacts || []).some((c) => c.name === name)) {
    die(`Agent "${address}" has no contact "${name}" — see: node agent-tree.js contacts list ${address}`, 3);
  }
  updateMeta(address, (m) => {
    m.contacts = (m.contacts || []).filter((c) => c.name !== name);
  });
  console.log(`Contact removed: "${name}" no longer reachable from ${address}`);
}

// COLD read — zero backend calls, zero writes (readMeta's migration is
// read-only). Same table/column-width computation pattern as sessionList.
function contactsList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr);
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const c of meta.contacts || []) rows.push({ agent: addr, alias: c.name, peer: c.address });
  }
  // Deterministic: agent asc, then alias asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
  });
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('(no contacts yet)'); return; }
  const head = ['agent', 'alias', 'peer'];
  const cells = rows.map((r) => [r.agent, r.alias, r.peer]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}

// Rebirth: ask the agent to condense itself into charter.md on its OLD
// (possibly bloated) session, then start a FRESH session whose system prompt
// carries that charter as inherited context. Old session id is archived.
function cmdCompact() {
  const address = args._[0];
  if (!address) die('Usage: compact <address> [--session <name>] [--backend-opt key=value]', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  const session = resolveSessionFlag();
  // Unknown name is a typo, not a birth — compacting must not bring a
  // nonexistent session into being.
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);

  // The one point in a session's life where its config can change: compact
  // already creates a materially NEW instance (resume: false, fresh id) under
  // the same name, so giving it different options here is a rebirth property,
  // not a live mutation of a running identity — backend/backendOpts stay fixed
  // for every OTHER command, and there is deliberately no bare "edit a live
  // session" command. Validated up front, before the squeeze call is billed,
  // same fail-fast contract as `new`/`session new`. Backend itself does not
  // change — only its options — so validation runs against the EXISTING backend.
  const newBackendOpts = parseBackendOpts(process.argv.slice(3));
  const changingOpts = Object.keys(newBackendOpts).length > 0;
  if (changingOpts) validateBackendOpts(sess.backend || 'claude', newBackendOpts);

  // Directive phrasing is load-bearing, not style: a soft "use the Edit tool if
  // needed" made cheap/low-effort models describe the action instead of
  // performing it (plan §18.3-18.4).
  const squeeze = 'Condense yourself right now: call the Edit or Write tool immediately to rewrite your charter.md file in full — contract, children map, key decisions, everything needed to rebuild yourself from scratch. Do not just describe what you would write — actually call the tool. When the tool call is done, reply with a single word: DONE.';
  // Squeezed on the OLD identity, with its OLD options — the new ones apply to
  // the instance being born next, not to this last call under the old one.
  const squeezeOut = wake(address, meta, squeeze, { callKind: 'compact', session });
  appendDialog(address, 'router', address, squeeze, squeezeOut.result);

  const charter = existsSync(charterPath(address)) ? readFileSync(charterPath(address), 'utf8') : '';
  const rebirth = `You are being reborn on a new session. Here is your charter.md, restore yourself from it: ${charter.replace(/\s+/g, ' ').trim()}. Confirm with one short message.`;

  const oldSessionId = sess.id; // captured BEFORE the rebirth wake replaces sess.id
  // wake() reads backendOpts off THIS `meta` object (not a fresh re-read), so
  // mutating it here — after the old-identity squeeze, before the new-identity
  // rebirth — is what makes the rebirth call itself carry the new options.
  if (changingOpts) meta.sessions[session].backendOpts = newBackendOpts;
  const out = wake(address, meta, rebirth, { resume: false, callKind: 'compact', session });

  // The rebirth stays in the SAME session entry; its predecessor id joins
  // THAT session's history. Delta against a FRESH passport, not the `meta`
  // snapshot: both wakes above already wrote a new sessionId, call counts and
  // cost via updateMeta, and writing the pre-call snapshot back erased all of
  // it — compact undid itself, billed two calls for nothing, and the next send
  // resumed the old bloated session. The options change is folded into the SAME
  // delta, applied only after the rebirth actually succeeded — a rejected or
  // failed rebirth leaves the old options in place, not a half-applied change.
  updateMeta(address, (m) => {
    m.sessions[session].history.push(oldSessionId);
    if (changingOpts) m.sessions[session].backendOpts = newBackendOpts;
  });
  appendFileSync(dialogPath(address), `\n---\n\n=== REBIRTH: ${oldSessionId} -> ${out.sessionId} ===\n`);
  appendDialog(address, 'router', address, rebirth, out.result);

  console.log(out.result);
  console.error(`\n[compact ${address} | old session: ${oldSessionId} | new: ${out.sessionId}${changingOpts ? ` | backend-opt updated: ${JSON.stringify(newBackendOpts)}` : ''}]`);
}

/// Resolves one brief inside a cell's tasks/ from a full filename or any
/// unambiguous fragment of it (the slug alone is the common case). Ambiguity is
/// an error rather than a guess: closing the wrong task writes a report onto
/// the wrong brief, and nothing downstream would catch it.
function openTaskFiles(address) {
  const dir = tasksDir(address);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name);
}

function doneTaskFiles(address) {
  const dir = tasksDoneDir(address);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name);
}

function resolveTaskFile(address, rawNeedle) {
  const dir = tasksDir(address);
  if (!existsSync(dir)) die(`${address} has no tasks/ — nothing to close`, 2);
  // `task open` prints "tasks/<name>", and that printed string is the natural
  // thing to paste straight back into --task-file/--task-resume/`task done`.
  // Brief names never contain a separator, so dropping everything up to the
  // last one costs nothing and removes a pointless usage error.
  const needle = String(rawNeedle).split(/[/\\]/).pop();
  // An empty needle matches EVERY name (`''.includes` is always true), so an
  // argument like `tasks/` would resolve to whichever brief happens to be the
  // only open one and dispatch it — a billed call carrying a brief nobody named.
  // Fewer open briefs makes it MORE likely to slip through: two or more would at
  // least trip the ambiguity check.
  if (!needle) die(`"${rawNeedle}" names no brief — pass a brief filename, or any unambiguous part of it.`, 2);
  const open = openTaskFiles(address);
  const hits = open.filter((n) => n === needle || n.includes(needle));
  if (!hits.length) {
    // A miss is itself ambiguous — typo, or already closed? "It's done, under
    // tasks/done/" is a materially different answer from "no such brief ever
    // existed", and otherwise they read identically.
    const closedHit = doneTaskFiles(address).find((n) => n === needle || n.includes(needle));
    if (closedHit) die(`"${needle}" matches an already-closed brief: tasks/done/${closedHit}`, 2);
    if (!open.length) die(`${address} has no open briefs in tasks/`, 2);
    die(`no open brief in ${address}/tasks/ matches "${needle}". Open: ${open.join(', ')}`, 2);
  }
  if (hits.length > 1) die(`"${needle}" is ambiguous in ${address}/tasks/: ${hits.join(', ')}`, 2);
  return hits[0];
}

/// Closing half of `send --task`: moves the brief to tasks/done/, appends the
/// report from stdin, commits the cell.
///
/// The router does this, not the agent: tasks/ is read-only from the agent's
/// side, and — the substantive reason — the agent cannot know the half that
/// matters most. It reports what it claims; only the router knows what
/// independent verification found and whether the work was merged. Both halves
/// in one file is the artifact worth having a month later.
const TASK_USAGE = 'Usage: task list [address] [--json] '
  + '| task open <address> --slug <slug> [--task-var k=v ...]   (brief body comes from stdin) '
  + '| task resolve <address> <brief-name-or-slug> '
  + '| task done <address> <brief-name-or-slug>   (report comes from stdin)';

/// COLD: print the one open brief a name-or-fragment refers to, and nothing else.
///
/// Resolution used to be reachable only by USING a brief (--task-file,
/// --task-resume, task done), so anything that merely needed the path — an
/// external tool feeding the brief to something that isn't a backend, a human
/// checking which file a slug means — had to reimplement the rule: substring
/// match, ambiguity is an error, and a hit under tasks/done/ reports differently
/// from a miss. Reimplementing it elsewhere means two rules that drift; exposing
/// it costs nothing, since every refusal is already written.
function taskResolve() {
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);
  console.log(`tasks/${resolveTaskFile(address, needle)}`);
}

/// An open brief already containing this slug makes the slug ambiguous RIGHT
/// NOW: a second round on that task, or a new one sharing a word? Refusing and
/// naming the alternative is the house idiom (as with request-limit and the ASK
/// suggestions); silently appending to whatever matched is how a fresh dispatch
/// lands in a stale two-week-old brief with no signal. The timestamped filename
/// exists precisely BECAUSE one slug can mean two different tasks.
function assertNoOpenSlugClash(address, slug) {
  const norm = normalizeSlug(slug);
  const clash = openTaskFiles(address).filter((n) => n.includes(norm));
  if (clash.length) {
    die(`${address} already has an open brief matching "${slug}": ${clash.join(', ')}.\n`
      + `  continue it:  --task-resume ${slug}\n`
      + '  or start a separate task under a different slug.', 2);
  }
}

/// Opening half of a two-phase dispatch: write the brief, commit it, print its
/// path — and make NO backend call.
///
/// `send --task` fuses the two — right for a one-shot, wrong for real work.
/// Preparing a brief is fast and worth reading before it goes out; the dispatch
/// runs in the background for minutes to hours. Fused, the router can't see the
/// path or the rendered preamble until the call it already committed to
/// finishes. So callers split it outside the engine, and once they own a
/// brief-writing step they stop using tasks/ as the engine defines it. Splitting
/// it here keeps one writer, one naming rule, one collision check.
function taskOpen() {
  const address = args._[1];
  if (!address) die(TASK_USAGE, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Same guard and exit code as cmdSend: a brief for a retired agent can never
  // be dispatched, hence never closed, and would sit in `task list` open forever
  // — a phantom work item created by a command that reported success.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — it cannot be woken, so a brief for it could never be dispatched or closed.`, 6);
  const slug = requireFlagValue('slug', '--slug requires a value: --slug <slug>');
  if (slug === undefined) die('task open requires --slug <slug>', 1);
  const body = readFileSync(0, 'utf8').trim();
  if (!body) die('refusing to open an empty brief — pipe the brief body on stdin', 1);

  assertNoOpenSlugClash(address, slug);
  const rel = writeTaskBrief(address, slug, composeBrief(address, body, parseTaskVars(process.argv)));
  commitCell(address, `task open: ${rel.slice('tasks/'.length)}`);
  console.log(rel);
  console.error(`[task open: ${address} | ${rel} | 0 backend calls — dispatch with: send ${address} --task-file ${rel}]`);
}

function cmdTask() {
  const sub = args._[0];
  if (sub === 'list') return taskList();
  if (sub === 'open') return taskOpen();
  if (sub === 'resolve') return taskResolve();
  if (sub !== 'done') die(TASK_USAGE, 1);
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  // An address typo must read as "Agent not found" (exit 3, same as task
  // list) — not as "<address> has no tasks" from resolveTaskFile, which sends
  // the router hunting for briefs that were never the problem.
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);

  const name = resolveTaskFile(address, needle);
  const report = readFileSync(0, 'utf8').trim();
  if (!report) die('refusing to close a task with an empty report — pipe the report on stdin', 1);

  const src = join(tasksDir(address), name);
  mkdirSync(tasksDoneDir(address), { recursive: true });
  const dst = join(tasksDoneDir(address), name);
  if (existsSync(dst)) die(`${address}/tasks/done/${name} already exists — refusing to overwrite a closed brief`, 2);

  const body = readFileSync(src, 'utf8').replace(/\s+$/, '');
  writeFileSync(src, `${body}\n\n---\n\n## Report (${stamp()})\n\n${report}\n`);
  renameSync(src, dst);
  commitCell(address, `task done: ${name}`);
  console.log(`tasks/done/${name}`);
  console.error(`[task done: ${address} | ${name} | committed to the cell's own git]`);
}

/// COLD read of the call ledger — "did that dispatch finish?", answered from the
/// engine's own records instead of by cross-referencing a background job's exit
/// status, a commit that may be an intermediate one, and a `git status` that
/// says nothing about whether anything is still thinking.
///
/// `unknown` is the row that matters: the wrapper died without writing an end
/// line, so this process cannot say whether the executor did anything. Kept as a
/// distinct state, never folded into "error", which would assert something the
/// engine does not know.
function cmdRuns() {
  const addressArg = args._[0];
  // Keyed on runs.jsonl, NOT on the passport: a failed birth dies before the
  // passport is written, leaving a ledger for an address that no longer appears
  // in the tree. That is the one call class where money was spent and no node
  // exists — the most worth reading, and previously unreachable by either form
  // of this command.
  const targets = addressArg ? [addressArg] : walkMeta('', 'runs.jsonl');
  const rows = [];
  for (const addr of targets) {
    const hasNode = !!readMeta(addr);
    if (!hasNode && !existsSync(runsPath(addr))) die(`Agent "${addr}" not found, and no call ledger exists for that address.`, 3);
    // Marked rather than hidden: an address in `runs` that `tree` never shows
    // would otherwise read as a tree inconsistency instead of as what it is.
    rows.push(...readRuns(addr, 0).map((r) => (hasNode ? r : { ...r, orphan: true })));
  }
  // Sorted ACROSS agents, then limited — the whole question is "what ran last",
  // and per-agent slicing answered a different one: it grouped by address, so a
  // later call could print above an earlier one, and `--n 2` over three agents
  // printed six rows.
  rows.sort((a, b) => String(a.started || '').localeCompare(String(b.started || '')));
  const n = tailCount();
  const limited = n > 0 ? rows.slice(-n) : rows;
  if (args.json) { console.log(JSON.stringify(limited, null, 2)); return; }
  if (limited.length === 0) { console.log('(no backend calls recorded yet)'); return; }
  const head = ['agent', 'started', 'call', 'session', 'brief', 'outcome'];
  const cells = limited.map((r) => [
    r.agent + (r.orphan ? ' (no node)' : ''),
    (r.started || '?').replace('T', ' ').slice(0, 16),
    r.call || '?',
    r.session || '?',
    r.brief || '—',
    r.outcome === 'unknown'
      ? 'UNKNOWN — no terminal record, the executor may still have finished'
      : `${r.outcome}${r.cost_usd ? ` ($${r.cost_usd.toFixed(4)})` : ''}`,
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}

// COLD read — zero backend calls, zero writes. Same table/column-width
// computation pattern as sessionList/contactsList.
function taskList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    if (!readMeta(addr)) die(`Agent "${addr}" not found.`, 3);
    rows.push(...listTaskBriefs(addr));
  }
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('(no task briefs yet)'); return; }
  const head = ['agent', 'brief', 'state', 'follow-ups'];
  const cells = rows.map((r) => [r.agent, r.brief, r.state, String(r.followups)]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}

switch (command) {
  case 'new': cmdNew(); break;
  case 'send': {
    const address = args._[0];
    let message = readFileSync(0, 'utf8').trim();
    const session = resolveSessionFlag();
    // --task opens a new brief; --task-resume appends a round to an existing
    // one; --task-file dispatches one `task open` wrote earlier. The first two
    // write BEFORE the call, so the record survives a turn that dies mid-flight
    // — exactly when it matters most, and exactly the situation that produced
    // the follow-up in the first place.
    //
    // A bare `--task`/`--task-resume` parses as `true` (see parseArgs), which
    // would otherwise create a brief literally named "true" or resolve against
    // the string "true" — the same guard resolveSessionFlag applies to
    // --session.
    const briefFlags = ['task', 'task-resume', 'task-file'].filter((f) => args[f] !== undefined);
    if (briefFlags.length > 1) {
      die(`--${briefFlags.join(' / --')} are mutually exclusive: --task opens a new brief, `
        + '--task-file dispatches one `task open` already wrote, --task-resume appends a round to an open one.', 1);
    }
    const taskSlug = requireFlagValue('task', '--task requires a slug: --task <slug>');
    const taskResume = requireFlagValue('task-resume', '--task-resume requires a brief name or slug: --task-resume <name-or-slug>');
    const taskFile = requireFlagValue('task-file', '--task-file requires a brief name or path: --task-file <name-or-path>');
    const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"');
    // Refuse BEFORE any brief is written or the backend is called: an empty
    // stdin with --task used to still create a one-newline brief and bill the
    // call for it (reproduced), and --task-resume the same but worse — it
    // appends an empty "## Follow-up N" section onto a brief meant to stay a
    // durable record. --task-file is exempt: its message comes from the file
    // already on disk, not from this stdin read (stdin must be EMPTY there).
    if ((taskSlug || taskResume) && !message) {
      die('--task/--task-resume needs a message on stdin — refusing to bill the backend for an empty brief.', 1);
    }
    if (taskFile) {
      preflightSend(address, session);
      // The brief IS the message — composed, preamble included, when `task open`
      // wrote it. A second message on stdin is ambiguous: the file, the text, or
      // both, in which order? Refusing names the command that does mean "more to
      // say on this brief".
      if (message) {
        die('--task-file sends the brief file itself — do not also pipe a message on stdin.\n'
          + '  another round on that brief:  --task-resume <name-or-slug>', 1);
      }
      if (Object.keys(parseTaskVars(process.argv)).length) {
        die('--task-var applies when a brief is CREATED (send --task / task open); the brief named by --task-file already has its preamble rendered.', 1);
      }
      const name = resolveTaskFile(address, taskFile);
      const rel = `tasks/${name}`;
      dispatchedBrief = name;
      message = `${readFileSync(join(tasksDir(address), name), 'utf8').trim()}\n\n---\n`
        + `(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
    } else if (taskSlug) {
      preflightSend(address, session);
      assertNoOpenSlugClash(address, taskSlug);
      const body = composeBrief(address, message, parseTaskVars(process.argv));
      const rel = writeTaskBrief(address, taskSlug, body);
      dispatchedBrief = rel.slice('tasks/'.length);
      message = `${body}\n\n---\n(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
    } else if (taskResume) {
      preflightSend(address, session);
      // Same refusal as the --task-file branch: the preamble, variables already
      // substituted, belongs to round 1 and isn't repeated. Ignoring the flag
      // would send a follow-up missing rules the router believed it attached —
      // and follow-ups go out in a hurry, right after something went wrong.
      if (Object.keys(parseTaskVars(process.argv)).length) {
        die('--task-var applies when a brief is CREATED (send --task / task open); a follow-up round carries the preamble the brief already has.', 1);
      }
      const name = resolveTaskFile(address, taskResume);
      const { rel, round } = appendTaskFollowup(address, name, message, reason || '');
      dispatchedBrief = name;
      message += `\n\n---\n(Follow-up ${round} on ${rel} — the whole task, including this round, is in that one file in your own working directory.)`;
    }
    const out = cmdSend(address, message, 'send', session);
    const meta = readMeta(address);
    appendDialog(address, 'router', address, message, out.result);
    printSendResult(out, address, meta, session);
    // Anchored to line starts: unanchored, it fires on a node merely quoting the
    // protocol in prose (the up-side regex had that bug; fixed there too).
    for (const m of out.result.matchAll(/^ASK(?:_SIBLING)?\(([^)]+)\):\s*(.+)$/gm)) {
      const name = m[1].trim();
      const question = m[2].trim();
      if (name === 'parent') {
        console.error(`[${address} wants to ask its parent: "${question}" — run: node agent-tree.js up ${address}]`);
      } else if (meta.children.includes(name)) {
        console.error(`[${address} wants to ask its child "${name}": "${question}" — run: node agent-tree.js relay ${address} --to ${name}]`);
      } else if ((meta.contacts || []).some((c) => c.name === name)) {
        console.error(`[${address} wants to ask its contact "${name}": "${question}" — run: node agent-tree.js relay ${address} --to ${name}]`);
      } else {
        console.error(`[${address} addressed "${name}" via ASK, but "${name}" is neither its child, its contact, nor "parent" — nothing to run]`);
      }
    }
    break;
  }
  case 'up': cmdUp(); break;
  case 'relay': cmdRelay(); break;
  case 'tree': cmdTree(); break;
  case 'status': cmdStatus(); break;
  case 'log': cmdLog(); break;
  case 'cost': cmdCost(); break;
  case 'config': cmdConfig(); break;
  case 'contacts': cmdContacts(); break;
  case 'request-limit': cmdRequestLimit(); break;
  case 'limits': cmdLimits(); break;
  case 'retire': cmdRetire(); break;
  case 'compact': cmdCompact(); break;
  case 'session': cmdSession(); break;
  case 'task': cmdTask(); break;
  case 'runs': cmdRuns(); break;
  default:
    die('Commands: new, send, up, relay, tree, status, log, cost, config, contacts, request-limit, limits, retire, compact, session, task, runs', 1);
}
