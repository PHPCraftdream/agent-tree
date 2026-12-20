// meta.js — passport (passport.json) read/write/update, config.json,
// address/limit helpers, the legacy root-orphan ledger, dialog.md, and the
// runs.jsonl call ledger. Depends on state.js (paths, constants, die) and
// locks-core.js (withCellMutex/withRootMutex) — locks-core.js extracts before
// this module specifically so updateMeta/recordRootOrphanBirth have
// something to import (see lib/coordination/locks-core.js's own header comment).
//
// subtreeCost/subtreeHasUnknownCost/journalEntryTaints look like they belong
// here by original file proximity, but are journal-domain arithmetic
// (parameterized on journalEntries()) — they live in journal.js instead.

import { mkdirSync, readFileSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  die, MutexTimeoutError, PostCallBookkeepingError, CELL_MUTEX_WAIT_MS,
  CONFIG_DEFAULTS, CONFIG_PATH, META_ROOT, metaDir, passportPath, dialogPath, writeJsonAtomic,
  POLICY_KEYS, POLICY_DEFAULTS, POLICY_FORMAT, assertPolicyObject, parsePolicyArgv, assertPolicyHonored,
} from '../../foundation/state.js';
import { withCellMutex, withRootMutex } from '../locks-core.js';
import { appendEvent } from '../../events/capture.js';

export function readMeta(address) {
  const p = passportPath(address);
  if (!existsSync(p)) return null;
  // A torn passport (written by a pre-atomic-write engine, or any hard kill)
  // must fail ONE readable line naming the file — not a raw SyntaxError
  // stack from every cold read.
  let m;
  try {
    m = JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    die(`Passport for "${address}" is unreadable — ${p} is damaged (most likely a torn write: the writer died mid-file).\n`
      + `A previous version should be recoverable from git history: git log -- "${p}".`, 1);
  }
  // MIGRATION — pre-sessions passports held one flat session_id. Synthesize
  // sessions.main so every reader sees one shape; idempotent, so
  // mixed-version trees stay safe. The old id must SURVIVE as
  // sessions.main.id (resumes key on it). created/last_used are unknowable
  // retroactively — m.born is the honest stand-in. NOT written back here:
  // readMeta runs on cold paths that must not touch disk, and the next
  // writeMeta persists the migrated shape.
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

  // DEFENSE-IN-DEPTH — rebuild sessions as a null-prototype map.
  // assertSafeSegment already keeps 'constructor'/'toString'/'__proto__' out
  // of session names at every creation path, but meta.sessions is indexed
  // directly (meta.sessions[name]) throughout this file, and a plain object
  // silently answers those lookups from Object.prototype if a future path
  // (or a hand-edited passport) ever slips one past the name check. Own
  // entries are preserved verbatim; JSON.stringify output is unchanged
  // (serialization sees only own enumerable properties).
  if (m && m.sessions) {
    m.sessions = Object.assign(Object.create(null), m.sessions);
  }
  return m;
}
export function writeMeta(address, meta) {
  // LEGACY MIRROR, deliberate — do not "clean up": an older copy of this
  // engine, pointed at a migrated tree, reads meta.session_id and degrades
  // to "only sees main" instead of hard-failing on undefined.
  if (meta.sessions && meta.sessions.main) meta.session_id = meta.sessions.main.id;
  const p = passportPath(address);
  mkdirSync(dirname(p), { recursive: true });
  writeJsonAtomic(p, JSON.stringify(meta, null, 2) + '\n');
}
// The ONLY safe way to change a passport from a path that ran a backend call.
//
// The per-session lock doesn't cover this: sessions are the unit of
// conversation, but passport.json is one file PER CELL, and several
// sessions of one address turn in parallel (their CREATION is serialized
// instead: the lifecycle mutex is held across a session-new's whole backend
// call, so at most one create per address is ever in flight). A plain
// readMeta -> mutate -> writeMeta therefore spans the whole call with a
// snapshot taken before it, and the last writer wins. Observed, not
// theorized: before withCellMutex/updateMeta, three concurrent `session new`
// on one address left ONE of the three entries in sessions{}.
//
// Re-reading INSIDE the mutex is the point: passing the pre-call `meta` in
// would reintroduce the very overwrite this exists to stop. The mutator
// gets the fresh object and must express its change as a delta against it.
export function updateMeta(address, mutate) {
  return withCellMutex(address, 'passport', () => {
    const fresh = readMeta(address);
    if (!fresh) die(`Agent "${address}" disappeared while a call was in flight.`, 1);
    mutate(fresh);
    writeMeta(address, fresh);
    return fresh;
  });
}

// ONE bounded retry for a post-call cell-mutex section (the passport write
// and git commit that follow a COMPLETED backend call). The fail-closed
// deadline firing here means a live holder ran long, not that the work is
// invalid — and such holders sit inside millisecond-scale sections, so the
// overwhelmingly common case is a release just past the deadline, which the
// retry catches and the bookkeeping lands for real. A second timeout means
// the holder is genuinely wedged: the caller gives up LOUDLY but keeps the
// paid-for result — returning it beats the old bare code 7, which
// consultPeer() misreported as a pre-call admission refusal, i.e. a billed
// answer announced as never having happened (round 13 defect 1).
// Each step must be safe to re-run: updateMeta re-reads fresh under the
// mutex and either fully applies or not at all; commitCell is idempotent
// (a second run finds nothing staged and returns). MutexTimeoutError never
// escapes; any other failure is rethrown typed as PostCallBookkeepingError
// so no caller can mistake a post-call failure for a pre-call refusal.
export function postCallCellRetry(address, what, fn) {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw new PostCallBookkeepingError(e);
    console.error(`[agent-tree] ${address}: ${what} hit the ${CELL_MUTEX_WAIT_MS / 1000}s cell-mutex deadline after the backend call had already answered — retrying once before giving up on it.`);
    try {
      return { ok: true, value: fn() };
    } catch (e2) {
      if (!(e2 instanceof MutexTimeoutError)) throw new PostCallBookkeepingError(e2);
      return { ok: false, cause: e2 };
    }
  }
}

// Node ledger = derived aggregate over sessions (the source of truth).
// RECOMPUTED as sums, never incremented: two write sites can drift, one
// recompute cannot. Every counter change lands on a session entry first,
// then flows through here — no call site bumps ledger counters directly.
// last_cache_read_tokens is NOT summed: it's the latest observation,
// tracking whichever session ran last (set explicitly by wake()/cmdSessionNew).
export function recomputeLedger(meta) {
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
  // sets costAvailable: false rather than costUsd: 0 — tracks how many such
  // zeros hide in the total above, so cost_usd isn't silently read as
  // "that's really all it cost" when it isn't.
  meta.ledger.unknown_cost_calls = unknownCostCalls;
}

// Round 18 (Finding 3): the ONE fold `cost`, `tree`, and the send footer
// must all share — a node's own settled ledger (journal.js's
// nodeLedgerFromJournal) plus any KNOWN-cost failed child births
// attributed to it (journal.js's failedBirthKnownCost). Before this, only
// cmdCost added the failed-birth figure in; `tree` and printSendResult
// stayed at the raw node ledger, so a known $0.25 failed child birth
// showed on `cost` ($0.2600/2 calls) but nowhere else — three different
// answers for one scope's spend. Takes the two pieces already computed by
// the caller (this module doesn't import journal.js — that dependency
// runs the other way, journal.js -> meta.js) so this stays a pure
// arithmetic fold, safe to call even when `fb` is the zero-calls default.
export function foldFailedBirthCost(led, fb) {
  return {
    cost: led.cost + fb.cost,
    calls: led.calls + fb.calls,
    unknown: led.unknown,
    failedBirthCalls: fb.calls,
    failedBirthCost: fb.cost,
  };
}

export function readConfig() {
  let stored = {};
  // Same guard as readMeta, same reason: an unparseable file must name
  // itself rather than surface as a raw SyntaxError from whichever command
  // read it. Atomic writes make this rare, not impossible — the file
  // predates them, and nothing stops a human from hand-editing it.
  if (existsSync(CONFIG_PATH)) {
    try {
      stored = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) || {};
    } catch (e) {
      return die(`Config file is corrupt and cannot be parsed: ${CONFIG_PATH}\n  ${e.message}\n`
        + '  Delete it to fall back to session defaults, or restore it from your project history.', 1);
    }
  }
  // Do not normalize the on-disk value in place here: `config get` reports the safe mode; the owner
  // explicitly writes the new key to acknowledge it. Prompt files and Git history are never edited.
  // Old prompt_journal: on was unsafe because prompt copies lived in tracked cells.
  // Migrate it to private local retention, retaining off as off; never opt into tracked.
  if (!Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && stored.prompt_journal === undefined && existsSync(CONFIG_PATH)) {
    console.error('[agent-tree] existing config has no prompt_retention setting; using private local retention. Previously tracked prompt files/history, if any, are untouched.');
  }
  if (!Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && stored.prompt_journal !== undefined) {
    const legacy = stored.prompt_journal;
    if (legacy === 'on') stored.prompt_retention = 'local';
    else if (legacy === 'off') stored.prompt_retention = 'off';
    else return die(`Config has unsupported legacy prompt_journal value ${JSON.stringify(legacy)}; set prompt_retention explicitly after reviewing it.`, 1);
    console.error(`[agent-tree] migrated legacy prompt_journal=${legacy} to prompt_retention=${stored.prompt_retention}; existing prompts/ copies and history were left unchanged. Review for previously tracked prompt text.`);
  }
  if (Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && !['local', 'off', 'tracked'].includes(stored.prompt_retention)) {
    return die(`Config has invalid prompt_retention ${JSON.stringify(stored.prompt_retention)}; allowed values: local, off, tracked.`, 1);
  }
  // An explicit existing prompt_retention wins over the obsolete key.
  delete stored.prompt_journal;
  // policy merges per key: a file holding only {"initiative":"free"} keeps the other defaults.
  return { ...CONFIG_DEFAULTS, ...stored, policy: { ...POLICY_DEFAULTS, ...assertPolicyObject(stored.policy, CONFIG_PATH) } };
}

export function writeConfig(cfg) {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeJsonAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

export function parentAddress(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? null : address.slice(0, i);
}

export function segCount(address) { return address ? address.split('/').length : 0; }

// Walk up to the root for the nearest node that EXPLICITLY set `field`, else
// fall back to session config. This is what lets an override at one node
// shield its whole subtree from later `config set` changes, while nodes
// that never set it track the session default live (dev/docs/design/plan-agent-tree.md §8.3).
export function resolveLimit(fromAddress, field, config) {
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

// Tree policy resolves like limits, per key: `own` (a birth's --policy, before
// the node's passport exists) or the nearest ancestor passport that sets the key
// wins; otherwise the tree default in config.policy.
export function resolvePolicy(fromAddress, config, own = null) {
  const policy = { ...POLICY_DEFAULTS, ...config.policy };
  const decided = new Set();
  const take = (overrides) => {
    for (const key of POLICY_KEYS) {
      if (!decided.has(key) && overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
        policy[key] = overrides[key];
        decided.add(key);
      }
    }
  };
  take(own);
  for (let cur = fromAddress; cur !== null && decided.size < POLICY_KEYS.length; cur = parentAddress(cur)) {
    const m = readMeta(cur);
    if (m && m.policy) take(assertPolicyObject(m.policy, `the passport of "${cur}"`));
  }
  return policy;
}

// Every backend call admits through here, before its lock or journal intent:
// the resolved policy, refused if the backend does not honor a relaxed key.
export function admitCallPolicy(backendName, fromAddress, config, own = null) {
  const policy = resolvePolicy(fromAddress, config, own);
  assertPolicyHonored(backendName, policy);
  return policy;
}

// `new --policy`: the node's own overrides, admitted under its parent's chain.
export function admitPolicyAtBirth(backendName, parent, config, argv) {
  const overrides = parsePolicyArgv(argv);
  if (Object.keys(overrides).length) assertPolicyFormat(config);
  return { overrides, policy: admitCallPolicy(backendName, parent, config, overrides) };
}

// A tree below POLICY_FORMAT would let an older engine silently ignore the policy,
// so refuse. An unstamped config is format 0: fine while the tree has no node
// (the first birth stamps it), refused once nodes exist.
export function assertPolicyFormat(config) {
  const older = config.format_version !== undefined
    ? config.format_version < POLICY_FORMAT
    : walkMeta('', 'passport.json').length > 0;
  if (older) {
    die(`Refused: the agent tree is format ${config.format_version ?? 0}; tree policy needs format ${POLICY_FORMAT}. `
      + 'Run "migrate" first — an older engine would silently ignore the policy.', 1);
  }
}

// Every address directory under _meta/ holds a passport.json plus a
// subdirectory per child — no collision with config.json, which sits
// directly in META_ROOT and is never a directory.
//
// `marker` exists for one caller: a birth that FAILED leaves a runs.jsonl
// and no passport, so the ledger of the one call class where money was
// spent and no node exists would be unreachable from a passport-keyed walk
// (`runs` — see cmdRuns).
export function walkMeta(prefix = '', marker = 'passport.json') {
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

export function rootOrphanLedgerPath() { return join(META_ROOT, 'root_orphan_ledger.json'); }

// [LEGACY DISPLAY MIRROR] A failed ROOT-level birth (no parent) has no
// existing address/passport to attach orphan_unknown_cost_calls to — this
// tree-wide file is the only place left. It taints every scope's cost trust
// (no narrower address to blame it on). LEGACY MIRROR: no gating reader
// consults this file or the per-passport counters anymore —
// subtreeCost()/subtreeHasUnknownCost() read the cost journal (see
// journalPath()). Stays written in lockstep with the journal's settlements
// so `status`/`tree`/`cost` output and any field an older engine expects
// remain stable, and it feeds the journal's one-shot import.
export function readRootOrphanLedger() {
  try { return JSON.parse(readFileSync(rootOrphanLedgerPath(), 'utf8')).orphan_unknown_cost_calls || 0; } catch { return 0; }
}

// [LEGACY DISPLAY MIRROR] Incremented under the SAME root mutex
// reserveChildSlot already uses for its own check-then-reserve step on
// root-level births — one lock, not a new one. Gating readers use the cost
// journal instead (see journalPath()); this stays written so status/tree/
// cost and older engines keep working.
export function recordRootOrphanBirth() {
  withRootMutex('orphan-birth-ledger', () => {
    const p = rootOrphanLedgerPath();
    let cur = { orphan_unknown_cost_calls: 0 };
    try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { /* first write */ }
    cur.orphan_unknown_cost_calls = (cur.orphan_unknown_cost_calls || 0) + 1;
    mkdirSync(dirname(p), { recursive: true });
    writeJsonAtomic(p, JSON.stringify(cur, null, 2) + '\n');
  });
}

// [LEGACY DISPLAY MIRROR] A failed birth with a parent records the orphan
// cost on the PARENT's own passport (which already exists) — the same field
// failed `session new` already uses, just attributed one level up since the
// failing address itself never got a passport. A root-level failed birth
// (no parent) has nowhere existing to attach it, so it goes to the
// tree-wide ledger above instead. Gating reads of these counters are gone —
// subtreeCost()/subtreeHasUnknownCost() read the cost journal (see
// journalPath()) — but the counters stay written in lockstep with the
// journal's settlements so display output and fields an older engine
// expects stay stable, and they feed the journal's one-shot import.
export function recordFailedBirthOrphanCost(parent) {
  if (parent) {
    updateMeta(parent, (m) => {
      m.orphan_unknown_cost_calls = (m.orphan_unknown_cost_calls || 0) + 1;
    });
    return;
  }
  recordRootOrphanBirth();
}

export function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 16);
}

export function appendDialog(address, from, to, message, reply) {
  const t = stamp();
  mkdirSync(metaDir(address), { recursive: true });
  appendFileSync(dialogPath(address),
    `\n---\n\n**[${t}] ${from} -> ${to}:**\n\n${message}\n\n**[${t}] ${address}:**\n\n${reply}\n`);
}

/// Append-only ledger of BACKEND CALLS: a line when one starts, another
/// when it ends. Two lines, not one on completion, because the value is in
/// the asymmetry — a start with no end is the state that must never read as
/// "finished".
///
/// Nothing else records it: passport.json reflects only COMPLETED calls,
/// the `[TURN FAILED]` dialog entry is written by the engine (so a
/// SIGKILLed wrapper writes neither), and the session lock — the one
/// artifact a dead process leaves — is reclaimed by the next call on that
/// name, disappearing exactly when someone asks what happened. Callers
/// built their own receipt files outside the tree for want of this.
///
/// NOT authoritative about the executor: the engine books only what its own
/// process saw. A missing end line means "this wrapper didn't live to write
/// one" — the agent may well have finished and committed. That's what
/// `runs` prints.
export function runsPath(address) { return join(metaDir(address), 'runs.jsonl'); }

export function runsAppend(address, entry) {
  mkdirSync(metaDir(address), { recursive: true });
  // Best-effort: a call must never fail because its own bookkeeping
  // couldn't be written. A lost line degrades `runs` to "unknown" — the
  // same conservative direction the mechanism already leans.
  try { appendFileSync(runsPath(address), JSON.stringify(entry) + '\n'); } catch { /* unwritable meta dir */ }
}

// `id`: a detached call's run id, allocated by the process that started it (see wake/detach.js).
export function runStart(address, { call, session, brief, id: presetId = null }) {
  // pid + start instant: unique, since the engine is one call per process,
  // and readable by a human matching a line against a shell job.
  const id = presetId || `${process.pid}-${Date.now()}`;
  runsAppend(address, { run: id, ev: 'start', t: new Date().toISOString(), call, session, brief: brief || null, pid: process.pid });
  // Safe-event mirror (#41): run id/call/status only — session names, pids and brief
  // content stay private to runs.jsonl. Best-effort; never fails the call.
  appendEvent('run_started', { agent: address, run: id, call, status: 'started' });
  return id;
}

// `out.cancelled`: the call was stopped by runs cancel. Its cost is unknown, so no cost_usd is written.
// The run's cost, ONLY when the backend made it known. `costAvailable:false`
// means the backend explicitly reported no price (unknown, not zero);
// `costUsd` absent is equally unknown. A known zero stays a zero, and a known
// positive stays itself — the journal never records 0 for an unknown (#41
// review fix). Pure, so the regressions can pin the mapping without running
// the ledger.
export function knownRunCostUsd(out) {
  if (!out || typeof out !== 'object' || out.costAvailable === false) return undefined;
  const cost = out.costUsd;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export function runEnd(address, id, out) {
  const cancelled = !!(out && out.cancelled);
  const outcome = cancelled ? 'cancelled'
    : !out ? 'threw'
      : out.rejected ? 'rejected'
        : out.launchFailed ? 'launch-failed'
          : out.isError ? 'error'
            : 'ok';
  runsAppend(address, {
    run: id,
    ev: 'end',
    t: new Date().toISOString(),
    outcome,
    ...(cancelled ? {} : { cost_usd: (out && out.costUsd) || 0 }),
    error: out && out.isError ? String(out.result).slice(0, 300) : undefined,
  });
  // Safe-event mirror (#41): outcome word and cost only — the raw error text
  // runs.jsonl carries never reaches the events journal. cost_usd is present
  // only when the cost was actually KNOWN (knownRunCostUsd): unknown cost is
  // omitted, never mapped to 0; a known zero or positive is preserved.
  appendEvent('run_ended', { agent: address, run: id, outcome, cost_usd: cancelled ? undefined : knownRunCostUsd(out) });
}

/// Pairs start/end lines back up. A start with no end is reported as
/// `unknown` — the case the whole file exists for. `limit` 0 = everything;
/// cmdRuns passes 0 and slices AFTER merging agents, since a per-agent
/// slice can't answer "what ran last" across a tree.
export function readRuns(address, limit) {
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
