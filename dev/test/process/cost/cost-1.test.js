// Runtime tests: cost accounting for failed backend calls — orphan counters on
// passports, the tree-wide root orphan ledger, its surfacing via tree/cost, and
// the resulting budget-gate refusal. Real engine + stub backend.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  runEngineAsync,
  readStubCalls,
  statusPassport,
} from '../../helpers/backend-harness.js';
import { createChildTracker, probeChild, stopChild } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { interval = 50, cap = 5000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await sleep(interval);
  }
}

describe('agent-tree runtime: cost', () => {
  it('failed `session new` records an orphan on that address passport and cost reports it', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));

      const fail = runEngine(sb.dir, ['session', 'new', 'a', 's1'], { env: { AT_STUB_FAIL: '1' } });
      assert.equal(fail.status, 4, plain(fail.stderr));
      assert.ok(plain(fail.stderr).includes('returned an error'), plain(fail.stderr));

      assert.equal(statusPassport(sb.dir, 'a').orphan_unknown_cost_calls, 1);

      const c = runEngine(sb.dir, ['cost', 'a']);
      assert.equal(c.status, 0, plain(c.stderr));
      const out = plain(c.stdout);
      assert.match(out, /a\s+\$0\.\d{4}\s+\(\+1 orphan unreported\)/);
      assert.ok(out.includes('total:'));
    } finally {
      sb.cleanup();
    }
  });

  it('failed root `new` feeds the tree-wide ledger, surfaces in tree/cost, and blocks budgeted calls', () => {
    const sb = makeSandbox();
    try {
      const okBirth = runEngine(sb.dir, ['new', 'ok', '--role', 'r'], { stdin: 'brief' });
      assert.equal(okBirth.status, 0, plain(okBirth.stderr));

      const fail = runEngine(sb.dir, ['new', 'lonely', '--role', 'r'], { env: { AT_STUB_FAIL: '1' } });
      assert.equal(fail.status, 4, plain(fail.stderr));
      assert.ok(
        !existsSync(join(sb.agentsRoot, '_meta', 'lonely.json')),
        'no passport should exist for the failed birth',
      );

      const ledgerPath = join(sb.agentsRoot, '_meta', 'root_orphan_ledger.json');
      assert.ok(existsSync(ledgerPath), 'root orphan ledger missing');
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.orphan_unknown_cost_calls, 1);

      const tree = runEngine(sb.dir, ['tree']);
      assert.equal(tree.status, 0, plain(tree.stderr));
      assert.ok(plain(tree.stdout).includes('root-level failed births with unknown cost: 1'), plain(tree.stdout));

      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stderr));
      assert.ok(plain(cost.stdout).includes('root-level failed birth'), plain(cost.stdout));

      const setB = runEngine(sb.dir, ['config', 'set', '--budget', '5']);
      assert.equal(setB.status, 0, plain(setB.stderr));

      const send = runEngine(sb.dir, ['send', 'ok'], { stdin: 'hi' });
      assert.equal(send.status, 2, plain(send.stderr));
      assert.ok(plain(send.stderr).includes('cap can no longer be trusted'), plain(send.stderr));

      const newAgain = runEngine(sb.dir, ['new', 'ok2', '--role', 'r']);
      assert.equal(newAgain.status, 2, plain(newAgain.stderr));
      assert.ok(plain(newAgain.stderr).includes('cap can no longer be trusted'), plain(newAgain.stderr));

      // birth ok + birth lonely + refused send + refused new = exactly 2 real calls
      assert.equal(startCalls(sb), 2, 'refused calls must not reach the backend');
    } finally {
      sb.cleanup();
    }
  });

  it('every billed call leaves a paired intent+settlement in the cost journal', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      const send = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send.status, 0, plain(send.stderr));

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      assert.ok(existsSync(journalPath), 'cost journal missing');
      const records = readFileSync(journalPath, 'utf8').split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l));
      const intents = records.filter((r) => r.ev === 'intent');
      const settles = records.filter((r) => r.ev === 'settle');
      assert.equal(intents.length, 2, 'expected one intent per billed call (birth + send)');
      assert.equal(settles.length, 2, 'expected one settlement per billed call');
      for (const i of intents) {
        assert.ok(i.address && i.call, `intent missing scope fields: ${JSON.stringify(i)}`);
        assert.ok(i.j, 'intent missing id');
        const s = settles.find((r) => r.j === i.j);
        assert.ok(s, `unpaired intent in journal: ${i.j}`);
        assert.equal(typeof s.cost, 'number');
        assert.equal(s.unknown, false);
      }
      const birthIntent = intents.find((r) => r.call === 'birth');
      assert.equal(birthIntent.address, 'a');
      assert.equal(birthIntent.parent, null);
      assert.ok(settles.some((r) => r.outcome === 'ok' && r.cost > 0));
    } finally {
      sb.cleanup();
    }
  });

  it('cost <address> does not misattribute a sibling root agent\'s successful birth as a failed one (round 17b)', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      assert.equal(runEngine(sb.dir, ['new', 'b', '--role', 'r'], { stdin: 'brief' }).status, 0);

      const out = plain(runEngine(sb.dir, ['cost', 'a']).stdout);
      // Only a's own line and total — b's clean birth must not leak in as a
      // "priced failed birth" just because it's outside the scoped `all`.
      assert.match(out, /^a\s+\$0\.0100\s+\(1 calls\)$/m, out);
      assert.match(out, /total: \$0\.0100\s+\(1 calls\)/, out);
      assert.ok(!out.includes('priced failed birth'), `b's live birth must not read as a's failed birth: ${out}`);
      assert.ok(!out.includes('root-level failed birth'), `scoped cost must not surface the root-level bucket: ${out}`);
      assert.ok(!out.includes('b'), `sibling b must not appear at all under scoped cost a: ${out}`);
    } finally {
      sb.cleanup();
    }
  });

  it('cost <nonexistent-address> is unaffected by the global liveAddresses change: same "unknown subcommand" refusal as before', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      // agent-tree.js's own dispatch (not cmdCost) refuses a token that is
      // neither a known subcommand nor a live address before cmdCost ever runs.
      const r = runEngine(sb.dir, ['cost', 'nonexistent']);
      assert.equal(r.status, 1);
      assert.match(plain(r.stderr), /Unknown subcommand "nonexistent" for "cost"/);
      assert.match(plain(r.stderr), /Allowed: cost, cost unresolved, cost acknowledge/);
    } finally {
      sb.cleanup();
    }
  });
});

describe('agent-tree runtime: budget reservations', () => {
  const readJournal = (sb) =>
    readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));

  it('parallel sends over the cap: exactly one admitted, refusal is headroom not taint', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // Setup runs with budget OFF (null default); every setup call still writes a
      // journal intent+settlement (trusted, $0.01 each) — counts below include them.
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's1']).status, 0);
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's2']).status, 0);
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.045']).status, 0);

      // Spent $0.03; estimate = max(floor 0.01, highest settled in scope) = $0.01.
      // Admission math: A admits (0.03 + 0.01 = 0.04 <= 0.045). B refuses whether it
      // sees A PENDING (0.03 + A's live est 0.01 + own 0.01 = 0.05 > 0.045) or already
      // settled (0.04 + 0.01 = 0.05 > 0.045). Deterministic either way; admitting both
      // would total $0.05 > cap. Distinct sessions => no conversation-lock interplay.
      const p1 = runEngineAsync(sb.dir, ['send', 'a', '--session', 's1'], { stdin: 'SLOWCALL:1500 one' });
      tracker.track(p1.child);
      const p2 = runEngineAsync(sb.dir, ['send', 'a', '--session', 's2'], { stdin: 'SLOWCALL:1500 two' });
      tracker.track(p2.child);
      const [r1, r2] = await Promise.all([p1.done, p2.done]);

      const outcomes = [r1, r2].sort((x, y) => x.status - y.status);
      assert.equal(outcomes[0].status, 0, plain(outcomes[0].stderr));
      assert.equal(outcomes[1].status, 2, plain(outcomes[1].stderr));
      const err = plain(outcomes[1].stderr);
      assert.match(err, /exhausted/);
      assert.ok(!err.includes('no longer be trusted'), `refusal must be headroom, not taint: ${err}`);

      const records = readJournal(sb);
      const intents = records.filter((r) => r.ev === 'intent');
      const settles = records.filter((r) => r.ev === 'settle');
      // birth + s1-new + s2-new + the one admitted send; the refused call commits NO intent.
      assert.equal(intents.length, 4, `intents: ${JSON.stringify(intents.map((i) => i.call))}`);
      assert.equal(settles.length, 4, `settles: ${JSON.stringify(settles)}`);
      const trustedOk = settles.filter((s) => s.outcome === 'ok' && !s.unknown);
      assert.equal(trustedOk.length, 4, `all settlements must be trusted-ok: ${JSON.stringify(settles)}`);
      const total = trustedOk.reduce((s, r) => s + r.cost, 0);
      assert.ok(total <= 0.045, `settled total ${total} exceeds cap 0.045 (expected 0.04)`);
    } finally {
      await tracker.cleanup();
      sb.cleanup();
    }
  });

  it('legitimate parallel sends within the cap are all admitted (pending siblings are not taints)', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // Setup with budget OFF; setup calls still journal intent+settlement ($0.01 each).
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's1']).status, 0);
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's2']).status, 0);
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's3']).status, 0);
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);

      // Spent $0.04; generous cap 1. Distinct sessions avoid the per-session lock.
      // Admissions pay ~0.7–0.9s per live-sibling liveness probe on Windows, worst
      // ~2.7s serialized. Journal admission/settlement now also does one extra
      // parseJournalLocked() re-read per settle under the journal mutex
      // (ensureJournalMigratedLocked, called from journalSettle since round 14)
      // — cheap in isolation, but three concurrent settles each add to the
      // mutex hold, and under full-suite CPU/IO contention the combined
      // serialization can approach a tight budget (observed once: a settle
      // missed the window and got routed to the settlement outbox instead of
      // landing in the main journal, which the assertions below did not
      // originally tolerate). 8000ms leaves comfortable headroom over the
      // worst observed ~2.7s+ of admission/settlement overhead.
      const runs = [1, 2, 3].map((n) => {
        const run = runEngineAsync(sb.dir, ['send', 'a', '--session', `s${n}`], { stdin: `SLOWCALL:8000 work ${n}` });
        tracker.track(run.child);
        return run;
      });
      const results = await Promise.all(runs.map((r) => r.done));
      for (const r of results) {
        assert.equal(r.status, 0, plain(r.stderr));
        assert.ok(!plain(r.stderr).includes('no longer be trusted'), plain(r.stderr));
      }

      // real overlap: parse start/end events into [start,end] intervals per call.
      // The stub appends to the log file from concurrent processes, so 'end' events
      // can arrive in batches: pair each 'end' with the matching open 'start' via
      // its (resume, preview) key instead of a single open slot.
      const openByKey = new Map();
      const intervals = [];
      for (const e of readStubCalls(sb.dir)) {
        const key = `${e.resume}|${e.preview}`;
        if (e.ev === 'start') {
          if (!openByKey.has(key)) openByKey.set(key, []);
          openByKey.get(key).push(Date.parse(e.t));
        } else if (e.ev === 'end' && (openByKey.get(key)?.length ?? 0) > 0) {
          intervals.push({ start: openByKey.get(key).shift(), end: Date.parse(e.t) });
        }
      }
      const overlap = intervals.some((a, i) =>
        intervals.some((b, j) => j > i && a.start < b.end && b.start < a.end));
      assert.ok(overlap, `expected overlapping call intervals, got: ${JSON.stringify(intervals)}`);

      // birth + 3 session-new + 3 admitted sends = 7 intents/settlements.
      const records = readJournal(sb);
      assert.equal(records.filter((r) => r.ev === 'intent').length, 7);
      const settles = records.filter((r) => r.ev === 'settle');
      assert.equal(settles.length, 7);
      const trustedOk = settles.filter((s) => s.outcome === 'ok' && !s.unknown);
      assert.equal(trustedOk.length, 7, `all settlements must be trusted-ok: ${JSON.stringify(settles)}`);
      const total = trustedOk.reduce((s, r) => s + r.cost, 0);
      assert.ok(Math.abs(total - 0.07) < 1e-9, `total cost ${total} != 0.07`);
    } finally {
      await tracker.cleanup();
      sb.cleanup();
    }
  });

  it('a real crash leaves an abandoned intent that taints the scope and blocks budgeted calls', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));

      // `session new` does NOT forward stdin to the backend — slow the call via
      // the stub's env knob instead, so the kill lands mid-backend-call.
      const slow = runEngineAsync(sb.dir, ['session', 'new', 'a', 'slow1'],
        { stdin: 'x', env: { AT_STUB_SLOW_MS: '30000' } });
      tracker.track(slow.child);
      // the FIRST 'start' is the birth's backend call — wait for the slow run's own
      await waitFor(() => startCalls(sb) === 2,
        { desc: 'slow session-new call to reach the backend', cap: 15000 });
      await stopChild(slow.child);
      const killed = await slow.done;
      assert.notEqual(killed.status, 0, 'killed run must not exit 0');
      await waitFor(() => probeChild(slow.child).lastProbe === 'ESRCH',
        { desc: 'killed engine process to be reaped' });

      // The killed run wrote its intent (reservation precedes the backend call)
      // but never settled it: owner dead => ABANDONED => taints scope 'a'.
      const after = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(after.status, 2, plain(after.stderr));
      assert.match(plain(after.stderr), /cap can no longer be trusted/);

      // birth + killed slow1 = 2 starts; the refused send must never reach the backend
      assert.equal(startCalls(sb), 2, `stub starts: ${JSON.stringify(readStubCalls(sb.dir))}`);
    } finally {
      await tracker.cleanup();
      sb.cleanup();
    }
  });

  it('enabling budget_usd mid-flight does not taint a healthy uncapped in-flight call (intents carry owner tokens)', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // Setup with budget OFF (null default).
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's1']).status, 0);
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's2']).status, 0);

      // Slow UNCAPPED send on s1 — its intent is written before the backend call.
      const slow = runEngineAsync(sb.dir, ['send', 'a', '--session', 's1'], { stdin: 'SLOWCALL:10000 slow one' });
      tracker.track(slow.child);
      // birth + s1-new + s2-new = 3 earlier backend calls; #4 is the slow send's own.
      await waitFor(() => startCalls(sb) === 4,
        { desc: 'slow uncapped send to reach the backend', cap: 30000 });

      // Turn the budget ON while the uncapped call is healthy and in flight.
      const cfg = runEngine(sb.dir, ['config', 'set', '--budget', '1']);
      assert.equal(cfg.status, 0, plain(cfg.stderr));

      // A capped sibling send to the UNRELATED session must be ADMITTED: the
      // in-flight intent carries a live owner token, so it is PENDING, not
      // ABANDONED, and taints nothing.
      const sib = runEngine(sb.dir, ['send', 'a', '--session', 's2'], { stdin: 'hi' });
      assert.equal(sib.status, 0, plain(sib.stderr));
      assert.ok(!plain(sib.stderr).includes('no longer be trusted'), plain(sib.stderr));

      const done = await slow.done;
      assert.equal(done.status, 0, plain(done.stderr));

      // Writer-side assertion: EVERY intent (including the uncapped slow send's)
      // carries a string owner token.
      for (const r of readJournal(sb)) {
        if (r.ev === 'intent') {
          assert.equal(typeof r.token, 'string', `intent missing owner token: ${JSON.stringify(r)}`);
        }
      }
    } finally {
      await tracker.cleanup();
      sb.cleanup();
    }
  });
});
