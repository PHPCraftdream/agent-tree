// Installed engine (§14, #96): the CLI works with no MCP configured, and the `mcp`
// server process speaks over stdio for as long as its input stays open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInstaller, tempRoot } from '../../helpers/installer/fixtures.js';
import {
  ID_A, INITIALIZE, INITIALIZED, cleanEnv, runEngine, toolCall, writeTree,
} from '../../helpers/interface/mcp.js';

function installed(t) {
  const project = tempRoot(t, 'agent-tree-mcp-e2e-');
  const install = runInstaller(['install', '--cwd', project], project);
  assert.equal(install.status, 0, install.stderr);
  writeTree(project);
  return { project, engine: join(project, '.claude', 'skills', 'agent-new', 'assets', 'agent-tree.js') };
}

function startServer(t, engine, project, { cwd = project, flags = [] } = {}) {
  const child = spawn(process.execPath, [engine, 'mcp', ...flags, '--cwd', project], {
    cwd, env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  const replies = [];
  const waiting = [];
  let buffered = '';
  let errors = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { errors += chunk; });
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const message = JSON.parse(buffered.slice(0, at)); // stdout carries protocol messages only
      buffered = buffered.slice(at + 1);
      assert.equal(message.jsonrpc, '2.0');
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(message); else replies.push(message);
    }
  });
  const closed = new Promise((resolve) => child.on('close', (code) => {
    for (const waiter of waiting.splice(0)) waiter.reject(new Error(`server exited ${code}: ${errors}`));
    resolve(code);
  }));
  const next = () => (replies.length
    ? Promise.resolve(replies.shift())
    : new Promise((resolve, reject) => waiting.push({ resolve, reject })));
  const write = (data) => child.stdin.write(data);
  const ask = (message) => { write(`${JSON.stringify(message)}\n`); return next(); };
  const end = async () => { child.stdin.end(); return { code: await closed, errors, rest: buffered, replies }; };
  return { write, ask, next, end };
}

test('the installed CLI needs no MCP, and installing connects nothing', (t) => {
  const { project, engine } = installed(t);
  const saved = runEngine(['checkpoint', 'save', '--area', 'coord', '--goal', 'g', '--cwd', project], { cwd: project, engine });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /Checkpoint save: published/);
  for (const file of ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json']) {
    assert.equal(existsSync(join(project, file)), false, file);
  }
});

test('one server process over stdio: lifecycle, broken input, writes and a manual edit', async (t) => {
  const { project, engine } = installed(t);
  const server = startServer(t, engine, project, { flags: ['--owner'] });

  assert.equal((await server.ask(INITIALIZE)).result.protocolVersion, '2025-11-25');
  server.write(`${JSON.stringify(INITIALIZED)}\n`);

  // Two messages in one write, then one message in two writes, cut inside a UTF-8 character.
  server.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  assert.deepEqual([(await server.next()).id, (await server.next()).id], [1, 2]);
  const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 'ю', method: 'ping' })}\n`);
  const cut = bytes.indexOf(0xd1) + 1;
  server.write(bytes.subarray(0, cut));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  server.write(bytes.subarray(cut));
  assert.equal((await server.next()).id, 'ю');

  assert.equal((await server.ask('not an object')).error.code, -32600);
  server.write('{broken\n');
  assert.equal((await server.next()).error.code, -32700);
  server.write(`"${'x'.repeat(4 * 1024 * 1024)}"\n`);
  assert.match((await server.next()).error.message, /exceeds/);
  assert.equal((await server.ask({ jsonrpc: '2.0', id: 3, method: 'no/such' })).error.code, -32601);
  assert.equal((await server.ask(toolCall(4, 'Read', {}))).error.code, -32602);
  assert.equal((await server.ask({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).result.tools.length, 14);

  const note = { area: 'coord', id: ID_A, key: 'alpha', kind: 'note', body: '# A\n' };
  const first = (await server.ask(toolCall(6, 'knowledge_save', note))).result;
  assert.equal(first.structuredContent.outcome, 'success', JSON.stringify(first));
  appendFileSync(join(project, '.agents', 'coord', 'notes', 'alpha.md'), 'by hand\n');
  const stale = (await server.ask(toolCall(7, 'knowledge_save', {
    ...note, body: '# B\n', expected_revision: first.structuredContent.result.document.revision,
  }))).result;
  assert.equal(stale.structuredContent.reason_code, 'knowledge_revision_conflict');
  assert.match(readFileSync(join(project, '.agents', 'coord', 'notes', 'alpha.md'), 'utf8'), /by hand/);

  const done = await server.end();
  assert.deepEqual(done, { code: 0, errors: '', rest: '', replies: [] });
});

test('a server started inside a cell writes as that agent', async (t) => {
  const { project, engine } = installed(t);
  const server = startServer(t, engine, project, { cwd: join(project, '.agents', 'coord', 'child') });
  await server.ask(INITIALIZE);
  const refused = (await server.ask(toolCall(1, 'checkpoint_save', { area: 'coord', goal: 'g' }))).result;
  assert.equal(refused.structuredContent.reason_code, 'checkpoint_save_forbidden');
  const own = (await server.ask(toolCall(2, 'checkpoint_save', { goal: 'g' }))).result;
  assert.equal(own.structuredContent.result.area, 'coord/child');
  assert.equal((await server.end()).code, 0);
});

test('the server refuses to start without a stated identity, for a forged caller or with an output format', (t) => {
  const { project, engine } = installed(t);
  const forged = runEngine(['mcp', '--cwd', project], { cwd: project, engine, env: { AGENT_TREE_CALLER: 'ghost' } });
  assert.equal(forged.status, 1);
  assert.equal(forged.stdout, '');
  assert.match(forged.stderr, /does not name an existing agent/);
  const start = (flags, env = {}, cwd = project) => {
    const out = runEngine(['mcp', ...flags, '--cwd', project], {
      cwd, engine, env, input: `${JSON.stringify(INITIALIZE)}\n`,
    });
    assert.equal(out.status, 1, out.stderr);
    assert.equal(out.stdout, '', 'refused before initialize is answered');
    return out.stderr;
  };
  const anonymous = start([]);
  assert.match(anonymous, /set AGENT_TREE_CALLER="<address>" in this server's configuration/);
  assert.match(anonymous, /add --owner/);
  assert.match(start(['--owner'], { AGENT_TREE_CALLER: 'coord' }), /does not raise rights.*agent "coord".*AGENT_TREE_CALLER/);
  assert.match(start(['--owner'], {}, join(project, '.agents', 'coord')), /does not raise rights.*working directory/);
  const formatted = runEngine(['mcp', '--cwd', project, '--output-format', 'json-v2'], { cwd: project, engine });
  assert.equal(formatted.status, 1);
  assert.equal(JSON.parse(formatted.stdout).command, 'mcp');
});
