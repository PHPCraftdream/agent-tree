// Tree policy as the Claude adapter sees it: the deny list in argv, and the
// engine-built system prompt for initiative. Drives call() through its inject
// seam; never spawns a claude CLI. Default policy must reproduce today's argv.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as claude from '../../../../../skills/agent-new/assets/backends/claude.js';
import { systemPrompt } from '../../../../../skills/agent-new/assets/lib/foundation/backend-call/prompt.js';

const base = {
  cwd: 'cell', addDir: 'project', agentsRootAbs: 'project/.agents',
  model: 'test-model', effort: 'low', systemPrompt: 'test prompt', message: 'hello',
};
const DEFAULT = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const ENGINE_DENIES = ['Bash(node agent-tree.js:*)', 'Bash(*agent-tree.js*)'];
const PUSH_DENIES = ['Bash(git push)', 'Bash(git push:*)'];

// Returns the command string the adapter hands to the worker for one call.
function commandFor(policy) {
  const seen = [];
  const inject = {
    runViaWorker: (cmd) => {
      seen.push(cmd);
      return { status: 0, signal: null, stdout: JSON.stringify({ result: 'ok', session_id: 's', total_cost_usd: 0 }), stderr: '' };
    },
    findClaudeExecutable: () => 'CLAUDE-EXE',
    platform: 'linux',
  };
  const input = policy === undefined ? base : { ...base, policy };
  claude.call(input, inject);
  return seen[0];
}

test('the adapter honors all three tree policy keys', () => {
  assert.deepEqual(claude.policyKeys, ['agent_engine', 'agent_push', 'initiative']);
});

test('default policy: argv carries both deny groups, and an omitted policy is the same argv', () => {
  const withDefault = commandFor(DEFAULT);
  assert.equal(commandFor(undefined), withDefault);
  for (const deny of [...ENGINE_DENIES, ...PUSH_DENIES]) assert.ok(withDefault.includes(deny), deny);
});

test('agent_engine=allow drops only the two engine denies', () => {
  const cmd = commandFor({ ...DEFAULT, agent_engine: 'allow' });
  for (const deny of ENGINE_DENIES) assert.ok(!cmd.includes(deny), deny);
  for (const deny of PUSH_DENIES) assert.ok(cmd.includes(deny), deny);
  assert.ok(cmd.includes('_meta/**'), 'the _meta denies never depend on policy');
});

test('agent_push=allow drops only the push denies', () => {
  const cmd = commandFor({ ...DEFAULT, agent_push: 'allow' });
  for (const deny of PUSH_DENIES) assert.ok(!cmd.includes(deny), deny);
  for (const deny of ENGINE_DENIES) assert.ok(cmd.includes(deny), deny);
});

test('both relaxed: no engine or push deny, meta denies intact', () => {
  const cmd = commandFor({ ...DEFAULT, agent_engine: 'allow', agent_push: 'allow' });
  for (const deny of [...ENGINE_DENIES, ...PUSH_DENIES]) assert.ok(!cmd.includes(deny), deny);
  assert.ok(cmd.includes('--disallowedTools'));
  assert.ok(cmd.includes('_meta/**'));
});

test('initiative does not touch argv', () => {
  assert.equal(commandFor({ ...DEFAULT, initiative: 'free' }), commandFor(DEFAULT));
});

test('systemPrompt: reactive default keeps the shipped closing sentence', () => {
  const meta = { role: 'r', address: 'a', children: [], contacts: [] };
  const prompt = systemPrompt(meta, DEFAULT);
  assert.ok(prompt.endsWith('You do not act on your own initiative: you respond to an incoming message and then stop.'));
  assert.equal(systemPrompt(meta), prompt, 'omitted policy is the default prompt');
});

test('systemPrompt: initiative=free swaps only the last sentence', () => {
  const meta = { role: 'r', address: 'a', children: [], contacts: [] };
  const reactive = systemPrompt(meta, DEFAULT);
  const free = systemPrompt(meta, { ...DEFAULT, initiative: 'free' });
  const cut = reactive.indexOf('You do not act on your own initiative');
  assert.equal(free.slice(0, cut), reactive.slice(0, cut));
  assert.match(free.slice(cut), /may keep working on your own when your task needs it/);
  assert.doesNotMatch(free, /do not act on your own initiative/);
  assert.doesNotMatch(free, /\n/, 'the prompt stays single-line');
});
