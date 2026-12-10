// In-process tests for the prompt journal writer (work/prompts/record.js), the send --json document
// (views/json.js) and the subtree node facts (views/subtree/nodes.js). Each runs the real module on a
// temporary tree; the spawned-engine tests of the same paths do not count for coverage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

// A short mutex wait (the engine's test seam) so the degraded journal read finishes quickly.
process.env.AT_MUTEX_WAIT_MS = '200';
const root = sandbox('agent-tree-cover-records-');
useAgentsRoot(root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const record = await import('../../../../skills/agent-new/assets/lib/work/prompts/record.js');
const json = await import('../../../../skills/agent-new/assets/lib/views/json.js');
const nodes = await import('../../../../skills/agent-new/assets/lib/views/subtree/nodes.js');
const wakeCommands = await import('../../../../skills/agent-new/assets/lib/lifecycle/wake/commands.js');
const storage = await import('../../../../skills/agent-new/assets/lib/coordination/journal/storage.js');

const agents = root;
const NOW = new Date(2026, 11, 10, 9, 30, 15);

function cell(address) {
  const dir = join(agents, ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  return dir;
}
function node(address) {
  const dir = join(agents, '_meta', ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'passport.json'), JSON.stringify({ address, children: [], sessions: {} }) + '\n');
}
// Every file under a node's prompts/ folder, by name.
function copiesOf(address) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else found.push(path);
    }
  };
  walk(join(agents, ...address.split('/'), 'prompts'));
  return found;
}
function capture(fn) {
  const out = [];
  const err = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...parts) => out.push(parts.join(' '));
  console.error = (...parts) => err.push(parts.join(' '));
  try {
    return { result: fn(), out, err };
  } finally {
    console.log = realLog;
    console.error = realError;
  }
}

test('recordPrompt copies the message into every node on the path, with a header naming the chain', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root'); cell('root/lead'); cell('root/lead/db');
  const { result, err } = capture(() => record.recordPrompt({
    kind: 'send', from: 'root/lead', to: 'root/lead/db', text: 'Please fix the schema now.', slugText: 'fix the schema',
    caller: { agent: 'root/lead', via: 'env' }, now: NOW,
  }));
  assert.deepEqual(err, []);
  assert.deepEqual(result.chain, ['root/lead', 'root/lead/db']);
  assert.deepEqual(result.placed, ['root/lead', 'root/lead/db']);
  assert.deepEqual(result.failures, []);
  const copy = readFileSync(join(agents, 'root', 'lead', 'prompts', '2026-12', '10', '09-30-15-root.lead-to-root.lead.db-fix-the-schema.md'), 'utf8');
  assert.match(copy, /^# Prompt send: root\.lead -> root\/lead\/db/m);
  assert.match(copy, /- chain: root\/lead, root\/lead\/db/);
  assert.match(copy, /- caller: agent root\/lead \(via env\)/);
  assert.match(copy, /Please fix the schema now\.\n$/);
});

test('the owner sends, a brief names its file, a delegation names the delegator, and a second copy gets a new name', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  const base = { kind: 'delegate', to: 'root', text: 'Schema work.', now: NOW, caller: null, delegatedBy: 'user' };
  record.recordPrompt({ ...base, slugText: 'schema', brief: '2026-12-10-0930-schema.md' });
  record.recordPrompt({ ...base, slugText: 'schema', brief: '2026-12-10-0930-schema.md' });
  const names = copiesOf('root').map((p) => p.split(/[\\/]/).pop()).sort();
  assert.equal(names.length, 2);
  assert.deepEqual(names, ['09-30-15-user-to-root-schema-2.md', '09-30-15-user-to-root-schema.md']);
  const header = readFileSync(copiesOf('root').find((p) => /schema\.md$/.test(p)), 'utf8');
  assert.match(header, /- delegated by: user/);
  assert.match(header, /- brief file: tasks\/2026-12-10-0930-schema\.md/);
  assert.match(header, /- caller: owner/);
});

test('a copy that cannot be written is a warning: the message is recorded on the other nodes and the header lists the gap', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root'); cell('root/lead');
  // A file where the prompts folder should be: the copy on root/lead cannot be made.
  writeFileSync(join(agents, 'root', 'lead', 'prompts'), 'not a folder');
  const { result, err } = capture(() => record.recordPrompt({
    kind: 'send', from: null, to: 'root/lead', text: 'Status?', slugText: 'status', now: NOW, caller: null,
  }));
  assert.deepEqual(result.placed, ['root']);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].node, 'root/lead');
  assert.ok(err.some((line) => /prompt journal: no copy written on root\/lead/.test(line)));
  const copy = readFileSync(copiesOf('root')[0], 'utf8');
  assert.match(copy, /- copies not written: root\/lead \(/);
});

test('without a caller argument the process caller is recorded; with no cell it is the owner', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  const saved = process.env.AGENT_TREE_CALLER;
  delete process.env.AGENT_TREE_CALLER;
  try {
    record.recordPrompt({ kind: 'send', to: 'root', text: 'hello', slugText: 'hello', now: NOW });
  } finally {
    if (saved !== undefined) process.env.AGENT_TREE_CALLER = saved;
  }
  assert.match(readFileSync(copiesOf('root')[0], 'utf8'), /- caller: owner/);
});

test('recordPrompt is off with enabled false, and a message it cannot place is a warning, never a throw', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  assert.equal(record.recordPrompt({ kind: 'send', to: 'root', text: 'x', enabled: false }), null);
  const { result, err } = capture(() => record.recordPrompt({ kind: 'send', to: undefined, text: 'x', now: NOW, caller: null }));
  assert.equal(result, null);
  assert.ok(err.some((line) => /nothing recorded/.test(line)));
});

test('recordWakePrompt takes the brief name from a function, or from the prompt itself', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  const seen = [];
  record.recordWakePrompt('root', { kind: 'send', from: null, caller: null, brief: () => { seen.push('called'); return '2026-12-10-0930-a.md'; } },
    'text', { enabled: true, session: 'main' });
  record.recordWakePrompt('root', { kind: 'send', from: null, caller: null, brief: null }, 'text', { enabled: true, session: 'main' });
  assert.deepEqual(seen, ['called']);
  assert.equal(copiesOf('root').length, 2);
});

test('the copy names fall back to "prompt" for text with no ASCII letters', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  record.recordPrompt({ kind: 'send', from: null, to: 'root', text: 'Привет', slugText: 'Привет', now: NOW, caller: null });
  assert.match(copiesOf('root')[0], /09-30-15-user-to-root-prompt\.md$/);
});

test('journalFigures reads the journal; a journal mutex held by a concurrent section gives degraded figures', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  node('root');
  assert.deepEqual(nodes.journalFigures(), { journal: [], degraded: false }, 'no journal file yet: nothing to read');

  writeFileSync(join(agents, '_meta', 'cost-journal.jsonl'), '');
  const { result, err } = capture(() => storage.withJournalMutex(() => nodes.journalFigures()));
  assert.equal(result.degraded, true);
  assert.equal(result.journal, null);
  assert.ok(err.some((line) => /couldn't read the cost journal/.test(line)));
});

test('the send --json document: a success carries the answer and cost; a failure after a call keeps both', () => {
  const sinks = [];
  const setOutcomeSink = (sink) => { sinks.push(sink); return () => sinks.pop(); };
  const ok = capture(() => json.runSendJson({
    address: 'root', flags: { session: 'side' }, setOutcomeSink, extra: { delegated_by: 'user', chain: ['root'] },
    run: () => {
      console.log('backend chatter on stdout is not the document');
      sinks[0]({ result: 'done', costUsd: 0.25, costAvailable: true });
      sinks[0](null);
      return { result: 'ASK(parent): is it ready?', session: 'side' };
    },
  }));
  const doc = JSON.parse(ok.out.join('\n'));
  assert.equal(doc.schema, 1);
  assert.equal(doc.session, 'side');
  assert.equal(doc.cost_usd, 0.25);
  assert.equal(doc.exit, 0);
  assert.equal(doc.delegated_by, 'user');
  assert.equal(doc.asks[0].name, 'parent');
  assert.equal(ok.result.result, 'ASK(parent): is it ready?');

  const fail = capture(() => assert.throws(() => json.runSendJson({
    address: 'root', flags: {}, setOutcomeSink,
    run: () => {
      sinks[0]({ isError: true, result: 'refused by the backend', costUsd: 0, costAvailable: true });
      throw new state.EngineDie('the call failed', 4);
    },
  }), (e) => e.code === 4));
  const failDoc = JSON.parse(fail.out.join('\n'));
  assert.equal(failDoc.exit, 4);
  assert.equal(failDoc.answer, null, 'a failed reply is no answer');
  assert.equal(failDoc.error, 'the call failed');
  assert.equal(failDoc.cost_usd, 0);
});

test('the send --json document prints nothing for a failure before any backend call, and rethrows it', () => {
  const setOutcomeSink = () => () => {};
  const before = capture(() => assert.throws(() => json.runSendJson({
    address: 'root', flags: {}, setOutcomeSink, run: () => { throw new state.EngineDie('busy', 7); },
  }), (e) => e.code === 7));
  assert.deepEqual(before.out, []);
  // A plain error (not an engine refusal) after a call has no document either: the caller rethrows it.
  assert.equal(json.sendJsonDocument({
    address: 'root', collected: { session: 'main', outcomes: [{ result: 'x' }], failure: new TypeError('bug') },
  }), null);
  assert.equal(json.sendJsonDocument({ address: 'root', collected: { session: 'main', outcomes: [], failure: new state.EngineDie('x', 1) } }), null);
});

test('costOf: a known zero is a total, one unknown call makes the total unknown', () => {
  assert.equal(json.costOf([{ costUsd: 0.5, costAvailable: true }, { costUsd: 0.25 }]), 0.75);
  assert.equal(json.costOf([{ costUsd: 0.5, costAvailable: true }, { costAvailable: false, costUsd: 0 }]), null);
  assert.equal(json.costOf([{ costAvailable: true }]), 0);
});

test('jsonRequested: a bare --json is on, an absent one is off, a value is refused with exit 1', () => {
  assert.equal(json.jsonRequested({}), false);
  assert.equal(json.jsonRequested({ json: true }), true);
  assert.throws(() => json.jsonRequested({ json: 'root' }), (e) => e.code === 1 && /--json takes no value/.test(e.message));
});

test('setOutcomeSink installs a sink and the returned restore puts the previous one back', () => {
  const seen = [];
  const restoreOuter = wakeCommands.setOutcomeSink((out) => seen.push(['outer', out]));
  const restoreInner = wakeCommands.setOutcomeSink((out) => seen.push(['inner', out]));
  restoreInner();
  restoreOuter();
  assert.deepEqual(seen, []);
});

// subtree in process: the node facts (nodes.js) with a tree of passports, depth, scope and the degraded journal.
const subtreeCmd = await import('../../../../skills/agent-new/assets/lib/views/subtree/command.js');

function setArgs(positional, flags = {}) {
  for (const key of Object.keys(state.args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete state.args[key];
  }
  state.args._ = positional;
  Object.assign(state.args, flags);
}

function passport(address, extra = {}) {
  const parts = address.split('/');
  const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : null;
  node(address);
  writeFileSync(join(agents, '_meta', ...parts, 'passport.json'), JSON.stringify({
    address, parent, role: `role ${address}`, children: [], sessions: {
      main: { backend: 'claude', last_used: '2026-12-10T08:00:00.000Z' },
    },
    ledger: { calls: 2, cost_usd: 0.5, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 },
    pending_requests: [], ...extra,
  }) + '\n');
}

function subtreeTree() {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  passport('root', { children: ['lead', 'old'], pending_requests: [{ kind: 'area', address: 'root/x' }, { kind: 'limit', field: 'depth_max' }] });
  passport('root/lead', { children: ['db'] });
  passport('root/lead/db');
  passport('root/old', { state: 'retired' });
}

test('subtree in process: every node of the tree, depth-first, with its facts; retired and pending counts shown', () => {
  subtreeTree();
  setArgs([], { json: true });
  const out = capture(() => subtreeCmd.cmdSubtree({ caller: null }));
  const doc = JSON.parse(out.out.join('\n'));
  assert.deepEqual(doc.nodes.map((n) => n.address), ['root', 'root/lead', 'root/lead/db', 'root/old']);
  const root = doc.nodes[0];
  assert.equal(root.depth, 0);
  assert.deepEqual(root.children, ['root/lead', 'root/old']);
  assert.equal(root.pending_area_requests, 1);
  assert.equal(root.pending_limit_requests, 1);
  assert.equal(doc.nodes[1].depth, 1);
  assert.equal(doc.nodes[2].depth, 2);
  assert.equal(doc.nodes[3].state, 'retired');
  assert.equal(doc.nodes[1].sessions, 1);
  assert.equal(doc.nodes[1].last_used, '2026-12-10T08:00:00.000Z');
  assert.equal(doc.nodes[1].role, 'role root/lead');
});

test('subtree in process: depth limits the listing, an agent sees only its own subtree, and a busy node says so', () => {
  subtreeTree();
  setArgs([], { json: true, depth: '1' });
  assert.deepEqual(JSON.parse(capture(() => subtreeCmd.cmdSubtree({ caller: null })).out.join('\n')).nodes.map((n) => n.address),
    ['root', 'root/lead', 'root/old']);

  setArgs(['root/lead'], { json: true });
  const lead = JSON.parse(capture(() => subtreeCmd.cmdSubtree({ caller: null })).out.join('\n'));
  assert.deepEqual(lead.nodes.map((n) => n.address), ['root/lead', 'root/lead/db']);
  assert.equal(lead.nodes[0].depth, 0);

  setArgs([], { json: true });
  const agent = JSON.parse(capture(() => subtreeCmd.cmdSubtree({ caller: { agent: 'root/lead', via: 'env' } })).out.join('\n'));
  assert.deepEqual(agent.nodes.map((n) => n.address), ['root/lead', 'root/lead/db']);

  const lock = join(agents, '_meta', 'root', 'lead', 'locks');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'main.json'), JSON.stringify({ started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1` }) + '\n');
  setArgs(['root/lead'], { json: true });
  const busy = JSON.parse(capture(() => subtreeCmd.cmdSubtree({ caller: null })).out.join('\n'));
  assert.equal(busy.nodes[0].busy, true);
  assert.match(busy.nodes[0].busy_label, /./);
});

test('subtree in process: a journal that cannot be read gives the passport figures and says so', () => {
  subtreeTree();
  writeFileSync(join(agents, '_meta', 'cost-journal.jsonl'), '');
  setArgs([], { json: true });
  const doc = JSON.parse(capture(() => subtreeCmd.cmdSubtree({ caller: null })).out.join('\n'));
  assert.equal(doc.journal_degraded, true);
  assert.equal(doc.nodes[0].cost_usd, 0.5, 'the passport mirror of the ledger');
  assert.equal(doc.nodes[0].calls, 2);
});

// The rename seam (recordDeps.rename): a copy whose publication fails is a warning, and a failed rewrite is reported.
const { renameSync: realRename } = await import('node:fs');

test('a copy whose rename fails is a warning and leaves no temporary file behind', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root');
  const saved = record.recordDeps.rename;
  record.recordDeps.rename = () => { throw new Error('rename refused'); };
  try {
    const { result, err } = capture(() => record.recordPrompt({ kind: 'send', to: 'root', text: 'x', slugText: 'x', now: NOW, caller: null }));
    assert.deepEqual(result.placed, []);
    assert.deepEqual(result.failures, [{ node: 'root', reason: 'rename refused' }]);
    assert.ok(err.some((line) => /no copy written on root \(rename refused\)/.test(line)));
  } finally {
    record.recordDeps.rename = saved;
  }
  assert.deepEqual(copiesOf('root').filter((p) => /\.tmp$/.test(p)), []);
});

test('when the rewrite of a copy (to note a missing copy) fails, the failure is reported and the call still returns', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  cell('root'); cell('root/lead');
  writeFileSync(join(agents, 'root', 'lead', 'prompts'), 'not a folder');
  const saved = record.recordDeps.rename;
  let renames = 0;
  // The first publication (the root copy) is real; the second (its rewrite with the missing list) fails.
  record.recordDeps.rename = (tmp, path) => {
    renames += 1;
    if (renames === 1) return realRename(tmp, path);
    throw new Error('rewrite refused');
  };
  try {
    const { result, err } = capture(() => record.recordPrompt({ kind: 'send', to: 'root/lead', text: 'x', slugText: 'x', now: NOW, caller: null }));
    assert.deepEqual(result.placed, ['root']);
    assert.ok(err.some((line) => /could not note the missing copies in .* \(rewrite refused\)/.test(line)));
  } finally {
    record.recordDeps.rename = saved;
  }
});

// session list (views/display/session.js) in process: the subcommand is passed explicitly (a seam).
const sessionCmd = await import('../../../../skills/agent-new/assets/lib/views/display/session.js');

test('session list: text and --json rows, the main session first, backend options and a fork shown; an empty tree says so', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  setArgs([]);
  assert.equal(capture(() => sessionCmd.cmdSession('list')).out.join('\n'), '(no agents yet)');

  passport('root', { sessions: {
    side: { backend: 'rush', backendOpts: { timeout: '5m' }, calls: 2, cost_usd: 0.5, last_used: '2026-12-10T08:00:00.000Z', forked_from: 'main' },
    main: { backend: 'claude', calls: 1, cost_usd: 0.25, title: 'main', last_used: '2026-12-10T07:00:00.000Z' },
  } });
  setArgs(['list', 'root'], { json: true });
  const doc = JSON.parse(capture(() => sessionCmd.cmdSession('list')).out.join('\n'));
  assert.equal(doc.schema, 1);
  assert.equal(doc.scope, 'root');
  const rows = doc.sessions;
  assert.deepEqual(rows.map((r) => r.session), ['main', 'side']);
  assert.equal(rows[1].forked_from, 'main');
  assert.deepEqual(rows[1].backend_opts, { timeout: '5m' });
  assert.equal(rows[0].forked_from, undefined, 'an absent fork is omitted');
  assert.equal(rows[0].lock, null);

  delete state.args.json;
  const text = capture(() => sessionCmd.cmdSession('list')).out.join('\n');
  assert.match(text, /^agent\s+session\s+state\s+backend\s+calls\s+cost\s+last used/m);
  assert.match(text, /root\s+side\s+open\s+rush timeout=5m\s+2\s+\$0\.5000\s+2026-12-10 08:00/);
});

test('session close moves a session to closed and keeps it listed; an unknown agent is refused', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  passport('solo', { sessions: { main: { backend: 'claude', calls: 1, cost_usd: 0, last_used: '' }, side: { backend: 'claude', calls: 0, cost_usd: 0, last_used: '' } } });
  setArgs(['close', 'solo', 'side']);
  capture(() => sessionCmd.cmdSession('close'));
  assert.equal(JSON.parse(readFileSync(join(agents, '_meta', 'solo', 'passport.json'), 'utf8')).sessions.side.state, 'closed');
  setArgs(['close', 'ghost', 'main']);
  assert.throws(() => sessionCmd.cmdSession('close'), (e) => e.code === 3);
});
