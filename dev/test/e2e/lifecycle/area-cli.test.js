// Area requests through the real entry (spawned engine copy). Lives under e2e/lifecycle because
// unit/lifecycle is at its entry limit; the in-process rules are in area-rules.test.js, same folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy whose default backend ("claude", the one an approval births with) is a stub: no paid call.
// A role containing FAILME makes the stub's birth fail.
const STUB_CLAUDE = [
  "export const name = 'claude';",
  "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
  "export const policyKeys = ['agent_engine', 'agent_push', 'initiative'];",
  "export const envKeys = [];",
  'export function timeoutMs() { return 5000; }',
  'export function validateOpts() {}',
  'export function call({ resumeSessionId, message }) {',
  "  if (message.includes('FAILME')) return { isError: true, result: 'stub failed', sessionId: 'failed', costUsd: 0, costAvailable: true };",
  "  return { isError: false, result: 'stub born', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
  '}',
].join('\n');

function setup() {
  const root = sandbox('agent-tree-area-cli-');
  const engine = join(root, 'engine');
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'claude.js'), STUB_CLAUDE);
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

function must(out, status = 0) {
  assert.equal(out.status, status, out.stderr);
  return out;
}

function passportOf(agents, address) {
  const path = join(agents, '_meta', ...address.split('/'), 'passport.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

// Every prompt copy in a node's cell whose text matches `pattern`.
function copiesOf(agents, address, pattern) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.md') && pattern.test(readFileSync(path, 'utf8'))) found.push(path);
    }
  };
  walk(join(agents, '_meta', ...address.split('/'), 'prompt-journal'));
  return found;
}

test('the owner approves an agent request; the node exists and the request is gone', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  must(run(['new', 'root/child', '--role', 'worker']));

  must(run(['delegate', 'area', 'root/lead2', '--role', 'reviewer', '--reason', 'load'], { caller: 'root' }), 5);

  const listed = JSON.parse(must(run(['area', 'list', '--json'])).stdout);
  assert.equal(listed.schema, 1);
  assert.equal(listed.requests.length, 1);
  assert.equal(listed.requests[0].address, 'root/lead2');
  assert.equal(listed.requests[0].requester, 'root');
  assert.equal(listed.requests[0].may_decide, true);

  must(run(['area', 'approve', 'root/lead2']));
  const born = passportOf(agents, 'root/lead2');
  assert.ok(born, 'the node exists');
  assert.equal(born.parent, 'root');
  assert.equal(born.role, 'reviewer');
  assert.deepEqual(passportOf(agents, 'root').pending_requests, []);
  assert.equal(copiesOf(agents, 'root', /^- kind: area_decision$/m).length > 0, true);
});

test('the decide hints name the engine as the agent environment does, not a bare file name', () => {
  const { run } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  const asked = must(run(['delegate', 'area', 'root/lead2', '--role', 'reviewer'], { caller: 'root' }), 5);
  assert.match(asked.stdout, /node "\$AGENT_TREE_ENGINE" area approve root\/lead2 --cwd "\$AGENT_TREE_PROJECT"/);
  assert.match(asked.stdout, /node "\$AGENT_TREE_ENGINE" area refuse root\/lead2 --reason "\.\.\." --cwd "\$AGENT_TREE_PROJECT"/);
  assert.doesNotMatch(asked.stdout, /agent-tree\.js/);
  // The owner has no AGENT_TREE_* variables: its hints carry placeholders (one rule, see hint.js).
  const listed = must(run(['area', 'list'])).stdout;
  assert.match(listed, /decide: node "<ENGINE>" area approve root\/lead2 --cwd "<PROJECT>"/);
  assert.doesNotMatch(listed, /AGENT_TREE_ENGINE/);
});

test('a child asks, its parent approves; the child may not approve its own request', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  must(run(['new', 'root/child', '--role', 'worker']));

  must(run(['delegate', 'area', 'root/child/leaf', '--role', 'helper'], { caller: 'root/child' }), 5);
  must(run(['area', 'approve', 'root/child/leaf'], { caller: 'root/child' }), 1);
  assert.equal(passportOf(agents, 'root/child/leaf'), null);

  must(run(['area', 'approve', 'root/child/leaf'], { caller: 'root' }));
  assert.equal(passportOf(agents, 'root/child/leaf').parent, 'root/child');
  assert.deepEqual(passportOf(agents, 'root/child').pending_requests, []);
});

test('a refusal removes the request, creates no node, and tells the requester in its own cell', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));

  must(run(['delegate', 'area', 'root/nope', '--role', 'x'], { caller: 'root' }), 5);
  must(run(['area', 'refuse', 'root/nope', '--reason', 'not now']));
  assert.equal(passportOf(agents, 'root/nope'), null);
  assert.deepEqual(passportOf(agents, 'root').pending_requests, []);
  assert.equal(copiesOf(agents, 'root', /Reason: not now. Outcome: refused/).length > 0, true);
});

test('a failed birth keeps the request pending', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));

  must(run(['delegate', 'area', 'root/bad', '--role', 'FAILME'], { caller: 'root' }), 5);
  must(run(['area', 'approve', 'root/bad']), 4);
  assert.equal(passportOf(agents, 'root/bad'), null);
  assert.equal(passportOf(agents, 'root').pending_requests.length, 1);
});

test('the owner cannot ask with delegate area; an old tree refuses the decision and still lists', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));

  const owner = run(['delegate', 'area', 'root/x', '--role', 'r']);
  must(owner, 1);
  assert.match(owner.stderr, /new <address>/);

  must(run(['delegate', 'area', 'root/old', '--role', 'r'], { caller: 'root' }), 5);
  // Demote the born format-7 tree to a legacy format-3 tree: the fence is the
  // only format source once the Ktav layers are removed.
  rmSync(join(agents, 'config.ktav'), { force: true });
  rmSync(join(agents, '_meta', 'local.ktav'), { force: true });
  writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ format_version: 3 }));
  const refused = run(['area', 'approve', 'root/old']);
  must(refused, 1);
  assert.match(refused.stderr, /format 3/);
  must(run(['area', 'list']));
});

test('delegate area --json: one document carrying the pending request, exit 5; a refusal prints no document', () => {
  const { run } = setup();
  must(run(['new', 'root', '--role', 'lead']));

  const out = run(['delegate', 'area', 'root/jsn', '--role', 'json check', '--json'], { caller: 'root' });
  must(out, 5);
  const doc = JSON.parse(out.stdout);
  assert.equal(doc.schema, 1);
  assert.equal(doc.exit, 5);
  assert.equal(doc.address, 'root/jsn');
  assert.equal(doc.delegated_by, 'root');
  assert.deepEqual(doc.chain, ['root']);
  assert.equal(doc.answer, null);
  assert.equal(doc.cost_usd, 0);
  assert.equal(doc.error, null);
  assert.equal(doc.pending_request.kind, 'area');
  assert.equal(doc.pending_request.address, 'root/jsn');
  assert.equal(doc.pending_request.role, 'json check');

  const refusal = run(['delegate', 'area', 'root/a/b', '--role', 'x', '--json'], { caller: 'root' });
  must(refusal, 1);
  assert.equal(refusal.stdout, '');
});

test('an already-pending legacy request with a reserved child name is refused at approval', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead']));
  const passportPath = join(agents, '_meta', 'root', 'passport.json');
  const rootMeta = JSON.parse(readFileSync(passportPath, 'utf8'));
  rootMeta.pending_requests = [{
    kind: 'area', address: 'root/notes', role: 'legacy', model: 'claude-haiku-4-5', effort: 'low',
    source: null, reason: 'pending before the rule', time: '2026-12-09T00:00:00.000Z', requester: 'root',
    backend: 'claude', backend_opts: {},
  }];
  writeFileSync(passportPath, JSON.stringify(rootMeta, null, 2) + '\n');
  const notesFile = join(agents, 'root', 'notes', 'memory.md');
  mkdirSync(join(agents, 'root', 'notes'), { recursive: true });
  writeFileSync(notesFile, 'keep');
  const refused = run(['area', 'approve', 'root/notes']);
  must(refused, 1);
  assert.match(refused.stderr, /reserved/i);
  assert.equal(passportOf(agents, 'root/notes'), null);
  assert.equal(JSON.parse(readFileSync(passportPath, 'utf8')).pending_requests.length, 1);
  assert.equal(readFileSync(notesFile, 'utf8'), 'keep');
});
