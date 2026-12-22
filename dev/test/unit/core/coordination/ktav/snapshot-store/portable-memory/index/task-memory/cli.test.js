// Real-process CLI regression (§11, #93): `task update` and `checkpoint save`
// over the unchanged knowledge publication service, in a format-7 tree with
// cell_commits=off so Git publication is skipped and no git repository/model
// is needed. The engine is copied from the skill assets into a temporary tree
// and every run is a fresh child process. Covers the managed-region merge,
// idempotent repeats, author byte preservation, private _meta state, the
// schema-2 success/refusal envelopes, owner/specialist authority and privacy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writeKtavTreeConfig } from '../../../../../../../../helpers/lifecycle/fixture.js';
import { parseMarkdownDocument } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';

const assets = fileURLToPath(new URL('../../../../../../../../../../skills/agent-new/assets/', import.meta.url));

// Stable document ids (doc-<uuid>) — the shape the metadata schema and the
// json-v2 projection require.
const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-task-memory-'));
  const engine = join(base, 'engine');
  cpSync(assets, engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), `export const name = 'stub';
export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];
export function timeoutMs() { return 5000; }
export function call({ resumeSessionId }) {
  return { isError: false, result: resumeSessionId ? 'stub resumed' : 'stub born', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };
}
`);
  const project = join(base, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeKtavTreeConfig(agents, { portable: { cell_commits: 'off' } });
  const envBase = { ...process.env }; delete envBase.AGENT_TREE_CALLER;
  const run = (args, { input = '', env = {} } = {}) => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
    { input, encoding: 'utf8', windowsHide: true, cwd: project, env: { ...envBase, ...env } });
  return { base, project, agents, run };
}

function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (error.code !== 'EBUSY' && error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
    rmSync(base, { recursive: true, force: true });
  }
}

function birth(run) {
  const born = run(['new', 'root', '--role', 'tester', '--backend', 'stub']);
  assert.equal(born.status, 0, born.stderr);
}

function openTask(run) {
  const opened = run(['task', 'open', 'root', '--slug', 'alpha'], { input: 'brief body secret-ALPHA\n' });
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  assert.ok(name, `stdout should name the brief, got: ${opened.stdout}`);
  return name;
}

function readPrivate(agents, address) {
  return JSON.parse(readFileSync(join(agents, '_meta', ...address.split('/'), 'task-memory.json'), 'utf8'));
}

function assertClean(output, project, label) {
  assert.ok(!output.includes(project), `${label} leaked the absolute project path`);
}

test('task update extends open brief, is idempotent, keeps private attempts separate and preserves author bytes', (t) => {
  const { base, project, agents, run } = setup();
  t.after(() => clean(base));
  birth(run);
  const name = openTask(run);
  const updateArgs = ['task', 'update', 'root', name, '--goal', 'ship', '--criteria', 'tests,docs',
    '--depends-on', ID_A, '--status', 'in_progress', '--next-step', 'write tests', '--links', ID_B, '--attempt', 'main'];

  // 1. First owner update: published, git skipped, private state stored.
  const first = run(updateArgs);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  assert.ok(first.stdout.includes('Task update: published (area=root, id=doc-'), first.stdout);
  assert.ok(first.stdout.includes('  document:') && first.stdout.includes(`.agents/root/tasks/${name}`), first.stdout);
  assert.ok(first.stdout.includes('  private: stored'), first.stdout);
  assert.ok(first.stdout.includes('  git: skipped (policy=off'), first.stdout);
  assertClean(`${first.stdout}\n${first.stderr}`, project, 'first update');

  // The published brief keeps the author's bytes behind the managed region.
  const taskFile = join(agents, 'root', 'tasks', name);
  const raw = readFileSync(taskFile, 'utf8');
  const parsed = parseMarkdownDocument(raw);
  assert.equal(parsed.legacy, false);
  assert.equal(parsed.metadata.kind, 'task');
  assert.equal(parsed.metadata.key, name.slice(0, -3));
  assert.equal(parsed.metadata.owner, 'owner');
  assert.deepEqual(parsed.metadata.links, [ID_B]);
  assert.match(parsed.metadata.id, /^doc-[0-9a-f-]+$/);
  assert.ok(parsed.body.startsWith('<!-- agent-tree-task:start -->'), parsed.body);
  assert.ok(parsed.body.includes('brief body secret-ALPHA'), parsed.body);
  assert.ok(parsed.body.includes('<!-- agent-tree-task:end -->'), parsed.body);
  assert.ok(!raw.includes(project), 'the brief must not embed the project path');
  assert.equal(existsSync(join(agents, 'root', 'index.md')), true, 'area navigation was created');
  assert.ok(readFileSync(join(agents, 'root', 'index.md'), 'utf8').includes('tasks'));

  // Private state: version, brief pointer, attempt facts — project path ONLY here.
  const privatePath = join(agents, '_meta', 'root', 'task-memory.json');
  const priv = readPrivate(agents, 'root');
  assert.equal(priv.version, 1);
  const entry = priv.tasks[parsed.metadata.id];
  assert.equal(entry.brief, name);
  assert.equal(entry.attempts.main.executor, 'owner');
  assert.equal(entry.attempts.main.worktree, project);
  assert.equal(typeof entry.attempts.main.at, 'string');
  assert.match(entry.attempts.main.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(readFileSync(privatePath, 'utf8').includes(JSON.stringify(project)), 'the worktree fact is private-only');

  // 2. Exact repeat: unchanged, task and private bytes untouched.
  const taskBytes = readFileSync(taskFile);
  const privateBytes = readFileSync(privatePath);
  const repeat = run(updateArgs);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.ok(repeat.stdout.includes('Task update: unchanged'), repeat.stdout);
  assert.deepEqual(readFileSync(taskFile), taskBytes);
  assert.deepEqual(readFileSync(privatePath), privateBytes);

  // 3. Specialist update via json-v2: success envelope, no prose/private leak.
  const spec = run(['task', 'update', 'root', name, '--next-step', 'review step', '--attempt', 'handoff',
    '--output-format', 'json-v2'], { env: { AGENT_TREE_CALLER: 'root' } });
  assert.equal(spec.status, 0, spec.stdout);
  const doc = JSON.parse(spec.stdout.trim());
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'task update');
  assert.equal(doc.outcome, 'success');
  assert.equal(doc.reason_code, 'task_update_published');
  assert.equal(doc.exit_code, 0);
  assert.equal(doc.work_started, false);
  assert.equal(doc.partial, false);
  assert.equal(doc.paid_stage, 'not_started');
  assert.deepEqual(doc.ids, {});
  assert.equal(doc.safe_next_action, 'none');
  assert.equal(doc.result.operation, 'task update');
  assert.equal(doc.result.area, 'root');
  assert.equal(doc.result.document.path, `.agents/root/tasks/${name}`);
  assert.equal(doc.result.partial, false);
  assert.ok(!('privateState' in doc.result), 'the private-state stage is never projected');
  assert.ok(!spec.stdout.includes('review step'), 'the json-v2 projection carries no body/prose');
  assert.ok(!spec.stdout.includes(project), 'the json-v2 envelope leaks no absolute path');

  // One open brief still; both attempts recorded with their own executor.
  assert.deepEqual(readdirSync(join(agents, 'root', 'tasks')).filter((f) => f.endsWith('.md')), [name]);
  const priv2 = readPrivate(agents, 'root');
  const entry2 = priv2.tasks[parsed.metadata.id];
  assert.equal(entry2.brief, name);
  assert.deepEqual(Object.keys(entry2.attempts).sort(), ['handoff', 'main']);
  assert.equal(entry2.attempts.main.executor, 'owner');
  assert.equal(entry2.attempts.handoff.executor, 'root');
  assert.equal(entry2.attempts.handoff.worktree, project);
  assert.equal(priv2.tasks[parsed.metadata.id].brief, name);
});

test('checkpoint save creates and updates per-area checkpoint with private writer state; owner must name area', (t) => {
  const { base, project, agents, run } = setup();
  t.after(() => clean(base));
  birth(run);
  const saveArgs = ['checkpoint', 'save', '--goal', 'aim-secret-GOAL', '--done', 'a,b',
    '--decisions', '["d1","d2"]', '--blockers', '', '--verification', 'CI pending',
    '--next-step', 'await review', '--links', ID_A, '--attempt', 'cp1'];

  // 1. Specialist save: created, published, private state stored.
  const first = run(saveArgs, { env: { AGENT_TREE_CALLER: 'root' } });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes('Checkpoint save: published (area=root, id=doc-'), first.stdout);
  assert.ok(first.stdout.includes('.agents/root/checkpoint.md'), first.stdout);
  assert.ok(first.stdout.includes('private: stored'), first.stdout);
  assert.equal(first.stderr, '');
  assertClean(`${first.stdout}\n${first.stderr}`, project, 'checkpoint save');
  assert.ok(!first.stdout.includes('aim-secret-GOAL'), 'text output prints only stages, no goal text');

  const cpFile = join(agents, 'root', 'checkpoint.md');
  const raw = readFileSync(cpFile, 'utf8');
  const parsed = parseMarkdownDocument(raw);
  assert.equal(parsed.metadata.kind, 'checkpoint');
  assert.equal(parsed.metadata.key, 'checkpoint');
  assert.equal(parsed.metadata.owner, 'root');
  assert.deepEqual(parsed.metadata.links, [ID_A]);
  assert.match(parsed.metadata.id, /^doc-[0-9a-f-]+$/);
  assert.ok(parsed.body.startsWith('<!-- agent-tree-checkpoint:start -->'), parsed.body);
  assert.ok(parsed.body.includes('aim-secret-GOAL'), parsed.body);
  assert.ok(parsed.body.includes('<!-- agent-tree-checkpoint:end -->'), parsed.body);
  assert.ok(!raw.includes(project), 'the checkpoint must not embed the project path');

  const priv = readPrivate(agents, 'root');
  const entry = priv.checkpoints[parsed.metadata.id];
  assert.equal(entry.area, 'root');
  assert.equal(entry.attempts.cp1.executor, 'root');
  assert.equal(entry.attempts.cp1.worktree, project);

  // 2. Exact repeat: unchanged, checkpoint and private bytes untouched.
  const cpBytes = readFileSync(cpFile);
  const privatePath = join(agents, '_meta', 'root', 'task-memory.json');
  const privateBytes = readFileSync(privatePath);
  const repeat = run(saveArgs, { env: { AGENT_TREE_CALLER: 'root' } });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.ok(repeat.stdout.includes('Checkpoint save: unchanged'), repeat.stdout);
  assert.deepEqual(readFileSync(cpFile), cpBytes);
  assert.deepEqual(readFileSync(privatePath), privateBytes);

  // 3. Owner without --area is an invalid request (json-v2 pre_call_refusal).
  const refused = run(['checkpoint', 'save', '--goal', 'owner-secret', '--output-format', 'json-v2']);
  assert.equal(refused.status, 1);
  const refuseDoc = JSON.parse(refused.stdout.trim());
  assert.equal(refuseDoc.schema, 2);
  assert.equal(refuseDoc.command, 'checkpoint save');
  assert.equal(refuseDoc.outcome, 'pre_call_refusal');
  assert.equal(refuseDoc.reason_code, 'checkpoint_save_invalid_request');
  assert.equal(refuseDoc.exit_code, 1);
  assert.equal(refuseDoc.work_started, false);
  assert.equal(refuseDoc.partial, false);
  assert.equal(refuseDoc.paid_stage, 'not_started');
  assert.deepEqual(refuseDoc.ids, {});
  assert.equal(refuseDoc.safe_next_action, 'correct_request');
  assert.ok(!('result' in refuseDoc), 'a refusal carries no result');
  assert.ok(!refused.stdout.includes('owner-secret'));
  assert.ok(!refused.stdout.includes(project));
  assert.ok(!refused.stderr.includes(project));

  // 4. Owner WITH --area: goal/next-step updated, previous fields preserved.
  const owner = run(['checkpoint', 'save', '--area', 'root', '--goal', 'owner-secret',
    '--next-step', 'owner step', '--output-format', 'json-v2']);
  assert.equal(owner.status, 0, owner.stdout);
  const ownerDoc = JSON.parse(owner.stdout.trim());
  assert.equal(ownerDoc.schema, 2);
  assert.equal(ownerDoc.command, 'checkpoint save');
  assert.equal(ownerDoc.outcome, 'success');
  assert.equal(ownerDoc.reason_code, 'checkpoint_save_published');
  assert.deepEqual(ownerDoc.ids, {});
  assert.equal(ownerDoc.result.operation, 'checkpoint save');
  assert.equal(ownerDoc.result.area, 'root');
  assert.equal(ownerDoc.result.document.path, '.agents/root/checkpoint.md');
  assert.ok(!('privateState' in ownerDoc.result));
  assert.ok(!ownerDoc.result.document.path.includes(project));
  assert.ok(!owner.stdout.includes('owner-secret'), 'the projection carries no goal prose');
  assert.ok(!owner.stdout.includes(project), 'the json-v2 envelope leaks no absolute path');
  const updated = parseMarkdownDocument(readFileSync(cpFile, 'utf8'));
  assert.ok(updated.body.includes('owner-secret'), 'the goal field was replaced');
  assert.ok(updated.body.includes('done:'), 'the done list survived the merge');
  assert.ok(updated.body.includes('CI pending'), 'verification survived the merge');
  assert.equal(updated.metadata.owner, 'root', 'the existing metadata owner is preserved');
  assert.deepEqual(updated.metadata.links, [ID_A]);

  // The area directory holds exactly the checkpoint and its navigation.
  const areaFiles = readdirSync(join(agents, 'root'));
  assert.ok(areaFiles.includes('checkpoint.md') && areaFiles.includes('index.md'), areaFiles.join(','));
});

test('task update accepts a slug and a tasks/<name> reference and writes the existing brief', (t) => {
  const { base, project, agents, run } = setup();
  t.after(() => clean(base));
  birth(run);
  const name = openTask(run);
  const bySlug = run(['task', 'update', 'root', 'alpha', '--goal', 'slug goal', '--next-step', 'slug step']);
  assert.equal(bySlug.status, 0, bySlug.stderr);
  assert.ok(bySlug.stdout.includes('Task update: published (area=root, id=doc-'), bySlug.stdout);
  const firstParsed = parseMarkdownDocument(readFileSync(join(agents, 'root', 'tasks', name), 'utf8'));
  assert.equal(firstParsed.metadata.kind, 'task');
  assert.equal(firstParsed.metadata.key, name.slice(0, -3));
  assert.ok(firstParsed.body.includes('slug goal'));
  assert.ok(firstParsed.body.includes('slug step'));
  const byPath = run(['task', 'update', 'root', `tasks/${name}`, '--next-step', 'path step']);
  assert.equal(byPath.status, 0, byPath.stderr);
  assert.ok(byPath.stdout.includes('Task update: published (area=root, id='), byPath.stdout);
  const secondParsed = parseMarkdownDocument(readFileSync(join(agents, 'root', 'tasks', name), 'utf8'));
  assert.equal(secondParsed.metadata.id, firstParsed.metadata.id);
  assert.ok(secondParsed.body.includes('slug goal'));
  assert.ok(secondParsed.body.includes('path step'));
  assert.deepEqual(readdirSync(join(agents, 'root', 'tasks')).filter((f) => f.endsWith('.md')), [name]);
  assert.ok(!byPath.stdout.includes(project), 'output does not leak the absolute project path');
});
