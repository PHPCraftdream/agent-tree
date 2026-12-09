import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy with a stub backend, so `new` runs through the real entry without a paid call.
function setup() {
  const root = sandbox('agent-tree-subtree-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId }) {",
    "  return { isError: false, result: resumeSessionId ? 'stub resumed' : 'stub born', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  // `caller` undefined = the owner (AGENT_TREE_CALLER removed from the child environment).
  const run = (args, caller) => {
    const env = { ...process.env };
    delete env.AGENT_TREE_CALLER;
    if (caller !== undefined) env.AGENT_TREE_CALLER = caller;
    return spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
      '--cwd', project, '--agents-root', agents], { encoding: 'utf8', env });
  };
  return { run, agents };
}

test('subtree through the real entry: owner view, knowledge, agent scope and refusal', () => {
  const { run, agents } = setup();
  let out = run(['new', 'root', '--role', 'lead', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['new', 'root/child/leaf', '--role', 'helper', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  mkdirSync(join(agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(agents, 'root', 'charter.md'), '# Root charter\nCoordinates the child.\n');
  writeFileSync(join(agents, 'root', 'notes', 'plan.md'), 'Plan first. Then build.\n');

  out = run(['subtree', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const owner = JSON.parse(out.stdout);
  assert.equal(owner.schema, 1);
  assert.deepEqual(owner.nodes.map((n) => [n.address, n.depth]), [['root', 0], ['root/child', 1], ['root/child/leaf', 2]]);

  out = run(['subtree', 'root/child', '--depth', '0', '--knowledge', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const child = JSON.parse(out.stdout);
  assert.deepEqual(child.nodes.map((n) => n.address), ['root/child']);
  // Birth writes a charter for every node, so root/child has one; the "no charter" path is unit-tested.
  assert.equal(child.nodes[0].charter.path, '.agents/root/child/charter.md');
  assert.equal(child.nodes[0].charter.shown_lines, child.nodes[0].charter.lines.length);

  out = run(['subtree', 'root', '--knowledge', '--lines', '1', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const root = JSON.parse(out.stdout).nodes[0];
  assert.equal(root.charter.path, '.agents/root/charter.md');
  assert.deepEqual(root.charter.lines, ['# Root charter']);
  assert.equal(root.charter.truncated, true);
  assert.deepEqual(root.notes.map((n) => [n.path, n.summary]), [['.agents/root/notes/plan.md', 'Plan first.']]);

  out = run(['subtree', 'root', '--depth', '0', '--knowledge']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^ {2}note \.agents\/root\/notes\/plan\.md \(\d+ bytes\): Plan first\.$/m);

  const agentView = run(['subtree', '--json'], 'root/child');
  assert.equal(agentView.status, 0, agentView.stderr);
  assert.deepEqual(JSON.parse(agentView.stdout).nodes.map((n) => n.address), ['root/child', 'root/child/leaf']);

  const refused = run(['subtree', 'root', '--json'], 'root/child');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /outside your subtree/);
  assert.equal(refused.stdout, '');

  const unknown = run(['subtree', 'root/child/nobody', '--json'], 'root/child');
  assert.equal(unknown.status, 3);
});
