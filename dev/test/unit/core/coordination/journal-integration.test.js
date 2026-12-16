import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-journal-'));
process.env.AT_MUTEX_WAIT_MS = '5';
process.argv = ['node', 'journal', 'status', '--agents-root', root];
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const journal = await import('../../../../../skills/agent-new/assets/lib/coordination/journal.js');

test.after(() => rmSync(root, { recursive: true, force: true }));
const scope = { call: 'send', address: 'a', session: 'main', parent: null };

test('journal migration, append, intents, settlements, and scoped readers agree', () => {
  assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), true);
  const first = journal.journalIntent(scope);
  assert.match(first, /^\d+-\d+$/);
  journal.journalSettle(first, scope, 'ok', 0.25, false);
  const second = journal.journalIntent({ ...scope, address: 'a/child', call: 'birth' });
  journal.journalSettleFromOut(second, { isError: true, result: 'priced', costUsd: 0.5, costAvailable: true }, { ...scope, address: 'a/child', call: 'birth' });
  const entries = journal.journalEntries();
  assert.equal(journal.subtreeCost('a', entries), 0.75);
  assert.equal(journal.subtreeHasUnknownCost('a', entries), false);
  assert.equal(journal.nodeLedgerFromJournal('a', entries).calls, 1);
  assert.deepEqual(journal.failedBirthKnownCost('a', entries, new Set()), { cost: 0, calls: 0 });
  assert.equal(journal.journalPath(), join(root, '_meta', 'cost-journal.jsonl'));
});

test('settlement classification handles rejected, launch failure, unknown, and malformed calls', () => {
  const base = { call: 'send', address: 'b', session: 'main', parent: null };
  const rejected = journal.journalIntent(base);
  journal.journalSettleFromOut(rejected, undefined, base);
  const launched = journal.journalIntent(base);
  journal.journalSettleFromOut(launched, { isError: true, launchFailed: true, result: 'launch' }, base);
  const unknown = journal.journalIntent(base);
  journal.journalSettleFromOut(unknown, { isError: true, result: 'no price' }, base);
  const malformed = journal.journalIntent(base);
  state.setBackendMalformed({ bad: true });
  journal.journalSettleFromOut(malformed, undefined, base);
  state.clearBackendMalformed();
  const all = journal.journalEntries().filter((e) => e.address === 'b');
  assert.equal(all.filter((e) => e.unknown).length, 2);
  assert.equal(all.filter((e) => e.cost === 0 && e.settled).length, 4);
  const old = { ...journal.readersDeps };
  journal.readersDeps.withJournalMutex = (fn) => fn();
  journal.readersDeps.ensureJournalMigratedLocked = () => false;
  assert.throws(() => journal.journalIntent({ ...base, address: 'intent-fail' }), (e) => e.code === 2 && /durable intent/.test(e.message));
  journal.readersDeps.ensureJournalMigratedLocked = () => true;
  journal.readersDeps.journalAppendLocked = () => false;
  assert.throws(() => journal.journalIntent({ ...base, address: 'intent-fail' }), (e) => e.code === 2 && /intent/.test(e.message));
  Object.assign(journal.readersDeps, old);
});

test('outbox records, replays, and removes stranded settlements', () => {
  const id = 'stranded-id';
  const out = { isError: false, result: 'ok', sessionId: 'remote', costUsd: 0.1 };
  assert.equal(journal.recordPendingSettlement(id, out, { call: 'send', address: 'outbox', session: 'main', parent: null }), true);
  assert.equal(existsSync(journal.pendingSettlementPath(id)), true);
  assert.equal(journal.replayPendingSettlements(), true);
  assert.equal(existsSync(journal.pendingSettlementPath(id)), false);
  assert.equal(journal.outboxReplayFailed, false);
  assert.equal(journal.pendingSettlementPath('unsafe/id').endsWith('unsafe_id.json'), true);
});

test('outbox failure is fail-closed and already-settled records are idempotent', () => {
  const id = 'failed-replay';
  journal.recordPendingSettlement(id, { isError: false, result: 'ok', sessionId: 's', costUsd: 0.1 }, { call: 'send', address: 'retry', session: 'main', parent: null });
  const old = { ...journal.outboxDeps };
  journal.outboxDeps.withJournalMutex = (fn) => fn();
  journal.outboxDeps.readCostJournalLocked = () => [];
  journal.outboxDeps.journalSettleFromOut = () => { throw new Error('disk unavailable'); };
  try {
    assert.equal(journal.replayPendingSettlements(), false);
    assert.equal(journal.outboxReplayFailed, true);
  } finally {
    Object.assign(journal.outboxDeps, old);
  }
  assert.throws(() => journal.reserveBudget({ call: 'send', address: 'retry', session: 'main', parent: null }, {
    scopeAddress: 'retry', budget: 1, scopeLabel: 'retry', limitHint: 'retry',
  }), (e) => e.code === 2 && /stranded settlement/.test(e.message));
  journal.replayPendingSettlements();
  assert.equal(existsSync(journal.pendingSettlementPath(id)), false);
  const oldWriter = journal.outboxDeps.writeJsonAtomic;
  journal.outboxDeps.writeJsonAtomic = () => { throw new Error('outbox read only'); };
  try { assert.equal(journal.recordPendingSettlement('write-fail', {}, { call: 'send', address: 'x' }), false); }
  finally { journal.outboxDeps.writeJsonAtomic = oldWriter; }
  const timeoutId = 'timeout-replay';
  journal.recordPendingSettlement(timeoutId, { isError: false, result: 'ok', sessionId: 's' }, { call: 'send', address: 'x' });
  const oldSettle = journal.outboxDeps.journalSettleFromOut;
  journal.outboxDeps.journalSettleFromOut = () => { throw new state.MutexTimeoutError('test'); };
  try { assert.equal(journal.replayPendingSettlements(), false); }
  finally { journal.outboxDeps.journalSettleFromOut = oldSettle; }
  rmSync(journal.pendingSettlementPath(timeoutId), { force: true });
  journal.replayPendingSettlements();
});

test('budget reservation uses trusted history and refuses an exhausted cap', () => {
  const id = journal.reserveBudget({ call: 'send', address: 'budget', session: 'main', parent: null }, {
    scopeAddress: 'budget', budget: 1, scopeLabel: 'budget', limitHint: 'budget',
  });
  assert.match(id, /^\d+-\d+$/);
  journal.journalSettle(id, { call: 'send', address: 'budget', session: 'main', parent: null }, 'ok', 0.5, false);
  assert.throws(() => journal.reserveBudget({ call: 'send', address: 'budget', session: 'main', parent: null }, {
    scopeAddress: 'budget', budget: 0.5, scopeLabel: 'budget', limitHint: 'budget', suffix: ' retry',
  }), (e) => e.code === 2 && /exhausted/.test(e.message));
  assert.match(journal.budgetGuard('budget', 0.5, 0.5), /\$0\.5000/);
});

test('budget gate fails closed when migration, trust, or reservation writing fails', () => {
  const old = { ...journal.budgetDeps };
  journal.budgetDeps.withJournalMutex = (fn) => fn();
  try {
    journal.budgetDeps.ensureJournalMigratedLocked = () => false;
    assert.throws(() => journal.reserveBudget({ call: 'send', address: 'x' }, {
      scopeAddress: 'x', budget: 1, scopeLabel: 'x', limitHint: 'x',
    }), (e) => e.code === 2 && /migration/.test(e.message));
    journal.budgetDeps.ensureJournalMigratedLocked = () => true;
    journal.budgetDeps.journalEntriesLocked = () => [{ unknown: true, address: 'x', call: 'send' }];
    assert.throws(() => journal.reserveBudget({ call: 'send', address: 'x' }, {
      scopeAddress: 'x', budget: 1, scopeLabel: 'x', limitHint: 'x',
    }), (e) => e.code === 2 && /no cost/.test(e.message));
    journal.budgetDeps.journalEntriesLocked = () => [];
    journal.budgetDeps.journalAppendLocked = () => false;
    assert.throws(() => journal.reserveBudget({ call: 'send', address: 'x' }, {
      scopeAddress: 'x', budget: 1, scopeLabel: 'x', limitHint: 'x',
    }), (e) => e.code === 2 && /reservation/.test(e.message));
  } finally {
    Object.assign(journal.budgetDeps, old);
  }
});

test('journal migration imports legacy ledgers and pending intents are classified', async () => {
  const path = journal.journalPath();
  const backup = readFileSync(path, 'utf8');
  const oldStorage = { ...journal.storageDeps };
  const passport = join(root, '_meta', 'legacy', 'passport.json');
  const rootLedger = join(root, '_meta', 'root_orphan_ledger.json');
  mkdirSync(join(root, '_meta', 'legacy'), { recursive: true });
  writeFileSync(rootLedger, JSON.stringify({ orphan_unknown_cost_calls: 3 }));
  writeFileSync(passport, JSON.stringify({ parent: null, orphan_unknown_cost_calls: 2, ledger: { calls: 3, cost_usd: 1.2, unknown_cost_calls: 2, failed_calls: 1 } }));
  writeFileSync(path, '');
  try {
    journal.withJournalMutex(() => journal.ensureJournalMigratedLocked());
    const imported = journal.journalEntries().filter((e) => e.address === 'legacy');
    assert.equal(imported.some((e) => e.call === 'import' && e.cost === 1.2), true);
    assert.equal(imported.some((e) => e.call === 'unknown-import' && e.unknown), true);
    const migrated = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse).filter((row) => row.migrated === true);
    assert.ok(migrated.length > 1);
    writeFileSync(path, [
      JSON.stringify({ j: '__migration__', ev: 'meta', imports: migrated.length }),
      JSON.stringify(migrated[0]), '',
    ].join('\n'));
    assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), true);
    const repaired = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(repaired.filter((row) => row.j === migrated[0].j).length, 1);
    assert.equal(repaired.filter((row) => row.migrated === true).length, migrated.length);
    const oldId = 'old-intent';
    journal.withJournalMutex(() => journal.journalAppendLocked({ j: oldId, ev: 'intent', t: '2000-01-01', call: 'send', address: 'legacy', token: '999999-1' }));
    const ackId = 'ack-intent';
    journal.withJournalMutex(() => {
      journal.journalAppendLocked({ j: ackId, ev: 'intent', t: '2000-01-01', call: 'send', address: 'legacy', token: '999999-1' });
      journal.journalAppendLocked({ j: ackId, ev: 'settle-override', cost: 0.4 });
      journal.journalAppendLocked({ j: 'root-orphan', ev: 'intent', call: 'orphan-import', address: null, parent: null, count: 2 });
      journal.journalAppendLocked({ j: 'young-dead', ev: 'intent', t: new Date().toISOString(), call: 'send', address: 'legacy', token: '999999-1' });
    });
    const rows = journal.journalEntries();
    assert.equal(rows.find((e) => e.id === oldId).unknown, true);
    assert.equal(rows.find((e) => e.id === ackId).cost, 0.4);
    assert.equal(journal.nodeOrphanUnknownCount('legacy', rows), 2);
    assert.equal(journal.rootOrphanUnknownCount(rows), 5);
    writeFileSync(path, JSON.stringify({ j: '__migration__', ev: 'meta', imports: 999 }) + '\n');
    assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), true);
    writeFileSync(path, JSON.stringify({ j: 'premarker', ev: 'settle', address: 'legacy', call: 'send' }) + '\n');
    assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), true);
    journal.storageDeps.walkMeta = () => ['ghost'];
    journal.storageDeps.readMeta = () => null;
    writeFileSync(path, '');
    assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), true);
  } finally {
    Object.assign(journal.storageDeps, oldStorage);
    writeFileSync(path, backup);
    rmSync(passport, { force: true });
    rmSync(rootLedger, { force: true });
  }
});

test('tail repair tolerates torn final bytes and reports mid-file corruption', () => {
  const path = journal.journalPath();
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original + '{"broken":');
  journal.withJournalMutex(() => journal.journalAppendLocked({ j: 'repair', ev: 'settle', address: 'repair', call: 'send' }));
  assert.match(readFileSync(path, 'utf8'), /"j":"repair"/);
  const marker = JSON.stringify({ j: '__migration__', ev: 'meta', imports: 0 }) + '\n';
  writeFileSync(path, marker + '{bad}\n' + JSON.stringify({ j: 'after', ev: 'settle' }) + '\n');
  journal.withJournalMutex(() => {
    const read = journal.readCostJournalLocked();
    assert.equal(read.length, 1);
    assert.equal(journal.journalCorruption.line, 2);
    const originalError = console.error;
    console.error = () => {};
    try { journal.warnJournalCorruption(); } finally { console.error = originalError; }
  });
  assert.throws(() => journal.reserveBudget({ call: 'send', address: 'repair' }, {
    scopeAddress: 'repair', budget: 1, scopeLabel: 'repair', limitHint: 'repair',
  }), (e) => e.code === 2 && /corrupted/.test(e.message));
  rmSync(path, { force: true });
  mkdirSync(path, { recursive: true });
  assert.equal(journal.withJournalMutex(() => journal.journalAppendLocked({ j: 'failed', ev: 'settle' })), false);
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, original);
  mkdirSync(join(root, '_meta'), { recursive: true });
});

test('migration publication reports a write failure instead of claiming readiness', () => {
  const path = journal.journalPath();
  const backup = readFileSync(path, 'utf8');
  const old = journal.storageDeps.writeJsonAtomic;
  journal.storageDeps.writeJsonAtomic = () => { throw new Error('read only'); };
  rmSync(path, { force: true });
  try {
    assert.equal(journal.withJournalMutex(() => journal.ensureJournalMigratedLocked()), false);
  } finally {
    journal.storageDeps.writeJsonAtomic = old;
    writeFileSync(path, backup);
  }
});
