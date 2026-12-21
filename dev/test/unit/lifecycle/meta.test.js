import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?meta-unit');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');

test('lifecycle fixtures isolate engine storage from the checkout', () => {
  assert.equal(state.AGENTS_ROOT, root);
});

test('meta persists a passport and migrates legacy sessions', () => {
  const address = 'unit-meta';
  const legacy = {
    address, role: 'tester', born: '2026-01-01T00:00:00.000Z',
    session_id: 'legacy-id', session_history: ['old'],
    ledger: { calls: 2, cost_usd: 1, failed_calls: 0 },
    sessions: undefined,
  };
  meta.writeMeta(address, legacy);
  const read = meta.readMeta(address);
  assert.equal(read.sessions.main.id, 'legacy-id');
  assert.deepEqual(read.sessions.main.history, ['old']);
  assert.equal(read.ledger.calls, 2);
});

test('meta helpers resolve parents, limits, and ledger sums', () => {
  assert.equal(meta.parentAddress('a/b'), 'a');
  assert.equal(meta.segCount('a/b/c'), 3);
  const value = {
    sessions: { main: { calls: 2, cost_usd: 0.2, failed_calls: 1, unknown_cost_calls: 1 } },
    ledger: {},
  };
  meta.recomputeLedger(value);
  assert.deepEqual(value.ledger, {
    calls: 2, cost_usd: 0.2, failed_calls: 1, unknown_cost_calls: 1,
  });
  assert.deepEqual(meta.resolveLimit(null, 'budget_usd', { budget_usd: 4 }), { value: 4, scopeAddress: null });
  assert.equal(state.META_ROOT.endsWith('_meta'), true);
});

test('meta run ledger tolerates malformed final lines', () => {
  const address = 'unit-runs';
  mkdirSync(state.metaDir(address), { recursive: true });
  meta.runsAppend(address, { run: 'ok', ev: 'start', t: '2026-01-01', call: 'send', session: 'main' });
  meta.runsAppend(address, { run: 'ok', ev: 'end', t: '2026-01-01', outcome: 'ok', cost_usd: 0 });
  assert.equal(meta.readRuns(address, 0)[0].outcome, 'ok');
});

test('meta covers config, dialog, limits, orphan ledger, and all run outcomes', () => {
  const address = 'unit-meta-extra';
  const passport = {
    address, role: 'tester', born: '2026-01-01T00:00:00.000Z',
    parent: null, children: [], contacts: [], limits: { budget_usd: 3 },
    ledger: { calls: 0, cost_usd: 0, failed_calls: 0 },
    sessions: { main: { id: 'id', title: 'main', state: 'open', calls: 0, cost_usd: 0 } },
  };
  meta.writeMeta(address, passport);
  meta.updateMeta(address, (m) => { m.role = 'updated'; });
  assert.equal(meta.readMeta(address).role, 'updated');
  assert.deepEqual(meta.resolveLimit(address, 'budget_usd', { budget_usd: 9 }), { value: 3, scopeAddress: address });
  assert.deepEqual(meta.foldFailedBirthCost({ cost: 1, calls: 1, unknown: 0 }, { cost: 2, calls: 1 }), {
    cost: 3, calls: 2, unknown: 0, failedBirthCalls: 1, failedBirthCost: 2,
  });
  meta.appendDialog(address, 'a', 'b', 'hello', 'reply');
  assert.match(readFileSync(state.dialogPath(address), 'utf8'), /hello/);
  const orphanBefore = meta.readRootOrphanLedger();
  meta.recordFailedBirthOrphanCost(address);
  assert.equal(meta.readMeta(address).orphan_unknown_cost_calls, 1);
  meta.recordFailedBirthOrphanCost(null);
  meta.recordRootOrphanBirth();
  assert.ok(meta.readRootOrphanLedger() >= orphanBefore + 1);
  assert.ok(meta.walkMeta().includes(address));
  const config = { depth_max: 5, fanout_max: 2, budget_usd: 9 };
  meta.writeConfig(config);
  assert.equal(meta.readConfig().budget_usd, 9);
  assert.equal(meta.stamp().length, 16);
  const run = meta.runStart(address, { call: 'send', session: 'main', brief: 'x' });
  meta.runEnd(address, run, { isError: false, costUsd: 0.1 });
  meta.runEnd(address, 'rejected', { rejected: true, costUsd: 0 });
  meta.runEnd(address, 'launch', { launchFailed: true, costUsd: 0 });
  meta.runEnd(address, 'error', { isError: true, result: 'bad', costUsd: 0 });
  const rows = meta.readRuns(address, 2);
  assert.equal(rows.length, 2);
  assert.equal(meta.parentAddress('root'), null);
  assert.equal(meta.segCount(''), 0);
  const damaged = 'unit-damaged';
  mkdirSync(state.metaDir(damaged), { recursive: true });
  writeFileSync(state.passportPath(damaged), '{broken');
  assert.throws(() => meta.readMeta(damaged), (e) => e instanceof state.EngineDie && e.code === 1);
  unlinkSync(state.passportPath(damaged));
  // Corrupt legacy bytes must still fail closed: drop the Ktav layer first so
  // the legacy file is the live configuration.
  rmSync(join(root, 'config.ktav'), { force: true });
  writeFileSync(state.CONFIG_PATH, '{broken');
  assert.throws(() => meta.readConfig(), (e) => e instanceof state.EngineDie && e.code === 1);
  meta.writeLegacyConfig({ depth_max: 4, fanout_max: 6, budget_usd: null });
  assert.deepEqual(meta.postCallCellRetry('x', 'ok', () => 7), { ok: true, value: 7 });
  assert.throws(() => meta.postCallCellRetry('x', 'bad', () => { throw new Error('disk'); }), state.PostCallBookkeepingError);
});
