import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy with a stub backend. FAIL makes the call fail after the prompt is recorded;
// WANT_SIBLING / SIBLING_TOPIC drive an ASK_SIBLING consultation through `up`.
function setup() {
  const root = sandbox('agent-tree-prompts-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  if (message.includes('FAIL')) return { isError: true, result: 'stub failure', costUsd: 0, costAvailable: true };",
    "  let result = resumeSessionId ? 'stub resumed' : 'stub born';",
    "  if (message.includes('WANT_SIBLING')) result = 'ASK_SIBLING(sib): SIBLING_TOPIC?';",
    "  if (message.includes('SIBLING_TOPIC')) result = 'sibling answer';",
    "  if (message.includes('Answer from sib:')) result = 'consult closed';",
    "  return { isError: false, result, sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, { input = '', caller } = {}) => {
    const env = { ...process.env };
    delete env.AGENT_TREE_CALLER;
    if (caller !== undefined) env.AGENT_TREE_CALLER = caller;
    return spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
      '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8', env });
  };
  return { run, agents };
}

function must(out) {
  assert.equal(out.status, 0, out.stderr);
  return out;
}

// Every prompt file of a cell, sorted by path.
function promptFiles(agents, address) {
  const root = join(agents, ...address.split('/'), 'prompts');
  if (!existsSync(root)) return [];
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.md')) found.push(path);
    }
  };
  walk(root);
  return found.sort();
}

const NAME = /^\d{2}-\d{2}-\d{2}-(user|[a-z0-9.]+)-to-[a-z0-9.]+-[a-z0-9-]+\.md$/;

test('prompt journal through the real entry: chain copies, kinds, failed call, failed copy, off switch, knowledge', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['new', 'root/sib', '--role', 'worker', '--backend', 'stub']));
  assert.equal(promptFiles(agents, 'root').length, 0, 'a birth records no prompt');

  // Owner to a child: one copy in the parent and one in the child, same name.
  must(run(['send', 'root/child'], { input: 'hello child' }));
  const sentRoot = promptFiles(agents, 'root');
  const sentChild = promptFiles(agents, 'root/child');
  assert.equal(sentRoot.length, 1);
  assert.equal(sentChild.length, 1);
  assert.equal(basename(sentRoot[0]), basename(sentChild[0]));
  assert.match(basename(sentChild[0]), NAME);
  assert.match(basename(sentChild[0]), /-user-to-root\.child-hello-child\.md$/);
  const sent = readFileSync(sentChild[0], 'utf8');
  assert.match(sent, /- kind: send\n- from: user\n- to: root\/child\n- session: main\n/);
  assert.match(sent, /- time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\n/);
  assert.match(sent, /- chain: root, root\/child\n/);
  assert.match(sent, /- caller: owner\n/);
  assert.match(sent, /\n---\n\nhello child\n$/);
  assert.equal(readFileSync(sentRoot[0], 'utf8'), sent, 'the copies are identical');

  // Child up to its parent: chain child, parent.
  must(run(['up', 'root/child'], { input: 'report up' }));
  assert.equal(promptFiles(agents, 'root').length, 2);
  assert.equal(promptFiles(agents, 'root/child').length, 2);
  const up = promptFiles(agents, 'root').find((p) => /-root\.child-to-root-report-up\.md$/.test(p));
  assert.ok(up, 'the up prompt is named from the child to the parent');
  assert.match(readFileSync(up, 'utf8'), /- kind: up\n- from: root\.child\n- to: root\n[\s\S]*- chain: root\/child, root\n/);

  // Relay from a parent to a child: chain parent, child.
  must(run(['relay', 'root', '--to', 'child'], { input: 'ask child' }));
  assert.equal(promptFiles(agents, 'root').length, 3);
  assert.equal(promptFiles(agents, 'root/child').length, 3);
  const relayed = promptFiles(agents, 'root/child').find((p) => /-root-to-root\.child-ask-child\.md$/.test(p));
  assert.ok(relayed);
  assert.match(readFileSync(relayed, 'utf8'), /- kind: relay\n/);

  // A failed call still leaves its prompt: the record is written before the backend.
  const failed = run(['send', 'root/child'], { input: 'FAIL now' });
  assert.equal(failed.status, 4, failed.stderr);
  assert.equal(promptFiles(agents, 'root/child').length, 4);
  assert.equal(promptFiles(agents, 'root').length, 4);

  // ASK_SIBLING through up: chain child, parent, sibling; the answer going back is not journaled.
  const before = { root: promptFiles(agents, 'root').length, child: promptFiles(agents, 'root/child').length };
  must(run(['up', 'root/child'], { input: 'WANT_SIBLING go' }));
  assert.equal(promptFiles(agents, 'root').length - before.root, 2, 'up envelope and the ask_sibling question');
  assert.equal(promptFiles(agents, 'root/child').length - before.child, 2);
  const sibling = promptFiles(agents, 'root/sib');
  assert.equal(sibling.length, 1);
  const consult = readFileSync(sibling[0], 'utf8');
  assert.match(consult, /- kind: ask_sibling\n- from: root\n- to: root\/sib\n/);
  assert.match(consult, /- chain: root\/child, root, root\/sib\n/);

  // A copy that cannot be made is a warning: the send succeeds and the other copy says so.
  must(run(['new', 'root/bad', '--role', 'worker', '--backend', 'stub']));
  writeFileSync(join(agents, 'root', 'bad', 'prompts'), 'a file where the folder should be');
  const rootBefore = promptFiles(agents, 'root').length;
  const partial = run(['send', 'root/bad'], { input: 'broken copy' });
  must(partial);
  assert.match(partial.stderr, /prompt journal: no copy written on root\/bad/);
  assert.equal(promptFiles(agents, 'root').length - rootBefore, 1);
  const noted = readFileSync(promptFiles(agents, 'root').find((p) => /-broken-copy\.md$/.test(p)), 'utf8');
  assert.match(noted, /- copies not written: root\/bad \(/);

  // Knowledge digest: the count and the last five.
  const knowledge = JSON.parse(must(run(['subtree', 'root', '--knowledge', '--json'])).stdout);
  const rootNode = knowledge.nodes[0];
  assert.equal(rootNode.prompts.count, promptFiles(agents, 'root').length);
  assert.equal(rootNode.prompts.last.length, 5);
  assert.ok(rootNode.prompts.last.every((p) => p.startsWith('.agents/root/prompts/')));
  const digest = must(run(['subtree', 'root', '--depth', '0', '--knowledge'])).stdout;
  assert.match(digest, new RegExp(`prompts: ${promptFiles(agents, 'root').length} recorded`));

  // prompt_journal off: nothing is written; the switch takes only on or off.
  assert.equal(run(['config', 'set', '--prompt-journal', 'maybe']).status, 1);
  must(run(['config', 'set', '--prompt-journal', 'off']));
  const offBefore = promptFiles(agents, 'root').length;
  must(run(['send', 'root'], { input: 'quiet one' }));
  assert.equal(promptFiles(agents, 'root').length, offBefore);
  assert.match(must(run(['config', 'get'])).stdout, /"prompt_journal": "off"/);
  must(run(['config', 'set', '--prompt-journal', 'on']));
});

test('a message from an agent caller is recorded with the agent as sender', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['send', 'root/child'], { input: 'from the parent', caller: 'root' }));
  const copy = readFileSync(promptFiles(agents, 'root/child')[0], 'utf8');
  assert.match(copy, /- from: root\n/);
  assert.match(copy, /- caller: agent root \(via env\)\n/);
});
