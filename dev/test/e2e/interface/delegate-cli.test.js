import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy with a stub backend, so `new` and `delegate task` run through the real entry without a paid call.
// A brief containing CHECK_RECORD answers whether the leaf's prompt copy for it existed when the backend ran.
function setup() {
  const root = sandbox('agent-tree-delegate-');
  const engine = join(root, 'engine');
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  cpSync(assetsRoot(), engine, { recursive: true });
  const leafPrompts = join(agents, '_meta', 'root', 'child', 'leaf', 'prompt-journal');
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "import { existsSync, readdirSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `const LEAF_PROMPTS = ${JSON.stringify(leafPrompts)};`,
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  if (message.includes('CHECK_RECORD')) {",
    "    const copies = existsSync(LEAF_PROMPTS) ? readdirSync(LEAF_PROMPTS, { recursive: true }).map(String) : [];",
    "    const seen = copies.some((name) => name.endsWith('.md') && readFileSync(join(LEAF_PROMPTS, name), 'utf8').includes('- task slug: checkjob'));",
    "    return { isError: false, result: seen ? 'record before call' : 'no record before call', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
    "  }",
    "  return { isError: false, result: resumeSessionId ? 'stub resumed' : 'stub born', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  mkdirSync(project, { recursive: true });
  // `caller` undefined = the owner (AGENT_TREE_CALLER removed from the child environment).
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

// Every file under `dir` with the given suffix, sorted; [] when the folder is missing.
function filesUnder(dir, suffix = '.md') {
  if (!existsSync(dir)) return [];
  const found = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(suffix)) found.push(path);
    }
  };
  walk(dir);
  return found.sort();
}

// The open brief of `address` whose slug is `slug` (brief names are HHMM-slug.md).
function briefOf(agents, address, slug) {
  const hit = filesUnder(join(agents, ...address.split('/'), 'tasks'))
    .filter((path) => basename(path).endsWith(`-${slug}.md`));
  assert.equal(hit.length, 1, `one open brief "${slug}" on ${address}`);
  return readFileSync(hit[0], 'utf8');
}

// Prompt copies of `address` whose header matches every given line.
function copiesWith(agents, address, ...lines) {
  return filesUnder(join(agents, '_meta', ...address.split('/'), 'prompt-journal'))
    .map((path) => readFileSync(path, 'utf8'))
    .filter((text) => lines.every((line) => new RegExp(`^${line}$`, 'm').test(text)));
}

// Briefs and prompt copies of one node: what a refused call must leave unchanged.
function footprint(agents, address) {
  const base = join(agents, ...address.split('/'));
  return [filesUnder(join(base, 'tasks')).length, filesUnder(join(agents, '_meta', ...address.split('/'), 'prompt-journal')).length];
}

test('delegate task through the real entry: owner, agent to a child, refusals outside the subtree', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['new', 'root/child/leaf', '--role', 'helper', '--backend', 'stub']));
  must(run(['new', 'root/other', '--role', 'side', '--backend', 'stub']));

  // The owner may delegate to any node; delegated_by is user; the chain runs from the top node down.
  let out = must(run(['delegate', 'task', 'root/child', '--task', 'schema', '--json'], { input: 'Do the schema.' }));
  const owner = JSON.parse(out.stdout);
  assert.equal(owner.schema, 1);
  assert.equal(owner.address, 'root/child');
  assert.equal(owner.session, 'main');
  assert.equal(owner.exit, 0);
  assert.equal(owner.delegated_by, 'user');
  assert.deepEqual(owner.chain, ['root', 'root/child']);
  assert.equal(typeof owner.answer, 'string');
  assert.match(briefOf(agents, 'root/child', 'schema'), /^Delegated by user \(chain: root -> root\/child\)\.$/m);
  assert.match(briefOf(agents, 'root/child', 'schema'), /^Do the schema\.$/m);
  // A copy in every node of the chain, each naming the owner.
  assert.equal(copiesWith(agents, 'root', '- kind: delegate', '- delegated by: user', '- chain: root, root/child').length, 1);
  assert.equal(copiesWith(agents, 'root/child', '- kind: delegate', '- delegated by: user', '- chain: root, root/child').length, 1);

  // An agent may delegate to a child: the brief and the copies name the agent and the chain.
  out = must(run(['delegate', 'task', 'root/child/leaf', '--task', 'leafjob', '--json'], { input: 'Leaf work.', caller: 'root/child' }));
  const agent = JSON.parse(out.stdout);
  assert.equal(agent.address, 'root/child/leaf');
  assert.equal(agent.delegated_by, 'root/child');
  assert.deepEqual(agent.chain, ['root/child', 'root/child/leaf']);
  assert.match(briefOf(agents, 'root/child/leaf', 'leafjob'), /^Delegated by root\/child \(chain: root\/child -> root\/child\/leaf\)\.$/m);
  assert.equal(copiesWith(agents, 'root/child', '- delegated by: root/child', '- chain: root/child, root/child/leaf').length, 1);
  assert.equal(copiesWith(agents, 'root/child/leaf', '- delegated by: root/child').length, 1);
  assert.equal(copiesWith(agents, 'root', '- delegated by: root/child').length, 0, 'the chain starts at the delegator');

  // Refused before anything is read or written: outside, itself, and above the caller.
  const before = ['root', 'root/child', 'root/other'].map((address) => footprint(agents, address));
  for (const target of ['root/other', 'root/child', 'root']) {
    const refused = run(['delegate', 'task', target, '--task', 'nope'], { input: 'x', caller: 'root/child' });
    assert.equal(refused.status, 1, target);
    assert.match(refused.stderr, /outside your reach/, target);
    assert.equal(refused.stdout, '', target);
  }
  assert.deepEqual(['root', 'root/child', 'root/other'].map((address) => footprint(agents, address)), before,
    'a refused delegation leaves no brief and no prompt record');

  // send is under the same rule: a leaf may not send to its parent.
  const sent = run(['send', 'root/child'], { input: 'hi', caller: 'root/child/leaf' });
  assert.equal(sent.status, 1);
  assert.match(sent.stderr, /outside your reach/);

  // An unknown address inside the subtree is exit 3, as for any call, and leaves no record.
  const leafBefore = footprint(agents, 'root/child/leaf');
  const unknown = run(['delegate', 'task', 'root/child/leaf/nobody', '--task', 'z'], { input: 'z', caller: 'root/child' });
  assert.equal(unknown.status, 3);
  assert.deepEqual(footprint(agents, 'root/child/leaf'), leafBefore);
});

test('the prompt record is written before the backend runs: the backend sees it', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['new', 'root/child/leaf', '--role', 'helper', '--backend', 'stub']));
  const out = must(run(['delegate', 'task', 'root/child/leaf', '--task', 'checkjob', '--json'], { input: 'CHECK_RECORD', caller: 'root/child' }));
  assert.equal(JSON.parse(out.stdout).answer, 'record before call');
  assert.match(briefOf(agents, 'root/child/leaf', 'checkjob'), /CHECK_RECORD/);
});

test('an agent reads and acts only inside its subtree; contacts are owner-only', () => {
  const { run } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['new', 'root/child/leaf', '--role', 'helper', '--backend', 'stub']));
  must(run(['new', 'root/other', '--role', 'side', '--backend', 'stub']));

  const as = (args) => run(args, { caller: 'root/child' });
  for (const args of [['status', 'root'], ['log', 'root/other'], ['runs', 'root'], ['cost', 'root/other'], ['tree', 'root/other']]) {
    const refused = as(args);
    assert.equal(refused.status, 1, args.join(' '));
    assert.match(refused.stderr, /is outside your subtree/, args.join(' '));
  }
  // Without an address, tree shows the agent's own subtree only.
  const tree = must(as(['tree']));
  assert.match(tree.stdout, /\bchild\b/);
  assert.doesNotMatch(tree.stdout, /\bother\b/);

  // up and request-limit name the agent itself only.
  const up = as(['up', 'root/child/leaf']);
  assert.equal(up.status, 1);
  assert.match(up.stderr, /may name only itself/);
  const limit = as(['request-limit', 'root/child/leaf', '--field', 'depth_max', '--value', '2', '--reason', 'x']);
  assert.equal(limit.status, 1);

  // contacts add is owner-only.
  const contact = as(['contacts', 'add', 'root/child', '--name', 'x', '--peer', 'root/other']);
  assert.equal(contact.status, 1);
  assert.match(contact.stderr, /"contacts add" is owner-only/);
});
