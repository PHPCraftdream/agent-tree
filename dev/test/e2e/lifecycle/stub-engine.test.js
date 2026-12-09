import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

function setup() {
  const root = sandbox('agent-tree-e2e-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];",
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
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, input = '') => spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
    '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8' });
  return { run, agents };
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
  out = run(['task', 'done', 'root', brief.slice('tasks/'.length)], 'completed');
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
