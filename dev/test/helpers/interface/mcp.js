// Fixtures for the MCP tests: a format-7 tree written directly (no model, no git)
// and the two ways in: one CLI command, or one server session over stdio.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
  // Without an agent identity the server needs the owner stated.
  const owner = env.AGENT_TREE_CALLER === undefined ? ['--owner'] : [];
  const out = runEngine(['mcp', ...owner, '--cwd', project], { cwd: project, input, env, engine });
  assert.equal(out.status, 0, out.stderr);
  const responses = out.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return Object.assign(new Map(responses.map((response) => [response.id, response])), { stderr: out.stderr });
}

export function mcpCall(project, name, args, options) {
  return mcpSession(project, [toolCall(1, name, args)], options).get(1).result;
}

// Every file under `.agents` by relative path, private _meta included only on request.
function treeFiles(project, { withPrivate }) {
  const files = {};
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!withPrivate && prefix === '' && entry.name === '_meta') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = readFileSync(path, 'utf8');
    }
  };
  walk(join(project, '.agents'), '');
  return files;
}

export const portableFiles = (project) => treeFiles(project, { withPrivate: false });
export const allFiles = (project) => treeFiles(project, { withPrivate: true });

// A claim token as `recovery claim` prints it.
export const CLAIM_TOKEN = /[1-9][0-9]*\.[0-9a-f]{48}/g;

// The close time of a report and a move operation id differ between two trees by design.
const sameClock = (files) => Object.fromEntries(Object.entries(files)
  .map(([path, content]) => [path, content.replace(/^## Report \([^)\n]*\)$/gm, '## Report')]));
const sameIds = (document) => (document.result?.operationId
  ? { ...document, result: { ...document.result, operationId: 'masked' } } : document);
// Index hashes cover every document, so trees whose report times differ cannot share them.
const sameHashes = (document) => (document.result?.index?.revision
  ? { ...document, result: { ...document.result, index: { ...document.result.index, revision: 'masked', snapshotRevision: 'masked' } } }
  : document);

// Env of an engine process whose clock is one minute ahead.
export const LATER_MINUTE = {
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(fileURLToPath(new URL('./later-minute.cjs', import.meta.url)))}`]
    .filter(Boolean).join(' '),
};

// Two identical trees; `same` sends one request both ways. `code` is the reason_code
// both must report; the answer carries no tree path, body, report or claim token.
export function parityPair(t, { mcpEnv = {} } = {}) {
  const projects = [tempProject(t), tempProject(t)];
  const [cliProject, mcpProject] = projects;
  const same = (code, [args, input = ''], [tool, toolArgs], env = {}) => {
    const cli = runEngine([...args, '--cwd', cliProject, '--output-format', 'json-v2'], { cwd: cliProject, input, env });
    const mcp = mcpCall(mcpProject, tool, toolArgs, { env: { ...env, ...mcpEnv } });
    const document = JSON.parse(cli.stdout);
    assert.equal(document.reason_code, code, cli.stdout);
    const [cliFiles, mcpFiles] = projects.map(portableFiles);
    const comparable = isDeepStrictEqual(mcpFiles, cliFiles) ? sameIds : (value) => sameHashes(sameIds(value));
    assert.deepEqual(comparable(mcp.structuredContent), comparable(document), code);
    assert.equal(mcp.isError, cli.status !== 0, code);
    assert.equal(cli.status, document.exit_code, code);
    assert.deepEqual(sameClock(mcpFiles), sameClock(cliFiles), code);
    const answer = JSON.stringify(mcp);
    for (const secret of [basename(mcpProject), 'secret-BODY', 'secret-BRIEF', 'secret-REPORT']) {
      assert.ok(!answer.includes(secret), `${code} leaked ${secret}`);
    }
    assert.equal(answer.match(CLAIM_TOKEN), null, `${code} leaked a claim token`);
    return { document, mirrored: mcp.structuredContent };
  };
  return { same, projects };
}
