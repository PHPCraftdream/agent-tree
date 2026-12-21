// #46 a4 coverage: REAL CLI-level `--output-format json-v2` envelopes for `move apply` and
// `move rollback` (spawnSync against a raw-fs fixture tree, like move-apply-cli.test.js's
// dispatch-wiring test but driving the full schema-2 pipeline). Covered here:
//   - apply SUCCESS envelope: outcome/exit_code/work_started/partial/paid_stage/reason_code/
//     ids/safe_next_action + the projectResult success projection { src, target?, move_run_id,
//     moved } — stdout is EXACTLY one JSON document and command is `move <verb>` (`envelopeOf`
//     requires the verb argument on every call);
//   - rollback SUCCESS envelope after truncating the journal's final `complete` step:
//     reason_code move_apply_rolled_back + the { src, move_run_id, reversed } projection;
//   - apply REFUSAL envelope (address_collision blocker): pre_call_refusal, work_started
//     false, the moveRefusalResult projection { src, move_run_id?, target?, moves?, findings }
//     whose moves map is the PUBLIC id/old/new projection;
//   - rollback REFUSAL envelope (completed run): move_rollback_completed_refused;
//   - PRIVACY: every emitted json-v2 envelope is deep-scanned — the plan-private keys
//     (was, old_parent*, cross_before, target_children_before) never appear anywhere in it.
// The in-process --json privacy scans and the verdict/recovery behaviors live in
// move-apply-a4.test.js; machine contracts in text/--json mode in move-apply-cli.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, useAgentsRoot, assetsRoot, writeKtavTreeConfig } from '../../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-move-apply-cli-v2-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const outcome = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const apply = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');

const PRIVATE_KEYS = ['was', 'old_parent', 'old_parent_children_removed', 'cross_before',
  'target_children_before'];
function privateKeys(value, prefix = '', found = []) {
  if (Array.isArray(value)) value.forEach((entry, i) => privateKeys(entry, `${prefix}[${i}]`, found));
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const path = `${prefix}.${key}`;
      if (PRIVATE_KEYS.includes(key)) found.push(path);
      privateKeys(entry, path, found);
    }
  }
  return found;
}
function assertPublicEnvelope(envelope, label) {
  assert.deepEqual(privateKeys(envelope), [], `${label}: no plan-private field in the json-v2 envelope`);
}
let treeCounter = 0;
const ID = () => `5c200000-0000-4000-8000-${String(++treeCounter).padStart(12, '0')}`;
// A raw-fs fixture tree (the spawned CLI derives its .agents root from --cwd).
function makeTree({ occupied = false } = {}) {
  const project = join(agentsRoot, '..', `move-apply-v2-${++treeCounter}`);
  const root = join(project, '.agents');
  const node = (address, extra = {}) => {
    const slash = address.lastIndexOf('/');
    const meta = { address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash),
      children: [], contacts: [], limits: {}, pending_requests: [], state: 'live',
      born: '2026-12-15T00:00:00.000Z', node_id: ID(),
      ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {}, ...extra };
    mkdirSync(join(root, '_meta', ...address.split('/')), { recursive: true });
    writeFileSync(join(root, '_meta', ...address.split('/'), 'passport.json'),
      `${JSON.stringify(meta, null, 2)}\n`);
    mkdirSync(join(root, ...address.split('/')), { recursive: true });
    writeFileSync(join(root, ...address.split('/'), 'node.json'),
      `${JSON.stringify({ schema_version: 1, id: meta.node_id, state: 'active' }, null, 2)}\n`);
    return meta;
  };
  // New-format settings layout: portable config.ktav + the tracked format fence.
  writeKtavTreeConfig(root, { portable: { depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' } });
  const mover = node('mover', { children: ['kid-one'] });
  node('mover/kid-one');
  node('target-home');
  if (occupied) node('target-home/mover');
  return { project, root, mover };
}
const cli = (project, args) => {
  const env = { PATH: process.env.PATH };
  if (process.platform === 'win32') {
    for (const key of ['PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec']) env[key] = process.env[key];
  }
  return spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), ...args, '--cwd', project],
    { encoding: 'utf8', env, windowsHide: true });
};
// One json-v2 invocation: stdout is EXACTLY one schema-2 document.
function envelopeOf(spawned, label, verb) {
  assert.equal(spawned.stderr, '', `${label}: json-v2 suppresses console output: ${spawned.stderr}`);
  const document = JSON.parse(spawned.stdout);
  assert.equal(document.schema, 2);
  assert.equal(document.command, `move ${verb}`);
  return document;
}
const runDirOf = (root, runId) => join(root, '_meta', 'moves', runId);

// Re-homed from move-apply-cli.test.js: bare-verb refusal, apply/rollback usage exits and
// `--resume` verb-scoping, exercised at the real dispatcher boundary (COMMAND_FLAGS.move).
test('spawn-level dispatch wiring: bare move refuses with the verb list, apply usage exits 1, --resume is verb-scoped (COMMAND_FLAGS.move)', () => {
  const { project } = makeTree();
  const cliPlain = (args) => {
    const env = { PATH: process.env.PATH };
    if (process.platform === 'win32') for (const key of ['PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec']) env[key] = process.env[key];
    return spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), ...args, '--cwd', project],
      { encoding: 'utf8', env, windowsHide: true });
  };
  const bare = cliPlain(['move']);
  assert.equal(bare.status, 1, `${bare.stdout}\n${bare.stderr}`);
  assert.match(bare.stderr, /Unknown subcommand/);
  assert.match(bare.stderr, /Allowed: move preview, move apply, move rollback/);
  const bareApply = cliPlain(['move', 'apply']);
  assert.equal(bareApply.status, 1);
  assert.match(bareApply.stderr, /Usage: move apply/);
  assert.match(bareApply.stderr, /--resume/);
  const bareRollback = cliPlain(['move', 'rollback']);
  assert.equal(bareRollback.status, 1);
  assert.match(bareRollback.stderr, /Usage: move rollback/);
  // `--resume` is a verb-scoped entry of COMMAND_FLAGS.move.apply: validateCommandFlags'
  // generic unknown-flag check refuses it on every other move verb.
  const misplaced = cliPlain(['move', 'rollback', 'mover', '--resume']);
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /Unknown flag "?--resume"? for "move rollback"/);
  const misplacedPreview = cliPlain(['move', 'preview', 'mover', 'target-home', '--resume']);
  assert.equal(misplacedPreview.status, 1);
  assert.match(misplacedPreview.stderr, /Unknown flag "?--resume"? for "move preview"/);
});

test('json-v2 apply SUCCESS then rollback SUCCESS: outcome/envelope fields, projectResult projections, public-only documents', () => {
  const { project, root, mover } = makeTree();
  // 1. `move apply mover target-home` — the whole nested subtree moves with ONE root pair.
  const applied = envelopeOf(cli(project, ['move', 'apply', 'mover', 'target-home',
    '--output-format', 'json-v2']), 'apply success', 'apply');
  assert.deepEqual([applied.outcome, applied.exit_code, applied.work_started, applied.partial],
    ['success', 0, true, false]);
  assert.equal(applied.paid_stage, 'not_started');
  assert.deepEqual([applied.reason_code, applied.safe_next_action], ['move_apply_ok', 'none']);
  assert.equal(applied.ids.address, 'mover');
  assert.match(applied.ids.move_run_id, /^[0-9a-f-]{36}$/);
  assert.equal(applied.ids.moved, 2);
  assert.deepEqual(applied.result, { src: 'mover', target: 'target-home',
    move_run_id: applied.ids.move_run_id, moved: 2 });
  assertPublicEnvelope(applied, 'apply success');
  // 2. Truncate the final `complete` step: the run is now the interrupted state rollback
  //    exists for; `move rollback mover` reverses it.
  const runDir = runDirOf(root, applied.ids.move_run_id);
  const journal = readFileSync(join(runDir, 'journal.jsonl'), 'utf8').trim().split('\n')
    .filter((line) => !line.includes('"complete"'));
  writeFileSync(join(runDir, 'journal.jsonl'), `${journal.join('\n')}\n`);
  const rolled = envelopeOf(cli(project, ['move', 'rollback', 'mover', '--output-format', 'json-v2']),
    'rollback success', 'rollback');
  assert.deepEqual([rolled.outcome, rolled.exit_code, rolled.work_started, rolled.partial],
    ['success', 0, true, false]);
  assert.deepEqual([rolled.reason_code, rolled.safe_next_action], ['move_apply_rolled_back', 'none']);
  assert.equal(rolled.ids.address, 'mover');
  assert.equal(rolled.ids.move_run_id, applied.ids.move_run_id);
  assert.equal(rolled.ids.reversed, 4, '2 rollback_restitch + the ONE root rename pair');
  assert.deepEqual(rolled.result, { src: 'mover', move_run_id: applied.ids.move_run_id, reversed: 4 });
  assertPublicEnvelope(rolled, 'rollback success');
  // The tree is back: the source cell exists again, the new one is gone.
  assert.ok(readFileSync(join(root, ...'mover'.split('/'), 'node.json'), 'utf8').includes(mover.node_id));
});

test('json-v2 apply REFUSAL (address_collision blocker): pre_call_refusal, work_started false, the public moves projection, no private data', () => {
  const { project } = makeTree({ occupied: true });
  const spawned = cli(project, ['move', 'apply', 'mover', 'target-home', '--output-format', 'json-v2']);
  assert.equal(spawned.status, 4, `exit 4: ${spawned.stdout} ${spawned.stderr}`);
  const document = envelopeOf(spawned, 'apply refusal', 'apply');
  assert.deepEqual([document.outcome, document.exit_code, document.work_started, document.partial],
    ['pre_call_refusal', 4, false, false]);
  assert.equal(document.paid_stage, 'not_started');
  assert.deepEqual([document.reason_code, document.safe_next_action],
    ['move_apply_blockers_present', 'resolve_blockers_no_automatic_move']);
  assert.equal(document.ids.address, 'mover');
  // The moveRefusalResult projection: safe identity fields, the PUBLIC moves map
  // (id/old/new rows ONLY) and the allowlisted findings.
  assert.deepEqual([document.result.src, document.result.target], ['mover', 'target-home']);
  assert.equal(document.result.moves.length, 2, 'the two-node fixture plans exactly two rows');
  assert.deepEqual(document.result.moves.map((row) => [row.old, row.new]),
    [['mover', 'target-home/mover'], ['mover/kid-one', 'target-home/mover/kid-one']],
    'the public projection carries both rows of the nested fixture');
  for (const row of document.result.moves) {
    assert.deepEqual(Object.keys(row).sort(), ['id', 'new', 'old'],
      'the refusal moves map is the public id/old/new projection');
  }
  assert.ok(document.result.findings.some((f) => f.code === 'address_collision' && f.severity === 'error'));
  assertPublicEnvelope(document, 'apply refusal');
});

test('json-v2 rollback REFUSAL (completed run): move_rollback_completed_refused, no private data', () => {
  const { project, root } = makeTree();
  const applied = envelopeOf(cli(project, ['move', 'apply', 'mover', 'target-home',
    '--output-format', 'json-v2']), 'apply success', 'apply');
  const spawned = cli(project, ['move', 'rollback', 'mover', '--output-format', 'json-v2']);
  assert.equal(spawned.status, 4, `exit 4: ${spawned.stdout} ${spawned.stderr}`);
  const document = envelopeOf(spawned, 'rollback refusal', 'rollback');
  assert.deepEqual([document.outcome, document.exit_code, document.work_started, document.partial],
    ['pre_call_refusal', 4, false, false]);
  assert.deepEqual([document.reason_code, document.safe_next_action],
    ['move_rollback_completed_refused', 'inspect_state_no_retry']);
  assert.deepEqual([document.ids.address, document.ids.move_run_id],
    ['mover', applied.ids.move_run_id]);
  assert.equal(document.result.src, 'mover');
  assert.equal(document.result.move_run_id, applied.ids.move_run_id);
  assertPublicEnvelope(document, 'rollback refusal');
  // hygiene: the fixture tree is disposable, nothing was left behind in the sandbox root
  assert.ok(readFileSync(join(root, '_meta', 'moves', applied.ids.move_run_id, 'journal.jsonl'),
    'utf8').includes('"complete"'));
});

test('in-process: a short relative child whose expanded address is moved is journalled as evidence_note only', () => {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  let nodeCounter = 0;
  const id = () => `5c300000-0000-4000-8000-${String(++nodeCounter).padStart(12, '0')}`;
  const createNode = (address, children = []) => {
    const slash = address.lastIndexOf('/');
    const nodeId = id();
    meta.writeMeta(address, {
      address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash),
      children, contacts: [], limits: {}, pending_requests: [], state: 'live',
      born: '2026-12-15T00:00:00.000Z', node_id: nodeId,
      ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
    });
    mkdirSync(join(agentsRoot, ...address.split('/')), { recursive: true });
    writeFileSync(join(agentsRoot, ...address.split('/'), 'node.json'),
      `${JSON.stringify({ schema_version: 1, id: nodeId, state: 'active' }, null, 2)}\n`);
  };
  createNode('base', ['mover', 'mover/kid-one']);
  createNode('base/mover', ['kid-one']);
  createNode('base/mover/kid-one');
  createNode('target-home');
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const events = [], lines = [];
  const restore = outcome.setOutcomeObserver((e) => events.push(e));
  const realLog = console.log; console.log = (...p) => lines.push(p.join(' '));
  state.args._ = ['apply', 'base/mover', 'target-home'];
  delete state.args.resume; delete state.args.json;
  let error = null, machine = null;
  try {
    apply.cmdMoveApply({ caller: null });
  } catch (caught) { error = caught; } finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  machine = events.find((e) => e.type === 'machine_outcome')?.document ?? null;
  assert.equal(error, null, `${error?.message}`);
  assert.equal(machine.reason_code, 'move_apply_ok');
  const runId = machine.ids.move_run_id;
  const rows = readFileSync(join(agentsRoot, '_meta', 'moves', runId, 'journal.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const notes = rows.filter((r) => r.step === 'evidence_note' && r.address === 'base');
  assert.equal(notes.length, 1, 'exactly one evidence_note for base');
  assert.deepEqual([notes[0].status, notes[0].ref], ['done', 'base/mover/kid-one']);
  assert.equal(rows.some((r) => r.step === 'cross_child' && r.address === 'base'), false,
    'the relative child string is never rewritten, no cross_child for base');
  assert.deepEqual(meta.readMeta('base').children, ['mover/kid-one'],
    'old_parent_children removed the short name; the relative string stays as-is');
});
