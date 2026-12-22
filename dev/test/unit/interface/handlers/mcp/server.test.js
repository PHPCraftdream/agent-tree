// The `mcp` command in process (§14, #96): tool list, arguments, the stdout guard,
// state isolation and the dispatcher wiring. The tree location is fixed at import
// time, so process.argv is set before the engine modules load.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIEF, ID_A, ID_B, ID_D, INITIALIZE, portableFiles, toolCall, writeTree,
} from '../../../../helpers/interface/mcp.js';

const project = mkdtempSync(join(tmpdir(), 'agent-tree-mcp-unit-'));
after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
writeTree(project);
process.argv = [process.execPath, 'unit', 'mcp', '--cwd', project];
delete process.env.AGENT_TREE_CALLER;

const UP = '../../../../../../skills/agent-new/assets/';
const { cmdMcp, MCP_USAGE, SERVER_INFO } = await import(`${UP}commands/mcp/server.js`);
const { dispatch, dispatchCommand, defaultDispatchDeps } = await import(`${UP}commands/dispatch.js`);
const { EngineDie } = await import(`${UP}lib/foundation/state.js`);
const { parseMarkdownDocument } = await import(`${UP}markdown/index.js`);
const { applyManagedRegion } = await import(`${UP}lib/work/tasks/record.js`);

function server(options = {}) {
  const written = [];
  const noted = [];
  const input = new EventEmitter();
  const output = Object.assign(new EventEmitter(), { write(chunk) { written.push(String(chunk)); return true; } });
  const diagnostics = { write(chunk) { noted.push(String(chunk)); return true; } };
  cmdMcp({ parsedArgs: { _: [] }, dispatch, input, output, diagnostics, ...options });
  const raw = (text) => {
    const before = written.length;
    input.emit('data', Buffer.from(text));
    return written.slice(before).map((line) => JSON.parse(line));
  };
  const send = (message) => raw(`${JSON.stringify(message)}\n`)[0];
  let id = 0;
  const call = (name, args) => send(toolCall(id += 1, name, args)).result;
  return { input, output, written, noted, raw, send, call };
}

function ready(options) {
  const session = server(options);
  session.send(INITIALIZE);
  return session;
}

const VALID = {
  checkpoint_save: { area: 'coord', goal: 'g' },
  task_update: { address: 'coord', brief: 'alpha', goal: 'g' },
  knowledge_save: { area: 'coord', id: ID_A },
  knowledge_link: { area: 'coord', source: ID_A, target: ID_B },
  knowledge_archive: { area: 'coord', id: ID_A, superseded_by: ID_B },
  decision_record: { area: 'coord', id: ID_D, key: 'choice' },
};
const PREFIX = {
  checkpoint_save: 'checkpoint_save', task_update: 'task_update', knowledge_save: 'knowledge',
  knowledge_link: 'knowledge', knowledge_archive: 'knowledge', decision_record: 'decision',
};

test('tools/list offers exactly the write operations, with closed schemas', () => {
  const { send } = ready();
  const { tools } = send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  assert.deepEqual(tools.map((tool) => tool.name), Object.keys(VALID));
  for (const tool of tools) {
    const { inputSchema, description } = tool;
    assert.ok(description, tool.name);
    assert.equal(inputSchema.type, 'object');
    assert.equal(inputSchema.additionalProperties, false);
    for (const name of inputSchema.required) assert.ok(name in inputSchema.properties, `${tool.name}.${name}`);
    for (const [name, schema] of Object.entries(inputSchema.properties)) {
      assert.ok(schema.type && schema.description, `${tool.name}.${name}`);
      assert.ok(!['owner', 'agent', 'caller', 'path', 'cwd'].includes(name), `${tool.name}.${name}`);
    }
  }
});

test('each tool publishes through the CLI command and nothing leaks into the next call', () => {
  const { call } = ready();
  const argv = [...process.argv];
  const log = console.log;
  const ok = (name, args, reason) => {
    const result = call(name, args);
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.reason_code, reason);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(result.content.length, 1);
    return result.structuredContent.result;
  };
  const note = ok('knowledge_save', {
    area: 'coord', id: ID_A, key: 'alpha', kind: 'note', body: '# A\n', expected_revision: null,
    links: [], sources: ['src/a.js'], superseded_by: null, verified: null,
  }, 'knowledge_save_published');
  ok('knowledge_save', { area: 'coord', id: ID_B, key: 'beta', kind: 'note', body: '# B\n' }, 'knowledge_save_published');
  const linked = ok('knowledge_link',
    { area: 'coord', source: ID_A, target: ID_B, expected_revision: note.document.revision }, 'knowledge_link_published');
  ok('knowledge_archive',
    { area: 'coord', id: ID_A, superseded_by: ID_B, expected_revision: linked.document.revision }, 'knowledge_archive_published');
  ok('decision_record', { area: 'coord', id: ID_D, key: 'choice', body: '# D\n' }, 'decision_record_published');
  ok('task_update', {
    address: 'coord', brief: 'alpha', goal: 'g', criteria: ['a,b', 'c'], status: 'blocked', attempt: 'second',
  }, 'task_update_published');
  ok('checkpoint_save', { area: 'coord', goal: 'g', done: ['x'] }, 'checkpoint_save_published');

  const brief = parseMarkdownDocument(readFileSync(join(project, '.agents', 'coord', 'tasks', BRIEF), 'utf8'));
  assert.deepEqual(applyManagedRegion(brief.body, 'task', {}).fields.criteria, ['a,b', 'c'],
    'a list item with a comma stays one item');
  assert.deepEqual(process.argv, argv);
  assert.equal(console.log, log);
});

test('a value of the wrong type is refused like a CLI flag without a value', () => {
  const { call, send } = ready();
  const { tools } = send({ jsonrpc: '2.0', id: 'l', method: 'tools/list' }).result;
  const before = portableFiles(project);
  for (const tool of tools) {
    for (const [name, schema] of Object.entries(tool.inputSchema.properties)) {
      const wrong = schema.type === 'array' ? [5] : 5;
      const result = call(tool.name, { ...VALID[tool.name], [name]: wrong });
      const label = `${tool.name}.${name}`;
      assert.equal(result.isError, true, label);
      assert.equal(result.structuredContent.reason_code, `${PREFIX[tool.name]}_invalid_request`, label);
      assert.equal(result.structuredContent.outcome, 'pre_call_refusal', label);
      assert.ok(result.content[1].text.startsWith(`${tool.name} accepts only: `), label);
    }
  }
  for (const args of [{ body: null }, { verified: 'x' }, { verified: [] }, { links: 'a' }]) {
    assert.equal(call('knowledge_save', { ...VALID.knowledge_save, ...args }).structuredContent.reason_code,
      'knowledge_invalid_request', JSON.stringify(args));
  }
  assert.deepEqual(portableFiles(project), before);
});

test('owner, caller, path and every other unknown argument is refused, not ignored', () => {
  const { call } = ready();
  const before = portableFiles(project);
  for (const name of ['owner', 'agent', 'caller', 'path', 'cwd', 'agents_root', 'output_format', 'policy', 'constructor', '__proto__', 'body']) {
    const args = JSON.parse(`{"area":"coord","source":"${ID_B}","target":"${ID_A}",${JSON.stringify(name)}:"x"}`);
    const result = call('knowledge_link', args);
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.exit_code, 1, name);
    assert.equal(result.structuredContent.command, 'knowledge link', name);
    assert.match(result.content[1].text, /accepts only: area \(string\), source/);
  }
  assert.deepEqual(portableFiles(project), before);
});

test('a missing task operand is the CLI usage refusal', () => {
  const { call } = ready();
  for (const args of [{}, { address: 'coord' }, { brief: 'alpha' }]) {
    assert.equal(call('task_update', args).structuredContent.reason_code, 'task_update_invalid_request');
  }
});

test('the caller comes from the process, on every call', (t) => {
  const { call } = ready();
  t.after(() => { delete process.env.AGENT_TREE_CALLER; });
  process.env.AGENT_TREE_CALLER = 'coord/child';
  assert.equal(call('knowledge_save', { area: 'coord', id: ID_B, body: '# no\n' }).structuredContent.reason_code,
    'knowledge_forbidden');
  process.env.AGENT_TREE_CALLER = 'ghost';
  assert.equal(call('checkpoint_save', { area: 'coord', goal: 'g2' }).isError, true);
});

test('only protocol messages reach stdout while the server runs', () => {
  const { input, output, written, noted, raw, send } = server({ maxBytes: 64 });
  output.write('stray output\n');
  assert.deepEqual(written, []);
  assert.deepEqual(noted, ['stray output\n']);
  const [oversize] = raw(`${'x'.repeat(65)}\n`);
  assert.deepEqual(oversize.error, { code: -32600, message: 'Message exceeds 64 bytes' });
  assert.deepEqual(send({ jsonrpc: '2.0', id: 2, method: 'ping' }).result, {});
  assert.equal(send({ jsonrpc: '2.0', id: 3, method: 'tools/call' }).error.code, -32600);
  assert.deepEqual(raw('\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n'), []);
  output.emit('error', new Error('EPIPE'));
  input.emit('end');
  assert.equal(noted.length, 1, 'a clean end says nothing');
  output.write('restored\n');
  assert.equal(written.at(-1), 'restored\n');
});

test('an unknown tool is a protocol error and a cut message is dropped with a note', () => {
  const { input, noted, raw, send } = ready();
  assert.equal(send(toolCall(1, 'knowledge_move', {})).error.code, -32602);
  assert.deepEqual(raw('{"jsonrpc"'), []);
  input.emit('end');
  assert.deepEqual(noted, ['[agent-tree mcp] stdin closed inside a message; it was dropped\n']);
});

test('the dispatcher wires `mcp` and refuses operands, unknown flags and output formats', () => {
  const calls = [];
  const caller = { agent: null, via: 'owner' };
  const parsedArgs = { _: [] };
  dispatchCommand('mcp', undefined, parsedArgs, { caller, deps: { cmdMcp: (options) => calls.push(options) } });
  assert.deepEqual(calls, [{ parsedArgs, dispatch }]);
  assert.equal(defaultDispatchDeps.cmdMcp, cmdMcp);
  assert.throws(() => dispatchCommand('mcp', undefined, { _: [], json: true }, { caller }),
    (error) => error instanceof EngineDie && /Unknown flag --json/.test(error.message));
  for (const refused of [{ _: ['serve'] }, { _: [], 'output-format': 'json-v2' }]) {
    assert.throws(() => cmdMcp({ parsedArgs: refused, dispatch, input: {}, output: {}, diagnostics: {} }),
      (error) => error instanceof EngineDie && error.message === MCP_USAGE);
  }
});

test('the server reports the package version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../../../../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(SERVER_INFO, { name: 'agent-tree', version: pkg.version });
});
