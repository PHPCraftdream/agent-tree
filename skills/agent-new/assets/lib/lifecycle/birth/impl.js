// birth.js — `new`: the birth-admission critical section (parent lifecycle
// guard, fanout/address-uniqueness reservation) and cmdNew itself. Depends on
// state.js, meta.js, locks-core.js, journal.js, git.js, and backend-call.js —
// the full lower stack.

import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  die, EngineDie, MODEL_DEFAULT, EFFORT_DEFAULT, requireFlagValue,
  resolveBackendModule, parseBackendOpts, validateBackendOpts, backendTimeoutMs,
  parseLimitFieldValue, parseBudgetArg, cellDir, charterPath, notesDir, tasksDir,
  metaDir, sleepMs, shortName, args,
} from '../../foundation/state.js';
import {
  readMeta, writeMeta, updateMeta, parentAddress, segCount, resolveLimit, readConfig, admitPolicyAtBirth,
  recordFailedBirthOrphanCost, postCallCellRetry, appendDialog, runStart, runEnd,
} from '../../coordination/meta.js';
import {
  acquireLock, releaseLock, releaseLockOrMarkSuspectedOrphan, releaseTokenChecked,
  withCellMutex, withRootMutex, MUTEX_TIMEOUT, newLockToken, acquireLifecycleMutex,
  lifecycleMutexPath, reservationPath, reservationLooksLive, releaseAddressReservation,
  birthInFlightPath, birthInFlightRecordLive,
} from '../../coordination/locks-core.js';
import {
  replayPendingSettlements, journalIntent, journalSettleFromOut, reserveBudget,
  recordPendingSettlement,
} from '../../coordination/journal.js';
import { initCellGit } from '../../foundation/git.js';
import { stampFirstBirth, treeHasNodes } from '../../coordination/format.js';
import { callBackend } from '../../foundation/backend-call.js';

let birthBackendCall = callBackend;
let birthPostCall = postCallCellRetry;
let birthSettle = journalSettleFromOut;
let birthAcquireLifecycle = acquireLifecycleMutex;
let birthSleep = sleepMs;
let birthMarkerWrite = writeFileSync;
let birthMarkerRead = readFileSync;
let birthMarkerUnlink = unlinkSync;
export function setBirthDeps({ backendCall, postCall, settle, acquire, sleep, write, read, unlink } = {}) {
  birthBackendCall = backendCall || callBackend;
  birthPostCall = postCall || postCallCellRetry;
  birthSettle = settle || journalSettleFromOut;
  birthAcquireLifecycle = acquire || acquireLifecycleMutex;
  birthSleep = sleep || sleepMs;
  birthMarkerWrite = write || writeFileSync;
  birthMarkerRead = read || readFileSync;
  birthMarkerUnlink = unlink || unlinkSync;
}

// Create the marker for `address` under `parent`, serialized against
// retire and session new by the PARENT's lifecycle mutex (acquired +
// released HERE — never held across the billed call). The state re-check
// inside this critical section is the authoritative one (cmdNew's early
// check is only a fast-fail: the parent can retire between it and this
// point). Busy-refuses immediately (exit 7, via acquireLifecycleMutex)
// when the mutex itself is contended — a retire or session create in
// flight is transient. Returns the marker token for the token-checked
// release in the caller's finally.
// Sibling births under the SAME parent each take this critical section
// independently — the lifecycle mutex is only held for the brief marker
// create/verify below, never across the billed call. But
// acquireLifecycleMutex busy-refuses IMMEDIATELY (by design, for
// retire/session-new — a real contender there means "come back later"),
// and two sibling births launched back-to-back can genuinely overlap on
// that microsecond/millisecond-scale window: one wins the create, the
// other's acquireLifecycleMutex call sees a live (not torn) mutex and
// would otherwise die exit 7 despite there being no real retire or
// session-new in flight, just a same-parent sibling's own marker step. A
// short bounded retry absorbs exactly that overlap — a REAL
// retire/session-new in flight for longer than this budget still
// refuses, same as before.
function acquireLifecycleMutexForBirth(parent) {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      return birthAcquireLifecycle(parent, 'child-birth');
    } catch (e) {
      if (!(e instanceof EngineDie) || e.code !== 7 || Date.now() > deadline) throw e;
      birthSleep(20);
    }
  }
}
function createBirthInFlightMarker(parent, address, timeoutMsForBirth) {
  const token = acquireLifecycleMutexForBirth(parent);
  try {
    const fresh = readMeta(parent);
    if (!fresh) die(`Parent "${parent}" disappeared while preparing the birth of "${address}".`, 1);
    if (fresh.state === 'retired') {
      die(`Refused: parent "${parent}" is retired — cannot be woken, so a child born under it could never reach it ("up" from "${address}" would always be refused). Create "${address}" under a live parent.`, 6);
    }
    mkdirSync(join(metaDir(parent), 'locks'), { recursive: true });
    const p = birthInFlightPath(parent, address);
    const body = JSON.stringify({
      started_at: new Date().toISOString(),
      child: address,
      pid: process.pid,
      timeout_ms: timeoutMsForBirth || undefined,
      token,
    }) + '\n';
    try {
      birthMarkerWrite(p, body, { flag: 'wx' });
      return token;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    // EEXIST: a concurrent birth of the SAME child address (a different
    // child would have a different marker file), or a hard-kill remnant.
    // Reclaim only a proven corpse — a live marker belongs to a birth in
    // flight and is never ours to touch (same rule as
    // reservationLooksLive's eviction).
    let existing = null;
    try { existing = JSON.parse(birthMarkerRead(p, 'utf8')); } catch { /* torn corpse */ }
    if (existing && birthInFlightRecordLive(existing)) {
      die(`Another birth of "${address}" is already in flight under "${parent}".`, 1);
    }
    try { unlinkSync(p); } catch { /* raced away — the recreate below decides */ }
    try {
      birthMarkerWrite(p, body, { flag: 'wx' });
      return token;
    } catch (e) {
      if (e.code === 'EEXIST') die(`Another birth of "${address}" is already in flight under "${parent}".`, 1);
      throw e;
    }
  } finally {
    releaseTokenChecked(lifecycleMutexPath(parent), token);
  }
}
// Live children (have a passport) plus reserved-but-not-yet-born ones
// (have a live `.reserving` marker and nothing else) — a fanout check
// that only counted the former let every concurrent birth past the same
// stale count (reproduced: fanout_max=1, six parallel `new` under one
// parent all landed as children).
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

// Atomically decides AND records "this address may be born" before any
// billed call — the fanout count and the address-dup check both race on
// state shared with siblings, so both are settled under one short mutex
// (never held across the call itself, only this check-and-mark). Returns
// an outcome instead of dying — kept from before die() became a throw
// (which would now unwind the mutex's finally correctly): the outcome
// object keeps the refusal messages and exit codes in the caller, and
// converting is a separate change with no behavioral payoff.
//
// failClosed: true — a heavily contended (or genuinely stuck) mutex must
// refuse rather than let this check run unprotected. Unlike a
// passport/git write (where a lost update is an accepted, documented
// risk), running the dup/fanout check without the mutex is exactly the
// race this function exists to close — CELL_MUTEX_WAIT_MS (30s) is
// shorter than CELL_MUTEX_STALE_MS (2min), so a waiter can hit the
// give-up point well before a genuinely dead holder would ever be
// reclaimed, making "proceed anyway" a live possibility, not just a
// theoretical one.
function reserveChildSlot(address, parent, config, timeoutMsForBirth) {
  const attempt = () => {
    if (readMeta(address) || reservationLooksLive(address)) return { ok: false, reason: 'dup' };
    if (parent) {
      const { value: fanoutMax } = resolveLimit(parent, 'fanout_max', config);
      const count = countLiveOrReservedChildren(parent);
      if (count >= fanoutMax) return { ok: false, reason: 'fanout', count, fanoutMax };
    }
    mkdirSync(metaDir(address), { recursive: true });
    // reservationLooksLive() having said "not live" (stale or corrupt)
    // does NOT make the file disappear — the exclusive create below
    // would still throw EEXIST against a marker nothing is protecting
    // anymore. Evict it first; a raced-away ENOENT here just means
    // someone else already did.
    try { unlinkSync(reservationPath(address)); } catch { /* nothing stale to evict */ }
    const token = newLockToken();
    writeFileSync(
      reservationPath(address),
      JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid, timeout_ms: timeoutMsForBirth || undefined, token }) + '\n',
      { flag: 'wx' },
    );
    return { ok: true, token };
  };
  const result = parent
    ? withCellMutex(parent, 'reserve-child', attempt, { failClosed: true })
    : withRootMutex('reserve-child', attempt, { failClosed: true });
  return result === MUTEX_TIMEOUT ? { ok: false, reason: 'mutex-busy' } : result;
}

export function cmdNew() {
  const address = args._[0];
  if (!address) die('Usage: new <address> --role "..." [--model M] [--effort E] [--backend <name>] [--backend-opt key=value] [--policy key=value] [--from <address>] [--depth-max N] [--fanout-max N] [--budget N|off]  (budget is off by default)', 1);
  if (readMeta(address)) die(`Agent "${address}" already exists.`, 1);
  const firstNodeOfTree = !treeHasNodes(); // decided before this birth writes anything

  const parent = parentAddress(address);
  const parentMeta = parent ? readMeta(parent) : null;
  if (parent && !parentMeta) die(`Parent "${parent}" does not exist — create it first.`, 1);
  // Mirror wake()'s retired refusal (exit 6 — permanent) BEFORE the
  // billed birth call: a child under a retired parent could never be
  // reached from above — every `up` from it is refused — and only the
  // birth's price would have surfaced that.
  // Fast-fail only: the authoritative re-check runs under the parent's
  // lifecycle mutex right before the billed call
  // (createBirthInFlightMarker), and that same marker is what makes a
  // concurrent retire of the parent refuse for the whole birth.
  if (parentMeta && parentMeta.state === 'retired') {
    die(`Refused: parent "${parent}" is retired — cannot be woken, so a child born under it could never reach it ("up" from "${address}" would always be refused). Create "${address}" under a live parent.`, 6);
  }

  const config = readConfig();

  // depth: relative to the nearest ancestor (or session root) that
  // pinned depth_max.
  const { value: depthMax, scopeAddress: depthScope } = resolveLimit(parent, 'depth_max', config);
  const relDepth = segCount(address) - segCount(depthScope);
  if (relDepth > depthMax) {
    throw new EngineDie(`Refused: depth ${relDepth} exceeds depth_max=${depthMax} (bound at: ${depthScope || '(session)'}).\nTo ask for more: node agent-tree.js request-limit ${parent} --field depth_max --value <N> --reason "..."`, 2);
  }

  const role = args.role ? String(args.role) : '(role not specified)';
  // An empty value is a usage error rather than a silent fallback to the
  // default: `--model ""` reads as "I chose a model", and getting haiku
  // instead is a surprise nobody is told about.
  const model = requireFlagValue('model', '--model requires a name: --model <model>') || MODEL_DEFAULT;
  const effort = requireFlagValue('effort', '--effort requires a level: --effort <level>') || EFFORT_DEFAULT;
  const forkFrom = requireFlagValue('from', '--from requires an address: --from <address>') || null;

  // Validated BEFORE the birth call: a typo must die here, not inside a
  // billed call.
  const backendName = requireFlagValue('backend', '--backend requires a name: --backend <name>') || 'claude';
  resolveBackendModule(backendName);
  const backendOpts = parseBackendOpts(process.argv.slice(3));
  validateBackendOpts(backendName, backendOpts);
  const { overrides: policyOverrides, policy: birthPolicy } = admitPolicyAtBirth(backendName, parent, config, process.argv.slice(3));

  // Charter-injection fork, NOT a session resume. Claude Code keys a
  // session to the cwd it was created under, and this address gets its
  // OWN cell — resuming the source's id from here is structurally
  // impossible, not a wording problem. Injecting curated memory
  // (charter.md) rather than a raw transcript is also the right
  // semantics for a NEW identity: a new address is a new agent, so it
  // inherits distilled decisions, not a conversation. Live continuity
  // under the SAME identity is the other, already-working path: `session
  // new <address> <name> --from <existing-session>` (same cell, real
  // --resume).
  let forkCharter = '';
  if (forkFrom) {
    if (!readMeta(forkFrom)) die(`Cannot fork — "${forkFrom}" does not exist.`, 1);
    // The SOURCE's charter — the new address's own starter one doesn't
    // exist yet. An empty or still-template charter needs no special
    // case: a fork of a blank agent simply inherits little.
    forkCharter = existsSync(charterPath(forkFrom)) ? readFileSync(charterPath(forkFrom), 'utf8') : '';
  }

  const limits = {};
  if (args['depth-max'] !== undefined) limits.depth_max = parseLimitFieldValue('depth_max', args['depth-max'], '--depth-max');
  if (args['fanout-max'] !== undefined) limits.fanout_max = parseLimitFieldValue('fanout_max', args['fanout-max'], '--fanout-max');
  if (args.budget !== undefined) limits.budget_usd = parseBudgetArg(args.budget);

  const draftMeta = { address, role, parent, model, effort, children: [], contacts: [] };
  const birthMessage = forkFrom
    ? `You have just been born under address ${address}, role: ${role}. You are a fork of "${forkFrom}" — here is their charter.md, which you inherit as your starting context (write your OWN charter from here, don't just copy theirs verbatim): ${forkCharter.replace(/\s+/g, ' ').trim()}. Confirm you're awake with one short message.`
    : `You have just been born from a clean slate under address ${address}, role: ${role}. Confirm you're awake with one short message.`;

  // fanout + address-uniqueness: BOTH gate a count/identity shared with
  // siblings, so both are decided under one short mutex and recorded as
  // a durable `.reserving` marker BEFORE the billed call goes out — six
  // parallel `new` of one address, or six siblings under fanout_max=1,
  // used to all pass this check together and all get billed for it
  // (reproduced). The marker records the SAME timeout the birth call
  // itself will run under, so a legitimately long `--backend-opt
  // timeout=90m` birth isn't judged stale on the (shorter) generic
  // fallback partway through.
  const birthTimeoutMs = backendTimeoutMs(backendName, backendOpts);
  // The parent's lifecycle guard, part of the birth protocol itself (see
  // the birth-in-flight marker block above releaseAddressReservation):
  // created BEFORE the reservation so a refused reservation never leaves
  // one behind, and removed in the refusal paths below plus the big
  // finally. Marker first also means retire is locked out from the
  // earliest point anything about this birth is durable.
  const birthMarkerToken = parent
    ? createBirthInFlightMarker(parent, address, birthTimeoutMs)
    : null;
  const reservation = reserveChildSlot(address, parent, config, birthTimeoutMs);
  if (!reservation.ok) {
    if (birthMarkerToken != null) releaseTokenChecked(birthInFlightPath(parent, address), birthMarkerToken);
    if (reservation.reason === 'dup') die(`Agent "${address}" already exists, or is being created by another process right now.`, 1);
    if (reservation.reason === 'mutex-busy') die(`"${parent || '(root)'}" is busy handling another birth reservation right now — retry shortly.`, 7);
    throw new EngineDie(`Refused: "${parent}" already has ${reservation.count} children (live or in flight), fanout_max=${reservation.fanoutMax}.\nTo ask for more: node agent-tree.js request-limit ${parent} --field fanout_max --value <N> --reason "..."`, 2);
  }
  const reservationToken = reservation.token;

  // The birth call's budget check uses the parent/session scope: the new
  // node has no ledger yet, so the gate runs where its cost will land
  // once it does — the parent scope. null = no cap (the default): the
  // plain journalIntent path below, nothing else. When a cap IS set,
  // admission happens at the intent write below via reserveBudget(): one
  // short atomic critical section that refuses or commits a reservation,
  // after which the birth runs with NO budget lock held — two births
  // sharing one $-capped scope used to both pass the same stale snapshot
  // and land over budget together (reproduced: cap $0.02, two parallel
  // $0.01 calls landed at $0.04), and the whole-call mutex that fixed it
  // serialized every call; the reservation closes the same race while
  // letting genuinely affordable births overlap. The reservation is
  // retired by the settlement in the inner finally below, or resolves
  // abandoned via its token if this process dies first.
  const { value: budget, scopeAddress: budgetScope } = resolveLimit(parent, 'budget_usd', config);
  let mainLockToken = null;
  let mainLockMarkedOrphan = false; // round 15: set when the lock was flagged suspectedOrphan instead of released
  let out;
  try {

    mainLockToken = acquireLock(address, 'main', 'birth', birthTimeoutMs);
    // Money journal INTENT before the billed birth call: address = the
    // address about to be born, parent = whose scope the cost lands in
    // (null = root — an unpaired or unknown-cost ROOT birth taints every
    // scope, see journalEntryTaints). Written before runStart for the
    // same reason as in wake(): even a failed runStart leaves the
    // pairing intent behind.
    const jScope = { call: 'birth', address, session: 'main', parent };
    // EVERY admission drains the settlement outbox first (same rule as
    // wake()): a budgeted gate is about to trust the journal, and an
    // unbudgeted birth has no gate that would ever drain it later (round 16).
    replayPendingSettlements();
    const journalId = budget !== null
      ? reserveBudget(jScope, { scopeAddress: budgetScope, budget, scopeLabel: budgetScope || '(whole session)', limitHint: budgetScope || parent, suffix: '\nBirth cancelled.' })
      : journalIntent(jScope);
    const runId = runStart(address, { call: 'birth', session: 'main' });
    try {
      // Fresh session for BOTH paths — a fork differs only in its birth
      // message, never in how the backend is invoked: no --resume, no
      // --fork-session.
      out = birthBackendCall(draftMeta, birthMessage, { backendName, backendOpts, runId, policy: birthPolicy });
    } finally {
      // Round 15 (Finding 2): release the birth lock OR — when the
      // outcome says the birth process may still be alive
      // (timeout-killed, or the backend reported orphanPossible) — flag
      // it suspectedOrphan instead. A repeated `new` of the same address
      // is then refused at admission (the suspectedOrphan gate in
      // acquireLock) instead of paying for a SECOND concurrent birth.
      // The address RESERVATION is still released unconditionally (outer
      // finally below): the passport never existed, so nothing about the
      // address was registered, and `locks list` / `locks release
      // --force` remain the way out — the flagged lock survives to be
      // seen and cleared.
      mainLockMarkedOrphan = releaseLockOrMarkSuspectedOrphan(address, 'main', mainLockToken, out);
      if (out) runEnd(address, runId, out); // skipped when callBackend died after booking its own terminal run record
      // SETTLEMENT before any passport write: a crash after this line
      // but before writeMeta leaves a PAIRED record for money that WAS
      // spent, and a crash before it leaves the intent unpaired =
      // unknown-cost. The isError branch below therefore adds no
      // journal write of its own — its 'error'/unknown settlement is
      // already durably paired here.
      // A settlement RECORDING failure (mutex contention on the cost
      // journal, disk error, ...) must NOT abort the post-try
      // passport/identity writes: the backend genuinely answered and the
      // call's real result IS being kept and recorded — the intent
      // merely stays unpaired (which fail-closes budgeted calls in this
      // scope until resolved), so warn loudly and let the brand-new
      // session's passport still be written.
      try {
        birthSettle(journalId, out, jScope);
      } catch (settleErr) {
        console.error(
          `[agent-tree] JOURNAL SETTLEMENT DID NOT LAND for ${jScope.call} on ${address}, session "${jScope.session}" — the backend call's real result IS being kept and recorded, but the unpaired intent fail-closes budgeted calls in this scope until resolved. Underlying error: ${settleErr && settleErr.message ? settleErr.message : settleErr}`,
        );
        // Round 13: sidecar the failed settlement so the next budgeted
        // admission replays it and un-fail-closes the scope automatically.
        recordPendingSettlement(journalId, out, jScope);
      }
    }
    // Unlike wake(), NO salvage: a failed birth has no prior state worth
    // preserving — no cell, no git history, no passport existed before
    // it. The journal settlement above is the gating record (round 16a:
    // 'error' with unknown:true only when the backend didn't price the
    // failed turn); recordFailedBirthOrphanCost below is only the legacy
    // display mirror (per-passport counter / tree-wide file that
    // status/tree/cost show).
    if (out.isError) {
      // Round 16b: the orphan-UNKNOWN mirror is only for turns the
      // backend did NOT price. A priced failed birth is already trusted
      // in the journal and is surfaced from there — cmdCost folds it
      // into the parent's (or root's) totals as a priced-failed-birth
      // bucket, since this address never got a passport to attach it to.
      const failedBirthCostKnown = out.costAvailable === true
        || (out.costAvailable !== false && typeof out.costUsd === 'number');
      if (!failedBirthCostKnown) {
        const orphanRecord = birthPostCall(parent || '(root)', 'the failed-birth orphan-cost record', () => recordFailedBirthOrphanCost(parent));
        if (!orphanRecord.ok) {
          console.error(`[agent-tree] FAILED-BIRTH BOOKKEEPING DID NOT LAND for ${address} — the birth call genuinely ran and its durable money record is the journal settlement already written in the finally above; only the display-mirror orphan counter (the passport/root ledger that status/tree/cost show) timed out twice against a live mutex holder. This is bookkeeping degradation, not a lost or unrecorded paid call. Underlying: ${orphanRecord.cause.message}`);
        }
      }
      die(`Backend "${backendName}" returned an error: ${out.result}`, 4);
    }

    // known iff the backend explicitly vouched for it, or said nothing
    // about costAvailable at all but DID return a real number — see
    // wake()'s identical rule for why costAvailable: false wins even
    // over a number.
    const costKnown = out.costAvailable === true
      || (out.costAvailable !== false && typeof out.costUsd === 'number');
    const birthCostUsd = typeof out.costUsd === 'number' ? out.costUsd : 0;

    mkdirSync(notesDir(address), { recursive: true });
    mkdirSync(tasksDir(address), { recursive: true });
    if (!existsSync(charterPath(address))) {
      writeFileSync(charterPath(address), `# Contract: ${address}\n\nRole: ${role}\n\n## Promises outward\n\n(fill in)\n\n## Children\n\n(none yet)\n\n## Decisions\n\n(none yet)\n`);
    }
    initCellGit(address, { isBirth: true });

    // One cell = one agent = MANY named sessions; 'main' is what
    // flagless commands mean. The ledger stays an aggregate over them
    // (see recomputeLedger).
    const now = new Date().toISOString();
    const meta = {
      address, role, model, effort,
      born: now,
      born_from: forkFrom ? `fork:${forkFrom}` : 'new',
      parent,
      children: [],
      contacts: [], // router-granted peers (contacts add) — deliberately empty at birth
      limits, ...(Object.keys(policyOverrides).length ? { policy: policyOverrides } : {}),
      pending_requests: [],
      sessions: {
        main: {
          id: out.sessionId,
          title: 'main',
          backend: backendName,
          created: now,
          last_used: now,
          calls: 1,
          cost_usd: birthCostUsd,
          unknown_cost_calls: costKnown ? 0 : 1,
          last_cache_read_tokens: out.cacheReadTokens || 0,
          failed_calls: 0,
          history: [],
          state: 'open',
        },
      },
      ledger: {
        calls: 1,
        cost_usd: birthCostUsd,
        unknown_cost_calls: costKnown ? 0 : 1,
        last_cache_read_tokens: out.cacheReadTokens || 0,
        failed_calls: 0,
      },
      state: 'live',
    };
    if (Object.keys(backendOpts).length > 0) meta.sessions.main.backendOpts = backendOpts;
    writeMeta(address, meta);
    // passport.json now IS the durable existence record — the
    // reservation marker's job is done; releasing it here (not just in
    // the finally below) lets a retry see the address as free the
    // moment birth succeeds.
    releaseAddressReservation(address, reservationToken);
    if (firstNodeOfTree) stampFirstBirth(address);
  } finally {
    // Every path out of here — budget refusal, a die() turned throw, or
    // success — releases the session lock and the address reservation.
    // Token-checked, so these are no-ops where an explicit release above
    // already ran. NOT on the round-15 orphan path: the lock was
    // flagged suspectedOrphan (not released) in the inner finally, and a
    // second release here would delete the flagged file — the flag must
    // survive for `locks list` / `locks release --force` to see and clear.
    if (mainLockToken && !mainLockMarkedOrphan) releaseLock(address, 'main', mainLockToken);
    releaseAddressReservation(address, reservationToken);
    // Token-checked: never delete a marker a concurrent same-address
    // birth now owns (e.g. ours was reclaimed as a corpse while we sat
    // on a slow mutex). Covers every path out of the try above —
    // success, die-turned-throw, backend error — matching the
    // reservation's own release contract.
    if (birthMarkerToken != null) releaseTokenChecked(birthInFlightPath(parent, address), birthMarkerToken);
  }

  if (parent) {
    // Delta inside the cell mutex: parallel births under one parent
    // raced this naked read-modify-write and the last writer won — a
    // born agent its own parent never learned of (relay refused it,
    // fanout_max counted low).
    const birthRecord = birthPostCall(parent, 'the birth record in the parent passport', () => updateMeta(parent, (m) => {
      if (!m.children.includes(shortName(address))) m.children.push(shortName(address));
    }));
    if (!birthRecord.ok) {
      console.error(`[agent-tree] POST-CALL BOOKKEEPING DID NOT LAND for birth on ${address} — the birth genuinely SUCCEEDED (the child's passport at the cell dir is live, and this command still reports success and the paid result below), but the parent's children[] misses the child: sends to the child by full address still work, and relay already falls back to the on-disk passport. This is a bookkeeping loss, not a lost birth. Underlying: ${birthRecord.cause.message}`);
    }
  }

  appendDialog(address, 'router', address, birthMessage, out.result);
  console.log(out.result);
  console.error(`\n[born: ${address} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)}]`);
  // One more line, same voice — a moved .agents/ once left a
  // permanently unwakeable address.
  console.error(`[cell fixed: ${cellDir(address)} — Claude Code keys sessions to this cwd; moving .agents/ from here on orphans every session in this tree]`);
}
