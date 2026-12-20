// #45: real-CLI contracts for `move preview` (spawn level, like the portability diagnose
// tests). A tree is built in-process, then the real agent-tree.js process is invoked: success
// exit 0 with the always-printed UUID map, blockers exit 4, usage exit 1, an agent caller
// (AGENT_TREE_CALLER) refused with exit 1 before any read, and the `--output-format json-v2`
// envelope on both the success and the blocker path. The envelope's `result` follows
// result-projections.js exactly: scope/src/target, the UUID-gated moves map (rows without a
// valid UUID are dropped) and the per-finding allowlist, which handoff_map_link findings
// (address/operation_id/ref/direction) pass. The blocker projection keeps target and moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, useAgentsRoot, assetsRoot } from '../../helpers/lifecycle/fixture.js';

const project = join(sandbox('agent-tree-move-cli-'), 'project');
const agents = join(project, '.agents');
mkdirSync(project, { recursive: true });
useAgentsRoot(agents);
process.argv.push('--cwd', project);
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${SRC}/kid-two`;
const TGT = 'target-home';
const OTHER = 'move-other';
let nextNodeId = 0;
const newNodeId = () => `36000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
let nextId = 0;
const newId = () => `37000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
function createNode(address, { children = [], nodeId } = {}) {
  const slash = address.lastIndexOf('/');
  const uuid = nodeId ?? newNodeId();
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children,
    contacts: [], limits: {}, pending_requests: [], state: 'live',
    born: `2026-12-15T00:00:00.000Z-${address}`, node_id: uuid,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agents, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: uuid, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function setup() {
  rmSync(agents, { recursive: true, force: true });
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one', 'kid-two'] });
  createNode(K1);
  createNode(K2);
  createNode(TGT);
  createNode(OTHER);
}
setup();
function isolatedEnv(base, extra = {}) {
  const env = { HOME: join(base, 'home'), USERPROFILE: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'home', '.config') };
  for (const name of process.platform === 'win32' ? ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'AGENT_TREE_CALLER'] : ['PATH', 'AGENT_TREE_CALLER']) {
    if (extra[name] === undefined) {
      const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
      if (key) env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}
// The real CLI, run in a fresh process against the explicit project tree.
function cli(args, { caller, deleteCaller = false } = {}) {
  const env = isolatedEnv(join(tmpdir(), 'agent-tree-move-cli-env'));
  if (caller) env.AGENT_TREE_CALLER = caller;
  if (deleteCaller) delete env.AGENT_TREE_CALLER;
  return spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), ...args, '--cwd', project],
    { encoding: 'utf8', env, windowsHide: true });
}
// A portable owner map in the moved sender's cell (agent: link shape, as publishOwnerMap writes).
function writeOwnerMap(id) {
  const dir = join(agents, ...SRC.split('/'), 'notes', 'area-handoffs');
  mkdirSync(dir, { recursive: true });
  const encoded = K1.split('/').map(encodeURIComponent).join('%2F');
  writeFileSync(join(dir, `${id}.md`),
    `<!-- area-handoff:${id}:${'a'.repeat(64)} -->\n# Area owner: t\n\nSpecialist: [x](agent:${encoded})\n`);
}

test('a clean preview exits 0 through the real CLI and always prints the UUID map and rollback plan', () => {
  const out = cli(['move', 'preview', SRC, TGT], { deleteCaller: true });
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
  assert.match(out.stdout, /Moves \(stable UUID: old -> new\)/);
  const row = out.stdout.match(new RegExp(`  (${newNodeId().slice(0, 4)}[0-9a-f-]+): ${SRC} -> ${TGT}/mover`));
  assert.ok(row, 'the source row carries its stable UUID');
  assert.match(out.stdout, /mover\/kid-one -> target-home\/mover\/kid-one/);
  assert.match(out.stdout, /Rollback plan/);
  assert.match(out.stdout, /Preview complete, 0 warning\(s\)\. The move has NOT been applied\./,
    'warnings are warn-severity only: the informational rollback_plan is not a warning');
  assert.match(out.stdout, /move preview: 3 move\(s\), 1 finding\(s\): rollback_plan=1\./);
  assert.equal(out.stdout.includes('No move findings'), false);
});

test('the schema-1 --json document and the json-v2 success envelope through the real CLI', () => {
  const v1 = cli(['move', 'preview', SRC, TGT, '--json'], { deleteCaller: true });
  assert.equal(v1.status, 0, `${v1.stdout}\n${v1.stderr}`);
  const document = JSON.parse(v1.stdout);
  assert.deepEqual([document.schema, document.scope, document.src, document.target], [1, SRC, SRC, TGT]);
  assert.equal(document.moves.length, 3);
  for (const move of document.moves) {
    assert.match(move.id, /^[0-9a-f-]{36}$/);
    assert.equal(move.new, move.old === SRC ? `${TGT}/mover` : `${TGT}/${move.old}`);
  }
  assert.deepEqual(document.findings.map((f) => f.code), ['rollback_plan']);

  const v2 = cli(['move', 'preview', SRC, TGT, '--output-format', 'json-v2'], { deleteCaller: true });
  assert.equal(v2.status, 0, `${v2.stdout}\n${v2.stderr}`);
  const envelope = JSON.parse(v2.stdout);
  assert.deepEqual([envelope.schema, envelope.command, envelope.outcome], [2, 'move preview', 'success']);
  assert.deepEqual([envelope.reason_code, envelope.exit_code], ['move_preview_ok', 0]);
  assert.equal(envelope.work_started, false);
  assert.equal(envelope.partial, false);
  assert.equal(envelope.paid_stage, 'not_started');
  assert.deepEqual(envelope.ids, { address: SRC });
  assert.equal(envelope.safe_next_action, 'none');
  // The result projection carries scope beside src (review a2: the old fixture wrongly
  // expected no scope while the scope exists).
  assert.deepEqual(envelope.result, { scope: SRC, src: SRC, target: TGT, moves: document.moves, findings: envelope.result.findings });
  assert.deepEqual(envelope.result.findings.map((f) => f.code), ['rollback_plan']);

  // A handoff_map_link finding passes the projection allowlist with its link fields intact.
  const mapId = newId();
  writeOwnerMap(mapId);
  const linked = cli(['move', 'preview', SRC, TGT, '--output-format', 'json-v2'], { deleteCaller: true });
  assert.equal(linked.status, 0, `${linked.stdout}\n${linked.stderr}`);
  const linkEnvelope = JSON.parse(linked.stdout);
  const mapFinding = linkEnvelope.result.findings.find((f) => f.code === 'handoff_map_link');
  assert.ok(mapFinding, 'the informational owner-map link survives the allowlist');
  assert.deepEqual([mapFinding.address, mapFinding.operation_id, mapFinding.ref, mapFinding.direction],
    [SRC, mapId, K1, 'outgoing']);
  assert.equal('copy' in mapFinding, false, 'no internal field leaks through the projection');
  assert.match(mapFinding.detail, /Informational only\./);
});

test('blockers exit 4 in text form; the json-v2 blocker envelope keeps target and moves, dropping rows without a valid UUID', () => {
  // One moved child loses its portable identity: its moves row carries no id and must be
  // dropped by the json-v2 projection, while the UUID-keyed rows and the target survive.
  rmSync(join(agents, ...SRC.split('/'), 'notes'), { recursive: true, force: true }); // drop the owner map from the success test
  rmSync(join(agents, ...K2.split('/'), 'node.json'));
  meta.writeMeta(K2, { ...meta.readMeta(K2), node_id: null });
  createNode(`${TGT}/mover`); // occupied new address: address_collision blocker
  const text = cli(['move', 'preview', SRC, TGT], { deleteCaller: true });
  assert.equal(text.status, 4, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, /Blockers/);
  assert.match(text.stdout,
    /address_collision \(error\) \[address=target-home\/mover\]: A passport or cell already exists at the target address\./,
    'the text line carries the finding tag block before the detail');
  assert.match(text.stdout, /node_identity_missing \(error\)/);
  assert.equal(text.stdout.includes('Preview complete'), false);
  assert.match(text.stdout, /Rollback plan/, 'the rollback plan prints on the blocker path too');

  const v2 = cli(['move', 'preview', SRC, TGT, '--output-format', 'json-v2'], { deleteCaller: true });
  assert.equal(v2.status, 4, `${v2.stdout}\n${v2.stderr}`);
  const envelope = JSON.parse(v2.stdout);
  assert.deepEqual([envelope.outcome, envelope.reason_code, envelope.exit_code], ['success', 'move_preview_blockers_present', 4]);
  assert.equal(envelope.work_started, false);
  assert.equal(envelope.paid_stage, 'not_started');
  assert.equal(envelope.safe_next_action, 'resolve_blockers_no_automatic_move');
  assert.deepEqual(envelope.ids, { address: SRC });
  assert.equal(envelope.result.scope, SRC, 'the blocker result keeps the scope too');
  assert.equal(envelope.result.target, TGT, 'the blocker projection keeps the target');
  assert.deepEqual(envelope.result.moves.map((m) => m.old).sort(), [SRC, K1].sort(),
    'the UUID-less row is dropped, the UUID-keyed rows survive');
  const codes = envelope.result.findings.map((f) => f.code);
  assert.deepEqual(new Set(codes), new Set(['address_collision', 'node_identity_missing', 'rollback_plan']));
  for (const finding of envelope.result.findings) {
    assert.deepEqual(Object.keys(finding).filter((key) => !['code', 'severity', 'address', 'path', 'detail'].includes(key)), [],
      'the result projection is allowlisted: no field outside the finding schema');
    assert.match(finding.detail, /^.{1,300}$/s);
  }
  // The schema-1 --json document still carries the FULL map, including the id-less row.
  const v1 = cli(['move', 'preview', SRC, TGT, '--json'], { deleteCaller: true });
  assert.equal(v1.status, 4);
  const document = JSON.parse(v1.stdout);
  assert.deepEqual(document.moves.map((m) => m.old).sort(), [SRC, K1, K2]);
  assert.deepEqual(document.moves.find((m) => m.old === K2), { old: K2, new: `${TGT}/mover/kid-two` });
});

test('usage errors exit 1 and an agent caller is refused with exit 1 before any tree read', () => {
  const usage = cli(['move'], { deleteCaller: true });
  assert.equal(usage.status, 1, `${usage.stdout}\n${usage.stderr}`);
  assert.match(usage.stderr, /Unknown subcommand|Usage: move preview/);
  const bare = cli(['move', 'preview'], { deleteCaller: true });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /Usage: move preview/);
  const badAddress = cli(['move', 'preview', '..', 'x'], { deleteCaller: true });
  assert.equal(badAddress.status, 1);
  assert.match(badAddress.stderr, /Invalid move address/);

  // An agent (env-identified) is refused outright — the message names the owner path.
  const agent = cli(['move', 'preview', SRC, TGT], { caller: K1 });
  assert.equal(agent.status, 1, `${agent.stdout}\n${agent.stderr}`);
  assert.equal(agent.stdout, '', 'the refusal happens before any tree read: nothing is printed');
  assert.match(agent.stderr, /only to the tree owner/);
  assert.match(agent.stderr, /AGENT_TREE_CALLER/);
  // A forged caller value is refused before anything else, never taken for the owner.
  const ghost = cli(['move', 'preview', SRC, TGT], { caller: 'no-such-agent' });
  assert.equal(ghost.status, 1);
  assert.match(ghost.stderr, /does not name an existing agent/);
  // And the owner still runs the command on the very same tree (blockers and all).
  const owner = cli(['move', 'preview', SRC, TGT], { deleteCaller: true });
  assert.equal(owner.status, 4);
});
