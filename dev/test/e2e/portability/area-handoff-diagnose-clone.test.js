// #44 phase 2: clean-clone and CLI contracts for `area handoff diagnose`.
// A real handoff is run through the lifecycle on a project tree, committed and
// cloned exactly like dev/test/e2e/portability/area-handoff-clone.test.js does
// (profile export --apply, then a git clone: .agents/_meta is git-ignored, so the
// clone carries only portable data and has no private handoff state), the portable
// passports are rebuilt by the real `profile restore --apply` with explicit root
// confirmation, and the real CLI process is invoked in the clone. This pins the
// absence-of-evidence boundary, the schema-1 `--json` document, the `--output-format
// json-v2` envelope, and the refusal exit codes (out-of-scope 1, unknown address 3,
// findings 4, clean 0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, useAgentsRoot, assetsRoot } from '../../helpers/lifecycle/fixture.js';

const project = join(sandbox('agent-tree-diagnose-clone-'), 'project');
const agents = join(project, '.agents');
mkdirSync(project, { recursive: true });
useAgentsRoot(agents);
process.argv.push('--cwd', project);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const LEAD = 'clone-lead';
const CHILD = `${LEAD}/specialist`;
const TOPIC = 'API compatibility';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const NOTE = '# Compatibility\n\nPreserve the stable response shape.\n';
const ID = '80000000-0000-4000-8000-000000000001';

function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
function asOwner(fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  delete process.env.AGENT_TREE_CALLER;
  try { return fn(); }
  finally { if (previous !== undefined) process.env.AGENT_TREE_CALLER = previous; }
}
function createNode(address, { parent, children = [], id } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: {}, pending_requests: [],
    state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: id ?? '32000000-0000-4000-8000-000000000001',
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agents, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: id ?? '32000000-0000-4000-8000-000000000001', role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
// Real lifecycle to completion, exactly as a production handoff ends.
function runCompleteHandoff() {
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(LEAD, { children: ['specialist'] });
  createNode(CHILD, { id: '33000000-0000-4000-8000-000000000002' });
  const notes = join(agents, LEAD, 'notes');
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, 'topic.md'), NOTE);
  const input = {
    operation_id: ID, sender: LEAD, recipient: CHILD, topic: TOPIC, overview: 'Overview for the specialist.',
    boundaries: ['API behavior only'], selected_notes: [{ path: 'topic.md', sha256: HASH(NOTE) }],
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoff(input)).status, 'awaiting_receipt');
  assert.equal(withCaller(CHILD, () => handoff.recordHandoffReceipt(ID, 'accepted')).status, 'accepted');
  for (const phase of ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']) {
    asOwner(() => handoff.recordHandoffPhase(ID, phase));
  }
  assert.equal(asOwner(() => handoff.finalizeHandoff(ID)).progress.owner_map_done, true);
  const copy = join(agents, CHILD, 'notes', '.handoff', ID, 'topic.md');
  mkdirSync(join(copy, '..'), { recursive: true });
  writeFileSync(copy, NOTE);
}
function git(cwd, args, env) {
  const out = spawnSync('git', ['-c', 'user.name=Agent Tree test', '-c', 'user.email=at44@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(out.status, 0, `git ${args.join(' ')}\n${out.stderr}`);
  return out.stdout.trim();
}
function isolatedEnv(base, extra = {}) {
  const env = { HOME: join(base, 'home'), USERPROFILE: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'home', '.config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'git-home', 'config'), GIT_TERMINAL_PROMPT: '0' };
  for (const name of process.platform === 'win32' ? ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec'] : ['PATH']) {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}
// The real CLI, run in a fresh process against an explicit agents root.
function cli(rootArgs, { caller, cwd } = {}) {
  const env = isolatedEnv(join(tmpdir(), 'agent-tree-diagnose-clone-env'));
  if (caller) env.AGENT_TREE_CALLER = caller;
  return spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), ...rootArgs, '--cwd', cwd ?? project],
    { encoding: 'utf8', env, windowsHide: true });
}

// Build the completed handoff once; the clone is shared by the CLI tests below.
runCompleteHandoff();
assert.equal(meta.readMeta(LEAD).children.includes('specialist'), true);
writeFileSync(join(project, '.gitignore'), '.agents/_meta/*\n!.agents/_meta/config.json\n');
// Publish the portable passports exactly like the working portability tests
// (dev/test/e2e/portability/area-handoff-clone.test.js): `profile export --apply`, then a
// plain git clone. The format-7 gitignore keeps the tracked format fence committable while
// `_meta`'s private state stays ignored, so the clone carries ONLY portable data (owner
// maps, selected copies, exported node.json profiles, config.ktav and the fence) — no
// original passports, no raw private `_meta` state.
const exporter = spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), 'profile', 'export', '--apply',
  '--agents-root', agents, '--confirm-root', agents],
{ encoding: 'utf8', env: isolatedEnv(join(tmpdir(), 'agent-tree-diagnose-clone-export')), windowsHide: true });
assert.equal(exporter.status, 0, `profile export failed:\n${exporter.stdout}\n${exporter.stderr}`);
const gitEnv = isolatedEnv(join(tmpdir(), 'agent-tree-diagnose-clone-git'));
git(project, ['init', '-q'], gitEnv);
git(project, ['add', '-A'], gitEnv);
git(project, ['commit', '-q', '-m', 'portable handoff'], gitEnv);
const clone = join(project, '..', 'restored-clone');
git(project, ['clone', '--no-hardlinks', '--quiet', project, clone], gitEnv);
const cloneAgents = join(clone, '.agents');
const cloneIgnore = readFileSync(join(clone, '.gitignore'), 'utf8');
assert.ok(cloneIgnore.includes('.agents/_meta/*') && cloneIgnore.includes('!.agents/_meta/config.json'),
  `the clone carries the format-7 tracked/ignored split:\n${cloneIgnore}`);
// A genuine clean clone: git carried the portable data (including the tracked fence and
// config.ktav) but none of the private `_meta` state beyond the fence itself.
assert.deepEqual(readdirSync(join(cloneAgents, '_meta')).sort(), ['config.json'],
  'a clean clone carries the tracked format fence only: no private state was copied by hand');
assert.equal(existsSync(join(cloneAgents, 'config.ktav')), true, 'the portable settings file is committed');
assert.equal(existsSync(join(cloneAgents, '_meta', 'local.ktav')), false, 'no private local layer in the clone');
// The refusal-test caller must exist as a node in the clone too: write its portable node.json
// cell, then restore — the same explicit-root confirmation the working portability tests use.
mkdirSync(join(cloneAgents, LEAD, 'other-agents'), { recursive: true });
writeFileSync(join(cloneAgents, LEAD, 'other-agents', 'node.json'), `${JSON.stringify({
  schema_version: 1, id: '33000000-0000-4000-8000-000000000003', role: 'outside helper', state: 'active',
}, null, 2)}\n`);
const restore = spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), 'profile', 'restore', '--apply',
  '--agents-root', cloneAgents, '--confirm-root', cloneAgents],
{ encoding: 'utf8', env: isolatedEnv(join(tmpdir(), 'agent-tree-diagnose-clone-restore')), windowsHide: true });
assert.equal(restore.status, 0, `profile restore in the clone failed:\n${restore.stdout}\n${restore.stderr}`);
assert.equal(existsSync(join(cloneAgents, '_meta', ...LEAD.split('/'), 'passport.json')), true,
  'profile restore rebuilt the owner passport from the portable node.json cell');
assert.equal(existsSync(join(cloneAgents, '_meta', ...LEAD.split('/'), 'other-agents', 'passport.json')), true,
  'the refusal-test caller has a passport in the clone');

test('a clean clone diagnoses only private_state_absent (info) — never incompleteness or staleness', () => {
  assert.equal(readFileSync(join(cloneAgents, LEAD, 'notes', 'area-handoffs', `${ID}.md`), 'utf8').includes('Specialist:'), true);
  const out = cli(['area', 'handoff', 'diagnose'], { cwd: clone });
  assert.equal(out.status, 4, `${out.stdout}\n${out.stderr}`);
  assert.match(out.stdout, /private_state_absent \(info\)/);
  assert.match(out.stdout, /absence of private state is not evidence of staleness/);
  assert.doesNotMatch(out.stdout, /handoff_incomplete|source_hash_mismatch|unsafe_path|competing_owners/);
  const absent = out.stdout.match(/diagnose: (\d+) finding/);
  assert.equal(Number(absent[1]) >= 2, true, 'both the owner map and the portable copies report absent private state');
});

test('the clone diagnose schema-1 --json document and exit 4', () => {
  const out = cli(['area', 'handoff', 'diagnose', '--json'], { cwd: clone });
  assert.equal(out.status, 4);
  const document = JSON.parse(out.stdout);
  assert.equal(document.schema, 1);
  assert.equal(document.scope, null);
  const codes = new Set(document.findings.map((f) => f.code));
  assert.deepEqual([...codes], ['private_state_absent']);
  for (const finding of document.findings) assert.equal(finding.severity, 'info');
});

test('the clone diagnose json-v2 envelope: reason code, result projection and ids gating', () => {
  const out = cli(['area', 'handoff', 'diagnose', '--output-format', 'json-v2'], { cwd: clone });
  assert.equal(out.status, 4);
  const envelope = JSON.parse(out.stdout);
  assert.equal(envelope.schema, 2);
  assert.equal(envelope.command, 'area handoff');
  assert.equal(envelope.outcome, 'success');
  assert.equal(envelope.reason_code, 'diagnostics_findings_present');
  assert.equal(envelope.exit_code, 4);
  assert.deepEqual(envelope.ids, {}, 'the owner names no address operand, so ids stay empty');
  assert.equal(envelope.paid_stage, 'not_started');
  assert.equal(envelope.safe_next_action, 'review_findings_no_automatic_fix');
  assert.ok(Array.isArray(envelope.result.findings) && envelope.result.findings.length >= 2);
  for (const finding of envelope.result.findings) {
    assert.deepEqual(Object.keys(finding).filter((key) => !['code', 'severity', 'operation_id', 'path', 'detail', 'sender', 'recipient'].includes(key)),
      [], 'the result projection is allowlisted: no field outside the finding schema');
    assert.equal(finding.code, 'private_state_absent');
  }
  // An explicit address operand gates into ids and the result scope.
  const scoped = cli(['area', 'handoff', 'diagnose', LEAD, '--output-format', 'json-v2'], { cwd: clone });
  assert.equal(scoped.status, 4);
  const scopedEnvelope = JSON.parse(scoped.stdout);
  assert.deepEqual(scopedEnvelope.ids, { address: LEAD });
  assert.equal(scopedEnvelope.result.scope, LEAD);
});

test('a clean tree with no handoff evidence exits 0 with diagnostics_ok in both output shapes', () => {
  // --cwd must point at a directory that CONTAINS .agents: pointing it at the .agents root
  // itself would make the engine read <root>/.agents, which does not exist — the clean-run
  // assertions below would be vacuous checks against an empty tree.
  const emptyProject = join(project, '..', 'empty-project');
  const emptyAgents = join(emptyProject, '.agents');
  // Built through the real portable path too: a portable node.json cell plus `profile restore
  // --apply` bootstraps the format-7 settings layout (config.ktav + private local.ktav + the
  // tracked fence); no raw private _meta is ever copied, and the tree carries no handoff
  // evidence at all.
  mkdirSync(join(emptyAgents, LEAD), { recursive: true });
  writeFileSync(join(emptyAgents, LEAD, 'node.json'), `${JSON.stringify({
    schema_version: 1, id: '32000000-0000-4000-8000-000000000001', role: `role-${LEAD}`, state: 'active',
  }, null, 2)}\n`);
  const bootstrap = spawnSync(process.execPath, [join(assetsRoot(), 'agent-tree.js'), 'profile', 'restore', '--apply',
    '--agents-root', emptyAgents, '--confirm-root', emptyAgents],
  { encoding: 'utf8', env: isolatedEnv(join(tmpdir(), 'agent-tree-diagnose-clone-empty')), windowsHide: true });
  assert.equal(bootstrap.status, 0, `profile restore in the empty tree failed:\n${bootstrap.stdout}\n${bootstrap.stderr}`);
  const out = cli(['area', 'handoff', 'diagnose'], { cwd: emptyProject });
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
  assert.match(out.stdout, /No handoff findings\./);
  assert.match(out.stdout, /diagnose: 0 finding\(s\)\./);
  const v2 = cli(['area', 'handoff', 'diagnose', LEAD, '--output-format', 'json-v2'], { cwd: emptyProject });
  assert.equal(v2.status, 0);
  const envelope = JSON.parse(v2.stdout);
  assert.equal(envelope.reason_code, 'diagnostics_ok');
  assert.equal(envelope.exit_code, 0);
  assert.equal(envelope.safe_next_action, 'none');
  assert.deepEqual(envelope.result, { scope: LEAD, findings: [] });
  const v1 = cli(['area', 'handoff', 'diagnose', '--json'], { cwd: emptyProject });
  assert.equal(v1.status, 0);
  const document = JSON.parse(v1.stdout);
  assert.deepEqual([document.schema, document.scope, document.findings.length], [1, null, 0]);
  rmSync(emptyProject, { recursive: true, force: true });
});

test('refusal exits: an out-of-scope agent exits 1, a caller without a passport is refused, an unknown address exits 3', () => {
  const refused = cli(['area', 'handoff', 'diagnose', LEAD], { caller: 'clone-lead/other-agents', cwd: clone });
  assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`);
  assert.match(refused.stderr, /outside your subtree/);
  // A caller whose address exists nowhere in the clone (no passport) is refused outright:
  // a forged AGENT_TREE_CALLER is never taken for an owner, and never gets a vacuous pass.
  const ghost = cli(['area', 'handoff', 'diagnose', LEAD], { caller: 'clone-ghost', cwd: clone });
  assert.equal(ghost.status, 1, `${ghost.stdout}\n${ghost.stderr}`);
  assert.match(ghost.stderr, /does not name an existing agent/);
  const unknown = cli(['area', 'handoff', 'diagnose', 'no-such-agent'], { cwd: clone });
  assert.equal(unknown.status, 3, `${unknown.stdout}\n${unknown.stderr}`);
  assert.match(unknown.stderr, /not found/);
  // (3b) `--json` is accepted ONLY for the diagnose action of `area handoff`.
  const gated = cli(['area', 'handoff', 'status', ID, '--json'], { cwd: clone });
  assert.equal(gated.status, 1, `${gated.stdout}\n${gated.stderr}`);
  assert.match(gated.stderr, /--json is accepted only for "area handoff diagnose"/);
});

test('an in-scope agent caller diagnoses its own subtree through the real CLI', () => {
  const out = cli(['area', 'handoff', 'diagnose', LEAD], { caller: LEAD, cwd: clone });
  assert.equal(out.status, 4);
  const envelope = JSON.parse(cli(['area', 'handoff', 'diagnose', LEAD, '--output-format', 'json-v2'],
    { caller: LEAD, cwd: clone }).stdout);
  assert.deepEqual(envelope.ids, { address: LEAD });
  assert.ok(envelope.result.findings.length >= 1);
});

test('the source tree keeps diagnosing clean (the lifecycle result is portable and consistent)', () => {
  const out = cli(['area', 'handoff', 'diagnose'], { cwd: project });
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
  assert.match(out.stdout, /No handoff findings\./);
});
