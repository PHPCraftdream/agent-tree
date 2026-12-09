import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy whose stub backend answers with an ASK line when the message asks for one.
function setup() {
  const root = sandbox('agent-tree-json-');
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
    "  if (message.includes('FAIL')) return { isError: true, result: 'stub failure', costUsd, costAvailable: true };",
    "  let result = resumeSessionId ? 'stub resumed' : 'stub born';",
    "  if (message.includes('ASK_PARENT')) result = 'working\\nASK(parent): which budget?';",
    "  if (message.includes('WANT_SIBLING')) result = 'ASK_SIBLING(sib): SIBLING_TOPIC?';",
    "  if (message.includes('SIBLING_TOPIC')) result = 'sibling answer';",
    "  if (message.includes('Answer from sib:')) result = 'consult closed';",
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

function document(result) {
  return JSON.parse(result.stdout);
}

test('tree, send, relay and up print one schema-1 document each with --json', () => {
  const { run } = setup();
  let out = run(['new', 'root', '--role', 'lead', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);

  out = run(['tree', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const tree = document(out);
  assert.equal(tree.schema, 1);
  const root = tree.nodes.find((node) => node.address === 'root');
  assert.deepEqual(root.children, ['root/child']);
  assert.equal(root.busy, false);

  out = run(['send', 'root/child', '--json'], 'ASK_PARENT hello');
  assert.equal(out.status, 0, out.stderr);
  const sent = document(out);
  assert.equal(sent.address, 'root/child');
  assert.equal(sent.session, 'main');
  assert.equal(sent.answer, 'working\nASK(parent): which budget?');
  assert.equal(sent.cost_usd, 0);
  assert.equal(sent.exit, 0);
  assert.deepEqual(sent.asks, [{ kind: 'ASK', name: 'parent', question: 'which budget?' }]);
  assert.equal(sent.partial, false);
  assert.equal(sent.error, null);
  assert.match(sent.cost_footer, /^\[root\/child \| session: stub-session \| cost: \$0\.0000 \| total for this node: \$/, JSON.stringify(sent));
  assert.ok(!sent.warnings.some((line) => line.includes('total for this node')), JSON.stringify(sent.warnings));
  assert.match(out.stderr, /wants to ask its parent/);

  out = run(['relay', 'root', '--to', 'child', '--json'], 'question');
  assert.equal(out.status, 0, out.stderr);
  const relayed = document(out);
  assert.equal(relayed.address, 'root');
  assert.equal(relayed.answer, 'stub resumed');
  assert.equal(relayed.exit, 0);
  assert.deepEqual(relayed.asks, []);
  assert.equal(relayed.cost_footer, null); // relay prints no cost footer (text or JSON)

  out = run(['up', 'root/child', '--json'], 'parent update');
  assert.equal(out.status, 0, out.stderr);
  const upped = document(out);
  assert.equal(upped.address, 'root/child');
  assert.equal(upped.answer, 'stub resumed');
  assert.equal(upped.exit, 0);
  assert.equal(upped.cost_footer, null); // up prints no cost footer (text or JSON)

  out = run(['up', 'root', '--json'], 'to the user');
  assert.equal(out.status, 0, out.stderr);
  const toUser = document(out);
  assert.equal(toUser.session, null);
  assert.equal(toUser.answer, 'to the user');
  assert.equal(toUser.cost_usd, 0);
  assert.deepEqual(toUser.warnings, []);
});

test('up --json follows a valid ASK_SIBLING, consults the sibling and reports the final answer', () => {
  const { run, agents } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/sib', '--role', 'peer', '--backend', 'stub']).status, 0);
  const out = run(['up', 'root/child', '--json'], 'WANT_SIBLING please');
  assert.equal(out.status, 0, out.stderr);
  const doc = document(out);
  assert.equal(doc.address, 'root/child');
  assert.equal(doc.answer, 'consult closed');
  assert.equal(doc.exit, 0);
  assert.equal(doc.partial, false);
  assert.equal(doc.cost_usd, 0);
  assert.deepEqual(doc.asks, []);
  assert.ok(doc.warnings.some((line) => line.includes('final answer above')), JSON.stringify(doc.warnings));
  // The consulted sibling's answer reached the parent's dialog through the follow-up.
  const rootDialog = readFileSync(join(agents, '_meta', 'root', 'dialog.md'), 'utf8');
  assert.match(rootDialog, /Answer from sib: sibling answer/);
});

test('text send is unchanged: the answer alone on stdout', () => {
  const { run } = setup();
  assert.equal(run(['new', 'plain', '--role', 'worker', '--backend', 'stub']).status, 0);
  const out = run(['send', 'plain'], 'plain message');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, 'stub resumed\n');
});

test('a failed send after a backend call still prints its document, with the same exit code', () => {
  const { run } = setup();
  assert.equal(run(['new', 'failing', '--role', 'worker', '--backend', 'stub']).status, 0);
  const out = run(['send', 'failing', '--json'], 'FAIL this turn');
  assert.equal(out.status, 4, out.stderr);
  const failed = document(out);
  assert.equal(failed.exit, 4);
  assert.equal(failed.answer, null);
  assert.match(failed.error, /stub failure/);
  assert.equal(failed.cost_usd, 0);
  assert.match(out.stderr, /returned an error/);
});

test('a refusal before any backend call prints nothing on stdout', () => {
  const { run } = setup();
  const out = run(['send', 'missing', '--json'], 'hello');
  assert.equal(out.status, 3, out.stderr);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /not found/);
});
