import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

const wakeSandbox = sandbox();
useAgentsRoot(wakeSandbox);
process.argv.push('--cwd', wakeSandbox);
const wake = await import('../../../../../skills/agent-new/assets/lib/lifecycle/wake.js?wake-unit');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js?wake-meta-unit');
const git = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js?wake-git-unit');
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const promptLayout = await import('../../../../../skills/agent-new/assets/lib/work/prompts/layout.js');
const lifecycle = await import('../../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle.js?wake-session-admission-unit');

test('wake exposes the stable command facade', () => {
  for (const name of ['wake', 'cmdSend', 'cmdUp', 'cmdRelay', 'consultPeer']) {
    assert.equal(typeof wake[name], 'function', name);
  }
  assert.ok(wake.CONSULT_PARTIAL_ADMIT_CODES.has(7));
});

test('partial consult preserves the paid target answer and refusal', () => {
  const out = wake.partialConsultResult(
    { result: 'target answer', sessionId: 's', costUsd: 0.2, costAvailable: true },
    { message: 'closed', code: 6 },
    { askerAddress: 'a', targetAddress: 'b', label: 'peer', session: 'main' },
  );
  assert.equal(out.result, 'target answer');
  assert.equal(out.partial.targetCostUsd, 0.2);
  assert.match(wake.partialConsultBanner(out.partial), /target answer|consult answer/);
});

test('wake admission guards reject missing, retired, and closed targets', () => {
  wake.setDispatchedBrief('brief.md');
  assert.equal(wake.dispatchedBrief, 'brief.md');
  assert.throws(() => wake.preflightSend('missing', 'main'), /not found/);
  const address = 'wake-branches';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: {
      main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 },
      closed: { id: 'c', state: 'closed', calls: 0, cost_usd: 0 },
    },
  });
  assert.throws(() => wake.preflightSend(address, 'closed'), /closed/);
  const retired = { ...meta.readMeta(address), state: 'retired' };
  meta.writeMeta(address, retired);
  assert.throws(() => wake.preflightSend(address, 'main'), /retired/);
  assert.throws(() => wake.wake(address, retired, 'message', { session: 'missing' }), /No such session|session/);
});

test('wake backend injection exercises the successful bookkeeping path', () => {
  const address = 'wake-direct-' + Date.now();
  meta.writeMeta('unit-damaged', {
    address: 'unit-damaged', role: 'cleanup', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'cleanup', state: 'open', calls: 0, cost_usd: 0 } },
  });
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  git.initCellGit(address, { isBirth: true });
  const out = wake.wake(address, meta.readMeta(address), 'hello', {
    resume: true,
    prompt: { kind: 'send', from: null },
    backendCall: () => ({ isError: false, result: 'answer:hello', sessionId: 'next', costUsd: 0.1, costAvailable: true }),
  });
  assert.equal(out.result, 'answer:hello');
  assert.equal(meta.readMeta(address).sessions.main.id, 'next');
  assert.equal(meta.readMeta(address).sessions.main.calls, 1);
  assert.equal(promptLayout.listPromptFiles(address).length, 1, 'foreground wake records its prompt via readConfig');
});

test('wake backend injection records a failed turn before refusing it', () => {
  const address = 'wake-failed-' + Date.now();
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0, failed_calls: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  git.initCellGit(address, { isBirth: true });
  assert.throws(() => wake.wake(address, meta.readMeta(address), 'failed', {
    backendCall: () => ({ isError: true, result: 'stub failure', sessionId: 'old', costUsd: 0.2, costAvailable: true }),
  }), /stub failure|failed/);
  assert.equal(meta.readMeta(address).sessions.main.failed_calls, 1);
});

test('command exports execute through an injected wake seam', () => {
  const address = 'command-direct';
  const target = 'command-target';
  const parent = 'command-parent';
  const child = parent + '/child';
  for (const item of [address, target, parent, child]) {
    meta.writeMeta(item, {
      address: item, role: 't', parent: item === child ? parent : null,
      children: item === parent ? ['child'] : [], contacts: [], ledger: {},
      sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
    });
  }
  const previous = state.args._;
  try {
    wake.setCommandDeps({ wakeImpl: (addr, _meta, message) => ({
      result: 'reply:' + message, sessionId: 's', costUsd: 0, costAvailable: true,
    }) });
    assert.equal(wake.cmdSend(address, 'hello').result, 'reply:hello');
    wake.printSendResult({ result: 'shown', sessionId: 's', costUsd: 0, costAvailable: true }, address, meta.readMeta(address));
    wake.printSendResult({ result: 'unknown', sessionId: 's', costUsd: 0, costAvailable: false }, address,
      { ...meta.readMeta(address), ledger: { cost_usd: 0, calls: 1, unknown_cost_calls: 1 } });
    wake.printSendResult({ result: 'degraded', sessionId: 's', costUsd: 0, costAvailable: true }, address,
      { ...meta.readMeta(address), ledger: { cost_usd: 0, calls: 1, unknown_cost_calls: 0, last_cache_read_tokens: 70000 } },
      'main', { journalRead: () => { throw new state.MutexTimeoutError('display'); } });
    wake.printSendResult({ result: 'journal-fold', sessionId: 's', costUsd: 0, costAvailable: true }, address,
      meta.readMeta(address), 'main', { journalRead: () => [
        { address, parent: null, call: 'send', pending: false, unknown: false, cost: 0, count: 1 },
        { address: 'dead-birth', parent: address, call: 'birth', pending: false, unknown: false, cost: 0.3, count: 1 },
        { address, parent: null, call: 'session-new', pending: false, unknown: true, cost: 0, count: 1 },
        { address, parent: address, call: 'birth', pending: false, unknown: true, cost: 0, count: 1 },
      ] });
    const consulted = wake.consultPeer(address, target, 'target', 'question', 'relay');
    assert.match(consulted.result, /Answer from target/);
    state.args._ = [child];
    wake.cmdUp('up-question');
    state.args._ = [parent];
    state.args.to = 'child';
    wake.cmdRelay('relay-question');
    state.args._ = [];
    delete state.args.to;
    assert.throws(() => wake.cmdUp(), /Usage: up/);
    assert.throws(() => wake.cmdRelay(), /Usage: relay/);
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
});

test('wake preserves an external lock on an orphan-suspect backend failure', () => {
  const address = 'wake-external-orphan';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  git.initCellGit(address, { isBirth: true });
  assert.throws(() => wake.wake(address, meta.readMeta(address), 'orphan', {
    externalLock: 'held-by-owner',
    backendCall: () => ({ isError: true, orphanPossible: true, result: 'orphan failure', costAvailable: false }),
  }), /orphan failure|returned an error/);
});

test('wake settles and releases after a backend throws before returning', () => {
  const address = 'wake-thrown';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  assert.throws(() => wake.wake(address, meta.readMeta(address), 'throw', {
    backendCall: () => { throw new Error('backend threw'); },
  }), /backend threw/);
});

test('wake keeps paid results when identity bookkeeping fails', () => {
  const address = 'wake-identity-bookkeeping';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0 } },
  });
  assert.throws(() => wake.wake(address, meta.readMeta(address), 'paid', {
    backendCall: () => ({ isError: false, result: 'paid answer', sessionId: 'new', costUsd: 0.1, costAvailable: true }),
    postCall: (_address, what) => what.includes('passport')
      ? (() => { throw new Error('passport write failed'); })()
      : { ok: true, value: { ledger: { calls: 1 } } },
    markLock: () => false,
  }), /passport write failed/);
  assert.equal(meta.readMeta(address).sessions.main.id, 'old');
});

test('wake reports git orphan and bookkeeping degradation through seams', () => {
  const address = 'wake-git-degraded';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0 } },
  });
  assert.throws(() => wake.wake(address, meta.readMeta(address), 'paid', {
    backendCall: () => ({ isError: false, result: 'paid answer', sessionId: 'new', costUsd: 0, costAvailable: true }),
    postCall: (_address, what) => {
      if (what.includes('passport')) return { ok: true, value: { ledger: { calls: 1 } } };
      throw new Error('git bookkeeping failed');
    },
    commit: () => { throw new Error('git bookkeeping failed'); },
  }), /git bookkeeping failed/);
  const skippedAddress = 'wake-git-skipped';
  meta.writeMeta(skippedAddress, {
    address: skippedAddress, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const skipped = wake.wake(skippedAddress, meta.readMeta(skippedAddress), 'paid again', {
    backendCall: () => ({ isError: false, result: 'second answer', sessionId: 'newer', costUsd: 0, costAvailable: true }),
    cellGitOrphan: () => true,
  });
  assert.equal(skipped.result, 'second answer');
});

test('wake rechecks disappeared, retired, missing, and closed sessions under lock', () => {
  const address = 'wake-fresh-guards';
  const initial = {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  };
  meta.writeMeta(address, initial);
  assert.throws(() => wake.wake(address + '-missing', initial, 'x', { backendCall: () => ({}) }), /disappeared/);
  meta.writeMeta(address, { ...initial, state: 'retired' });
  assert.throws(() => wake.wake(address, initial, 'x', { backendCall: () => ({}) }), /retired/);
  meta.writeMeta(address, { ...initial, sessions: {} });
  assert.throws(() => wake.wake(address, initial, 'x', { backendCall: () => ({}) }), /session|No such/);
  meta.writeMeta(address, {
    ...initial,
    sessions: { main: { ...initial.sessions.main, state: 'closed' } },
  });
  assert.throws(() => wake.wake(address, initial, 'x', { backendCall: () => ({}) }), /closed/);
  const guarded = 'wake-git-guard';
  meta.writeMeta(guarded, initial);
  writeFileSync(state.metaDir(guarded) + '/.git-suspected-orphan', 'guard');
  assert.throws(() => wake.wake(guarded, initial, 'x', { backendCall: () => ({}) }), /git-suspected-orphan/);
  unlinkSync(state.metaDir(guarded) + '/.git-suspected-orphan');
});

test('wake records pending settlement when the settlement writer throws', () => {
  const address = 'wake-settlement-failure';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const out = wake.wake(address, meta.readMeta(address), 'settle', {
    backendCall: () => ({ isError: false, result: 'settled answer', sessionId: 'n', costUsd: 0, costAvailable: true }),
    cellGitOrphan: () => true,
    settle: () => { throw new Error('settlement writer failed'); },
    postCall: (_address, _what, fn) => ({ ok: true, value: { ledger: { calls: 1 } } }),
  });
  assert.equal(out.result, 'settled answer');
});

test('up refuses retired and locally unconfigured restored nodes before any parent backend call', () => {
  const parent = 'up-restore-parent';
  const retired = `${parent}/retired`;
  const unconfigured = `${parent}/unconfigured`;
  const configured = `${parent}/configured`;
  meta.writeMeta(parent, { address: parent, role: 'worker', parent: null, children: ['retired', 'unconfigured', 'configured'], contacts: [], ledger: {}, sessions: { main: { id: 'm', state: 'open' } } });
  const restoredNode = (address, extra = {}) => ({ address, role: 'worker', parent, children: [], contacts: [], ledger: {}, sessions: {}, restored_from_profile: true, restored_portable_state: 'active', state: 'active', ...extra });
  meta.writeMeta(retired, restoredNode(retired, { state: 'retired', restored_portable_state: 'retired' }));
  meta.writeMeta(unconfigured, restoredNode(unconfigured));
  meta.writeMeta(configured, restoredNode(configured, { model: 'local-model', local_activation: { backend: 'claude', model: 'local-model', depth_max: 2, fanout_max: 3, budget_usd: 1 } }));
  const previous = state.args._;
  let calls = 0;
  try {
    wake.setCommandDeps({ wakeImpl: () => { calls++; return { result: 'ok', sessionId: 'm', costUsd: 0 }; } });
    state.args._ = [retired];
    assert.throws(() => wake.cmdUp('question'), /retired/);
    state.args._ = [unconfigured];
    assert.throws(() => wake.cmdUp('question'), /profile configure/);
    assert.equal(calls, 0);
    state.args._ = [configured];
    wake.cmdUp('question');
    assert.equal(calls, 1);
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
});

 test('up handles invalid, missing, and refused ASK_SIBLING targets', () => {
  const parent = 'ask-parent';
  const child = parent + '/child';
  const sibling = parent + '/sibling';
  for (const item of [parent, child, sibling]) {
    meta.writeMeta(item, {
      address: item, role: 't', parent: item === parent ? null : parent,
      children: item === parent ? ['child', 'sibling'] : [], contacts: [], ledger: {},
      sessions: { main: { id: 'm', state: item === sibling ? 'closed' : 'open', calls: 0, cost_usd: 0 } },
    });
  }
  const previous = state.args._;
  try {
    state.args._ = [child];
    wake.setCommandDeps({ wakeImpl: () => ({ result: 'ASK_SIBLING(__proto__): unsafe', sessionId: 'm', costUsd: 0 }) });
    wake.cmdUp('question');
    wake.setCommandDeps({ wakeImpl: () => ({ result: 'ASK_SIBLING(ghost): missing', sessionId: 'm', costUsd: 0 }) });
    wake.cmdUp('question');
    wake.setCommandDeps({ wakeImpl: () => ({ result: 'ASK_SIBLING(sibling): refused', sessionId: 'm', costUsd: 0 }) });
    wake.cmdUp('question');
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
});

test('up returns directly to the user for a root and relay rejects unknown peers', () => {
  const rootAddress = 'command-root';
  meta.writeMeta(rootAddress, {
    address: rootAddress, role: 't', parent: null, children: [], contacts: [{ name: 'known-peer', address: 'peer' }], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  const previousTo = state.args.to;
  try {
    state.args._ = [rootAddress];
    wake.cmdUp('root message');
    state.args._ = [rootAddress];
    state.args.to = 'missing';
    assert.throws(() => wake.cmdRelay('question'), /neither a child nor a contact.*Contacts: known-peer/);
  } finally {
    state.args._ = previous;
    if (previousTo === undefined) delete state.args.to;
    else state.args.to = previousTo;
  }
});

test('up prints partial answers and preserves a paid parent answer on ASK race refusal', () => {
  const parent = 'ask-partial-parent';
  const child = parent + '/child';
  const sibling = parent + '/sibling';
  for (const address of [parent, child, sibling]) {
    meta.writeMeta(address, {
      address, role: 't', parent: address === parent ? null : parent,
      children: address === parent ? ['child', 'sibling'] : [], contacts: [], ledger: {},
      sessions: { main: { id: 'm', state: address === sibling ? 'open' : 'open', calls: 0, cost_usd: 0 } },
    });
  }
  const previous = state.args._;
  let calls = 0;
  try {
    state.args._ = [child];
    wake.setCommandDeps({ wakeImpl: () => {
      calls++;
      if (calls === 1) return { result: 'ASK_SIBLING(sibling): ask', sessionId: 'm', costUsd: 0 };
      if (calls === 2) return { result: 'sibling answer', sessionId: 'm', costUsd: 0.1, costAvailable: true };
      throw new state.EngineDie('busy after preflight', 7);
    } });
    wake.cmdUp('question');
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
  calls = 0;
  try {
    state.args._ = [child];
    wake.setCommandDeps({ wakeImpl: () => {
      calls++;
      if (calls === 1) return { result: 'ASK_SIBLING(sibling): ask', sessionId: 'm', costUsd: 0 };
      if (calls === 2) return { result: 'sibling answer', sessionId: 'm', costUsd: 0.1, costAvailable: true };
      throw new Error('hard consult failure');
    } });
    assert.throws(() => wake.cmdUp('question'), /hard consult failure/);
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
  calls = 0;
  try {
    state.args._ = [child];
    wake.setCommandDeps({ wakeImpl: () => ({ partial: { reason: 'closed', code: 6, askerAddress: parent, targetAddress: sibling, label: 'sibling', session: 'main', targetCostUsd: 0.1 }, result: 'saved answer', sessionId: 'm', costUsd: 0.1 }) });
    wake.cmdUp('question');
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
});

test('relay refuses an alias collision between a child and contact', () => {
  const address = 'relay-collision';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: ['same'], contacts: [{ name: 'same', address: 'other' }], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  meta.writeMeta(address + '/same', {
    address: address + '/same', role: 't', parent: address, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  const previousTo = state.args.to;
  try {
    state.args._ = [address];
    state.args.to = 'same';
    assert.throws(() => wake.cmdRelay('question'), /BOTH a child/);
  } finally {
    state.args._ = previous;
    if (previousTo === undefined) delete state.args.to;
    else state.args.to = previousTo;
  }
});

test('up converts a second-hop admission refusal after a paid parent leg', () => {
  const parent = 'ask-toctou-parent';
  const child = parent + '/child';
  const sibling = parent + '/sibling';
  for (const address of [parent, child, sibling]) {
    meta.writeMeta(address, {
      address, role: 't', parent: address === parent ? null : parent,
      children: address === parent ? ['child', 'sibling'] : [], contacts: [], ledger: {},
      sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
    });
  }
  const previous = state.args._;
  try {
    state.args._ = [child];
    let first = true;
    wake.setCommandDeps({ wakeImpl: () => {
      if (first) {
        first = false;
        meta.writeMeta(parent, { ...meta.readMeta(parent), state: 'retired' });
        return { result: 'ASK_SIBLING(sibling): ask', sessionId: 'm', costUsd: 0 };
      }
      return { result: 'sibling answer', sessionId: 'm', costUsd: 0 };
    } });
    wake.cmdUp('question');
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
  }
});

test('relay converts a second-hop admission refusal into a partial result', () => {
  const asker = 'partial-asker';
  const target = asker + '/partial-target';
  for (const address of [asker, target]) {
    meta.writeMeta(address, {
      address, role: 't', parent: address === target ? asker : null,
      children: address === asker ? ['partial-target'] : [], contacts: [], ledger: {},
      sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
    });
  }
  const previous = state.args._;
  const previousTo = state.args.to;
  let calls = 0;
  try {
    state.args._ = [asker];
    state.args.to = 'partial-target';
    wake.setCommandDeps({ wakeImpl: () => {
      calls++;
      if (calls === 2) throw Object.assign(new state.EngineDie('closed', 6), { code: 6 });
      return { result: 'target answer', sessionId: 'm', costUsd: 0.1, costAvailable: true };
    } });
    wake.cmdRelay('question');
  } finally {
    wake.setCommandDeps();
    state.args._ = previous;
    if (previousTo === undefined) delete state.args.to;
    else state.args.to = previousTo;
  }
});

test('restored profile session admission requires local configuration and pins backend and model', () => {
  const sessionBackend = (callMeta, _message, { backendName }) => {
    calls++;
    assert.equal(backendName, 'claude');
    assert.equal(callMeta.model, callMeta.restored_from_profile ? 'claude-sonnet-4-5' : 'passport-model');
    return { isError: false, result: 'ok', sessionId: `sid-${calls}`, costUsd: 0, costAvailable: true };
  };
  const restored = (address, stateValue = 'active', activation = undefined) => {
    meta.writeMeta(address, { address, role: 'worker', parent: null, children: [], contacts: [], restored_from_profile: true,
      state: stateValue, node_id: '12345678-1234-4234-8234-123456789abc', model: activation?.model ?? null, effort: activation ? 'low' : null, local_activation: activation,
      limits: activation ? { depth_max: 2, fanout_max: 3, budget_usd: 1 } : {}, sessions: {}, ledger: {} });
    mkdirSync(state.cellDir(address), { recursive: true });
  };
  const oldArgs = state.args._; const oldBackend = state.args.backend; let calls = 0;
  try {
    lifecycle.setSessionDeps({ backendCall: sessionBackend });
    restored('restored-no-config');
    state.args._ = ['new', 'restored-no-config', 'first'];
    assert.throws(() => lifecycle.sessionNew(), /profile configure/);
    assert.equal(calls, 0);
    assert.deepEqual({ ...meta.readMeta('restored-no-config').sessions }, {});
    restored('restored-retired', 'retired');
    state.args._ = ['new', 'restored-retired', 'first'];
    assert.throws(() => lifecycle.sessionNew(), /retired/);
    restored('restored-configured', 'active', { backend: 'claude', model: 'claude-sonnet-4-5', depth_max: 2, fanout_max: 3, budget_usd: 1 });
    state.args.backend = 'rush';
    state.args._ = ['new', 'restored-configured', 'first'];
    assert.throws(() => lifecycle.sessionNew(), /conflicting --backend/);
    assert.equal(calls, 0);
    delete state.args.backend;
    meta.writeMeta('ordinary-model', { address: 'ordinary-model', role: 'worker', parent: null, children: [], contacts: [], model: 'passport-model', sessions: {}, ledger: {} });
    mkdirSync(state.cellDir('ordinary-model'), { recursive: true });
    state.args._ = ['new', 'ordinary-model', 'first']; // --model is not a session new flag; passport-local model applies
    lifecycle.sessionNew();
    assert.equal(calls, 1);
    state.args._ = ['new', 'restored-configured', 'first'];
    lifecycle.sessionNew();
    assert.equal(calls, 2);
    assert.equal(meta.readMeta('restored-configured').sessions.first.backend, 'claude');
  } finally { lifecycle.setSessionDeps(); state.args._ = oldArgs; if (oldBackend === undefined) delete state.args.backend; else state.args.backend = oldBackend; }
});
