// Fixtures for the MCP tests: a format-7 tree written directly (no model, no git)
// and the two ways in: one CLI command, or one server session over stdio.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeKtavTreeConfig } from '../lifecycle/fixture.js';

export const ENGINE = fileURLToPath(new URL('../../../../skills/agent-new/assets/agent-tree.js', import.meta.url));
export const BRIEF = '2026-12-22-0900-alpha.md';
export const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
export const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
export const ID_D = 'doc-44444444-4444-4444-8444-444444444444';

export const INITIALIZE = {
  jsonrpc: '2.0', id: 'init', method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};
export const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
export const toolCall = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

// Nodes coord, coord/child and other; coord has one open brief.
export function writeTree(project) {
  const agents = join(project, '.agents');
  writeKtavTreeConfig(agents, { portable: { cell_commits: 'off' } });
  for (const address of ['coord', 'coord/child', 'other']) {
    const meta = join(agents, '_meta', ...address.split('/'));
    const cell = join(agents, ...address.split('/'));
    mkdirSync(meta, { recursive: true });
    mkdirSync(cell, { recursive: true });
    writeFileSync(join(meta, 'passport.json'), '{"sessions":{}}\n');
    writeFileSync(join(cell, 'charter.md'), `# ${address}\n`);
  }
  mkdirSync(join(agents, 'coord', 'tasks'));
  writeFileSync(join(agents, 'coord', 'tasks', BRIEF), 'brief body secret-BRIEF\n');
  return agents;
}

export function tempProject(t) {
  const project = mkdtempSync(join(tmpdir(), 'agent-tree-mcp-'));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  writeTree(project);
  return project;
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.AGENT_TREE_CALLER;
  return { ...env, ...extra };
}

export function runEngine(args, { cwd, input = '', env = {}, engine = ENGINE }) {
  return spawnSync(process.execPath, [engine, ...args], {
    cwd, input, encoding: 'utf8', windowsHide: true, env: cleanEnv(env), timeout: 60_000,
  });
}

// One server session: initialize, the calls, end of input. Returns responses by id.
export function mcpSession(project, calls, { env = {}, engine = ENGINE } = {}) {
  const input = [INITIALIZE, INITIALIZED, ...calls].map((message) => `${JSON.stringify(message)}\n`).join('');
  const out = runEngine(['mcp', '--cwd', project], { cwd: project, input, env, engine });
  assert.equal(out.status, 0, out.stderr);
  const responses = out.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return new Map(responses.map((response) => [response.id, response]));
}

export function mcpCall(project, name, args, options) {
  return mcpSession(project, [toolCall(1, name, args)], options).get(1).result;
}

// Every published file of the tree (private _meta excluded), by relative path.
export function portableFiles(project) {
  const files = {};
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (prefix === '' && entry.name === '_meta') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = readFileSync(path, 'utf8');
    }
  };
  walk(join(project, '.agents'), '');
  return files;
}
