// #100: a refusal raised before any write or call is `pre_call_refusal` with its own
// reason_code, in the CLI and over MCP; once a write has started the outcome stays unknown.
// The tree location of the in-process part is fixed at import time (see server.test.js).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIEF, allFiles, parityPair, runEngine, tempProject, writeTree,
} from '../../../../helpers/interface/mcp.js';
import { writeKtavTreeConfig } from '../../../../helpers/lifecycle/fixture.js';

const local = mkdtempSync(join(tmpdir(), 'agent-tree-refusals-'));
after(() => rmSync(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
writeTree(local);
process.argv = [process.execPath, 'unit', 'mcp', '--cwd', local];
delete process.env.AGENT_TREE_CALLER;

const UP = '../../../../../../skills/agent-new/assets/';
const { dispatch } = await import(`${UP}commands/dispatch.js`);
const { TOOLS } = await import(`${UP}commands/mcp/tools.js`);
const { callTool } = await import(`${UP}commands/mcp/invoke.js`);
const { setTaskDisplayDepsForTests } = await import(`${UP}lib/views/display/tasks.js`);

const HEX = 'f'.repeat(64);
const CHILD = { AGENT_TREE_CALLER: 'coord/child' };
const COORD = { AGENT_TREE_CALLER: 'coord' };
const ACCEPTANCE = {
  address: 'coord', brief: 'alpha', report: 'secret-REPORT', checkpoint: HEX, verification: 'v', ci: 'absent', no_knowledge: 'none',
};

const facts = (document) => [document.outcome, document.reason_code, document.work_started, document.safe_next_action, document.exit_code];

// One CLI command that must refuse with `reason` and leave every file as it was.
function refused(project, args, reason, { exit = 1, next = 'correct_request', env = {} } = {}) {
  const before = allFiles(project);
  const out = runEngine([...args, '--cwd', project, '--output-format', 'json-v2'], { cwd: project, env });
  const label = `${args.join(' ')}: ${out.stdout}${out.stderr}`;
  const document = JSON.parse(out.stdout);
  assert.deepEqual(facts(document), ['pre_call_refusal', reason, false, next, exit], label);
  assert.equal(out.status, exit, label);
  assert.deepEqual(allFiles(project), before, label);
  return document;
}

// The CLI form of one task_done request and its MCP arguments.
function doneRequest(changes) {
  const args = Object.fromEntries(Object.entries({ ...ACCEPTANCE, ...changes }).filter(([, value]) => value !== undefined));
  const { address, brief, report, confirm = [], ...flags } = args;
  const pairs = [...Object.entries(flags), ...confirm.map((ref) => ['confirm', ref])];
  return [[['task', 'done', address, ...(brief === undefined ? [] : [brief]),
    ...pairs.flatMap(([name, value]) => [`--${name.replace('_', '-')}`, value])], report], ['task_done', args]];
}

test('unknown flags, subcommands and commands', (t) => {
  const project = tempProject(t);
  const one = refused(project, ['tree', '--bogus', 'x'], 'unknown_flag');
  assert.equal(one.paid_stage, 'not_started');
  refused(project, ['task', 'frob'], 'unknown_subcommand');
  refused(project, ['index', 'bogus'], 'unknown_subcommand');
  refused(project, ['config', '--bogus'], 'unknown_subcommand');
  refused(project, ['frobnicate'], 'unknown_command');
  refused(project, ['runs', '--timeout', '5'], 'unknown_flag');
  // Text mode keeps its message and exit code.
  for (const [args, message] of [
    [['task', 'frob'], /^Unknown subcommand "frob" for "task"\./],
    [['area', 'handoff', 'status', 'x', '--json'], /^Unknown flag "--json" for "area handoff"\./],
  ]) {
    const out = runEngine([...args, '--cwd', project], { cwd: project });
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, message);
  }
});

test('outside the caller\'s subtree, wherever the gate sits', (t) => {
  const project = tempProject(t);
  const meta = join(project, '.agents', '_meta');
  writeFileSync(join(meta, 'coord', 'child', 'passport.json'), '{"sessions":{},"contacts":[{"name":"peer","address":"other"}]}\n');
  mkdirSync(join(meta, 'runs'));
  writeFileSync(join(meta, 'runs', '1-1.json'), `${JSON.stringify({ run_id: '1-1', address: 'other', caller: null })}\n`);
  const outside = (args, env = CHILD) => refused(project, args, 'outside_reach', { env });
  outside(['tree', 'coord']);
  outside(['send', 'other']);
  outside(['subtree', 'other']);
  outside(['task', 'resolve', 'coord', 'alpha']);
  outside(['task', 'done', 'coord/child', 'alpha']);
  outside(['task', 'list', 'coord']);
  outside(['recovery', 'show', 'coord']);
  outside(['relay', 'coord/child', '--to', 'peer'], COORD);
  outside(['area', 'approve', 'coord/child'], COORD);
  outside(['delegate', 'area', 'coord/child/a/b', '--role', 'r']);
  outside(['delegate', 'area', 'coord/child/a', '--role', 'r', '--from', 'other']);
  outside(['area', 'handoff', 'diagnose', 'coord']);
  outside(['area', 'return', 'preview', 'coord', '--notes', 'a.md']);
  outside(['area', 'return', 'request', 'coord', '--notes', 'a.md']);
  for (const verb of ['wait', 'result', 'cancel']) assert.equal(outside(['runs', verb, '1-1']).paid_stage, 'unknown');
  refused(project, ['task', 'list'], 'address_required', { env: CHILD });
  refused(project, ['tree'], 'invalid_caller', { env: { AGENT_TREE_CALLER: 'ghost' } });
});

test('owner-only commands', (t) => {
  const project = tempProject(t);
  for (const args of [
    ['config', 'set', '--budget', '1'],
    ['move', 'preview', 'coord'],
    ['move', 'apply', 'coord', 'other'],
    ['move', 'rollback', 'coord'],
  ]) refused(project, args, 'owner_only', { env: COORD });
});

test('task done: every refusal before the write, the same over MCP', (t) => {
  const { same, projects } = parityPair(t);
  const done = (reason, changes = {}, { exit = 1, next = 'correct_request', env = {} } = {}) => {
    const before = allFiles(projects[0]);
    const { document } = same(reason, ...doneRequest(changes), env);
    assert.deepEqual(facts(document), ['pre_call_refusal', reason, false, next, exit], reason);
    assert.deepEqual(allFiles(projects[0]), before, reason);
  };
  for (const project of projects) {
    const agents = join(project, '.agents');
    writeFileSync(join(agents, 'coord', 'tasks', '2026-12-22-0901-beta.md'), 'brief\n');
    mkdirSync(join(agents, 'coord', 'child', 'tasks'));
    writeFileSync(join(agents, 'coord', 'child', 'tasks', BRIEF), 'brief\n');
  }
  const confirm = [`notes/a.txt@${HEX}`];

  done('outside_reach', { address: 'coord/child' }, { env: CHILD });
  done('task_done_invalid_request', { brief: undefined });
  done('task_done_invalid_request', { confirm: ['notes/a.txt@short'] });
  done('task_done_agent_not_found', { address: 'ghost' }, { exit: 3 });
  done('task_done_task_not_found', { brief: 'missing' }, { exit: 2 });
  done('task_done_task_not_found', { address: 'other' }, { exit: 2 });
  done('task_done_brief_ambiguous', { brief: '2026-12-22' }, { exit: 2 });
  done('task_done_confirm_forbidden', { address: 'coord/child', confirm }, { env: COORD });
  done('task_done_confirm_mode', { confirm });
  for (const project of projects) writeKtavTreeConfig(join(project, '.agents'), { portable: { cell_commits: 'task' } });
  done('task_done_confirm_untracked', { confirm });
  for (const project of projects) {
    mkdirSync(join(project, '.agents', 'coord', 'tasks', 'done'));
    writeFileSync(join(project, '.agents', 'coord', 'tasks', 'done', '2026-12-21-0900-old.md'), 'closed\n');
  }
  done('task_done_already_closed', { brief: 'old' }, { exit: 2, next: 'inspect_state_no_retry' });
});

test('a busy cell is refused before the write; a failure after the write stays unknown', (t) => {
  const { same, projects } = parityPair(t);
  const saved = same('checkpoint_save_published', [['checkpoint', 'save', '--area', 'coord', '--goal', 'g']],
    ['checkpoint_save', { area: 'coord', goal: 'g' }]);
  const request = doneRequest({ checkpoint: saved.document.result.document.revision });
  const env = { AT_MUTEX_WAIT_MS: '200' };
  const hold = (path) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ started_at: new Date().toISOString(), what: 'test', pid: process.pid, token: `${process.pid}-1` }));
  };
  const cellLocks = projects.map((project) => join(project, '.agents', '_meta', 'coord', 'locks', '_cell.mutex'));
  cellLocks.forEach(hold);
  const busy = same('task_done_mutex_busy', ...request, env).document;
  assert.deepEqual(facts(busy), ['pre_call_refusal', 'task_done_mutex_busy', false, 'retry_from_start', 7]);
  for (const lock of cellLocks) rmSync(lock);

  // The commit cannot take the shared git mutex: the brief has already moved.
  for (const project of projects) {
    writeKtavTreeConfig(join(project, '.agents'), { portable: { cell_commits: 'current' } });
    hold(join(project, '.agents', '_meta', 'locks', '_git.mutex'));
  }
  const unknown = same('command_failure_outcome_unknown', ...request, env).document;
  assert.deepEqual(facts(unknown), ['unknown', 'command_failure_outcome_unknown', null, 'inspect_state_no_retry', 7]);
  for (const project of projects) assert.ok(existsSync(join(project, '.agents', 'coord', 'tasks', 'done', BRIEF)));
});

test('task done: a brief that moves while the close waits is refused before the write', (t) => {
  const tool = TOOLS.find((entry) => entry.name === 'task_done');
  const before = allFiles(local);
  for (const [exists, reason, next] of [
    [(path) => path.includes('done'), 'task_done_already_closed', 'inspect_state_no_retry'],
    [() => false, 'task_done_task_not_found', 'correct_request'],
    [() => true, 'task_done_brief_conflict', 'inspect_state_no_retry'],
  ]) {
    t.after(setTaskDisplayDepsForTests({ existsSync: exists }));
    const document = callTool(tool, ACCEPTANCE, dispatch).structuredContent;
    assert.deepEqual(facts(document), ['pre_call_refusal', reason, false, next, 2]);
  }
  assert.deepEqual(allFiles(local), before);
});
