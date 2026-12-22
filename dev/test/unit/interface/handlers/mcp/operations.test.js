// `knowledge move`, `task done` and recovery over MCP (§14, #72): CLI parity on two
// identical trees, the handoff to a new leader, and the one-time claim token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRIEF, CLAIM_TOKEN, ID_A, ID_B, LATER_MINUTE, allFiles, mcpCall, mcpSession, parityPair, portableFiles,
  runEngine, tempProject, toolCall,
} from '../../../../helpers/interface/mcp.js';
import { sha } from '../../../../helpers/lifecycle/task-close.js';
import { writeKtavTreeConfig } from '../../../../helpers/lifecycle/fixture.js';
import { ownerGit } from '../../../../fixtures/task-commits-helpers.js';
import { knowledgeMoveDeps } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { handleKnowledgeMove } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';

const OP_1 = '22222222-2222-4222-8222-222222222222';
const OP_2 = '33333333-3333-4333-8333-333333333333';
const HEX = 'f'.repeat(64);
const REPORT = 'secret-REPORT';
const AS_COORD = { AGENT_TREE_CALLER: 'coord' };
const AS_CHILD = { AGENT_TREE_CALLER: 'coord/child' };

const saveNote = (same, id, key) => same('knowledge_save_published',
  [['knowledge', 'save', '--area', 'coord', '--id', id, '--key', key, '--kind', 'note'], `# ${key}\nsecret-BODY\n`],
  ['knowledge_save', { area: 'coord', id, key, kind: 'note', body: `# ${key}\nsecret-BODY\n` }]);
const saveCheckpoint = (same, area, goal, { code = 'checkpoint_save_published', claim } = {}) => same(code,
  [['checkpoint', 'save', '--area', area, '--goal', goal, ...(claim ? ['--claim', claim.cli] : [])]],
  ['checkpoint_save', { area, goal, ...(claim ? { claim: claim.mcp } : {}) }]);
const revisionOf = (answer) => answer.document.result.document.revision;

const preview = (same, code, { id = ID_A, to = 'other', area = 'coord' } = {}, env = {}) => same(code,
  [['knowledge', 'move', 'preview', '--id', id, ...(to ? ['--to', to] : []), ...(area ? ['--area', area] : [])]],
  ['knowledge_move_preview', { id, ...(to ? { to } : {}), ...(area ? { area } : {}) }], env);
const apply = (same, code, plan, { id = ID_A, env = {} } = {}) => same(code,
  [['knowledge', 'move', 'apply', '--id', id, '--to', 'other', '--area', 'coord', '--plan', plan]],
  ['knowledge_move_apply', { id, to: 'other', area: 'coord', plan }], env);
const operate = (same, code, action, operation, env = {}, mirrored = operation) => same(code,
  [['knowledge', 'move', action, '--operation', operation]],
  [`knowledge_move_${action}`, { operation: mirrored }], env);

// An apply that stops at the first navigation index, under a fixed operation id.
function interrupt(project, id, operation) {
  const root = join(project, '.agents');
  const { publishTextFile, randomUUID } = knowledgeMoveDeps;
  knowledgeMoveDeps.randomUUID = () => operation;
  knowledgeMoveDeps.publishTextFile = (base, segments, ...rest) => {
    if (segments.at(-1) === 'index.md') throw new Error('interrupted');
    return publishTextFile(base, segments, ...rest);
  };
  try {
    const request = { area: 'coord', id, to: 'other' };
    const { planId } = handleKnowledgeMove('preview', root, { agent: null }, request);
    const applied = handleKnowledgeMove('apply', root, { agent: null }, { ...request, plan: planId });
    assert.equal(applied.status, 'partial');
  } finally { Object.assign(knowledgeMoveDeps, { publishTextFile, randomUUID }); }
}

test('knowledge move: preview, refusals, apply, retry and a concurrent edit', (t) => {
  const { same, projects } = parityPair(t);
  saveNote(same, ID_A, 'alpha');
  const stale = preview(same, 'knowledge_move_preview_ready').document.result.planId;
  preview(same, 'knowledge_move_preview_unchanged', { to: 'coord' });
  preview(same, 'knowledge_move_invalid_request', { to: null });
  preview(same, 'knowledge_move_invalid_request', { area: null });
  preview(same, 'knowledge_move_area_not_found', { to: 'ghost' });
  preview(same, 'knowledge_move_forbidden', {}, AS_CHILD);
  preview(same, 'knowledge_move_preview_blocked', { area: null }, AS_COORD);
  apply(same, 'knowledge_move_stale_plan', HEX);

  for (const project of projects) appendFileSync(join(project, '.agents', 'coord', 'notes', 'alpha.md'), 'by hand\n');
  apply(same, 'knowledge_move_stale_plan', stale);
  const plan = preview(same, 'knowledge_move_preview_ready').document.result.planId;

  const locks = projects.map((project) => join(project, '.agents', '_meta', 'locks', '_knowledge-publication.mutex'));
  for (const lock of locks) {
    writeFileSync(lock, JSON.stringify({ started_at: new Date().toISOString(), what: 'test', pid: process.pid, token: `${process.pid}-1` }));
  }
  apply(same, 'knowledge_move_publication_locked', plan, { env: { AT_MUTEX_WAIT_MS: '200' } });
  for (const lock of locks) rmSync(lock);

  const applied = apply(same, 'knowledge_move_apply_published', plan);
  apply(same, 'knowledge_move_target_not_found', plan);
  const ids = [applied.document.result.operationId, applied.mirrored.result.operationId];
  operate(same, 'knowledge_move_resume_published', 'resume', ids[0], {}, ids[1]);
  operate(same, 'knowledge_move_completed_refused', 'rollback', ids[0], {}, ids[1]);
});

test('knowledge move: an unfinished operation is resumed or rolled back the same way', (t) => {
  const { same, projects } = parityPair(t);
  saveNote(same, ID_A, 'alpha');
  saveNote(same, ID_B, 'beta');
  for (const project of projects) interrupt(project, ID_A, OP_1);
  apply(same, 'knowledge_move_interrupted_operation', HEX, { id: ID_B });
  operate(same, 'knowledge_move_forbidden', 'resume', OP_1, AS_CHILD);
  operate(same, 'knowledge_move_resume_published', 'resume', OP_1);
  operate(same, 'knowledge_move_resume_published', 'resume', OP_1);
  operate(same, 'knowledge_move_completed_refused', 'rollback', OP_1);

  for (const project of projects) interrupt(project, ID_B, OP_2);
  operate(same, 'knowledge_move_rollback_rolled_back', 'rollback', OP_2);
  operate(same, 'knowledge_move_already_resolved', 'rollback', OP_2);
  operate(same, 'knowledge_move_already_resolved', 'resume', OP_2);
});

// The CLI form of one task_done request: the report goes to stdin, lists repeat their flag.
function cliDone({ address, brief, report, knowledge = [], confirm = [], ...flags }) {
  const pairs = [...Object.entries(flags), ...knowledge.map((pin) => ['knowledge', pin]), ...confirm.map((ref) => ['confirm', ref])];
  return [['task', 'done', address, ...(brief === undefined ? [] : [brief]),
    ...pairs.flatMap(([name, value]) => [`--${name.replace('_', '-')}`, value])], report ?? ''];
}
// `changes` overrides the accepted request; `undefined` drops an argument.
const closer = (same, base) => (code, changes = {}, env = {}) => {
  const args = Object.fromEntries(Object.entries({ ...base, ...changes }).filter(([, value]) => value !== undefined));
  return same(code, cliDone(args), ['task_done', args], env);
};

test('task done: every close condition, a concurrent edit, the retry and agent rights', (t) => {
  const { same, projects } = parityPair(t);
  const checkpoint = revisionOf(saveCheckpoint(same, 'coord', 'g'));
  const noteA = revisionOf(saveNote(same, ID_A, 'alpha'));
  const noteB = revisionOf(saveNote(same, ID_B, 'beta'));
  const base = {
    address: 'coord', brief: 'alpha', report: REPORT, checkpoint, verification: 'reviewed', ci: 'absent', no_knowledge: 'none',
  };
  const done = closer(same, base);
  const pinned = (...pins) => ({ no_knowledge: undefined, knowledge: pins });

  done('task_done_report_required', { checkpoint: undefined, verification: undefined, ci: undefined, no_knowledge: undefined });
  done('task_done_report_required', { report: undefined });
  done('task_done_report_required', pinned());
  done('task_done_ci_failed', { ci: 'failed' });
  done('task_done_invalid_request', { ci: 'green' });
  done('task_done_checkpoint_stale', { checkpoint: HEX });
  done('task_done_invalid_request', { knowledge: [`${ID_A}@${noteA}`] });
  done('task_done_invalid_request', pinned(`${ID_A}@${noteA}`, `${ID_A}@${HEX}`));
  done('task_done_knowledge_stale', pinned(`${ID_A}@${HEX}`));
  done('outside_reach', {}, AS_CHILD);
  done('task_done_confirm_mode', { confirm: [`notes/alpha.md@${noteA}`] });
  done('task_done_invalid_request', { brief: undefined });
  done('unknown_flag', { owner: 'owner' });

  // Edits between reading a revision and closing.
  const current = {};
  for (const [name, file] of [['checkpoint', 'checkpoint.md'], ['note', join('notes', 'alpha.md')]]) {
    for (const project of projects) appendFileSync(join(project, '.agents', 'coord', file), 'by hand\n');
    current[name] = sha(readFileSync(join(projects[0], '.agents', 'coord', file), 'utf8'));
  }
  done('task_done_checkpoint_stale');
  done('task_done_knowledge_stale', { checkpoint: current.checkpoint, ...pinned(`${ID_A}@${noteA}`) });

  const accepted = { checkpoint: current.checkpoint, ...pinned(`${ID_A}@${current.note}`, `${ID_B}@${noteB}`) };
  const closed = done('command_succeeded', accepted);
  assert.equal(closed.document.result.knowledge_updates, 2);
  assert.equal(done('command_succeeded', accepted).document.result.resumed, true);
  assert.equal(done('task_done_already_closed', { ...accepted, report: `other ${REPORT}` }).document.exit_code, 2);

  // An agent closes a child's task with its own identity.
  for (const project of projects) {
    mkdirSync(join(project, '.agents', 'coord', 'child', 'tasks'));
    writeFileSync(join(project, '.agents', 'coord', 'child', 'tasks', BRIEF), 'child secret-BRIEF\n');
  }
  const child = revisionOf(saveCheckpoint(same, 'coord/child', 'g'));
  done('command_succeeded', { address: 'coord/child', checkpoint: child }, AS_COORD);
  assert.match(readFileSync(join(projects[1], '.agents', 'coord', 'child', 'tasks', 'done', BRIEF), 'utf8'), /by: coord\n/);
});

// The report records the close minute, so two closes a minute apart give different trees.
test('task done: parity holds when the two closes fall into different minutes', (t) => {
  const { same, projects } = parityPair(t, { mcpEnv: LATER_MINUTE });
  const checkpoint = revisionOf(saveCheckpoint(same, 'coord', 'g'));
  closer(same, {
    address: 'coord', brief: 'alpha', report: REPORT, checkpoint, verification: 'v', ci: 'absent', no_knowledge: 'none',
  })('command_succeeded');
  assert.notDeepEqual(portableFiles(projects[1]), portableFiles(projects[0]), 'the report times differ');
  saveCheckpoint(same, 'coord', 'g2');
});

test('task_done repeats --confirm into a real commit; an agent never confirms', (t) => {
  const project = tempProject(t);
  const agents = join(project, '.agents');
  writeKtavTreeConfig(agents, { portable: { cell_commits: 'task' } });
  const files = [['coord', 'a'], ['coord', 'b'], ['coord/child', 'c']];
  for (const [address, name] of files) {
    mkdirSync(join(agents, ...address.split('/'), 'notes'), { recursive: true });
    writeFileSync(join(agents, ...address.split('/'), 'notes', `${name}.txt`), 'before\n');
  }
  const git = (...args) => {
    const out = ownerGit(project, args);
    assert.equal(out.status, 0, `git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout.split('\n').filter(Boolean);
  };
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '.agents/coord');
  git('commit', '-q', '-m', 'init');
  const open = (address, slug, tracked) => {
    const out = runEngine(['task', 'open', address, '--slug', slug, ...tracked.flatMap((path) => ['--track', path]),
      '--cwd', project], { cwd: project, input: 'brief\n' });
    assert.equal(out.status, 0, out.stderr);
  };
  open('coord', 'two', ['notes/a.txt', 'notes/b.txt']);
  open('coord/child', 'sub', ['notes/c.txt']);
  for (const [address, name] of files) {
    writeFileSync(join(agents, ...address.split('/'), 'notes', `${name}.txt`), `after ${name}\n`);
  }
  const confirm = (name) => `notes/${name}.txt@${sha(`after ${name}\n`)}`;
  const close = (address, brief, names, env) => {
    mcpCall(project, 'checkpoint_save', { area: address, goal: 'g' });
    const checkpoint = sha(readFileSync(join(agents, ...address.split('/'), 'checkpoint.md'), 'utf8'));
    return mcpCall(project, 'task_done', {
      address, brief, report: 'done', checkpoint, verification: 'v', ci: 'passed',
      no_knowledge: 'none', ...(names ? { confirm: names.map(confirm) } : {}),
    }, { env }).structuredContent;
  };
  const head = git('rev-parse', 'HEAD');
  const refused = close('coord/child', 'sub', ['c'], AS_COORD);
  assert.equal(refused.reason_code, 'task_done_confirm_forbidden');
  assert.equal(refused.exit_code, 1);
  assert.deepEqual(git('rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(agents, 'coord', 'child', 'tasks', 'done')), false);

  const owned = close('coord', 'two', ['a', 'b']);
  assert.equal(owned.result.commit, 'committed', JSON.stringify(owned));
  const committed = git('show', '--name-only', '--format=', 'HEAD');
  for (const name of ['a', 'b']) assert.ok(committed.includes(`.agents/coord/notes/${name}.txt`), committed.join(', '));
  // The same close without --confirm is the agent's to make.
  assert.equal(close('coord/child', 'sub', null, AS_COORD).reason_code, 'command_succeeded');
});

test('handoff: the token comes once, the former leader confirms nothing', (t) => {
  const { same, projects } = parityPair(t);
  const [cliProject, mcpProject] = projects;
  const claimBoth = (args, toolArgs, env = {}) => {
    const cli = runEngine(['recovery', 'claim', ...args, '--cwd', cliProject], { cwd: cliProject, env });
    const session = mcpSession(mcpProject, [toolCall(1, 'recovery_claim', toolArgs)], { env });
    assert.equal(session.stderr, '');
    return { cli, result: session.get(1).result };
  };
  // Success: the CLI text, once, beside a document without the token.
  const claimed = (args, toolArgs) => {
    const { cli, result } = claimBoth(args, toolArgs);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.structuredContent.reason_code, 'recovery_claim_claimed');
    const tokens = JSON.stringify(result).match(CLAIM_TOKEN);
    assert.equal(tokens.length, 1);
    const text = result.content[1].text;
    assert.equal(text.replace(CLAIM_TOKEN, 'T'), cli.stdout.trim().replace(CLAIM_TOKEN, 'T'));
    return { cli: cli.stdout.match(CLAIM_TOKEN)[0], mcp: tokens[0], text };
  };
  const claimRefused = (code, exit, args, toolArgs, env) => {
    const { cli, result } = claimBoth(args, toolArgs, env);
    assert.equal(cli.status, exit, cli.stderr);
    assert.ok(cli.stderr.includes(`(${code})`), cli.stderr);
    const document = result.structuredContent;
    assert.deepEqual([document.reason_code, document.exit_code], [`recovery_claim_${code}`, exit]);
    assert.equal(result.content.length, 1);
  };
  const show = (code, env) => same(code, [['recovery', 'show', 'coord']], ['recovery_show', { address: 'coord' }], env);
  const update = (code, claim) => same(code,
    [['task', 'update', 'coord', 'alpha', '--goal', 'ship', ...(claim ? ['--claim', claim.cli] : [])]],
    ['task_update', { address: 'coord', brief: 'alpha', goal: 'ship', ...(claim ? { claim: claim.mcp } : {}) }]);
  const release = (code, brief, claim) => same(code,
    [['recovery', 'release', 'coord', ...(brief ? [brief] : []), ...(claim ? ['--claim', claim.cli] : [])]],
    ['recovery_release', { address: 'coord', ...(brief ? { brief } : {}), ...(claim ? { claim: claim.mcp } : {}) }]);
  const brief = { address: 'coord', brief: 'alpha' };

  saveCheckpoint(same, 'coord', 'g');
  show('recovery_show_reported');
  const former = claimed(['coord', 'alpha'], brief);
  claimRefused('claim_held', 7, ['coord', 'alpha'], brief);
  update('task_update_claim_required');
  update('task_update_published', former);
  const area = claimed(['coord'], { address: 'coord' });
  const checkpoint = revisionOf(saveCheckpoint(same, 'coord', 'g2', { claim: area }));

  claimRefused('claim_conflict', 7, ['coord', 'alpha', '--take-over', '9'], { ...brief, take_over: 9 });
  const next = claimed(['coord', 'alpha', '--take-over', '1'], { ...brief, take_over: 1 });
  assert.match(next.text, /previous: held by the tree owner at epoch 1/);
  const areaNext = claimed(['coord', '--take-over', '1'], { address: 'coord', take_over: 1 });

  const acceptance = { ...brief, report: REPORT, checkpoint, verification: 'v', ci: 'passed', no_knowledge: 'none' };
  const close = (code, claim) => same(code,
    cliDone({ ...acceptance, ...(claim ? { claim: claim.cli } : {}) }),
    ['task_done', { ...acceptance, ...(claim ? { claim: claim.mcp } : {}) }]);
  update('task_update_claim_superseded', former);
  update('task_update_claim_required');
  saveCheckpoint(same, 'coord', 'g3', { code: 'checkpoint_save_claim_superseded', claim: area });
  close('task_done_claim_required');
  close('task_done_claim_superseded', former);
  release('recovery_release_claim_superseded', 'alpha', former);
  release('recovery_release_claim_required', 'alpha');

  show('outside_reach', AS_CHILD);
  same('outside_reach', [['recovery', 'claim', 'coord']], ['recovery_claim', { address: 'coord' }], AS_CHILD);
  claimRefused('forbidden', 1, ['coord/child'], { address: 'coord/child' }, AS_COORD);
  claimRefused('forbidden', 1, ['coord', 'alpha', '--take-over', '2'], { ...brief, take_over: 2 }, AS_COORD);

  close('command_succeeded', next);
  release('recovery_release_released', BRIEF, next);
  release('recovery_release_released', null, areaNext);
  saveCheckpoint(same, 'coord', 'g4', { code: 'checkpoint_save_claim_required' });
  show('recovery_show_reported');

  const json = runEngine(['recovery', 'claim', 'coord', '--cwd', cliProject, '--output-format', 'json-v2'], { cwd: cliProject });
  assert.equal(JSON.parse(json.stdout).reason_code, 'recovery_claim_text_only');
  assert.equal(json.stdout.match(CLAIM_TOKEN), null);
  // Only hashes are stored, in either tree, private state included.
  for (const project of projects) {
    for (const [path, content] of Object.entries(allFiles(project))) {
      assert.equal(content.match(CLAIM_TOKEN), null, path);
    }
  }
});
