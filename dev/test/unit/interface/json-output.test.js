import test from 'node:test';
import assert from 'node:assert/strict';
import { makeAgent, runCli, withTempProject, writeCostJournal, writeDialog, writeLock } from '../../helpers/interface/cli.js';
import {
  SCHEMA, collectSendRun, costOf, exchangeRecord, jsonRequested, parseAsks, printCostFooter, sendJsonDocument,
} from '../../../../skills/agent-new/assets/lib/views/json.js';
import { EngineDie } from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const now = '2026-01-01T00:00:00.000Z';

function seedTree(project) {
  makeAgent(project, 'root', { role: 'coordinator', children: ['child'] });
  makeAgent(project, 'root/child', { role: 'worker' });
  writeDialog(project, 'root', 'first\n---\nsecond\n---\nthird\n');
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'known', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null },
    { j: 'known', ev: 'settle', t: now, outcome: 'ok', call: 'send', address: 'root', session: 'main', parent: null, cost: 0.5, unknown: false },
    { j: 'child-known', ev: 'intent', t: now, call: 'send', address: 'root/child', session: 'main', parent: 'root' },
    { j: 'child-known', ev: 'settle', t: now, outcome: 'ok', call: 'send', address: 'root/child', session: 'main', parent: 'root', cost: 0.25, unknown: false },
  ]);
}

// JSON.parse rejects any human text mixed into stdout, so a parse is the "single document" check.
function parseDocument(result) {
  return JSON.parse(result.stdout);
}

test('parseAsks reads ASK and ASK_SIBLING lines with their kind', () => {
  assert.deepEqual(parseAsks('done\nASK(parent): budget?\nASK_SIBLING(db): schema?'), [
    { kind: 'ASK', name: 'parent', question: 'budget?' },
    { kind: 'ASK_SIBLING', name: 'db', question: 'schema?' },
  ]);
  assert.deepEqual(parseAsks('no asks here'), []);
  assert.deepEqual(parseAsks(null), []);
});

test('exchangeRecord reads two-party, one-party and unparseable dialog entries', () => {
  assert.deepEqual(exchangeRecord('\n\n**[2026-01-01 10:00] router -> backend:**\n\nhi\n\n**[2026-01-01 10:00] backend:**\n\nyo\n', 4), {
    index: 4, t: '2026-01-01 10:00', from: 'router', to: 'backend',
    text: '**[2026-01-01 10:00] router -> backend:**\n\nhi\n\n**[2026-01-01 10:00] backend:**\n\nyo',
  });
  assert.deepEqual(exchangeRecord('**[2026-01-01 10:00] system:** cost acknowledged', 0), {
    index: 0, t: '2026-01-01 10:00', from: 'system', to: null, text: '**[2026-01-01 10:00] system:** cost acknowledged',
  });
  assert.deepEqual(exchangeRecord('plain text', 1), { index: 1, t: null, from: null, to: null, text: 'plain text' });
});

test('costOf sums known costs and is null as soon as one cost is unknown', () => {
  assert.ok(Math.abs(costOf([{ costUsd: 0.1, costAvailable: true }, { costUsd: 0.2 }]) - 0.3) < 1e-9);
  assert.equal(costOf([]), 0);
  assert.equal(costOf([{ costUsd: 0.1, costAvailable: false }]), null);
  assert.equal(costOf([{ result: 'no figure' }]), null);
});

test('jsonRequested accepts only the bare switch and refuses a value', () => {
  assert.equal(jsonRequested({}), false);
  assert.equal(jsonRequested({ json: true }), true);
  assert.throws(() => jsonRequested({ json: 'root' }), (error) => error instanceof EngineDie
    && error.code === 1 && /takes no value/.test(error.message));
  assert.equal(SCHEMA, 1);
});

test('tree --json lists nodes with structure, figures and busy state; text agrees', () => withTempProject((project) => {
  seedTree(project);
  writeLock(project, 'root', 'orphan', { token: null }, '.json.orphan-suspected');
  const result = runCli(project, 'tree --json');
  assert.equal(result.status, 0, result.stderr);
  const doc = parseDocument(result);
  assert.equal(doc.schema, 1);
  assert.equal(doc.root, null);
  assert.equal(doc.journal_degraded, false);
  const nodes = Object.fromEntries(doc.nodes.map((node) => [node.address, node]));
  assert.deepEqual(Object.keys(nodes).sort(), ['root', 'root/child']);
  assert.equal(nodes.root.parent, null);
  assert.deepEqual(nodes.root.children, ['root/child']);
  assert.equal(nodes.root.role, 'coordinator');
  assert.equal(nodes.root.state, 'active');
  assert.equal(nodes.root.busy, true);
  assert.equal(nodes['root/child'].parent, 'root');
  assert.deepEqual(nodes['root/child'].children, []);
  assert.equal(nodes['root/child'].busy, false);
  assert.ok(Math.abs(nodes.root.cost_usd - 0.5) < 1e-9);
  assert.equal(typeof nodes.root.calls, 'number');
  assert.match(runCli(project, 'tree').stdout, new RegExp(`\\$${nodes.root.cost_usd.toFixed(4)}`));
}));

test('tree --json on an empty project is a document with no nodes', () => withTempProject((project) => {
  const result = runCli(project, 'tree --json');
  assert.equal(result.status, 0, result.stderr);
  const doc = parseDocument(result);
  assert.equal(doc.schema, 1);
  assert.deepEqual(doc.nodes, []);
  assert.equal(doc.root_unknown_orphans, 0);
}));

test('status --json carries the passport, liveness and the last exchanges', () => withTempProject((project) => {
  seedTree(project);
  const result = runCli(project, 'status root --json');
  assert.equal(result.status, 0, result.stderr);
  const doc = parseDocument(result);
  assert.equal(doc.schema, 1);
  assert.equal(doc.address, 'root');
  assert.equal(doc.busy, false);
  assert.equal(doc.liveness, null);
  assert.equal(doc.passport.role, 'coordinator');
  assert.ok(doc.passport.sessions.main);
  assert.deepEqual(doc.exchanges.map((exchange) => exchange.text), ['first', 'second', 'third']);
  assert.equal(doc.exchanges[2].index, 2);
}));

test('log --json returns exchanges as an array and honours --n', () => withTempProject((project) => {
  seedTree(project);
  const tail = parseDocument(runCli(project, 'log root --n 1 --json'));
  assert.equal(tail.schema, 1);
  assert.equal(tail.address, 'root');
  assert.deepEqual(tail.exchanges.map((exchange) => [exchange.index, exchange.text]), [[2, 'third']]);
  const all = parseDocument(runCli(project, 'log root --n 0 --json'));
  assert.equal(all.exchanges.length, 3);
  const defaults = parseDocument(runCli(project, 'log root --json'));
  assert.equal(defaults.exchanges.length, 3);
}));

test('cost --json carries per-node and total figures that match the text total', () => withTempProject((project) => {
  seedTree(project);
  const result = runCli(project, 'cost --json');
  assert.equal(result.status, 0, result.stderr);
  const doc = parseDocument(result);
  assert.equal(doc.schema, 1);
  assert.equal(doc.root, null);
  assert.equal(doc.journal_degraded, false);
  assert.ok(doc.nodes.some((node) => node.address === 'root/child'));
  // The text total is the reference: same journal, same folds, same root-level buckets.
  const text = runCli(project, 'cost');
  assert.equal(text.status, 0, text.stderr);
  const printed = text.stdout.match(/^total: \$(\S+)  \(\d+ calls\)$/m);
  assert.ok(printed, text.stdout);
  assert.equal(doc.total.cost_usd.toFixed(4), printed[1]);
}));

test('a --json value placed before the address is refused with no stdout', () => withTempProject((project) => {
  seedTree(project);
  const result = runCli(project, 'tree --json root');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--json takes no value/);
}));

test('without --json the text forms keep their human output', () => withTempProject((project) => {
  seedTree(project);
  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0);
  assert.doesNotMatch(tree.stdout, /^\{/);
  assert.match(tree.stdout, /root/);
  assert.match(runCli(project, 'status root').stdout, /tail of dialog/);
  assert.match(runCli(project, 'log root --n 1').stdout, /third/);
}));

test('the cost footer of a collected run is cost_footer; the other stderr lines stay in warnings', () => {
  const footer = '[root | session: main | cost: $0.0000 | total for this node: $0.0000]';
  const collected = collectSendRun({
    flags: {},
    setOutcomeSink: () => () => {},
    run: () => {
      console.error('before');
      printCostFooter(`\n${footer}`);
      console.error('after');
      return { result: 'answer', session: 'main', partial: false };
    },
  });
  assert.equal(collected.footer, footer);
  assert.deepEqual(collected.warnings, ['before', 'after']);
  assert.deepEqual(collected.stderr, ['before', footer, 'after']);
  const doc = sendJsonDocument({ address: 'root', collected });
  assert.equal(doc.cost_footer, footer);
  assert.deepEqual(doc.warnings, ['before', 'after']);
});

test('a collected run that printed no footer has cost_footer null', () => {
  const collected = collectSendRun({ flags: {}, setOutcomeSink: () => () => {}, run: () => ({ result: 'x' }) });
  assert.equal(collected.footer, null);
  assert.equal(sendJsonDocument({ address: 'root', collected }).cost_footer, null);
});
