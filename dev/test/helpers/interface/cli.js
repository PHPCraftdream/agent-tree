import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(process.cwd(), 'skills', 'agent-new', 'assets');

export function withTempProject(fn) {
  const project = mkdtempSync(join(tmpdir(), 'agent-tree-interface-'));
  try { return fn(project); } finally { rmSync(project, { recursive: true, force: true }); }
}

export function runCli(project, command, input = '') {
  const commandArgs = command.trim().split(/\s+/);
  const result = spawnSync(process.execPath, [join(ROOT, 'agent-tree.js'), ...commandArgs, '--agents-root', join(project, '.agents')], {
    cwd: project,
    input,
    encoding: 'utf8',
  });
  return { ...result, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function runDirect(project, modulePath, exportName, command, input = '', setup = '') {
  const source = `const mod = await import(${JSON.stringify(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)}); ${setup} try { mod[${JSON.stringify(exportName)}](); } catch (error) { if (error && typeof error.code === 'number') { if (error.message) console.error(error.message); process.exit(error.code); } else throw error; }`;
  const commandArgs = command.trim().split(/\s+/);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, 'direct', ...commandArgs, '--agents-root', join(project, '.agents')], {
    cwd: process.cwd(), input, encoding: 'utf8',
  });
  return { ...result, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

export function writeText(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, value);
}

export function makeAgent(project, address, overrides = {}) {
  const born = '2026-01-01T00:00:00.000Z';
  const parent = address.includes('/') ? address.slice(0, address.lastIndexOf('/')) : null;
  const meta = {
    parent, children: [], role: 'worker', state: 'active', born,
    limits: { depth_max: 4, fanout_max: 6, budget_usd: null }, pending_requests: [],
    contacts: [], ledger: { cost_usd: 0, calls: 0, unknown_cost_calls: 0, failed_calls: 0 },
    sessions: { main: { id: 'session-main', title: 'main', created: born, last_used: born, calls: 0, cost_usd: 0, state: 'open', history: [] } },
    ...overrides,
  };
  const base = join(project, '.agents', '_meta', ...address.split('/'));
  mkdirSync(join(project, '.agents', ...address.split('/'), 'tasks'), { recursive: true });
  writeJson(join(base, 'passport.json'), meta);
  const agentsRoot = join(project, '.agents');
  const configKtav = join(agentsRoot, 'config.ktav');
  if (!existsSync(configKtav)) {
    mkdirSync(join(agentsRoot, '_meta'), { recursive: true });
    writeFileSync(configKtav, 'format_version: 7\n');
    writeFileSync(join(agentsRoot, '_meta', 'local.ktav'), 'prompt_retention: local\n');
    writeFileSync(join(agentsRoot, '_meta', 'config.json'), '{\n  "format_version": 7\n}\n');
  }
  return meta;
}

export function writeDialog(project, address, text) {
  const base = join(project, '.agents', '_meta', ...address.split('/'));
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'dialog.md'), text);
}

export function writeRuns(project, address, rows) {
  const base = join(project, '.agents', '_meta', ...address.split('/'));
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'runs.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

export function writeLock(project, address, session, value, suffix = '.json') {
  const dir = join(project, '.agents', '_meta', ...address.split('/'), 'locks');
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, `${session}${suffix}`), value);
}

export function writeCostJournal(project, rows) {
  const meta = join(project, '.agents', '_meta');
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'cost-journal.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}
