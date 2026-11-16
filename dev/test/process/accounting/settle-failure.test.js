// Runtime test for the journal-settle failure escalation: journalAppendLocked
// used to swallow ALL write failures silently, including SETTLEMENT appends —
// a lost settle leaves its intent permanently unpaired (unknown cost, the
// scope fail-closes forever) while the round-13 settlement outbox never fired,
// because recordPendingSettlement is driven by a THROWN exception and the
// append failure was caught and discarded before it could propagate as one.
//
// The fix: journalAppendLocked returns true/false (with a loud stderr
// warning), and journalSettle THROWS on false — routing the stranded
// settlement into the same outbox path a mutex timeout already takes.
//
// MECHANISM (portable, no timing): once the journal exists, chmod it 0o444.
// On Windows this sets the read-only attribute, so appendFileSync fails
// (EPERM) while readFileSync still succeeds — journalTailRepairLocked and
// parseJournalLocked keep working and the failure is isolated to the append.
// chmod 0o666 is ALWAYS restored in a finally BEFORE sb.cleanup() (rmSync can
// fail on read-only files on Windows).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine, runEngineAsync, readStubCalls } from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const journalPath = (sb) => join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
const outboxDir = (sb) => join(sb.agentsRoot, '_meta', 'pending-settlements');
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Same SLOWCALL+waitFor synchronization already established in
// agent-tree.runtime.cost.test.js — polls a condition instead of guessing a
// fixed delay.
async function waitFor(fn, { interval = 50, cap = 5000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await sleep(interval);
  }
}

function readJournal(sb) {
  return readFileSync(journalPath(sb), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

const outboxFiles = (sb) => {
  try { return readdirSync(outboxDir(sb)).filter((f) => f.endsWith('.json')); } catch { return []; }
};

describe('agent-tree runtime: a settlement whose journal write fails lands in the outbox and replays later', { timeout: 180000 }, () => {
  it('a settlement whose journal write fails now lands in the outbox and replays later', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // 'new a' (no budget set), then one send: the journal exists with a
      // marker, intents, and settles.
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      assert.equal(runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' }).status, 0);
      assert.ok(existsSync(journalPath(sb)), 'the journal must exist before the write-failure phase');
      let journal = readJournal(sb);
      assert.ok(journal.some((r) => r.ev === 'meta'), 'migration marker present');
      assert.ok(journal.some((r) => r.ev === 'intent'), 'intent present');
      assert.ok(journal.some((r) => r.ev === 'settle'), 'settle present');
      assert.equal(outboxFiles(sb).length, 0, 'outbox starts empty');

      // Round 15: journalIntent() is now fail-closed for uncapped calls too —
      // the intent must be durably written before the backend is ever invoked
      // (test/agent-tree.runtime.uncapped-intent-refusal.test.js covers that
      // refusal). Making the journal read-only BEFORE dispatch would now
      // refuse at the INTENT step instead of reaching this test's actual
      // target (a SETTLE append failing after the backend already answered).
      // To still exercise settle-only failure, keep the file writable through
      // intent — a SLOWCALL keeps the backend busy after intent has already
      // landed — and flip it read-only only once the stub has genuinely
      // started, mirroring the SLOWCALL+waitFor pattern already established
      // in agent-tree.runtime.cost.test.js.
      const before = startCalls(sb);
      const slow = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:1500 again' });
      tracker.track(slow.child);
      await waitFor(() => startCalls(sb) === before + 1,
        { desc: 'the slow call to actually start (intent already landed by then)' });
      chmodSync(journalPath(sb), 0o444);

      // The backend genuinely answered, so the call must still exit 0 — but
      // the settlement append fails, must WARN loudly, and must route the
      // stranded settlement into the outbox via the settle catch.
      const failed = await slow.done;
      assert.equal(failed.status, 0, 'a settlement RECORDING failure must never fail a call whose backend answered: ' + plain(failed.stderr));
      const err = plain(failed.stderr);
      assert.match(err, /JOURNAL SETTLEMENT DID NOT LAND/, err);
      assert.match(err, /cost-journal append failed/, err);
      const files = outboxFiles(sb);
      assert.equal(files.length, 1, `outbox must hold exactly one sidecar: ${JSON.stringify(files)}`);
      const sidecarPath = join(outboxDir(sb), files[0]);
      const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
      assert.equal(typeof sidecar.j, 'string');
      assert.equal(sidecar.scope.address, 'a');
      assert.equal(sidecar.outPresent, true);

      // Restore writability BEFORE further engine runs and cleanup.
      chmodSync(journalPath(sb), 0o666);

      // A later budgeted send replays the sidecar: the outbox drains and the
      // stranded settlement pairs with its intent in the journal.
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.10']).status, 0);
      const third = runEngine(sb.dir, ['send', 'a'], { stdin: 'third' });
      assert.equal(third.status, 0, plain(third.stderr));
      assert.equal(outboxFiles(sb).length, 0, 'the outbox must be drained after the replay');
      journal = readJournal(sb);
      const replayed = journal.find((r) => r.ev === 'settle' && r.j === sidecar.j);
      assert.ok(replayed, 'the stranded settlement must now be paired in the journal');
      assert.equal(replayed.address, 'a');
    } finally {
      try { if (existsSync(journalPath(sb))) chmodSync(journalPath(sb), 0o666); } catch {}
      await tracker.cleanup();
      sb.cleanup();
    }
  });
});
