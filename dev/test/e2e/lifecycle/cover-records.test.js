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
