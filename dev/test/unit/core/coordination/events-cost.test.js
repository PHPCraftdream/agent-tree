import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Isolated regressions for the #41 review fix on `run_ended`: the event's
// `cost_usd` is present ONLY when the cost was actually KNOWN. The old
// `(out && out.costUsd) || 0` mapping recorded 0 for an unknown cost —
// unknown must be omitted; a truly known zero stays a zero; known positive
// values stay themselves. Pure mapping checks (the helper is exported from
// the run bookkeeping module for exactly this); the end-to-end append path is
// covered by dev/test/e2e/cli-v2/events-contract.test.js. NOT RUN (user
// forbids local execution this round).
const root = mkdtempSync(join(tmpdir(), 'agent-tree-events-cost-'));
process.argv = ['node', 'events-cost', '--agents-root', root];
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta/impl.js');
const { knownRunCostUsd } = meta;

test.after(() => rmSync(root, { recursive: true, force: true }));

test('an unknown cost is omitted, never mapped to 0', () => {
  assert.equal(knownRunCostUsd({ costAvailable: false, costUsd: 0 }), undefined, 'costAvailable:false is UNKNOWN, not 0');
  assert.equal(knownRunCostUsd({ costAvailable: false, costUsd: 0.5 }), undefined, 'a stale figure behind costAvailable:false is not reported');
  assert.equal(knownRunCostUsd({ costAvailable: true }), undefined, 'costUsd absent is unknown even when availability is declared');
  assert.equal(knownRunCostUsd({}), undefined, 'no cost evidence at all is unknown');
  assert.equal(knownRunCostUsd(null), undefined, 'a missing outcome object is unknown');
  assert.equal(knownRunCostUsd(undefined), undefined, 'a missing outcome object is unknown');
});

test('a truly known zero and known positive values are preserved', () => {
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: 0 }), 0, 'a known zero must survive');
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: 0.25 }), 0.25, 'a known positive must survive');
  // A numeric costUsd without an explicit availability flag is known by
  // contract (the backend contract treats a present finite costUsd as priced
  // unless costAvailable:false overrides it).
  assert.equal(knownRunCostUsd({ costUsd: 0 }), 0);
  assert.equal(knownRunCostUsd({ costUsd: 1.5 }), 1.5);
});

test('invalid cost shapes are never reported as a number', () => {
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: -1 }), undefined, 'negative cost is invalid, not a value');
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: Number.NaN }), undefined);
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: Number.POSITIVE_INFINITY }), undefined);
  assert.equal(knownRunCostUsd({ costAvailable: true, costUsd: '0.25' }), undefined, 'a string is not a price');
});

test('the run_ended event payload omits cost_usd for an unknown cost', () => {
  // The mapping the capture site applies: undefined never becomes a field —
  // and the journal validator would drop a null/undefined field anyway, so
  // the omission is structural, not incidental.
  const fields = { agent: 'root', run: '1-2', outcome: 'ok', cost_usd: knownRunCostUsd({ costAvailable: false, costUsd: 0 }) };
  assert.ok(!('cost_usd' in fields) || fields.cost_usd === undefined, 'unknown cost leaked into the payload');
  const known = { agent: 'root', run: '1-2', outcome: 'ok', cost_usd: knownRunCostUsd({ costAvailable: true, costUsd: 0 }) };
  assert.equal(known.cost_usd, 0, 'a known zero must reach the payload');
});
