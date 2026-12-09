import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { makeAgent, runCli, withTempProject, writeCostJournal, writeText } from '../../helpers/interface/cli.js';
import { inSubtree, resolveSubtreeStart } from '../../../../skills/agent-new/assets/lib/views/subtree/scope.js';
import { digestNote, SUMMARY_CHARS } from '../../../../skills/agent-new/assets/lib/views/subtree/knowledge.js';
import { renderText } from '../../../../skills/agent-new/assets/lib/views/subtree/render.js';

const now = '2026-01-01T00:00:00.000Z';
const NODE_FIELDS = [
  'address', 'parent', 'children', 'role', 'state', 'depth', 'busy', 'busy_label', 'sessions', 'last_used',
  'calls', 'cost_usd', 'unknown_cost_calls', 'open_briefs', 'pending_limit_requests', 'pending_area_requests',
];

function seedTree(project) {
  makeAgent(project, 'root', { role: 'coordinator', children: ['child', 'childx', 'old'] });
  makeAgent(project, 'root/child', { role: 'worker', children: ['grand'] });
  makeAgent(project, 'root/child/grand', { role: 'tester' });
  makeAgent(project, 'root/childx', { role: 'prefix sibling' });
  makeAgent(project, 'root/old', { role: 'legacy', state: 'retired' });
}

// The engine reads AGENT_TREE_CALLER from the environment; spawnSync inherits it.
function asCaller(value, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  if (value === undefined) delete process.env.AGENT_TREE_CALLER;
  else process.env.AGENT_TREE_CALLER = value;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}

function owner(project, command) {
  return asCaller(undefined, () => runCli(project, command));
}

function snapshot(dir) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[relative(dir, path)] = readFileSync(path, 'utf8');
    }
  };
  walk(dir);
  return files;
}

// Scope: pure rule, no disk.

test('inSubtree matches the scope and its descendants on segment boundaries only', () => {
  assert.equal(inSubtree('root/child', 'root/child'), true);
  assert.equal(inSubtree('root/child', 'root/child/grand'), true);
  assert.equal(inSubtree('root/child', 'root/childx'), false);
  assert.equal(inSubtree('root/child', 'root'), false);
});

test('resolveSubtreeStart: the owner may ask for any address; an agent only for its own subtree', () => {
  assert.deepEqual(resolveSubtreeStart(null, null), { start: null, owner: true });
  assert.deepEqual(resolveSubtreeStart('root/x', { agent: null, via: 'owner' }), { start: 'root/x', owner: true });

  const agent = { agent: 'root/child', via: 'env' };
  assert.deepEqual(resolveSubtreeStart(null, agent), { start: 'root/child', owner: false });
  assert.deepEqual(resolveSubtreeStart('root/child/grand', agent), { start: 'root/child/grand', owner: false });
  assert.deepEqual(resolveSubtreeStart('root/child', agent), { start: 'root/child', owner: false });

  for (const refused of ['root', 'root/childx', 'root/old', 'root/zzz']) {
    assert.throws(() => resolveSubtreeStart(refused, agent), (error) => {
      assert.equal(error.code, 1, refused);
      assert.match(error.message, /outside your subtree/);
      return true;
    });
  }
  assert.throws(() => resolveSubtreeStart('root/../x', agent), (error) => error.code === 1);
});

// Knowledge digest: pure text rules.

test('digestNote takes the first heading, else the first sentence, skipping fenced code', () => {
  assert.equal(digestNote('intro text\n# Real Title\nbody'), 'Real Title');
  assert.equal(digestNote('```\n# not a heading\n```\nFirst sentence here. Second one.'), 'First sentence here.');
  assert.equal(digestNote(''), '');
});

test('digestNote caps a long summary at SUMMARY_CHARS with an ASCII ellipsis', () => {
  const summary = digestNote(`${'x'.repeat(300)}.`);
  assert.equal(summary.length, SUMMARY_CHARS);
  assert.ok(summary.endsWith('...'));
});

// Rendering: pure, from a hand-built document.

test('renderText: indented status lines, digest only in knowledge mode, marked empty tree', () => {
  const node = (address, depth, extra = {}) => ({
    address, depth, role: 'r', state: 'active', cost_usd: 0.25, unknown_cost_calls: 0, calls: 1, sessions: 1,
    open_briefs: 0, pending_limit_requests: 0, last_used: null, busy_label: null, ...extra,
  });
  const plain = renderText({ knowledge: false, lines: null, nodes: [node('a', 0), node('a/b', 1, { state: 'retired', unknown_cost_calls: 1 })] });
  assert.match(plain[0], /^a \(r\)  \[active, \$0\.2500, 1 calls, 1 sessions, 0 open briefs, 0 pending limit requests, last used never\]$/);
  assert.match(plain[1], /^ {2}a\/b \(r\)  \[retired, \$0\.2500\+\?,/);
  assert.equal(plain.length, 2);

  const withKnowledge = renderText({
    knowledge: true, lines: 2,
    nodes: [node('a', 0, {
      charter: { path: '.agents/a/charter.md', total_lines: 5, shown_lines: 2, truncated: true, lines: ['l1', 'l2'] },
      notes: [{ path: '.agents/a/notes/n.md', size: 9, summary: 'Note' }],
      open_tasks: { briefs: ['.agents/a/tasks/t.md'] },
    })],
  });
  assert.ok(withKnowledge.includes('  charter .agents/a/charter.md (2 of 5 lines):'));
  assert.ok(withKnowledge.includes('  | l1'));
  assert.ok(withKnowledge.some((line) => line.includes('3 more lines')));
  assert.ok(withKnowledge.includes('  note .agents/a/notes/n.md (9 bytes): Note'));
  assert.ok(withKnowledge.includes('  open briefs: .agents/a/tasks/t.md'));

  assert.deepEqual(renderText({ knowledge: false, lines: null, nodes: [] }), ['(no agents yet)']);
});

// The command, through the real entry.

test('owner subtree --json: one schema-1 document with every node field, depth-first', () => withTempProject((project) => {
  seedTree(project);
  const out = owner(project, 'subtree --json');
  assert.equal(out.status, 0, out.stderr);
  const doc = JSON.parse(out.stdout);
  assert.equal(doc.schema, 1);
  assert.equal(doc.start, null);
  assert.equal(doc.depth_max, null);
  assert.equal(doc.knowledge, false);
  assert.equal(doc.journal_degraded, false);
  assert.deepEqual(doc.nodes.map((n) => n.address), ['root', 'root/child', 'root/child/grand', 'root/childx', 'root/old']);
  const child = doc.nodes[1];
  assert.deepEqual(Object.keys(child).sort(), [...NODE_FIELDS].sort());
  assert.equal(child.parent, 'root');
  assert.deepEqual(child.children, ['root/child/grand']);
  assert.equal(child.depth, 1);
  assert.equal(child.role, 'worker');
  assert.equal(child.state, 'active');
  assert.equal(child.busy, false);
  assert.equal(child.busy_label, null);
  assert.equal(child.sessions, 1);
  assert.equal(child.last_used, now);
  assert.equal(child.calls, 0);
  assert.equal(child.cost_usd, 0);
  assert.equal(child.unknown_cost_calls, 0);
  assert.equal(child.open_briefs, 0);
  assert.equal(child.pending_limit_requests, 0);
}));

test('--depth N limits the levels below the start; 0 is the start alone; a non-number is refused', () => withTempProject((project) => {
  seedTree(project);
  const addresses = (command) => JSON.parse(owner(project, command).stdout).nodes.map((n) => n.address);
  assert.deepEqual(addresses('subtree root --depth 1 --json'), ['root', 'root/child', 'root/childx', 'root/old']);
  assert.deepEqual(addresses('subtree root --depth 0 --json'), ['root']);
  assert.deepEqual(addresses('subtree --depth 0 --json'), ['root']);
  const bad = owner(project, 'subtree root --depth x --json');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--depth requires a whole number/);
}));

test('owner may start at any address; depth 0 is that node', () => withTempProject((project) => {
  seedTree(project);
  const doc = JSON.parse(owner(project, 'subtree root/child --json').stdout);
  assert.equal(doc.start, 'root/child');
  assert.deepEqual(doc.nodes.map((n) => [n.address, n.depth]), [['root/child', 0], ['root/child/grand', 1]]);
}));

test('agent caller: starts at itself; may ask only for itself and its descendants', () => withTempProject((project) => {
  seedTree(project);
  const agent = (command) => asCaller('root/child', () => runCli(project, command));

  const own = agent('subtree --json');
  assert.equal(own.status, 0, own.stderr);
  assert.equal(JSON.parse(own.stdout).start, 'root/child');
  assert.deepEqual(JSON.parse(own.stdout).nodes.map((n) => n.address), ['root/child', 'root/child/grand']);

  assert.deepEqual(JSON.parse(agent('subtree root/child/grand --json').stdout).nodes.map((n) => n.address), ['root/child/grand']);
  assert.equal(agent('subtree root/child --json').status, 0);

  for (const refused of ['subtree root --json', 'subtree root/childx --json', 'subtree root/old --json', 'subtree root/zzz --json']) {
    const out = agent(refused);
    assert.equal(out.status, 1, refused);
    assert.match(out.stderr, /outside your subtree/, refused);
    assert.equal(out.stdout, '', refused);
  }
  // Out of scope and unknown: refused as out of scope, never "not found" (no existence leak).
  assert.equal(agent('subtree root/zzz --json').status, 1);
  // In scope and unknown is the usual not-found.
  assert.equal(agent('subtree root/child/missing --json').status, 3);
}));

test('agent caller higher up the tree sees its whole subtree, siblings of the agent included', () => withTempProject((project) => {
  seedTree(project);
  const out = asCaller('root', () => runCli(project, 'subtree --json'));
  assert.deepEqual(JSON.parse(out.stdout).nodes.map((n) => n.address), [
    'root', 'root/child', 'root/child/grand', 'root/childx', 'root/old',
  ]);
}));

test('a retired node is listed and marked', () => withTempProject((project) => {
  seedTree(project);
  const doc = JSON.parse(owner(project, 'subtree root --json').stdout);
  assert.equal(doc.nodes.find((n) => n.address === 'root/old').state, 'retired');
  const text = owner(project, 'subtree root --depth 1');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^ {2}root\/old \(legacy\)  \[retired, \$0\.0000, 0 calls, 1 sessions/m);
}));

test('text output is an indented tree, one status line per node', () => withTempProject((project) => {
  seedTree(project);
  const out = owner(project, 'subtree');
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 5);
  assert.match(lines[0], /^root \(coordinator\)  \[active,/);
  assert.match(lines[1], /^ {2}root\/child \(worker\)  \[active,/);
  assert.match(lines[2], /^ {4}root\/child\/grand \(tester\)  \[active,/);
}));

test('--knowledge: charter head with default cap 40, --lines, missing charter absent, notes and open briefs', () => withTempProject((project) => {
  seedTree(project);
  const cell = join(project, '.agents', 'root');
  writeText(join(cell, 'charter.md'), Array.from({ length: 50 }, (_, i) => `charter line ${i + 1}`).join('\n') + '\n');
  writeText(join(cell, 'notes', 'a.md'), '# Alpha heading\nbody\n');
  writeText(join(cell, 'notes', 'b.md'), 'Plain first sentence. More text.\n');
  writeText(join(cell, 'tasks', '2026-01-01-open.md'), '# open brief\n');
  writeText(join(cell, 'tasks', 'done', '2026-01-01-closed.md'), '# closed brief\n');

  const doc = JSON.parse(owner(project, 'subtree root --knowledge --json').stdout);
  assert.equal(doc.knowledge, true);
  assert.equal(doc.lines, 40);
  const root = doc.nodes[0];
  assert.equal(root.charter.path, '.agents/root/charter.md');
  assert.equal(root.charter.total_lines, 50);
  assert.equal(root.charter.shown_lines, 40);
  assert.equal(root.charter.truncated, true);
  assert.equal(root.charter.lines.length, 40);
  assert.equal(root.charter.lines[39], 'charter line 40');
  assert.deepEqual(root.notes.map((n) => [n.path, n.summary]), [
    ['.agents/root/notes/a.md', 'Alpha heading'],
    ['.agents/root/notes/b.md', 'Plain first sentence.'],
  ]);
  assert.equal(root.notes[0].size, Buffer.byteLength('# Alpha heading\nbody\n'));
  assert.deepEqual(root.open_tasks, { briefs: ['.agents/root/tasks/2026-01-01-open.md'] });
  assert.equal(root.open_briefs, 1);

  const child = doc.nodes[1];
  assert.equal(child.charter, null);
  assert.deepEqual(child.notes, []);
  assert.deepEqual(child.open_tasks, { briefs: [] });

  const capped = JSON.parse(owner(project, 'subtree root --knowledge --lines 5 --json').stdout);
  assert.equal(capped.nodes[0].charter.shown_lines, 5);
  assert.equal(capped.nodes[0].charter.lines.length, 5);
  const none = JSON.parse(owner(project, 'subtree root --knowledge --lines 0 --json').stdout);
  assert.deepEqual(none.nodes[0].charter.lines, []);
  assert.equal(none.nodes[0].charter.truncated, true);

  const text = owner(project, 'subtree root --knowledge');
  assert.match(text.stdout, /charter \.agents\/root\/charter\.md \(40 of 50 lines\):/);
  assert.match(text.stdout, /open briefs: \.agents\/root\/tasks\/2026-01-01-open\.md/);
  assert.equal(owner(project, 'subtree root --knowledge --lines x').status, 1);
}));

test('--knowledge and --json before the address are refused, as for --json', () => withTempProject((project) => {
  seedTree(project);
  const knowledge = owner(project, 'subtree --knowledge root');
  assert.equal(knowledge.status, 1);
  assert.match(knowledge.stderr, /--knowledge takes no value/);
  const json = owner(project, 'subtree --json root');
  assert.equal(json.status, 1);
  assert.match(json.stderr, /--json takes no value/);
}));

test('read-only: nothing under .agents changes, a legacy cell lock.json survives, an unmigrated journal is not written', () => withTempProject((project) => {
  seedTree(project);
  writeText(join(project, '.agents', '_meta', 'root', 'lock.json'), '{"legacy":true}\n');
  writeCostJournal(project, [
    { j: 'known', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null },
    { j: 'known', ev: 'settle', t: now, outcome: 'ok', call: 'send', address: 'root', session: 'main', parent: null, cost: 0.5, unknown: false },
  ]);
  const before = snapshot(join(project, '.agents'));
  const out = owner(project, 'subtree root --knowledge --json');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).journal_degraded, true, 'no migration marker: figures come from mirrors, not a write');
  assert.deepEqual(snapshot(join(project, '.agents')), before);
}));

test('a migrated journal gives the journal figures, still without writing', () => withTempProject((project) => {
  seedTree(project);
  writeCostJournal(project, [
    { j: '__migration__', ev: 'meta', imports: 0, t: now },
    { j: 'known', ev: 'intent', t: now, call: 'send', address: 'root', session: 'main', parent: null },
    { j: 'known', ev: 'settle', t: now, outcome: 'ok', call: 'send', address: 'root', session: 'main', parent: null, cost: 0.5, unknown: false },
  ]);
  const before = snapshot(join(project, '.agents'));
  const doc = JSON.parse(owner(project, 'subtree root --json').stdout);
  assert.equal(doc.journal_degraded, false);
  assert.equal(doc.nodes[0].cost_usd, 0.5);
  assert.equal(doc.nodes[0].calls, 1);
  assert.deepEqual(snapshot(join(project, '.agents')), before);
}));
