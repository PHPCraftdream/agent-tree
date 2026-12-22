import { writeFileSync, renameSync } from 'node:fs';
import { join, resolve as pathResolve } from 'node:path';
import { discoverBackends } from './registry.js';
import { EngineDie, die } from './errors.js';
import { POLICY_DEFAULTS } from './policy.js';
export { EngineDie, die, preWork, dieBeforeWork } from './errors.js';

// command/sub read here, ahead of their COMMAND_FLAGS-adjacent home below,
// so the import gate right after can use them instead of re-slicing
// process.argv.
export const command = process.argv[2];
export const sub = process.argv[3]; // used by config, limits, session, contacts and profile subcommands

// Only for commands that can wake something — a cold read has no reason to
// import third-party code. `session` alone is not a safe proxy for that:
// `session list` is a COLD read (see display.js's sessionList) and `session
// close` is a local metadata/lock operation — neither ever reaches a
// backend. Only `session new` does.
await discoverBackends(command, sub);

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
// policy: tree-wide agent permissions (state/policy.js). Nodes may override per key at birth.
// cell_commits: `current` commits each cell to the project repo's checked-out
// branch; `task` defers per-turn commits to each task's close (scoped to that
// task's own brief paths); `off` never touches git.
// prompt_retention: `local` stores raw prompts under ignored _meta; `off` stores none;
// `tracked` explicitly publishes raw prompts through ordinary cell commits.
export const CONFIG_DEFAULTS = { depth_max: 4, fanout_max: 6, budget_usd: null, hand_worker: 'hl', policy: { ...POLICY_DEFAULTS }, cell_commits: 'current', prompt_retention: 'local' };
export const CELL_COMMITS_VALUES = Object.freeze(['current', 'task', 'off']);
export const PROMPT_RETENTION_VALUES = Object.freeze(['local', 'off', 'tracked']);
export const PROMPT_JOURNAL_VALUES = Object.freeze(['on', 'off']);
// Format 7 moves tree settings to Ktav: config.ktav (tracked portable),
// private _meta/local.ktav (ignored overrides), and a tracked _meta/config.json
// that carries ONLY the format fence. An older engine must refuse the tree.
export const TREE_KTAV_FORMAT = 7;
export const LIMIT_FIELDS = ['depth_max', 'fanout_max', 'budget_usd'];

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
  new: ['role', 'model', 'effort', 'backend', 'backend-opt', 'policy', 'from', 'depth-max', 'fanout-max', 'budget'],
  // detach / run-detached: `--detach` starts the call in the background (lifecycle/wake/detach.js);
  // `run-detached` is the child's internal switch, not a user flag.
  send: ['task', 'task-resume', 'task-file', 'task-var', 'reason', 'session', 'json', 'detach', 'run-detached'],
  up: ['session', 'json'],
  relay: ['to', 'session', 'json'],
  delegate: {
    task: ['task', 'task-var', 'session', 'json', 'detach', 'run-detached'],
    area: ['role', 'model', 'effort', 'from', 'reason', 'backend', 'backend-opt', 'json', 'handoff', 'topic', 'overview', 'boundaries', 'notes', 'operation'],
  },
  area: {
    list: ['json'],
    approve: ['model', 'effort', 'backend', 'backend-opt', 'handoff'],
    refuse: ['reason'],
    // diagnose is a read-only diagnostics action; --json selects the schema-1 document.
    handoff: ['reason', 'json'],
    // #47: return accepts --json for every action (validateCommandFlags gates --json
    // only for `area handoff` non-diagnose).
    return: ['notes', 'operation', 'to', 'topic', 'reason', 'on-conflict', 'resolve', 'json'],
  },
  tree: ['json'],
  specialist: { search: ['json'] },
  subtree: ['depth', 'knowledge', 'lines', 'json'],
  status: ['json'],
  log: ['n', 'json'],
  cost: { '': ['json'], unresolved: ['json'], acknowledge: ['cost', 'unknown-accepted'] },
  config: {
    get: [],
    set: ['depth-max', 'fanout-max', 'budget', 'hand-worker', 'policy', 'cell-commits', 'prompt-retention', 'prompt-journal'],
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
    new: ['from', 'title', 'backend', 'backend-opt', 'memory'],
    close: [],
  },
  task: {
    list: ['json'],
    open: ['slug', 'task-var', 'track'],
    resolve: [],
    done: ['confirm', 'checkpoint', 'verification', 'ci', 'knowledge', 'no-knowledge', 'claim'],
    update: ['goal', 'criteria', 'depends-on', 'status', 'next-step', 'links', 'attempt', 'claim'],
  },
  checkpoint: {
    save: ['area', 'goal', 'done', 'decisions', 'blockers', 'verification', 'next-step', 'links', 'attempt', 'claim'],
  },
  // §13: `show` reads; `claim` and `release` move attempt ownership (lib/work/tasks/recovery/).
  recovery: { show: [], claim: ['attempt', 'take-over'], release: ['claim'] },
  // A flat list on purpose: `runs <address>` must still reach a ledger of an address with no
  // passport (a failed birth), which a nested subcommand table would refuse. `--timeout` belongs to
  // `runs wait` only and is refused elsewhere by the dispatcher.
  runs: ['n', 'json', 'timeout'],
  // `move` verbs as a per-verb table (preview read-only #45; apply/rollback #46, owner-only,
  // they DO change the tree). `--resume` is a first-class flag of `move apply` ONLY; the
  // dispatcher's validateCommandFlags refuses it on `move preview`/`move rollback` (and a
  // dev/scripts/artifacts.js checkCommandTable run validates SKILL.md rows against this
  // table, so a documented `move apply --resume` needs the verb-scoped entry).
  move: {
    preview: ['json'],
    apply: ['json', 'resume'],
    rollback: ['json'],
  },
  // Cold read of the safe-event journal (#41): --limit is 1..100 and --cursor is the
  // opaque page cursor a previous page returned. Schema-2 only (--output-format json-v2).
  events: ['limit', 'cursor'],
  migrate: ['check', 'rollback', 'portable'],
  index: { sync: [], rebuild: [] },
  integrity: { check: ['owners', 'sources'], repair: ['confirm', 'owners', 'sources'] },
  doctor: ['owners', 'sources'],
  knowledge: {
    impact: ['base', 'owners', 'sources'],
    save: ['area', 'id', 'key', 'kind', 'expected-revision', 'links', 'sources', 'superseded-by', 'verified'],
    link: ['area', 'source', 'target', 'expected-revision'],
    archive: ['area', 'id', 'superseded-by', 'expected-revision'],
    move: ['area', 'id', 'to', 'plan', 'operation'],
  },
  decision: { record: ['area', 'id', 'key', 'links', 'sources', 'superseded-by', 'verified'] },
  profile: {
    export: ['apply', 'confirm-root', 'dry-run'],
    restore: ['check', 'apply', 'confirm-root'],
    configure: ['backend', 'model', 'depth-max', 'fanout-max', 'budget'],
    update: ['competencies', 'boundaries', 'json'],
  },
  mcp: ['owner'],
};
export const GLOBAL_FLAGS = ['cwd', 'agents-root', 'output-format'];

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
