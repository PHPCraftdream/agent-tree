import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  runEngineAsync,
  readStubCalls,
  statusPassport,
} from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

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

describe('agent-tree runtime: cost journal corruption is fail-closed', () => {
  const readJournal = (sb) =>
    readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));

  it('an emptied (0-byte) cost journal is never-migrated again: legacy history re-imports and the already-tripped cap stays tripped', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      // $0.01 spent; a $0.015 cap fits NO further $0.01 call.
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.015']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      assert.ok(existsSync(journalPath), 'cost journal missing after birth');
      // Zero the file WITHOUT deleting it — the old check treated mere file
      // existence as "migration done", forgetting the $0.01 already spent.
      writeFileSync(journalPath, '');

      const send = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send.status, 2, `send must be refused against restored history: got status ${send.status}, stdout: ${plain(send.stdout)}`);
      const err = plain(send.stderr);
      assert.match(err, /exhausted/); // budget math over the RESTORED $0.01
      assert.ok(!err.includes('corrupted'), `an empty file is not corruption: ${err}`);

      // Writer-side proof of re-migration: marker record first, then the
      // import of the legacy ledger that still holds the $0.01.
      const records = readJournal(sb);
      assert.equal(records[0].ev, 'meta', `first record must be the migration marker: ${JSON.stringify(records[0])}`);
      assert.equal(records[0].j, '__migration__');
      const imported = records.filter((r) => r.ev === 'settle' && r.migrated === true);
      assert.equal(imported.length, 1, `expected the legacy ledger re-imported exactly once: ${JSON.stringify(records)}`);
      assert.equal(imported[0].cost, 0.01);

      assert.equal(startCalls(sb), 1, 'the refused send must never reach the backend');
    } finally {
      sb.cleanup();
    }
  });

  it('a torn FINAL line (hard kill mid-append) stays tolerated — no spurious refusal', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      // Exactly what a hard kill mid-append leaves behind: a partial JSON
      // line with no trailing newline at the END of the file.
      appendFileSync(journalPath, '{"j":"torn-by-kill","ev":"set');

      const send = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send.status, 0, `tolerated torn final line must not refuse: ${plain(send.stdout)}${plain(send.stderr)}`);
      assert.ok(!plain(send.stderr).includes('corrupted'), plain(send.stderr));
    } finally {
      sb.cleanup();
    }
  });

  it('a malformed MID-file line in a migrated journal refuses budgeted calls with a clear diagnostic', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      const lines = readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.trim() !== '');
      assert.ok(lines.length >= 3, `expected marker + intent + settle, got: ${JSON.stringify(lines)}`);
      assert.equal(JSON.parse(lines[0]).ev, 'meta', 'first record must be the migration marker');
      // Corrupt a MIDDLE line, keeping the marker AND the last record valid —
      // so this is not a torn final line, it is corruption of live money data.
      lines[1] = '{"j":"corrupted-by-disk","ev":"settl';
      writeFileSync(journalPath, lines.join('\n') + '\n');

      const send = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send.status, 2, `budgeted send must refuse on corruption: got status ${send.status}, stdout: ${plain(send.stdout)}`);
      const err = plain(send.stderr);
      assert.match(err, /corrupted/);
      assert.match(err, /cost-journal\.jsonl/);
      assert.match(err, /line 2/);
      assert.equal(startCalls(sb), 1, 'the refused send must never reach the backend');

      // Display may stay usable but must surface the corruption loudly.
      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stderr));
      assert.match(plain(cost.stderr), /WARNING/);
      assert.match(plain(cost.stderr), /corrupted/);
    } finally {
      sb.cleanup();
    }
  });
});

describe('agent-tree runtime: torn-tail append normalization', () => {
  const readJournal = (sb) =>
    readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));

  // Writer-side structural check: every non-blank line must be a valid record.
  function assertAllLinesValid(sb, msg) {
    const raw = readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8');
    assert.ok(!raw.includes('torn-by-kill'), `torn garbage must not survive anywhere in the journal: ${msg}`);
    const lines = raw.split('\n').filter((l) => l.trim() !== '');
    for (const line of lines) {
      const r = JSON.parse(line);
      assert.equal(typeof r.j, 'string', `invalid line in journal (${msg}): ${line}`);
      assert.ok(['intent', 'settle', 'meta'].includes(r.ev), `invalid line in journal (${msg}): ${line}`);
    }
    return lines.length;
  }

  it('a torn tail is truncated before the next append: two consecutive sends both succeed and every line stays readable', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      appendFileSync(journalPath, '{"j":"torn-by-kill","ev":"set');

      const send1 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send1.status, 0, `send #1 must succeed over a torn tail: ${plain(send1.stdout)}${plain(send1.stderr)}`);
      assert.ok(!plain(send1.stderr).includes('corrupted'), plain(send1.stderr));
      assertAllLinesValid(sb, 'after send #1');

      // THE discriminator: before the fix, send #1's record fuses onto the torn
      // garbage; once send #2's records land after the fused line, it is
      // mid-file corruption and send #2 exits 2 with a corruption refusal.
      const send2 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send2.status, 0, `send #2 must succeed (torn tail must be normalized, not fused): ${plain(send2.stdout)}${plain(send2.stderr)}`);
      assert.ok(!plain(send2.stderr).includes('corrupted'), plain(send2.stderr));

      assertAllLinesValid(sb, 'after send #2');
      const records = readJournal(sb);
      const intents = records.filter((r) => r.ev === 'intent');
      for (const i of intents) {
        assert.ok(records.some((r) => r.ev === 'settle' && r.j === i.j), `unpaired intent: ${i.j}`);
      }
    } finally {
      sb.cleanup();
    }
  });

  it('an intent appended after a torn tail stays visible as a live reservation to a concurrent budgeted admission', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // Setup with budget OFF: 3 stub calls at $0.01 each = $0.03 spent.
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's1']).status, 0);
      assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 's2']).status, 0);
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.045']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      appendFileSync(journalPath, '{"j":"torn-by-kill","ev":"set');

      // Slow send on s1: reaching the backend proves its intent is committed.
      const slow = runEngineAsync(sb.dir, ['send', 'a', '--session', 's1'], { stdin: 'SLOWCALL:8000 slow one' });
      tracker.track(slow.child);
      await waitFor(() => startCalls(sb) === 4,
        { desc: 'send #1 intent committed (its backend call started)', cap: 20000 });

      // While #1 is in flight: $0.03 spent + $0.01 live sibling est + $0.01 own
      // est = $0.05 > $0.045 — headroom refusal, not taint. Before the fix the
      // fused intent is unreadable, so #2 is wrongly admitted.
      const sib = runEngine(sb.dir, ['send', 'a', '--session', 's2'], { stdin: 'hi' });
      assert.equal(sib.status, 2, `send #2 must be refused (live reservation must be visible): ${plain(sib.stdout)}${plain(sib.stderr)}`);
      const err = plain(sib.stderr);
      assert.match(err, /exhausted/);
      assert.ok(!err.includes('no longer be trusted'), `refusal must be headroom, not taint: ${err}`);

      const done = await slow.done;
      assert.equal(done.status, 0, plain(done.stderr));

      const records = readJournal(sb);
      const intents = records.filter((r) => r.ev === 'intent');
      const settles = records.filter((r) => r.ev === 'settle');
      // birth + s1-new + s2-new + the in-flight send #1; refused send #2 commits NO intent.
      assert.equal(intents.length, 4, `intents: ${JSON.stringify(intents.map((i) => i.call))}`);
      assert.equal(settles.length, 4, `settles: ${JSON.stringify(settles)}`);
      const trustedOk = settles.filter((s) => s.outcome === 'ok' && !s.unknown);
      assert.equal(trustedOk.length, 4, `all settlements must be trusted-ok: ${JSON.stringify(settles)}`);
      const total = trustedOk.reduce((s, r) => s + r.cost, 0);
      assert.ok(total <= 0.045, `settled total ${total} exceeds cap 0.045`);
      assertAllLinesValid(sb, 'after async test');
    } finally {
      await tracker.cleanup();
      // On Windows an async run's child can hold a handle for a beat after
      // exit; a cleanup EPERM must not mask the real assertion failure.
      try {
        sb.cleanup();
      } catch (cleanupErr) {
        await sleep(1000);
        try { sb.cleanup(); } catch { /* report the primary failure instead */ }
      }
    }
  });
});

describe('agent-tree runtime: migration marker completes the import', () => {
  const readJournal = (sb) =>
    readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));

  it('a journal holding ONLY the legacy migration marker (crash before the import) is completed, not trusted: history re-imports once and the cap still trips', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));
      // $0.01 spent; a $0.015 cap fits NO further $0.01 call.
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.015']).status, 0);

      const journalPath = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      // Hand-construct the crash window: the marker WITHOUT its imports —
      // exactly what the pre-fix code strands when it dies between writing
      // the marker and running the legacy import.
      writeFileSync(journalPath, JSON.stringify({ j: '__migration__', ev: 'meta', t: new Date().toISOString(), version: 1 }) + '\n');

      const send = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send.status, 2, `send must be refused against restored history: got status ${send.status}, stdout: ${plain(send.stdout)}`);
      const err = plain(send.stderr);
      assert.match(err, /exhausted/);
      assert.ok(!err.includes('no longer be trusted'), `refusal must not be taint: ${err}`);
      assert.ok(!err.includes('corrupted'), `an incomplete import is not corruption: ${err}`);

      // Marker still first; exactly ONE migrated import record re-imported.
      const records = readJournal(sb);
      assert.equal(records[0].ev, 'meta', `first record must be the migration marker: ${JSON.stringify(records[0])}`);
      assert.equal(records[0].j, '__migration__');
      const imported = records.filter((r) => r.ev === 'settle' && r.migrated === true);
      assert.equal(imported.length, 1, `expected the legacy ledger imported exactly once: ${JSON.stringify(records)}`);
      assert.equal(imported[0].cost, 0.01);
      assert.equal(imported[0].address, 'a');

      // The refused call left the legacy mirror untouched.
      assert.equal(statusPassport(sb.dir, 'a').ledger.cost_usd, 0.01);

      // Keyed idempotence: a retry must not double-count the import.
      const send2 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(send2.status, 2, `retry must still be refused: got status ${send2.status}, stdout: ${plain(send2.stdout)}`);
      assert.match(plain(send2.stderr), /exhausted/);
      const records2 = readJournal(sb);
      assert.equal(records2.filter((r) => r.ev === 'settle' && r.migrated === true).length, 1,
        `import must not double-count on retry: ${JSON.stringify(records2)}`);

      // Only the birth ever reached the backend; both refused sends never ran.
      assert.equal(startCalls(sb), 1, `stub starts: ${JSON.stringify(readStubCalls(sb.dir))}`);
    } finally {
      sb.cleanup();
    }
  });

  it('a fresh journal publishes a self-certifying marker (imports: 0) with nothing to import', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));

      const records = readJournal(sb);
      const marker = records[0];
      assert.equal(marker.ev, 'meta', `first record must be the migration marker: ${JSON.stringify(marker)}`);
      assert.equal(marker.j, '__migration__');
      assert.equal(typeof marker.imports, 'number', `marker must carry a numeric imports count: ${JSON.stringify(marker)}`);
      assert.equal(marker.imports, 0, `at birth the legacy mirrors were empty, so imports must be 0: ${JSON.stringify(marker)}`);
      assert.ok(!records.some((r) => r.migrated === true),
        `no record may be a migration import: the birth's own spend lands as normal records: ${JSON.stringify(records)}`);

      for (const r of records) {
        assert.equal(typeof r.j, 'string', `invalid record: ${JSON.stringify(r)}`);
        assert.ok(['intent', 'settle', 'meta'].includes(r.ev), `invalid record: ${JSON.stringify(r)}`);
      }
    } finally {
      sb.cleanup();
    }
  });
});
