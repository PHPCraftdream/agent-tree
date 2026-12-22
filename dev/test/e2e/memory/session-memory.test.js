// Task #37: explicit fresh-session launch from file memory (`session new --memory`).
// Runs the real engine in a temp sandbox against TWO independent deterministic
// fake backends with disjoint session-id namespaces (`alpha-N` vs `beta-N`).
// The sandbox's `claude.js` is replaced with a neutral stub, so a regression can
// never reach a real model, CLI or network. Nothing here is a live verification:
// CI is the only verification source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

function fakeBackend(name) {
  // Each fake keeps its own call log and a PERSISTENT per-backend sequence file
  // next to its module (inside the sandbox engine copy): fresh session ids are
  // unique across CLI invocations (a module-level `let n` would reset per
  // spawnSync), drawn ONLY from this backend's own namespace. A resumed call
  // preserves the supplied id untouched.
  return [
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';`,
    `import { join } from 'node:path';`,
    `const seqFile = new URL('./seq-${name}', import.meta.url);`,
    `let n = existsSync(seqFile) ? Number(readFileSync(seqFile, 'utf8').trim() || '0') : 0;`,
    `export const name = '${name}';`,
    `export const permissionModel = 'path-scoped';`,
    `export const policyEnforced = ['agent_engine', 'agent_push'];`,
    `export function timeoutMs() { return 10000; }`,
    `export function call({ resumeSessionId, fork, message, systemPrompt }) {`,
    `  message = String(message);`,
    `  let result = '${name} born fresh';`,
    `  const m = /of "([^\"]+)"/.exec(message);`,
    `  const note = /(notes\\/[\\w.-]+\\.md)/.exec(message);`,
    `  if (!resumeSessionId && m && note) {`,
    `    const cell = join(process.env.AT_FAKE_CELLS, m[1]);`,
    `    const body = readFileSync(join(cell, note[1]), 'utf8');`,
    `    const decision = /^CONTROL DECISION:.*$/m.exec(body);`,
    `    result = 'DECISION FOUND: ' + (decision ? decision[0] : '(no decision in ' + note[1] + ')');`,
    `  }`,
    `  if (!resumeSessionId) {`,
    `    n += 1;`,
    `    writeFileSync(seqFile, String(n));`,
    `  }`,
    `  const id = resumeSessionId ?? '${name}-' + n;`,
    `  appendFileSync(new URL('./calls-${name}.jsonl', import.meta.url),`,
    `    JSON.stringify({ backend: '${name}', resume: resumeSessionId ?? null, fork: !!fork, preview: message, result,`,
    `      sp: { memory: String(systemPrompt).includes('launched explicitly fresh'), parent: /Parent: /.test(systemPrompt), charter: String(systemPrompt).includes('Your memory: charter.md') } }) + '\\n');`,
    `  return { isError: false, result, sessionId: id, costUsd: 0, costAvailable: true };`,
    `}`,
  ].join('\n');
}

function setup() {
  const root = sandbox('agent-tree-memory-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'alpha.js'), fakeBackend('alpha'));
  writeFileSync(join(engine, 'backends', 'beta.js'), fakeBackend('beta'));
  writeFileSync(join(engine, 'backends', 'claude.js'), [
    "// TEST-SANDBOX-STUB-CLAUDE: deterministic adapter, no process/shell/network.",
    "export const name = 'claude';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function call() { return { isError: true, result: 'claude must never be reached by the --memory tests', costUsd: 0, costAvailable: true }; }",
  ].join('\n'));
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, input = '', extraEnv = {}) => spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
    '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8', env: { ...process.env, AT_FAKE_CELLS: agents, ...extraEnv } });
  const calls = (name) => readFileSync(join(engine, 'backends', `calls-${name}.jsonl`), 'utf8')
    .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
  const passport = (address) => JSON.parse(readFileSync(join(agents, '_meta', ...address.split('/'), 'passport.json'), 'utf8'));
  return { run, agents, engine, calls, passport, root };
}

test('fresh --memory launch finds a control decision in a note without old history, across two backends', () => {
  const { run, engine, calls, passport, agents } = setup();
  // Guard: the sandbox's claude adapter is the test stub, not the shipped shim.
  assert.ok(readFileSync(join(assetsRoot(), 'backends', 'claude.js'), 'utf8')
    !== readFileSync(join(engine, 'backends', 'claude.js'), 'utf8'));

  let out = run(['new', 'root', '--role', 'coordinator', '--backend', 'alpha']);
  assert.equal(out.status, 0, out.stderr);
  const cell = join(agents, 'root');
  mkdirSync(join(cell, 'notes'), { recursive: true });
  writeFileSync(join(cell, 'notes', 'control.md'), 'CONTROL DECISION: retire only by explicit owner decision.\n');
  out = run(['send', 'root'], 'first turn on the old session');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(passport('root').sessions.main.id, 'alpha-1');
  // Ordinary calls (birth and resume) keep the shipped system prompt.
  for (const normal of calls('alpha')) {
    assert.equal(normal.sp.memory, false, 'ordinary calls keep the shipped system prompt');
    assert.equal(normal.sp.parent, true);
    assert.equal(normal.sp.charter, true);
  }

  // Fresh launch from file memory on the SAME backend: still no session id passed,
  // and the launch message carries the note INDEX only — never the note's content.
  const DECISION = 'CONTROL DECISION: retire only by explicit owner decision.';
  out = run(['session', 'new', 'root', 'mem', '--memory', '--backend', 'alpha']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /fresh from file memory/);
  const alphaCalls = calls('alpha');
  const fresh = alphaCalls.at(-1);
  assert.equal(fresh.resume, null, 'a --memory launch must never resume a backend-owned session id');
  assert.equal(fresh.fork, false);
  // The --memory launch alone gets the constrained system prompt.
  assert.equal(fresh.sp.memory, true);
  assert.equal(fresh.sp.parent, false, 'no parent disclosure in the memory system prompt');
  assert.equal(fresh.sp.charter, false, 'no charter pointer in the memory system prompt');
  assert.ok(!fresh.preview.includes(DECISION) && !fresh.preview.includes('retire only by explicit owner decision'),
    'the launch message must not contain the note\'s decision content');
  assert.ok(!fresh.preview.includes('first turn on the old session'),
    'no old conversation content may reach the fresh session');
  assert.match(fresh.preview, /notes\/control\.md/); // the note index names the decision note
  assert.match(fresh.preview, /Role: coordinator/);
  assert.match(fresh.preview, /not a resume and not a fork/i);
  // The fresh session FOUND the control decision by reading the referenced note
  // on demand (the fake loads the note from the cell root it was given): the
  // new session's answer is exactly that decision, with no old history.
  assert.equal(out.stdout.trim(), `DECISION FOUND: ${DECISION}`);
  assert.equal(fresh.result, `DECISION FOUND: ${DECISION}`);
  const mem = passport('root').sessions.mem;
  assert.match(mem.id, /^alpha-/);
  assert.equal(mem.memory_launch, true);
  assert.equal(passport('root').sessions.main.id, 'alpha-1'); // old session identity untouched
  // The persistent per-backend sequence makes the fresh session a genuinely NEW
  // identity: not a reuse of main's id, and across invocations.
  assert.notEqual(mem.id, passport('root').sessions.main.id, 'a fresh --memory session must mint its own backend id, not reuse the old session\'s');

  // Fresh launch on a DIFFERENT backend (explicit owner decision): the alpha id
  // is never handed to beta — beta's log sees no resume id at all.
  out = run(['session', 'new', 'root', 'cross', '--memory', '--backend', 'beta']);
  assert.equal(out.status, 0, out.stderr);
  const betaCalls = calls('beta');
  assert.equal(betaCalls.length, 1);
  assert.equal(betaCalls[0].resume, null);
  assert.equal(betaCalls[0].fork, false);
  assert.equal(betaCalls[0].sp.memory, true);
  assert.equal(betaCalls[0].sp.parent, false);
  assert.match(passport('root').sessions.cross.id, /^beta-/);
  // Namespace incompatibility: a beta-minted id is never a valid alpha id (and
  // vice versa), so the two backends' identities can never be confused.
  assert.ok(!passport('root').sessions.cross.id.startsWith('alpha-'));
  assert.notEqual(passport('root').sessions.cross.id, mem.id);
  // The recovery summary names the old session's backend, never its native id.
  assert.match(betaCalls[0].preview, /session root\/main \(alpha, open\)/);
  assert.doesNotMatch(JSON.stringify(betaCalls), /alpha-\d/, 'an alpha-owned session id must never reach beta');

  // Executor decision: an explicitly selected backend on a --memory launch is
  // owner-only. An agent caller (AGENT_TREE_CALLER) is refused before any backend
  // call; the owner already made the beta change above.
  out = run(['session', 'new', 'root', 'agenttry', '--memory', '--backend', 'beta'], '', { AGENT_TREE_CALLER: 'root' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /owner-only/);
  assert.equal(calls('beta').length, 1, 'the agent refusal must land before any backend call');
  assert.equal(passport('root').sessions.agenttry, undefined);

  // A valued --memory ("--memory false") is refused, never silently truthy.
  out = run(['session', 'new', 'root', 'strmem', '--memory', 'false']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /--memory is a switch/);
  assert.equal(passport('root').sessions.strmem, undefined);

  // No explicit --backend on a memory launch preserves the node's current
  // backend (main is pinned to alpha): it goes to alpha — never the claude
  // default — with no old id passed. (The sandbox claude fake is neutered to
  // return an error, so a default-claude regression fails loudly.) An agent
  // may make this launch on its own node; the executor is unchanged.
  out = run(['session', 'new', 'root', 'mem3', '--memory'], '', { AGENT_TREE_CALLER: 'root' });
  assert.equal(out.status, 0, out.stderr);
  const alphaAgain = calls('alpha').at(-1);
  assert.equal(alphaAgain.resume, null, 'no old id reaches the backend on a preserved-backend fresh launch');
  assert.match(alphaAgain.preview, /brand-new session "mem3"/);
  const mem3 = passport('root').sessions.mem3;
  assert.match(mem3.id, /^alpha-/);
  assert.equal(alphaAgain.sp.memory, true, 'the preserved-backend memory launch also uses the constrained prompt');
  assert.equal(alphaAgain.sp.parent, false);
  assert.notEqual(mem3.id, passport('root').sessions.main.id);
  assert.equal(mem3.memory_launch, true);

  // Refusal: --memory cannot fork, and the refusal leaves the old session usable.
  out = run(['session', 'new', 'root', 'bad', '--memory', '--from', 'main']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /--from/);
  out = run(['send', 'root'], 'old session still answers');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(calls('alpha').at(-1).resume, 'alpha-1');
  assert.equal(calls('alpha').at(-1).result, 'alpha born fresh', // resumed turn: no fresh-note re-read path
    'a resumed (old-history) turn does not take the fresh-note path');
  assert.equal(passport('root').sessions.bad, undefined);
});

test('restored profile: --memory works after configure, refuses a conflicting backend', () => {
  const { run, agents, calls, passport, root } = setup();
  mkdirSync(join(agents, 'restored'), { recursive: true });
  writeFileSync(join(agents, 'restored', 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: randomUUID(), role: 'imported coordinator', state: 'active' }, null, 2)}\n`);
  let out = run(['profile', 'restore', '--apply', '--confirm-root', resolve(agents)]);
  assert.equal(out.status, 0, out.stderr);
  out = run(['session', 'new', 'restored', 'mem', '--memory']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /profile configure/);
  assert.ok(!existsSync(join(agents, '_meta', 'restored', 'runs.jsonl')), 'no backend call before configure');
  out = run(['profile', 'configure', 'restored', '--backend', 'alpha', '--model', 'alpha-model',
    '--depth-max', '2', '--fanout-max', '3', '--budget', '5']);
  assert.equal(out.status, 0, out.stderr);
  // Executor change is owner-only: a conflicting --backend is refused even fresh.
  out = run(['session', 'new', 'restored', 'mem', '--memory', '--backend', 'beta']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /conflicting --backend|locally configured/);
  out = run(['session', 'new', 'restored', 'mem', '--memory']);
  assert.equal(out.status, 0, out.stderr);
  const alphaCalls = calls('alpha');
  assert.equal(alphaCalls.at(-1).resume, null);
  assert.match(alphaCalls.at(-1).preview, /Role: imported coordinator/);
  const mem = passport('restored').sessions.mem;
  assert.match(mem.id, /^alpha-/);
  assert.equal(mem.memory_launch, true);
  // Without an explicit --backend, a memory launch stays on the node's configured
  // backend and stays open to the agent (the owner decision was configure itself).
  out = run(['session', 'new', 'restored', 'mem2', '--memory'], '', { AGENT_TREE_CALLER: 'restored' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(passport('restored').sessions.mem2.id, /^alpha-/);
  assert.equal(passport('restored').sessions.mem2.memory_launch, true);
  void root;
});
