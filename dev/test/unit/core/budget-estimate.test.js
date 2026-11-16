import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetCallEstimateUsd } from '../../../../skills/agent-new/assets/lib/coordination/journal/budget.js';

const settled = (cost, extra = {}) => ({ address: 'a', call: 'send', settled: true, unknown: false, cost, ...extra });

test('the next-call estimate skips entries whose cost the operator only accepted as unknown', () => {
  // `cost acknowledge --unknown-accepted` clears `unknown` but keeps the true
  // cost unknown; its 0 must not drag the average of real calls down.
  const entries = [settled(2), settled(0, { ack: 'accepted' })];
  assert.equal(budgetCallEstimateUsd('a', entries), 2);
});

test('an operator-supplied cost override still counts toward the estimate', () => {
  const entries = [settled(2), settled(4, { ack: 'cost' })];
  assert.equal(budgetCallEstimateUsd('a', entries), 3);
});
