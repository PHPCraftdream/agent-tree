// Real-process e2e regression for the §9 knowledge move CLI (#92):
// `knowledge move preview|apply|resume|rollback` over the real publication
// service, in a format-7 tree (cell_commits=off except the real-git case). The
// engine is copied from the skill assets into a temporary tree and every run is
// a fresh child process. Covers json-v2 + text envelopes, disk-level link/index
// rewrites, resume, completed-operation rollback refusal, stale plans,
// specialist blockers, privacy (no absolute paths, no document bodies on
// stdout) and commits in a real repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeKtavTreeConfig } from '../../../../../helpers/lifecycle/fixture.js';
import { parseMarkdownDocument } from '../../../../../../../skills/agent-new/assets/markdown/index.js';
import {
  NAVIGATION_START_MARKER, NAVIGATION_END_MARKER,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/navigation.js';
import { docContent, writeFile } from '../knowledge-move/fixtures.js';

const assets = fileURLToPath(new URL('../../../../../../../skills/agent-new/assets/', import.meta.url));
const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
const ID_D = 'doc-44444444-4444-4444-8444-444444444444';
const ID_W = 'doc-55555555-5555-4555-8555-555555555555';
const ID_W2 = 'doc-66666666-6666-4666-8666-666666666666';
const ID_S = 'doc-77777777-7777-4777-8777-777777777777';
const ID_K = 'doc-88888888-8888-4888-8888-888888888888';
const ID_O = 'doc-99999999-9999-4999-8999-999999999999';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{64}$/;
const BODY_X = '# Move me\n\nBODY-SECRET-ALPHA\n\nSee [decision](../decisions/d.md) and [inc](../../team/notes/z.md).\n';
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));

function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

function setup(prefix, cellCommits = 'off') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const project = join(base, 'project'), agents = join(project, '.agents'), engine = join(base, 'engine');
  mkdirSync(project, { recursive: true });
  mkdirSync(agents, { recursive: true });
  cpSync(assets, engine, { recursive: true });
  writeKtavTreeConfig(agents, { portable: { cell_commits: cellCommits } });
  const run = (args, { env = {}, input = '' } = {}) => {
    const out = spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args, '--cwd', project],
      { cwd: project, input, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  return { base, project, agents, run };
}

function seedTree(agents) {
  mkdirSync(join(agents, 'coord'), { recursive: true });
  mkdirSync(join(agents, 'team'), { recursive: true });
  writeFile(agents, 'coord/notes/x.md', docContent({ id: ID_A, key: 'move-me', body: BODY_X }));
  writeFile(agents, 'coord/decisions/d.md', docContent({ id: ID_D, kind: 'decision', key: 'd', body: '# D\n' }));
  writeFile(agents, 'coord/notes/y.md', docContent({ id: ID_C, key: 'y', links: [ID_A], body: '# Y\n\n[ref](x.md)\n' }));
  writeFile(agents, 'team/notes/z.md', docContent({ id: ID_B, key: 'z', body: '# Z\n\n[ref](../../coord/notes/x.md)\n' }));
  writeFile(agents, 'coord/index.md',
    `# Coord\n\n${NAVIGATION_START_MARKER}\n${NAVIGATION_END_MARKER}\n`);
  writeFile(agents, 'team/index.md',
    `# Team\n\n${NAVIGATION_START_MARKER}\n${NAVIGATION_END_MARKER}\n`);
}

function assertClean(text, project, agents, label) {
  assert.ok(!text.includes(project), `${label} leaked the absolute project path`);
  assert.ok(!text.includes(agents), `${label} leaked the absolute agents-root path`);
  assert.ok(!text.includes('BODY-SECRET'), `${label} leaked the document body`);
}

function jsonRun(run, args, opts, label) {
  const out = run(args, opts ?? undefined);
  assert.equal(out.status, opts?.expectStatus ?? 0, `${label}: ${out.stdout}\n${out.stderr}`);
  assert.equal(out.stderr, '', `${label} stderr`);
  const doc = JSON.parse(out.stdout.trim());
  assert.equal(doc.schema, 2, `${label} schema`);
  assert.equal(doc.command, 'knowledge move', `${label} command`);
  return { ...doc, stdout: out.stdout };
}

test('knowledge move owner workflow over the real engine', (t) => {
  const { base, project, agents, run } = setup('agent-tree-kmove-owner-');
  t.after(() => clean(base));
  seedTree(agents);
  const coordNotes = join(agents, 'coord', 'notes');

  // 1. json-v2 preview of the move: success envelope, no writes, privacy held.
  const previewJson = jsonRun(run,
    ['knowledge', 'move', 'preview', '--id', ID_A, '--to', 'team', '--area', 'coord', '--output-format', 'json-v2'],
    null, 'preview json');
  assert.equal(previewJson.outcome, 'success');
  assert.equal(previewJson.exit_code, 0);
  assert.equal(previewJson.reason_code, 'knowledge_move_preview_ready');
  assert.equal(previewJson.work_started, false);
  assert.equal(previewJson.partial, false);
  assert.equal(previewJson.paid_stage, 'not_started');
  assert.deepEqual(previewJson.ids, {});
  assert.equal(previewJson.safe_next_action, 'none');
  assert.ok(previewJson.coverage.family, 'preview json coverage.family');
  const result = previewJson.result;
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'move');
  assert.equal(result.action, 'preview');
  assert.equal(result.status, 'ready');
  assert.match(result.planId, HEX);
  assert.equal(result.operationId, null);
  assert.equal(result.from.path, '.agents/coord/notes/x.md');
  assert.equal(result.to.path, '.agents/team/notes/x.md');
  assert.ok(result.changes.some((c) => c.action === 'create' && c.role === 'document'));
  assert.ok(result.changes.some((c) => c.action === 'update' && c.role === 'link'));
  assert.ok(result.changes.some((c) => c.action === 'update' && c.role === 'navigation'));
  assert.ok(result.changes.some((c) => c.action === 'delete' && c.role === 'document'));
  assert.equal(existsSync(join(agents, '_meta', 'knowledge-moves')), false);
  assertClean(previewJson.stdout, project, agents, 'preview json');
  const planId = result.planId;

  // 2. Text preview carries the plan, the path pair and no findings.
  const previewText = run(['knowledge', 'move', 'preview', '--id', ID_A, '--to', 'team', '--area', 'coord']);
  assert.equal(previewText.status, 0, `${previewText.stdout}\n${previewText.stderr}`);
  assert.equal(previewText.stderr, '');
  assert.ok(previewText.stdout.includes(`Knowledge move preview: ready (id=${ID_A}, from=coord, to=team, plan=${planId})`),
    previewText.stdout);
  assert.ok(previewText.stdout.includes('  path: .agents/coord/notes/x.md -> .agents/team/notes/x.md'));
  assert.ok(previewText.stdout.includes('change: create document .agents/team/notes/x.md'));
  assert.ok(previewText.stdout.includes('changes: '), previewText.stdout);
  assert.ok(previewText.stdout.includes('findings: 0'), previewText.stdout);
  assertClean(previewText.stdout, project, agents, 'preview text');

  // 3. Text apply with the previewed plan: published, git skipped, disk moved.
  const applyText = run(['knowledge', 'move', 'apply', '--id', ID_A, '--to', 'team', '--area', 'coord',
    '--plan', planId]);
  assert.equal(applyText.status, 0, `${applyText.stdout}\n${applyText.stderr}`);
  assert.equal(applyText.stderr, '');
  assert.ok(applyText.stdout.includes(`Knowledge move: published (operation=`), applyText.stdout);
  assert.ok(applyText.stdout.includes('from=coord, to=team'), applyText.stdout);
  assert.ok(applyText.stdout.includes('git: skipped (policy=off'), applyText.stdout);
  const movedFile = join(agents, 'team', 'notes', 'x.md');
  assert.equal(existsSync(movedFile), true);
  assert.equal(existsSync(join(coordNotes, 'x.md')), false);
  const moved = parseMarkdownDocument(readFileSync(movedFile, 'utf8'));
  assert.equal(moved.metadata.id, ID_A);
  assert.equal(moved.metadata.key, 'move-me');
  assert.ok(moved.body.includes('../../coord/decisions/d.md'), moved.body);
  const y = parseMarkdownDocument(readFileSync(join(coordNotes, 'y.md'), 'utf8'));
  assert.ok(y.body.includes('../../team/notes/x.md'), y.body);
  const z = parseMarkdownDocument(readFileSync(join(agents, 'team', 'notes', 'z.md'), 'utf8'));
  assert.ok(z.body.includes('x.md'), z.body);
  assert.ok(!z.body.includes('../../coord/notes/x.md'), z.body);
  const coordIndex = readFileSync(join(agents, 'coord', 'index.md'), 'utf8');
  const teamIndex = readFileSync(join(agents, 'team', 'index.md'), 'utf8');
  assert.ok(!coordIndex.includes('notes/x.md'), coordIndex);
  assert.ok(teamIndex.includes('notes/x.md'), teamIndex);
  assertClean(applyText.stdout, project, agents, 'apply text');
  // The full check re-reads every document and compares it with the synced index.
  const integrity = run(['integrity', 'check']);
  assert.equal(integrity.status, 0, `${integrity.stdout}\n${integrity.stderr}`);
  assert.match(integrity.stdout, /Integrity check: ok .*0 error\(s\)/);

  // 4. A second move through json-v2: published envelope with an operation id.
  writeFile(agents, 'coord/notes/w.md', docContent({ id: ID_W, key: 'w', body: '# W\n' }));
  const preview2 = jsonRun(run,
    ['knowledge', 'move', 'preview', '--id', ID_W, '--to', 'team', '--area', 'coord', '--output-format', 'json-v2'],
    null, 'preview w json');
  const applyJson = jsonRun(run,
    ['knowledge', 'move', 'apply', '--id', ID_W, '--to', 'team', '--area', 'coord',
      '--plan', preview2.result.planId, '--output-format', 'json-v2'],
    null, 'apply w json');
  assert.equal(applyJson.outcome, 'success');
  assert.equal(applyJson.reason_code, 'knowledge_move_apply_published');
  assert.equal(applyJson.result.action, 'apply');
  assert.equal(applyJson.result.status, 'published');
  assert.equal(applyJson.result.partial, false);
  assert.match(applyJson.result.operationId, UUID);
  assert.equal(applyJson.result.git.status, 'skipped');
  assert.ok(['synced', 'unchanged'].includes(applyJson.result.index.status), applyJson.result.index.status);
  assert.equal(applyJson.result.error, null);
  assertClean(applyJson.stdout, project, agents, 'apply w json');
  const operationId = applyJson.result.operationId;

  // 5. Resume of the completed operation: published, no further changes.
  const resumeJson = jsonRun(run,
    ['knowledge', 'move', 'resume', '--operation', operationId, '--output-format', 'json-v2'],
    null, 'resume json');
  assert.equal(resumeJson.reason_code, 'knowledge_move_resume_published');
  assert.equal(resumeJson.result.action, 'resume');
  assert.equal(resumeJson.result.status, 'published');
  const resumeText = run(['knowledge', 'move', 'resume', '--operation', operationId]);
  assert.equal(resumeText.status, 0, resumeText.stderr);
  assert.ok(resumeText.stdout.includes('Knowledge move resume: published'), resumeText.stdout);
  assertClean(`${resumeJson.stdout}\n${resumeText.stdout}`, project, agents, 'resume');

  // 6. A completed operation refuses rollback (text + json-v2 refusal).
  const rollback = run(['knowledge', 'move', 'rollback', '--operation', operationId]);
  assert.equal(rollback.status, 1);
  assert.equal(rollback.stdout, '');
  assert.ok(rollback.stderr.startsWith('Knowledge move refused (completed_refused):'), rollback.stderr);
  const rollbackJson = jsonRun(run,
    ['knowledge', 'move', 'rollback', '--operation', operationId, '--output-format', 'json-v2'],
    { expectStatus: 1 }, 'rollback json');
  assert.equal(rollbackJson.outcome, 'pre_call_refusal');
  assert.equal(rollbackJson.reason_code, 'knowledge_move_completed_refused');
  assert.equal(rollbackJson.exit_code, 1);
  assert.equal(rollbackJson.safe_next_action, 'inspect_state_no_retry');

  // 7. Stale plan: a body edit after the preview makes the confirmed plan stale.
  writeFile(agents, 'coord/notes/w2.md', docContent({ id: ID_W2, key: 'w2', body: '# W2\n' }));
  const preview3 = jsonRun(run,
    ['knowledge', 'move', 'preview', '--id', ID_W2, '--to', 'team', '--area', 'coord', '--output-format', 'json-v2'],
    null, 'preview w2 json');
  const w2File = join(coordNotes, 'w2.md');
  writeFileSync(w2File, readFileSync(w2File, 'utf8') + '\nedited\n', 'utf8');
  const stale = jsonRun(run,
    ['knowledge', 'move', 'apply', '--id', ID_W2, '--to', 'team', '--area', 'coord',
      '--plan', preview3.result.planId, '--output-format', 'json-v2'],
    { expectStatus: 1 }, 'stale json');
  assert.equal(stale.outcome, 'pre_call_refusal');
  assert.equal(stale.reason_code, 'knowledge_move_stale_plan');
  assert.equal(stale.exit_code, 1);
  assert.equal(stale.safe_next_action, 'retry_from_start');
  assert.equal(existsSync(w2File), true);
});

test('specialist blockers, authority refusal, owner destination conflict and usage', (t) => {
  const { base, project, agents, run } = setup('agent-tree-kmove-agent-');
  t.after(() => clean(base));
  seedTree(agents);
  writeFile(agents, '_meta/coord/passport.json', '{}\n');
  writeFile(agents, 'coord/notes/spec.md', docContent({ id: ID_S, key: 'spec', body: '# S\n' }));

  // 1. A specialist previewing a foreign destination is blocked, not refused:
  //    json-v2 keeps the blocked result with the destination_forbidden finding.
  const blockedJson = jsonRun(run,
    ['knowledge', 'move', 'preview', '--id', ID_S, '--to', 'team', '--output-format', 'json-v2'],
    { expectStatus: 1, env: { AGENT_TREE_CALLER: 'coord' } }, 'specialist blocked json');
  assert.equal(blockedJson.outcome, 'success');
  assert.equal(blockedJson.reason_code, 'knowledge_move_preview_blocked');
  assert.equal(blockedJson.safe_next_action, 'resolve_blockers_no_automatic_move');
  assert.equal(blockedJson.result.status, 'blocked');
  const forbidden = blockedJson.result.findings.find((f) => f.code === 'destination_forbidden');
  assert.ok(forbidden, JSON.stringify(blockedJson.result.findings));
  assert.equal(forbidden.area, 'team');

  // 2. A specialist naming another area is refused before any planning.
  const foreign = run(['knowledge', 'move', 'preview', '--id', ID_S, '--to', 'team', '--area', 'team',
    '--output-format', 'json-v2'], { env: { AGENT_TREE_CALLER: 'coord' } });
  assert.equal(foreign.status, 1);
  const foreignDoc = JSON.parse(foreign.stdout.trim());
  assert.equal(foreignDoc.outcome, 'pre_call_refusal');
  assert.equal(foreignDoc.reason_code, 'knowledge_move_forbidden');
  assert.equal(foreignDoc.safe_next_action, 'inspect_state_no_retry');

  // 3. An owner preview with an occupied destination is blocked in text mode.
  writeFile(agents, 'coord/notes/clash.md', docContent({ id: ID_K, key: 'clash', body: '# K\n' }));
  writeFile(agents, 'team/notes/clash.md', docContent({ id: ID_O, key: 'clash', body: '# Occupied\n' }));
  const conflict = run(['knowledge', 'move', 'preview', '--id', ID_K, '--to', 'team', '--area', 'coord']);
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stderr, '');
  assert.ok(conflict.stdout.includes('Knowledge move preview: blocked'), conflict.stdout);
  assert.ok(conflict.stdout.includes('destination_conflict'), conflict.stdout);
  assertClean(conflict.stdout, project, agents, 'conflict preview');

  // 4. Usage: no operands prints the usage; a missing required flag refuses.
  const usage = run(['knowledge', 'move']);
  assert.equal(usage.status, 1);
  assert.ok(usage.stderr.includes('Usage: knowledge move preview --id <doc-id> --to <area>'), usage.stderr);
  const missingTo = run(['knowledge', 'move', 'preview', '--id', ID_A]);
  assert.equal(missingTo.status, 1);
  assert.ok(missingTo.stderr.startsWith(
    'Knowledge move refused (invalid_request): --to is required for this operation'), missingTo.stderr);
});

test('knowledge move under real git commits only what differs from HEAD', (t) => {
  const { base, project, agents, run } = setup('agent-tree-kmove-git-', 'current');
  t.after(() => clean(base));
  const env = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
    GIT_AUTHOR_NAME: 'move-test', GIT_AUTHOR_EMAIL: 'move-test@example.invalid',
    GIT_COMMITTER_NAME: 'move-test', GIT_COMMITTER_EMAIL: 'move-test@example.invalid',
  };
  const git = (...args) => {
    const out = spawnSync('git', args, { cwd: project, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
    assert.equal(out.status, 0, `git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout.split('\n').filter(Boolean);
  };
  const region = `${NAVIGATION_START_MARKER}\n${NAVIGATION_END_MARKER}\n`;
  writeFile(agents, 'lone/notes/x.md', docContent({ id: ID_A, key: 'x', body: '# X\n' }));
  writeFile(agents, 'lab/notes/y.md', docContent({ id: ID_C, key: 'y', body: '# Y\n' }));
  writeFile(agents, 'lab/notes/draft.md', docContent({ id: ID_W, key: 'draft', body: '# Draft\n' }));
  writeFile(agents, 'lab/index.md', `# Lab\n\n${region}`);
  writeFile(agents, 'team/index.md', `# Team\n\n${region}`);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '.agents/lab/index.md', '.agents/lab/notes/y.md', '.agents/team/index.md');
  git('commit', '-q', '-m', 'init');
  const move = (id, from) => {
    const flags = ['--id', id, '--to', 'team', '--area', from, '--output-format', 'json-v2'];
    const preview = run(['knowledge', 'move', 'preview', ...flags], { env });
    const { planId } = JSON.parse(preview.stdout.trim()).result;
    const applied = run(['knowledge', 'move', 'apply', ...flags, '--plan', planId], { env });
    assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
    return JSON.parse(applied.stdout.trim()).result;
  };

  // The only change of `lone` removes a note that was never committed.
  const lone = move(ID_A, 'lone');
  assert.equal(lone.status, 'published');
  assert.equal(lone.git.status, 'committed');
  assert.deepEqual([...lone.git.committed].sort(), ['.agents/team/index.md', '.agents/team/notes/x.md']);
  assert.equal(git('log', '--format=%s').length, 2, 'no commit for the area with nothing to commit');

  // `lab` mixes a tracked index with a never-committed source.
  const lab = move(ID_W, 'lab');
  assert.equal(lab.status, 'published');
  assert.equal(lab.git.status, 'committed');
  assert.deepEqual([...lab.git.committed].sort(),
    ['.agents/lab/index.md', '.agents/team/index.md', '.agents/team/notes/draft.md']);
  assert.equal(git('log', '--format=%s').length, 4);
  assert.deepEqual(git('status', '--porcelain', '--', '.agents/lab', '.agents/team'), []);
});
