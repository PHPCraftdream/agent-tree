// JSON-RPC framing and MCP lifecycle of commands/mcp/protocol.js (§14, #96).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MESSAGE_BYTES, PROTOCOL_VERSIONS, createLineReader, createMessageHandler, errorResponse,
} from '../../../../../../skills/agent-new/assets/commands/mcp/protocol.js';

function reader(maxBytes) {
  const lines = [];
  let oversized = 0;
  const lineReader = createLineReader((line) => lines.push(line.toString('utf8')), () => { oversized += 1; }, maxBytes);
  return { lines, oversized: () => oversized, ...lineReader };
}

test('lines are reassembled across chunks and split when several arrive together', () => {
  const { lines, push, pending } = reader();
  const bytes = Buffer.from('{"a":"ю"}\n{"b":2}\r\n{"c"');
  const cut = bytes.indexOf(0xd1) + 1; // inside the two bytes of "ю"
  push(bytes.subarray(0, cut));
  assert.deepEqual(lines, []);
  assert.equal(pending(), true);
  push(bytes.subarray(cut));
  assert.deepEqual(lines, ['{"a":"ю"}', '{"b":2}\r']);
  assert.equal(pending(), true);
  push(Buffer.from(':3}\n\n'));
  assert.deepEqual(lines.slice(2), ['{"c":3}', '']);
  assert.equal(pending(), false);
});

test('an over-long line is reported once, dropped to its newline, and reading goes on', () => {
  const { lines, oversized, push, pending } = reader(8);
  push(Buffer.from('12345678\n'));
  push(Buffer.from('123456'));
  push(Buffer.from('789012'));
  push(Buffer.from('345'));
  assert.equal(oversized(), 1);
  assert.equal(pending(), true);
  push(Buffer.from('6\nok\n123456789\nend\n'));
  assert.deepEqual(lines, ['12345678', 'ok', 'end']);
  assert.equal(oversized(), 2);
  assert.equal(pending(), false);
  assert.equal(MAX_MESSAGE_BYTES, 4 * 1024 * 1024);
});

function handler(callTool = (name, args) => (name === 'known' ? { args } : null)) {
  const handle = createMessageHandler({
    serverInfo: { name: 'agent-tree', version: '0' }, listTools: () => [{ name: 'known' }], callTool,
  });
  return (message) => handle(Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)));
}
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

test('invalid input is answered with the JSON-RPC error codes', () => {
  const send = handler();
  assert.deepEqual(send('{nope'), errorResponse(null, -32700, 'Parse error: not valid JSON'));
  const binary = createMessageHandler({ serverInfo: {}, listTools: () => [], callTool: () => null });
  assert.equal(binary(Buffer.from([0x22, 0xff, 0x22])).error.code, -32700);
  for (const text of ['[]', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', 'null', '7']) {
    assert.deepEqual(send(text), errorResponse(null, -32600, 'Invalid Request'), text);
  }
  assert.deepEqual(send({ jsonrpc: '1.0', id: 3, method: 'ping' }), errorResponse(3, -32600, 'Invalid Request'));
  assert.deepEqual(send({ jsonrpc: '2.0', id: 'x', method: 5 }), errorResponse('x', -32600, 'Invalid Request'));
  assert.deepEqual(send({ jsonrpc: '2.0', id: null, method: 'ping' }), errorResponse(null, -32600, 'Invalid Request'));
  assert.deepEqual(send({ jsonrpc: '2.0', id: 4 }), errorResponse(4, -32600, 'Invalid Request'));
  assert.equal(send(request(5, 'resources/list')).error.code, -32601);
  assert.equal(send('   \r'), null);
});

test('notifications and client responses are never answered and never call a tool', () => {
  const called = [];
  const send = handler((name) => { called.push(name); return {}; });
  send(request(1, 'initialize', { protocolVersion: '2025-11-25' }));
  assert.equal(send({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'known' } }), null);
  assert.equal(send({ jsonrpc: '2.0', id: 9, result: {} }), null);
  assert.equal(send({ jsonrpc: '2.0', id: 9, error: { code: 1, message: 'x' } }), null);
  assert.deepEqual(called, []);
});

test('initialize negotiates the version and gates the tool methods', () => {
  const send = handler();
  assert.deepEqual(send(request(1, 'ping')), { jsonrpc: '2.0', id: 1, result: {} });
  for (const method of ['tools/list', 'tools/call']) assert.equal(send(request(2, method)).error.code, -32600);
  assert.equal(send(request(3, 'initialize')).error.code, -32602);
  assert.equal(send(request(3, 'initialize', { protocolVersion: 1 })).error.code, -32602);
  for (const version of PROTOCOL_VERSIONS) {
    assert.equal(send(request(4, 'initialize', { protocolVersion: version })).result.protocolVersion, version);
  }
  const fallback = send(request(5, 'initialize', { protocolVersion: '1999-01-01' })).result;
  assert.deepEqual(fallback, {
    protocolVersion: PROTOCOL_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'agent-tree', version: '0' },
  });
  assert.deepEqual(send(request(6, 'tools/list')).result, { tools: [{ name: 'known' }] });
});

test('tools/call checks its parameters and the tool name', () => {
  const send = handler();
  send(request(0, 'initialize', { protocolVersion: '2025-06-18' }));
  for (const params of [undefined, null, {}, { name: 1 }, { name: 'known', arguments: [] }, { name: 'known', arguments: null }]) {
    assert.equal(send(request(1, 'tools/call', params)).error.code, -32602, JSON.stringify(params));
  }
  assert.deepEqual(send(request(2, 'tools/call', { name: 'other' })), errorResponse(2, -32602, 'Unknown tool: other'));
  assert.deepEqual(send(request(3, 'tools/call', { name: 'known' })).result, { args: {} });
  assert.deepEqual(send(request(4, 'tools/call', { name: 'known', arguments: { a: 1 } })).result, { args: { a: 1 } });
});

test('an unexpected failure is an internal error without its message', () => {
  const send = handler(() => { throw new Error('secret detail'); });
  send(request(0, 'initialize', { protocolVersion: '2025-11-25' }));
  assert.deepEqual(send(request(1, 'tools/call', { name: 'known' })), errorResponse(1, -32603, 'Internal error'));
});
