// Area request rules, in process (no spawned engine): decider rules, refusals that record nothing,
// recording, list visibility, approval (owner and senior), limit re-checks, failed births, refusal.
// Lives under e2e/lifecycle because unit/lifecycle is at its entry limit (7 entries); the spawned
// end-to-end cases are in area-cli.test.js, same folder. Births use an injected backend
// (birth.setBirthDeps), so nothing runs a paid call.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-area-rules-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const SRC = '../../../../skills/agent-new/assets/lib';
const state = await import(`${SRC}/foundation/state.js`);
const meta = await import(`${SRC}/coordination/meta.js`);
const birth = await import(`${SRC}/lifecycle/birth.js`);
const format = await import(`${SRC}/coordination/format.js`);
const request = await import(`${SRC}/lifecycle/area/request.js`);
const decide = await import(`${SRC}/lifecycle/area/decide.js`);
const list = await import(`${SRC}/lifecycle/area/list.js`);
const store = await import(`${SRC}/lifecycle/area/store.js`);
const args = state.args;

after(() => birth.setBirthDeps());

const AGENT = (name) => ({ agent: name, via: 'env' });

// Sets the parsed argv the commands read: positional operands and flags, keeping the tree location.
function setArgs(positional, flags = {}) {
  for (const key of Object.keys(args)) {
    if (!['_', 'agents-root', 'cwd'].includes(key)) delete args[key];
  }
  args._ = positional;
  Object.assign(args, flags);
}

// The exit code a call dies with (null when it returned normally).
function exitOf(fn) {
  try { fn(); } catch (error) { return { code: error.code, message: error.message }; }
  return null;
}

function capture(fn) {
  const lines = [];
  const log = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try { fn(); } finally { console.log = log; }
  return lines.join('\n');
}

function node(address, extra = {}) {
  const i = address.lastIndexOf('/');
  const parent = i === -1 ? null : address.slice(0, i);
  meta.writeMeta(address, {
    address, role: `role of ${address}`, parent, children: [], contacts: [], limits: {}, pending_requests: [],
    state: 'live',
    ledger: { calls: 1, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 },
    sessions: {
      main: {
        id: `${address}-session`, title: 'main', backend: 'claude', created: '2026-12-09T00:00:00.000Z',
        last_used: '2026-12-09T00:00:00.000Z', calls: 1, cost_usd: 0, unknown_cost_calls: 0,
        last_cache_read_tokens: 0, failed_calls: 0, history: [], state: 'open',
      },
    },
    ...extra,
  });
}

function config(extra) {
  // New-format seeding: meta.writeConfig writes config.ktav (+ private local.ktav
  // for policy/prompt_retention) and the tracked format fence.
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, ...extra });
}

// Every prompt copy in a node's private journal, as text.
function promptCopies(address) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.md')) found.push(readFileSync(path, 'utf8'));
    }
  };
  walk(join(agentsRoot, '_meta', ...address.split('/'), 'prompt-journal'));
  return found;
}

function pendingOf(address) {
  return meta.readMeta(address).pending_requests;
}

// A backend double that answers a birth without any call.
function bornBy(result) {
  birth.setBirthDeps({ backendCall: () => result });
}
const BORN = { isError: false, result: 'born', sessionId: 'born-session', costUsd: 0.5, costAvailable: true };

test('the area commands are wired: flags, reach and the wake gate', () => {
  assert.deepEqual(state.COMMAND_FLAGS.delegate.area, ['role', 'model', 'effort', 'from', 'reason', 'backend', 'backend-opt', 'json', 'handoff', 'topic', 'overview', 'boundaries', 'notes', 'operation']);
  assert.deepEqual(state.COMMAND_FLAGS.area.approve, ['model', 'effort', 'backend', 'backend-opt', 'handoff']);
  assert.deepEqual(Object.keys(state.COMMAND_FLAGS.area).sort(), ['approve', 'handoff', 'list', 'refuse', 'return']);
  assert.deepEqual(state.reachOf('delegate', 'area', { _: ['area', 'x/y'] }), { verb: 'delegate area', address: 'x/y', mode: 'strict' });
  assert.equal(state.reachOf('area', 'approve', { _: ['approve', 'x/y'] }).mode, 'strict');
  assert.equal(state.reachOf('area', 'list', { _: ['list'] }).mode, 'self');
  assert.equal(format.wakesANode('area', 'approve'), true);
  assert.equal(format.wakesANode('area', 'list'), false);
  assert.equal(format.ENGINE_FORMAT_VERSION, 7);
  assert.equal(format.MIGRATION_STEPS.at(-1).from, format.ENGINE_FORMAT_VERSION - 1);
  assert.equal(format.MIGRATION_STEPS.at(-1).to, format.ENGINE_FORMAT_VERSION);
  assert.equal(format.refuseWakeOnOldTree('area', 'list', { readFormat: () => 3, hasNodes: () => true }), undefined);
  assert.equal(exitOf(() => format.refuseWakeOnOldTree('area', 'approve', { readFormat: () => 3, hasNodes: () => true })).code, 1);
});

test('decider rules: the owner always; an agent only as the direct senior, never its own request', () => {
  node('dr'); node('dr/c'); node('dr/c/leaf'); node('dr/d');
  assert.equal(store.assertMayDecide(null, 'dr/c/leaf', 'approve'), 'dr/c');
  assert.equal(store.assertMayDecide(AGENT('dr'), 'dr/c/leaf', 'approve'), 'dr/c');
  assert.equal(exitOf(() => store.assertMayDecide(AGENT('dr/c'), 'dr/c/leaf', 'approve'))?.code, 1);
  assert.equal(exitOf(() => store.assertMayDecide(AGENT('dr/d'), 'dr/c/leaf', 'approve'))?.code, 1);
  assert.equal(exitOf(() => store.assertMayDecide(AGENT('dr'), 'dr', 'refuse'))?.code, 1);
});

test('delegate area refuses what new would refuse, and records nothing', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('rf'); node('rf/c');
  setArgs(['area', 'rf/z'], { role: 'r' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: null }))?.code, 1, 'owner');
  setArgs(['area', 'rf/c/x'], { role: 'r' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 1, 'not a direct child');
  setArgs(['area', 'rf/z']);
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 1, 'no role');
  setArgs(['area', 'rf/c'], { role: 'r' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 1, 'exists');
  setArgs(['area', 'rf/z'], { role: 'r', from: 'rf/c' });
  config({ depth_max: 1 });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 2, 'depth_max');
  config({ depth_max: 4, fanout_max: 1 });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 2, 'fanout_max (rf/c counts)');
  config({ depth_max: 4, fanout_max: 6 });
  node('rf/r', { state: 'retired' });
  setArgs(['area', 'rf/r/x'], { role: 'r' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf/r') }))?.code, 6, 'retired parent');
  node('other');
  setArgs(['area', 'rf/z'], { role: 'r', from: 'other' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rf') }))?.code, 1, 'charter source outside the subtree');
  assert.deepEqual(pendingOf('rf'), []);
  assert.deepEqual(pendingOf('rf/r'), []);
});

test('a valid request is recorded in the requester passport, journaled, and exits 5', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('rq');
  setArgs(['area', 'rq/n'], { role: 'parser', model: 'sonnet', effort: 'medium', reason: 'load' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rq') }))?.code, 5);
  const [entry] = pendingOf('rq');
  assert.equal(entry.kind, 'area');
  assert.equal(entry.address, 'rq/n');
  assert.equal(entry.role, 'parser');
  assert.equal(entry.model, 'sonnet');
  assert.equal(entry.effort, 'medium');
  assert.equal(entry.source, null);
  assert.equal(entry.reason, 'load');
  assert.equal(entry.requester, 'rq');
  assert.equal(typeof entry.time, 'string');
  const copies = promptCopies('rq').join('\n');
  assert.match(copies, /^- kind: area_request$/m);
  assert.match(copies, /^- to: user$/m, 'a top-level requester is answered by the user');
  assert.match(copies, /^- chain: rq$/m);
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rq') }))?.code, 1, 'a second request for the same address');
});

// Removes every pending area request in the shared sandbox (limit requests stay). The owner's view is
// tree-wide, so this test starts from an empty set instead of depending on the requests earlier tests left.
function clearAreaRequests() {
  for (const address of meta.walkMeta('', 'passport.json')) {
    const passport = meta.readMeta(address);
    const before = passport.pending_requests || [];
    const kept = before.filter((r) => r.kind !== 'area');
    if (kept.length !== before.length) {
      passport.pending_requests = kept;
      meta.writeMeta(address, passport);
    }
  }
}

test('area list: an agent sees its own and its direct children\'s requests; the owner sees all', () => {
  clearAreaRequests();
  config({ depth_max: 4, fanout_max: 6 });
  node('ls'); node('ls/c'); node('ls/c/leaf'); node('ls/d');
  setArgs(['area', 'ls/e'], { role: 'e' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('ls') }))?.code, 5);
  setArgs(['area', 'ls/c/n1'], { role: 'n1' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('ls/c') }))?.code, 5);
  setArgs(['area', 'ls/c/leaf/n2'], { role: 'n2' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('ls/c/leaf') }))?.code, 5);

  setArgs(['list'], { json: true });
  const own = JSON.parse(capture(() => list.cmdAreaList({ caller: AGENT('ls') })));
  assert.equal(own.schema, 1);
  assert.deepEqual(own.requests.map((r) => r.address).sort(), ['ls/c/n1', 'ls/e']);
  assert.equal(own.requests.find((r) => r.address === 'ls/c/n1').may_decide, true);
  assert.equal(own.requests.find((r) => r.address === 'ls/e').may_decide, false);

  const leafView = JSON.parse(capture(() => list.cmdAreaList({ caller: AGENT('ls/d') })));
  assert.deepEqual(leafView.requests, []);

  const all = JSON.parse(capture(() => list.cmdAreaList({ caller: null })));
  assert.deepEqual(all.requests.map((r) => r.address).sort(), ['ls/c/leaf/n2', 'ls/c/n1', 'ls/e']);
  assert.ok(all.requests.every((r) => r.may_decide === true));
});

test('approval by the owner births the node under the requester and removes the request', () => {
  config({ depth_max: 4, fanout_max: 6 });
  bornBy(BORN);
  node('ap');
  setArgs(['area', 'ap/n'], { role: 'helper' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('ap') }))?.code, 5);
  setArgs(['approve', 'ap/n']);
  decide.cmdArea({ caller: null });
  const born = meta.readMeta('ap/n');
  assert.equal(born.parent, 'ap');
  assert.equal(born.role, 'helper');
  assert.equal(born.born_from, 'new');
  assert.deepEqual(pendingOf('ap'), []);
  const copies = promptCopies('ap').join('\n');
  assert.match(copies, /^- kind: area_decision$/m);
  assert.match(copies, /Outcome: approved/);
  birth.setBirthDeps();
});

test('approval by the senior agent uses the internal birth path; the requester cannot approve its own request', () => {
  config({ depth_max: 4, fanout_max: 6 });
  bornBy(BORN);
  node('sn'); node('sn/m');
  setArgs(['area', 'sn/m/n'], { role: 'x' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('sn/m') }))?.code, 5);
  setArgs(['approve', 'sn/m/n']);
  assert.equal(exitOf(() => decide.cmdArea({ caller: AGENT('sn/m') }))?.code, 1, 'own request');
  decide.cmdArea({ caller: AGENT('sn') });
  assert.equal(meta.readMeta('sn/m/n').parent, 'sn/m');
  assert.deepEqual(pendingOf('sn/m'), []);
  birth.setBirthDeps();
});

test('approval re-checks the limits: a lowered depth_max refuses it and keeps the request', () => {
  config({ depth_max: 4, fanout_max: 6 });
  birth.setBirthDeps({ backendCall: () => { throw new Error('backend must not run'); } });
  node('lm');
  setArgs(['area', 'lm/n'], { role: 'n' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('lm') }))?.code, 5);
  config({ depth_max: 1 });
  setArgs(['approve', 'lm/n']);
  assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 2);
  assert.equal(pendingOf('lm').length, 1);
  assert.equal(meta.readMeta('lm/n'), null);
  config({ depth_max: 4 });
  birth.setBirthDeps();
});

test('a failed birth leaves the request pending and creates no node', () => {
  config({ depth_max: 4, fanout_max: 6 });
  bornBy({ ...BORN, isError: true, result: 'stub failed' });
  node('fb');
  setArgs(['area', 'fb/n'], { role: 'n' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('fb') }))?.code, 5);
  setArgs(['approve', 'fb/n']);
  assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 4);
  assert.equal(pendingOf('fb').length, 1);
  assert.equal(meta.readMeta('fb/n'), null);
  birth.setBirthDeps();
});

test('refusal removes the request, journals the decision, and creates no node', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('rj');
  setArgs(['area', 'rj/n'], { role: 'n' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('rj') }))?.code, 5);
  setArgs(['refuse', 'rj/n'], { reason: 'not needed' });
  decide.cmdArea({ caller: null });
  assert.deepEqual(pendingOf('rj'), []);
  assert.equal(meta.readMeta('rj/n'), null);
  const copies = promptCopies('rj').join('\n');
  assert.match(copies, /^- kind: area_decision$/m);
  assert.match(copies, /Reason: not needed. Outcome: refused/);
  setArgs(['approve', 'rj/zz']);
  assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 3, 'no pending request');
});

test('depth_max boundary: a node at exactly depth_max is allowed, one deeper is refused', () => {
  config({ depth_max: 2, fanout_max: 6 });
  node('db');
  setArgs(['area', 'db/x'], { role: 'x' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('db') }))?.code, 5, 'depth 2 of 2');
  node('db/x');
  setArgs(['area', 'db/x/y'], { role: 'y' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('db/x') }))?.code, 2, 'depth 3 of 2');
  config({ depth_max: 4 });
});

// Backend choice and the acknowledgement, plus the text and JSON faces of the area commands (in process).
const backend = await import(`${SRC}/lifecycle/area/backend.js`);
// rush and codex load for the policy-keys check (no call is made: the backend modules are only imported).
await state.discoverBackends('new');

test('backend.mainSessionOf: the main session backend and options, with the owner acknowledgement removed', () => {
  node('bk', { sessions: { main: { backend: 'rush', backendOpts: { timeout: '5m', 'policy-unenforced': 'ack' } } }, model: 'rush-m' });
  assert.deepEqual(backend.mainSessionOf('bk'), { backendName: 'rush', backendOpts: { timeout: '5m' }, model: 'rush-m' });
  node('bk2', { sessions: undefined });
  assert.deepEqual(backend.mainSessionOf('bk2'), { backendName: 'claude', backendOpts: {}, model: null });
});

test('backend.backendFlags: explicit options replace the inherited ones; inherited ones need the same backend', () => {
  const base = { backendName: 'claude', backendOpts: { timeout: '9m' } };
  setArgs(['x'], {});
  assert.deepEqual(backend.backendFlags(base), { backendName: 'claude', backendOpts: { timeout: '9m' }, ackGiven: false });
  setArgs(['x'], { backend: 'rush' });
  assert.deepEqual(backend.backendFlags(base), { backendName: 'rush', backendOpts: {}, ackGiven: false });
  const saved = process.argv;
  process.argv = [...saved, '--backend-opt', 'timeout=2m', '--backend-opt', 'policy-unenforced=ack'];
  try {
    assert.deepEqual(backend.backendFlags(base), { backendName: 'rush', backendOpts: { timeout: '2m', 'policy-unenforced': 'ack' }, ackGiven: true });
  } finally {
    process.argv = saved;
  }
});

test('backend.requestModel: a Claude id by default; another backend needs its own model unless the requester runs it', () => {
  setArgs(['x'], {});
  assert.equal(backend.requestModel({ backendName: 'claude', base: { backendName: 'rush', model: 'rush-m' } }), 'claude-haiku-4-5');
  assert.equal(backend.requestModel({ backendName: 'rush', base: { backendName: 'rush', model: 'rush-m' } }), 'rush-m');
  setArgs(['x'], { model: 'gpt-x' });
  assert.equal(backend.requestModel({ backendName: 'codex', base: { backendName: 'claude', model: null } }), 'gpt-x');
  setArgs(['x'], {});
  assert.equal(exitOf(() => backend.requestModel({ backendName: 'codex', base: { backendName: 'claude', model: null } }))?.code, 1);
  assert.equal(exitOf(() => backend.requestModel({ backendName: 'rush', base: { backendName: 'rush', model: null } }))?.code, 1);
});

test('backend.approvalModel: the request model, the Claude default when the backend changes to claude, and --model otherwise', () => {
  const pending = { backend: 'rush', model: 'rush-m' };
  setArgs(['x'], {});
  assert.equal(backend.approvalModel({ backendName: 'rush', pending }), 'rush-m');
  assert.equal(backend.approvalModel({ backendName: 'claude', pending }), 'claude-haiku-4-5');
  assert.equal(exitOf(() => backend.approvalModel({ backendName: 'codex', pending }))?.code, 1);
  setArgs(['x'], { model: 'gpt-x' });
  assert.equal(backend.approvalModel({ backendName: 'codex', pending }), 'gpt-x');
});

test('backend.refuseAckInRequest and refuseAgentAck: the owner decides the acknowledgement; an agent is refused with the keys named', () => {
  assert.equal(backend.refuseAckInRequest(false), undefined);
  assert.equal(exitOf(() => backend.refuseAckInRequest(true))?.code, 1);
  assert.equal(backend.refuseAgentAck(null, 'rush'), undefined, 'the owner may pass it');
  const refused = exitOf(() => backend.refuseAgentAck(AGENT('lead'), 'rush'));
  assert.equal(refused.code, 1);
  assert.match(refused.message, /restrictive keys agent_engine, agent_push, initiative that rush cannot enforce/);
  const partial = exitOf(() => backend.refuseAgentAck(AGENT('lead'), 'claude'));
  assert.match(partial.message, /restrictive keys initiative that claude cannot enforce/);
});

test('area decide: a verb other than approve or refuse is a usage error', () => {
  setArgs(['bogus', 'x/y']);
  assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 1);
});

test('area list text: an empty view names the address; a view with requests shows the backend and the decide hint', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('lst');
  setArgs(['list', 'lst']);
  assert.match(capture(() => list.cmdAreaList({ caller: null })), /No pending area requests for "lst" or its direct children\./);

  setArgs(['area', 'lst/kid'], { role: 'listed', reason: 'show', backend: 'rush', model: 'rush-m' });
  assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('lst') }))?.code, 5);

  setArgs(['list', 'lst']);
  const owner = capture(() => list.cmdAreaList({ caller: null }));
  assert.match(owner, /lst\/kid: requested by lst \(senior: the user\), role "listed", backend rush, model rush-m/);
  assert.match(owner, /decide: node "<ENGINE>" area approve lst\/kid --cwd "<PROJECT>" \| node "<ENGINE>" area refuse lst\/kid --reason "\.\.\." --cwd "<PROJECT>"/);
  const senior = capture(() => list.cmdAreaList({ caller: AGENT('lst') }));
  assert.doesNotMatch(senior, /decide:/, 'lst is the requester, not the senior: no decide hint for it');
});

test('area request --json: one document carrying the pending request, with the backend fields; the text form names the decider', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('jsn');
  setArgs(['area', 'jsn/child'], { role: 'json', json: true });
  const out = capture(() => assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('jsn') }))?.code, 5));
  const doc = JSON.parse(out);
  assert.equal(doc.schema, 1);
  assert.equal(doc.exit, 5);
  assert.equal(doc.pending_request.backend, 'claude');
  assert.deepEqual(doc.pending_request.backend_opts, {});
  assert.deepEqual(doc.chain, ['jsn']);

  setArgs(['area', 'jsn/text'], { role: 'text' });
  const text = capture(() => assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('jsn') }))?.code, 5));
  assert.match(text, /Request recorded, area NOT created\. the user decides: approve with node "\$AGENT_TREE_ENGINE" area approve jsn\/text/);
});

test('area request --json: a stderr line the request wrote (a copy that cannot be made) is kept in warnings', () => {
  config({ depth_max: 4, fanout_max: 6, prompt_retention: 'tracked' });
  node('wrn');
  mkdirSync(join(agentsRoot, 'wrn'), { recursive: true });
  writeFileSync(join(agentsRoot, 'wrn', 'prompts'), 'a file where the prompts folder belongs');
  setArgs(['area', 'wrn/kid'], { role: 'warned', json: true });
  const out = capture(() => assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('wrn') }))?.code, 5));
  const doc = JSON.parse(out);
  assert.equal(doc.exit, 5);
  assert.ok(doc.warnings.some((line) => /prompt journal: no copy written on wrn/.test(line)), JSON.stringify(doc.warnings));
});

test('new, delegate area and legacy area approval refuse reserved child names against populated memory', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('mem');
  const memDir = join(agentsRoot, 'mem');
  mkdirSync(join(memDir, 'notes'), { recursive: true });
  writeFileSync(join(memDir, 'notes', 'keep.md'), 'precious notes');
  mkdirSync(join(memDir, 'tasks'), { recursive: true });
  writeFileSync(join(memDir, 'tasks', 'open.md'), 'open brief');
  mkdirSync(join(memDir, 'prompts'), { recursive: true });
  writeFileSync(join(memDir, 'prompts', 'keep.md'), 'prompt copy');
  writeFileSync(join(memDir, 'charter.md'), '# contract');
  writeFileSync(join(memDir, 'preamble.md'), 'Rule');
  writeFileSync(join(memDir, 'node.json'), '{}');
  mkdirSync(join(memDir, '.git'), { recursive: true });
  writeFileSync(join(memDir, '.gitignore'), '*.tmp-*\n');
  const promptCount = promptCopies('mem').length;
  let calls = 0;
  birth.setBirthDeps({ backendCall: () => { calls++; throw new Error('backend must not run'); } });
  try {
    for (const name of ['notes', 'TASKS', 'Prompts', 'Charter.MD', 'PREAMBLE.md', 'node.json', '.GIT', '.gitignore']) {
      const spec = {
        address: `mem/${name}`, role: 'x', model: 'claude-haiku-4-5', effort: 'low', forkFrom: null,
        backendName: 'claude', backendOpts: {}, limits: {}, policyArgv: [],
      };
      assert.equal(exitOf(() => birth.birthNode(spec))?.code, 1, `new ${name}`);
      setArgs(['area', `mem/${name}`], { role: 'x' });
      assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('mem') }))?.code, 1, `delegate area ${name}`);
    }
    assert.equal(calls, 0, 'no backend ran');
    assert.deepEqual(pendingOf('mem'), [], 'no request recorded');
    assert.equal(promptCopies('mem').length, promptCount, 'no prompt copy written');
    assert.equal(meta.readMeta('mem/notes'), null);
    assert.equal(existsSync(join(agentsRoot, '_meta', 'mem', 'notes')), false, 'no meta dir for refused child');
    assert.equal(readFileSync(join(memDir, 'notes', 'keep.md'), 'utf8'), 'precious notes');

    meta.updateMeta('mem', (m) => {
      m.pending_requests = [{
        kind: 'area', address: 'mem/notes', role: 'legacy', model: 'claude-haiku-4-5', effort: 'low',
        source: null, reason: 'legacy pending request', time: '2026-12-09T00:00:00.000Z', requester: 'mem',
        backend: 'claude', backend_opts: {},
      }];
    });
    setArgs(['approve', 'mem/notes']);
    assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 1, 'legacy approval refused');
    assert.equal(pendingOf('mem').length, 1, 'legacy request stays pending');
    assert.equal(meta.readMeta('mem/notes'), null);
    assert.equal(existsSync(join(agentsRoot, '_meta', 'mem', 'notes')), false);
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(memDir, 'notes', 'keep.md'), 'utf8'), 'precious notes');
  } finally {
    birth.setBirthDeps();
  }
});

test('all birth routes refuse a safe child beneath a legacy collided ancestor', () => {
  config({ depth_max: 4, fanout_max: 6 });
  node('legacy');
  node('legacy/notes');
  let calls = 0;
  birth.setBirthDeps({ backendCall: () => { calls++; throw new Error('must not call backend'); } });
  try {
    const spec = {
      address: 'legacy/notes/worker', role: 'worker', model: 'claude-haiku-4-5', effort: 'low', forkFrom: null,
      backendName: 'claude', backendOpts: {}, limits: {}, policyArgv: [],
    };
    assert.equal(exitOf(() => birth.birthNode(spec))?.code, 1, 'new');

    setArgs(['area', 'legacy/notes/worker'], { role: 'worker' });
    assert.equal(exitOf(() => request.cmdDelegateArea({ caller: AGENT('legacy/notes') }))?.code, 1, 'delegate area');
    assert.deepEqual(pendingOf('legacy/notes'), [], 'delegate records no pending request');

    meta.updateMeta('legacy/notes', (m) => {
      m.pending_requests = [{
        kind: 'area', address: 'legacy/notes/worker', role: 'worker', model: 'claude-haiku-4-5', effort: 'low',
        source: null, reason: 'legacy pending request', time: '2026-12-09T00:00:00.000Z', requester: 'legacy/notes',
        backend: 'claude', backend_opts: {},
      }];
    });
    setArgs(['approve', 'legacy/notes/worker']);
    assert.equal(exitOf(() => decide.cmdArea({ caller: null }))?.code, 1, 'area approve');
    assert.equal(pendingOf('legacy/notes').length, 1, 'legacy request stays pending');
    assert.equal(calls, 0, 'no backend calls');
    assert.equal(meta.readMeta('legacy/notes/worker'), null, 'no worker passport');
  } finally {
    birth.setBirthDeps();
  }
});
