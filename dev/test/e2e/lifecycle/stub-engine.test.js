import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';
import { closeFlags } from '../../helpers/lifecycle/task-close.js';
import { readLocalSection } from '../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js';

function setup() {
  const root = sandbox('agent-tree-e2e-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message, backendOpts = {} }) {",
    "  const costUsd = Number(backendOpts.cost || 0);",
    "  if (backendOpts.mode === 'fail' || message.includes('FAIL')) return { isError: true, result: 'stub failure', costUsd, costAvailable: true };",
    "  const result = message.includes('ASK_SIBLING') ? 'child consulted' : (resumeSessionId ? 'stub resumed' : 'stub born');",
    "  return { isError: false, result, sessionId: resumeSessionId || 'stub-session', costUsd, costAvailable: true };",
    "}",
  ].join('\n'));
  // Replace only the COPIED temp-engine claude.js with a deterministic in-process stub adapter,
  // so a backend-selection regression can never reach a real Claude executable. The real
  // checked-in assets bundle file is untouched; the 'stub' backend continues to exist.
  writeFileSync(join(engine, 'backends', 'claude.js'), [
    "// TEST-SANDBOX-STUB-CLAUDE: deterministic adapter, no process/shell/network.",
    "export const name = 'claude';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost'].includes(key)) throw new Error('unknown stub-claude option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  return { isError: false, result: resumeSessionId ? 'stub-claude resumed' : 'stub-claude born',",
    "    sessionId: resumeSessionId || 'stub-claude-session', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, input = '') => spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
    '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8' });
  return { run, agents, engine };
}

test('lifecycle commands complete in a temp sandbox with a local stub backend', () => {
  const { run, agents } = setup();
  let out = run(['new', 'root', '--role', 'tester', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['new', 'root/child', '--role', 'child', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['send', 'root/child'], 'child turn');
  assert.equal(out.status, 0, out.stderr);
  out = run(['relay', 'root', '--to', 'child'], 'question');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /stub resumed|child consulted/);
  out = run(['up', 'root/child'], 'parent update');
  assert.equal(out.status, 0, out.stderr);
  const taskOpen = run(['task', 'open', 'root', '--slug', 'check'], 'task body');
  assert.equal(taskOpen.status, 0, taskOpen.stderr);
  const brief = taskOpen.stderr.match(/tasks\/[^ )]+/)?.[0];
  assert.ok(brief, taskOpen.stderr);
  out = run(['send', 'root', '--task-file', brief.slice('tasks/'.length)]);
  assert.equal(out.status, 0, out.stderr);
  out = run(['task', 'done', 'root', brief.slice('tasks/'.length), ...closeFlags(agents, 'root')], 'completed');
  assert.equal(out.status, 0, out.stderr);
  const forked = run(['session', 'new', 'root', 'forked', '--from', 'main', '--backend', 'stub'], '');
  assert.equal(forked.status, 0, forked.stderr);
  assert.match(forked.stdout, /stub forked|stub resumed/);
  out = run(['session', 'new', 'root', 'side', '--backend', 'stub'], '');
  assert.equal(out.status, 0, out.stderr);
  out = run(['session', 'close', 'root', 'forked']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['session', 'close', 'root', 'side']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['compact', 'root', '--session', 'main']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['locks', 'list', 'root']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['send', 'root/child'], 'FAIL this turn');
  assert.equal(out.status, 4, out.stderr);
  const rootPassport = JSON.parse(readFileSync(join(agents, '_meta', 'root', 'passport.json'), 'utf8'));
  assert.equal(rootPassport.sessions.side.state, 'closed');
  assert.ok(rootPassport.sessions.main.history.length >= 1);
  out = run(['retire', 'root']);
  assert.equal(out.status, 0, out.stderr);
  const retired = JSON.parse(readFileSync(join(agents, '_meta', 'root', 'passport.json'), 'utf8'));
  assert.equal(retired.state, 'retired');
  assert.equal(readdirSync(join(agents, '_meta', 'root', 'locks')).length, 0);
});

test('budget admission and failed backend paths leave durable records', () => {
  const { run, agents } = setup();
  let out = run(['new', 'budget', '--role', 'tester', '--backend', 'stub', '--backend-opt', 'cost=1', '--budget', '1']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['send', 'budget'], 'first');
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /budget|Budget|limit/i);
  out = run(['new', 'failed', '--role', 'tester', '--backend', 'stub', '--backend-opt', 'mode=fail', '--backend-opt', 'cost=1']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /stub failure|failed/i);
  const runs = join(agents, '_meta', 'failed', 'runs.jsonl');
  assert.ok(readFileSync(runs, 'utf8').includes('"ev":"end"'));
});

test('full CLI restore/configure/session-new flow on a clean clone uses only the stub backend', () => {
  const { run, agents, engine: root_engine } = setup();
  // Seed portable profiles (fs only, into the existing sandbox): active parent + child.
  const seed = (address, role) => {
    mkdirSync(join(agents, ...address.split('/')), { recursive: true });
    writeFileSync(join(agents, ...address.split('/'), 'node.json'),
      `${JSON.stringify({ schema_version: 1, id: randomUUID(), role, state: 'active' }, null, 2)}\n`);
  };
  seed('restore-root', 'tester');
  seed('restore-root/child', 'worker');
  const confirmRoot = resolve(agents);

  // --check: plan only, no local metadata is created.
  let out = run(['profile', 'restore', '--check']);
  assert.equal(out.status, 0, out.stderr);
  const plan = JSON.parse(out.stdout);
  assert.equal(plan.dry_run, true);
  assert.deepEqual(
    // Sort tuples by address; a plain string sort would order 'restore-root/child:...'
    // before 'restore-root:...' because '/' sorts before ':'.
    plan.nodes.map((n) => [n.address, n.status]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    [['restore-root', 'would-restore-active'], ['restore-root/child', 'would-restore-active']]);
  assert.ok(!existsSync(join(agents, '_meta')), 'profile restore --check must not create _meta');

  // --apply: bootstraps a format-7 settings layout (config.ktav + private local.ktav
  // + tracked fence) and publishes live passports.
  out = run(['profile', 'restore', '--apply', '--confirm-root', confirmRoot]);
  assert.equal(out.status, 0, out.stderr);
  const applied = JSON.parse(out.stdout);
  assert.deepEqual(applied.config_bootstrap,
    { format_version: 7, prompt_retention: 'local', status: 'created' }, out.stdout);
  assert.deepEqual(applied.nodes.map((n) => n.status).sort(), ['restored-active', 'restored-active']);
  const configPath = join(agents, '_meta', 'config.json');
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { format_version: 7 }, 'the fence carries only the format');
  assert.equal(readFileSync(join(agents, 'config.ktav'), 'utf8').includes('format_version: 7'), true);
  assert.equal(readFileSync(join(agents, '_meta', 'local.ktav'), 'utf8').includes('prompt_retention: local'), true);
  const settingsBefore = [configPath, join(agents, 'config.ktav'), join(agents, '_meta', 'local.ktav')]
    .map((p) => readFileSync(p, 'utf8'));
  const passport = (address) => JSON.parse(readFileSync(join(agents, '_meta', ...address.split('/'), 'passport.json'), 'utf8'));
  const rootPassport = passport('restore-root');
  assert.equal(rootPassport.state, 'live');
  assert.equal(rootPassport.restored_from_profile, true);
  assert.deepEqual(rootPassport.sessions, {});

  // Repeated --apply is a no-op: unchanged nodes, settings files untouched.
  out = run(['profile', 'restore', '--apply', '--confirm-root', confirmRoot]);
  assert.equal(out.status, 0, out.stderr);
  const repeat = JSON.parse(out.stdout);
  assert.equal(repeat.config_bootstrap, undefined);
  assert.ok(repeat.nodes.every((n) => n.status === 'unchanged'), out.stdout);
  assert.deepEqual(
    [configPath, join(agents, 'config.ktav'), join(agents, '_meta', 'local.ktav')].map((p) => readFileSync(p, 'utf8')),
    settingsBefore, 'existing config is never overwritten');

  // subtree --json: nodes live with zero sessions.
  out = run(['subtree', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const tree = JSON.parse(out.stdout);
  const addresses = tree.nodes.map((n) => n.address);
  assert.ok(addresses.includes('restore-root') && addresses.includes('restore-root/child'), out.stdout);
  assert.ok(tree.nodes.every((n) => n.sessions === 0), out.stdout);

  // session new before configure refuses without any backend call (no runs.jsonl, no session record).
  out = run(['session', 'new', 'restore-root', 'main']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /profile configure/);
  assert.ok(!existsSync(join(agents, '_meta', 'restore-root', 'runs.jsonl')), 'no backend call before configure');
  assert.deepEqual(passport('restore-root').sessions, {});

  // Guard: the sandbox's claude adapter is the test stub, not a real executable shim.
  assert.ok(readFileSync(join(assetsRoot(), 'backends', 'claude.js'), 'utf8')
    !== readFileSync(join(root_engine, 'backends', 'claude.js'), 'utf8'));
  // Configure, then session new succeeds through the copied stub backend only.
  out = run(['profile', 'configure', 'restore-root', '--backend', 'stub', '--model', 'stub-model',
    '--depth-max', '2', '--fanout-max', '3', '--budget', '1']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['session', 'new', 'restore-root', 'main']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /stub born/);
  const afterNew = passport('restore-root');
  assert.equal(afterNew.sessions.main.id, 'stub-session');
  assert.equal(afterNew.sessions.main.state, 'open');
  assert.equal(afterNew.sessions.main.backend, undefined, 'backend lives in the private local layer');
  assert.equal(afterNew.local_activation, undefined);
  const local = readLocalSection('restore-root', { root: agents });
  assert.equal(local.sessions.main.backend, 'stub');
  assert.equal(local.local_activation.backend, 'stub');
  assert.equal(local.local_activation.model, 'stub-model');
  assert.equal(local.restored_from_profile, true);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).format_version, 7);
});
