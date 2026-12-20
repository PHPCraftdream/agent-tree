// Round-15 display fixes, CLI level (real engine + stub backend):
// P1 — the three cost DISPLAY paths (`cost`, `tree`, `send`'s footer) derive
//      their per-node figures from the cost journal, so a `cost acknowledge`
//      is visible the moment it lands instead of contradicting budget
//      admission (which always read the journal).
// P3 — `cost unresolved` carries session/t/outcome so an operator can
//      correlate against runs.jsonl/dialog.md before choosing --cost N vs
//      --unknown-accepted.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const journalPath = (sb) => join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');

function readJournalRecords(sb) {
  return readFileSync(journalPath(sb), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function findUnknownSettleId(sb) {
  const rec = readJournalRecords(sb).find((e) => e.ev === 'settle' && e.unknown === true);
  assert.ok(rec, 'expected an unknown-cost settle record in the journal');
  return rec.j;
}

describe('cost display derives from the journal (round 15)', { timeout: 900000 }, () => {
  test('--cost N acknowledge is visible in cost, tree, and the send footer', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const failed = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi', env: { AT_STUB_FAIL: '1' } });
      assert.notEqual(failed.status, 0, 'forced stub failure expected to exit nonzero');

      // Pre-acknowledge: birth $0.01 known + the failed send unreported.
      // calls = 2: the journal counts the settled error turn as a call.
      const before = plain(runEngine(sb.dir, ['cost', 'a']).stdout);
      assert.match(before, /a\s+\$0\.0100\s+\(\+1 unreported\)\s+\(2 calls\)/);

      const id = findUnknownSettleId(sb);
      const ack = runEngine(sb.dir, ['cost', 'acknowledge', id, '--cost', '0.02']);
      assert.equal(ack.status, 0, plain(ack.stderr));

      const costOut = plain(runEngine(sb.dir, ['cost', 'a']).stdout);
      assert.match(costOut, /a\s+\$0\.0300\s+\(2 calls\)/, 'corrected total expected: ' + costOut);
      assert.ok(!costOut.includes('unreported'), 'unreported warning must be gone: ' + costOut);
      assert.match(costOut, /total: \$0\.0300  \(2 calls\)/);

      const treeOut = plain(runEngine(sb.dir, ['tree', 'a']).stdout);
      assert.match(treeOut, /a\s+\[live, \$0\.0300, 2 calls\]/, 'tree must show corrected figures: ' + treeOut);
      assert.ok(!treeOut.includes('+?'), '+? flag must be gone: ' + treeOut);

      const sent = runEngine(sb.dir, ['send', 'a'], { stdin: 'hello again' });
      assert.equal(sent.status, 0, plain(sent.stderr));
      const footer = plain(sent.stderr);
      // 0.01 birth + 0.02 acknowledged + 0.01 this send. The passport mirror
      // would print $0.0200 here (it never learned the acknowledgement).
      assert.match(footer, /total for this node: \$0\.0400/, 'footer must show the journal total: ' + footer);
      assert.ok(!footer.includes('$0.0200'), 'passport-mirror total must not leak: ' + footer);
      assert.ok(!footer.includes('did not report a cost'), 'unreported warning must be gone from the footer: ' + footer);
    } finally {
      sb.cleanup();
    }
  });

  test('--unknown-accepted clears the warning without changing the displayed cost', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const failed = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi', env: { AT_STUB_FAIL: '1' } });
      assert.notEqual(failed.status, 0);

      const id = findUnknownSettleId(sb);
      const ack = runEngine(sb.dir, ['cost', 'acknowledge', id, '--unknown-accepted']);
      assert.equal(ack.status, 0, plain(ack.stderr));

      const costOut = plain(runEngine(sb.dir, ['cost', 'a']).stdout);
      // Cost unaffected by the acknowledgement itself; only the warning goes.
      assert.match(costOut, /a\s+\$0\.0100\s+\(2 calls\)/, 'cost must be unchanged: ' + costOut);
      assert.ok(!costOut.includes('unreported'), 'unreported warning must be gone: ' + costOut);

      const treeOut = plain(runEngine(sb.dir, ['tree', 'a']).stdout);
      assert.match(treeOut, /a\s+\[live, \$0\.0100, 2 calls\]/, 'tree must agree: ' + treeOut);
      assert.ok(!treeOut.includes('+?'), '+? flag must be gone: ' + treeOut);
    } finally {
      sb.cleanup();
    }
  });

  test('cost unresolved exposes session, t, outcome (both table and --json)', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const failed = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi', env: { AT_STUB_FAIL: '1' } });
      assert.notEqual(failed.status, 0);

      const json = runEngine(sb.dir, ['cost', 'unresolved', '--json']);
      assert.equal(json.status, 0, plain(json.stderr));
      const rows = JSON.parse(json.stdout).entries;
      assert.equal(rows.length, 1);
      // Existing fields stay (additive change only):
      assert.equal(rows[0].unknown, true);
      assert.equal(rows[0].address, 'a');
      assert.equal(rows[0].settled, true);
      assert.equal(rows[0].ack, null);
      assert.ok(typeof rows[0].est === 'number' && rows[0].est > 0);
      // New correlation fields:
      assert.equal(rows[0].session, 'main');
      assert.ok(!Number.isNaN(Date.parse(rows[0].t)), 't must be an ISO timestamp: ' + rows[0].t);
      assert.equal(rows[0].outcome, 'error');

      const table = plain(runEngine(sb.dir, ['cost', 'unresolved']).stdout);
      assert.match(table, /^id\s+address\s+parent\s+call\s+count\s+est\s+session\s+t\s+outcome$/m,
        'new columns must be APPENDED in this order: ' + table);
      assert.ok(table.includes(rows[0].t), 'table t must match the json t: ' + table);
      assert.ok(table.includes('main'), 'table must carry the session column values: ' + table);
      assert.ok(table.includes('error'), 'table must carry the outcome values: ' + table);
    } finally {
      sb.cleanup();
    }
  });
});
