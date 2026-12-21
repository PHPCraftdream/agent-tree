import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { makeAgent, runCli, runDirect, withTempProject, writeCostJournal, writeText } from '../../helpers/interface/cli.js';
import { inSubtree, resolveSubtreeStart } from '../../../../skills/agent-new/assets/lib/views/subtree/scope.js';
import { digestNote, SUMMARY_CHARS } from '../../../../skills/agent-new/assets/lib/views/subtree/knowledge.js';
import { renderText } from '../../../../skills/agent-new/assets/lib/views/subtree/render.js';
import { cmdProfileRestore } from '../../../../skills/agent-new/assets/lib/work/profile-restore.js';
import { readLocalSection } from '../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js';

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
function restoreProfile(agents, address, profile = {}) {
  const cell = join(agents, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), JSON.stringify({ schema_version: 1, id: profile.id ?? '12345678-1234-4234-8234-123456789abc', role: profile.role ?? 'worker', state: profile.state ?? 'active' }));
}
// `extra` carries object flags (e.g. { apply: false }); `publishLink` is the
// injection seam — flag objects were the second argument once, which broke
// every call that passed flags.
function restore(agents, extra = {}, publishLink) {
  let output;
  cmdProfileRestore({ _: ['restore'], 'agents-root': agents, apply: true, 'confirm-root': agents, ...extra }, (value) => { output = value; }, publishLink ? { publishLink } : undefined);
  return output;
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

test('restored profile appears in subtree and paid/session commands stop before backend execution', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'restored');
  restore(agents);
  const subtree = owner(project, 'subtree --json');
  assert.equal(subtree.status, 0, subtree.stderr);
  assert.equal(JSON.parse(subtree.stdout).nodes[0].address, 'restored');
  const paid = owner(project, 'send restored');
  assert.equal(paid.status, 1);
  assert.match(paid.stderr, /no complete local configuration/);
}));

test('relay refuses retired and unconfigured restored senders before any backend call', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'retired-sender', { id: '22345678-1234-4234-8234-123456789abc', state: 'retired' });
  restoreProfile(agents, 'active-sender');
  restore(agents);
  for (const sender of ['retired-sender', 'active-sender']) {
    const passport = join(agents, '_meta', sender, 'passport.json');
    const meta = JSON.parse(readFileSync(passport, 'utf8'));
    meta.children = ['peer'];
    writeFileSync(passport, JSON.stringify(meta));
    makeAgent(project, `${sender}/peer`);
  }

  for (const [sender, status, message] of [
    ['retired-sender', 6, /is retired/],
    ['active-sender', 1, /no complete local configuration/],
  ]) {
    const out = runDirect(project,
      join(process.cwd(), 'skills', 'agent-new', 'assets', 'lib', 'lifecycle', 'wake', 'commands.js'),
      'cmdRelay', `relay ${sender} --to peer`, 'question',
      "mod.setCommandDeps({ wakeImpl: () => { throw new Error('backend must not be called'); } });");
    assert.equal(out.status, status, out.stderr);
    assert.match(out.stderr, message);
    assert.doesNotMatch(out.stderr, /backend must not be called/);
  }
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

// Clean-clone restore regression: no manual _meta/config.json anywhere.
test('clean _meta clone: check is read-only and plans the config bootstrap; apply creates format 7 and live passports', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'entry', { id: '12345678-1234-4234-8234-123456789abc' });
  restoreProfile(agents, 'entry/leaf', { id: '22345678-1234-4234-8234-123456789abc' });
  const check = owner(project, `profile restore --check --agents-root ${agents}`);
  assert.equal(check.status, 0, check.stderr);
  const checked = JSON.parse(check.stdout);
  assert.deepEqual(checked.nodes.map((n) => n.status), ['would-restore-active', 'would-restore-active']);
  assert.deepEqual(checked.config_bootstrap, { format_version: 7, prompt_retention: 'local', status: 'planned' });
  assert.equal(existsSync(join(agents, '_meta')), false, 'check never writes');

  const apply = owner(project, `profile restore --apply --agents-root ${agents} --confirm-root ${agents}`);
  assert.equal(apply.status, 0, apply.stderr);
  const done = JSON.parse(apply.stdout);
  assert.deepEqual(done.nodes.map((n) => n.status), ['restored-active', 'restored-active']);
  assert.deepEqual(done.config_bootstrap, { format_version: 7, prompt_retention: 'local', status: 'created' });
  const portable = JSON.parse(JSON.stringify(Object.fromEntries(
    readFileSync(join(agents, 'config.ktav'), 'utf8').split('\n').filter((line) => line.includes(':')).map((line) => {
      const i = line.indexOf(':'); return [line.slice(0, i).trim(), JSON.parse(line.slice(i + 1).trim())];
    }),
  )));
  assert.equal(portable.format_version, 7, 'config.ktav is stamped format 7');
  assert.match(readFileSync(join(agents, '_meta', 'local.ktav'), 'utf8'), /prompt_retention: local/);
  assert.deepEqual(JSON.parse(readFileSync(join(agents, '_meta', 'config.json'), 'utf8')), { format_version: 7 }, 'config.json is only a format fence');
  const parent = JSON.parse(readFileSync(join(agents, '_meta', 'entry', 'passport.json'), 'utf8'));
  assert.equal(parent.state, 'live');
  assert.deepEqual(parent.children, ['leaf']);
  assert.deepEqual(JSON.parse(readFileSync(join(agents, '_meta', 'entry', 'leaf', 'passport.json'), 'utf8')).children, []);

  const again = JSON.parse(owner(project, `profile restore --apply --agents-root ${agents} --confirm-root ${agents}`).stdout);
  assert.deepEqual(again.nodes.map((n) => n.status), ['unchanged', 'unchanged']);
  const tree = JSON.parse(owner(project, 'subtree --json').stdout);
  assert.deepEqual(tree.nodes.map((n) => [n.address, n.state]), [['entry', 'active'], ['entry/leaf', 'active']]);
}));

// Paid boundary is injected, never spawned: the session-new backend call runs
// through setSessionDeps({ backendCall }) inside runDirect, so the test can
// NEVER invoke a real Claude CLI, even if the pre-configuration guard ever
// regresses — there is no PATH alias, no stub binary, and no child process on
// any PATH that could resolve one. The only child processes are node itself.
// This makes the paid step a unit/injected-backend path, not a true real-CLI
// paid invocation; the real CLI is still exercised end-to-end for restore
// check/apply, configure, and the pre-configuration refusal.
test('clean-clone flow: restore check+apply and configure via real CLI; session new refused pre-config with zero backend calls; after configure admitted exactly once through the injected deterministic backend stub', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'entry');
  const sessionModule = join(process.cwd(), 'skills', 'agent-new', 'assets', 'lib', 'lifecycle', 'session-lifecycle', 'sessions.js');
  const countPath = join(project, 'stub-calls');
  const cli = (command) => runCli(project, command);

  const check = cli(`profile restore --check --agents-root ${agents}`);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).config_bootstrap.status, 'planned');
  const apply = cli(`profile restore --apply --agents-root ${agents} --confirm-root ${agents}`);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(JSON.parse(apply.stdout).config_bootstrap.status, 'created');

  // Real CLI refusal before configuration: session new dies at the
  // completeness check, before any backend boundary is reached.
  const refused = cli('session new entry fresh');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /no complete local configuration/);
  assert.equal(existsSync(countPath), false, 'injected backend count is 0 before configuration');
  assert.deepEqual(JSON.parse(readFileSync(join(agents, '_meta', 'entry', 'passport.json'), 'utf8')).sessions, {});

  const configured = cli('profile configure entry --backend claude --model claude-sonnet-4-5 --depth-max 4 --fanout-max 6 --budget 1');
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(JSON.parse(readFileSync(join(agents, '_meta', 'config.json'), 'utf8')).format_version, 7, 'still format 7, never migrated by session new');
  assert.match(readFileSync(join(agents, 'config.ktav'), 'utf8'), /format_version: 7/);

  // Paid boundary: runDirect invokes sessionNew with a deterministic stubbed
  // backendCall — the real Claude resolver in callBackend is never reached,
  // so no real Claude install can be launched under any circumstances.
  const created = runDirect(project, sessionModule, 'sessionNew', 'session new entry fresh', '',
    `const fs = await import('node:fs'); let calls = 0; mod.setSessionDeps({ backendCall: () => { calls += 1; fs.appendFileSync(${JSON.stringify(countPath)}, String(calls)); return { result: 'stub wake', sessionId: 'stub-1', costUsd: 0, costAvailable: true, cacheReadTokens: 0, isError: false }; }, cellGitOrphan: () => false, commit: () => ({ ok: true }) });`);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /stub wake/, 'stub output satisfies the backendCall contract');
  assert.match(created.stderr, /session: stub-1/);
  assert.equal(readFileSync(countPath, 'utf8'), '1', 'exactly one injected backend invocation after configuration');
  assert.equal(readLocalSection('entry', { root: agents }).sessions.fresh.backend, 'claude');
  assert.equal(JSON.parse(readFileSync(join(agents, '_meta', 'entry', 'passport.json'), 'utf8')).sessions.fresh.backend, undefined, 'backend lives in the private local layer');
}));

test('birth under a restored parent with no local activation is refused with zero backend calls; after configure it is admitted', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'lead');
  restore(agents);
  const birthModule = join(process.cwd(), 'skills', 'agent-new', 'assets', 'lib', 'lifecycle', 'birth', 'impl.js');

  const refused = runDirect(project, birthModule, 'cmdNew', 'new lead/child --role worker --backend claude', '',
    "mod.setBirthDeps({ backendCall: () => { throw new Error('backend must not be called'); }, initGit: () => {}, settle: () => {}, postCall: (a, w, fn) => ({ ok: true, value: fn() }) });");
  assert.equal(refused.status, 6, refused.stderr);
  assert.match(refused.stderr, /no local activation/);
  assert.doesNotMatch(refused.stderr, /backend must not be called/, 'injected backend count stayed 0');
  assert.equal(existsSync(join(agents, '_meta', 'lead', 'child')), false);

  const configured = owner(project, 'profile configure lead --backend claude --model claude-sonnet-4-5 --depth-max 4 --fanout-max 6 --budget 1');
  assert.equal(configured.status, 0, configured.stderr);
  const born = runDirect(project, birthModule, 'cmdNew', 'new lead/child --role worker --backend claude --model claude-sonnet-4-5', '',
    "mod.setBirthDeps({ backendCall: () => ({ result: 'stub birth', sessionId: 'stub-birth', costUsd: 0, costAvailable: true, cacheReadTokens: 0, isError: false }), initGit: () => {}, settle: () => {}, postCall: (a, w, fn) => ({ ok: true, value: fn() }) });");
  assert.equal(born.status, 0, born.stderr);
  assert.match(born.stdout, /stub birth/);
  assert.equal(JSON.parse(readFileSync(join(agents, '_meta', 'lead', 'child', 'passport.json'), 'utf8')).state, 'live');
  assert.deepEqual(JSON.parse(readFileSync(join(agents, '_meta', 'lead', 'passport.json'), 'utf8')).children, ['child']);
}));

test('absent config over existing local metadata is refused in both modes, before any write', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'entry');
  mkdirSync(join(agents, '_meta', 'ledger'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'ledger', 'runs.jsonl'), '{}\n');
  const before = snapshot(join(agents, '_meta'));
  assert.throws(() => restore(agents), /cannot prove/);
  assert.deepEqual(snapshot(join(agents, '_meta')), before);
  const check = owner(project, `profile restore --check --agents-root ${agents}`);
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /cannot prove/);
  assert.deepEqual(snapshot(join(agents, '_meta')), before);
}));

test('a passport appearing between preflight and publish fails closed unless byte-identical; retry stays idempotent', () => withTempProject((project) => {
  const agents = join(project, '.agents');
  restoreProfile(agents, 'solo');
  mkdirSync(join(agents, '_meta'), { recursive: true }); writeFileSync(join(agents, '_meta', 'config.json'), '{"format_version":6,"prompt_retention":"local"}\n');
  assert.throws(() => restore(agents, { apply: true, 'confirm-root': agents }, (temp, dest) => {
    writeFileSync(dest, JSON.stringify({ address: 'solo', role: 'impostor', state: 'live' }));
    throw new Error('appeared during publish');
  }), /appeared during publish/);
  const foreign = readFileSync(join(agents, '_meta', 'solo', 'passport.json'));
  assert.throws(() => restore(agents, { apply: true, 'confirm-root': agents }), /Conflicting local passport/);
  assert.deepEqual(readFileSync(join(agents, '_meta', 'solo', 'passport.json')), foreign, 'foreign data is never overwritten');

  const identical = { address: 'solo', node_id: '12345678-1234-4234-8234-123456789abc', role: 'worker', competencies: [], boundaries: [], model: null, effort: null, parent: null, born: null, born_from: 'profile-restore', children: [], contacts: [], sessions: {}, limits: {}, pending_requests: [], ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, state: 'live', restored_from_profile: true, restored_portable_state: 'active' };
  writeFileSync(join(agents, '_meta', 'solo', 'passport.json'), `${JSON.stringify(identical, null, 2)}\n`);
  const retry = JSON.parse(restore(agents, { apply: true, 'confirm-root': agents }));
  assert.deepEqual(retry.nodes.map((n) => n.status), ['unchanged'], 'byte-identical retry reports unchanged, never restored-*');
}));
