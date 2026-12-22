// #94 (§13) real-process acceptance on the #43 scenario: planned handoff, lost session
// with executors of unknown state, two leaders racing, and a clean clone. A stub backend
// stands in for every harness; nothing here is a live run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { writeKtavTreeConfig } from '../../../../../../../../helpers/lifecycle/fixture.js';

const assets = fileURLToPath(new URL('../../../../../../../../../../skills/agent-new/assets/', import.meta.url));

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-recovery-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const engine = join(base, 'engine');
  cpSync(assets, engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), `import { appendFileSync } from 'node:fs';
export const name = 'stub';
export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];
export function timeoutMs() { return 5000; }
export function call({ message, resumeSessionId }) {
  appendFileSync(new URL('./calls.jsonl', import.meta.url), JSON.stringify({ message: String(message), resume: resumeSessionId ?? null }) + '\\n');
  return { isError: false, result: 'ok', sessionId: resumeSessionId || 'native-' + process.pid, costUsd: 0, costAvailable: true };
}
`);
  const project = join(base, 'project');
  const agents = join(project, '.agents');
  mkdirSync(agents, { recursive: true });
  writeKtavTreeConfig(agents, { portable: { cell_commits: 'off' } });
  const env = { ...process.env }; delete env.AGENT_TREE_CALLER;
  const argv = (args, at) => [join(engine, 'agent-tree.js'), ...args, '--cwd', at, '--agents-root', join(at, '.agents')];
  const run = (args, { input = '', extra = {}, at = project } = {}) => spawnSync(process.execPath, argv(args, at),
    { input, encoding: 'utf8', windowsHide: true, cwd: at, env: { ...env, ...extra } });
  const race = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv(args, project), { cwd: project, env, windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();
    child.stdin.end();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
  });
  const calls = () => readFileSync(join(engine, 'backends', 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { base, project, agents, run, race, calls };
}

const ok = (result) => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
const tokenOf = (stdout) => /^ {2}claim: (\S+)$/m.exec(stdout)[1];

test('a second leader recovers, takes control and the first can confirm nothing', async (t) => {
  const { base, project, agents, run, race, calls } = setup(t);
  ok(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  const brief = /^tasks\/(.+\.md)$/m.exec(ok(run(['task', 'open', 'root', '--slug', 'stop-43'], { input: 'stop the old series\n' })))[1];
  const document = join(agents, 'root', 'tasks', brief);

  // Leader A takes control, records progress and hands nothing over: its session is lost.
  const first = tokenOf(ok(run(['recovery', 'claim', 'root', 'stop-43'])));
  const area = tokenOf(ok(run(['recovery', 'claim', 'root'])));
  ok(run(['task', 'update', 'root', 'stop-43', '--status', 'in_progress', '--next-step', 'check the process group', '--claim', first]));
  ok(run(['checkpoint', 'save', '--area', 'root', '--goal', 'stop series', '--verification', 'wrapper exit only', '--next-step', 'inspect executors', '--claim', area]));
  const locks = join(agents, '_meta', 'root', 'locks');
  mkdirSync(locks, { recursive: true });
  writeFileSync(join(locks, 'main.json'), JSON.stringify({ started_at: '2026-01-01T00:00:00.000Z', call: 'send', token: '999999999-1' }));
  mkdirSync(join(agents, '_meta', 'runs'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'runs', '999999999-1.json'), JSON.stringify({
    run_id: '999999999-1', address: 'root', session: 'main', state: 'admitted', pid: 999999999,
  }));
  const backendCalls = calls().length;
  const passportPath = join(agents, '_meta', 'root', 'passport.json');
  const passport = readFileSync(passportPath, 'utf8');

  // Leader B reads: nothing changes, nothing is launched.
  const before = readFileSync(join(agents, '_meta', 'root', 'task-memory.json'), 'utf8');
  const shown = ok(run(['recovery', 'show', 'root']));
  assert.match(shown, /control not taken/);
  assert.match(shown, /next step: inspect executors/);
  assert.match(shown, /check the process group/);
  assert.match(shown, /Executors: (unknown|active)/);
  assert.match(shown, /run 999999999-1 on root\/main: lost/);
  assert.match(shown, /Do NOT repeat/);
  assert.match(shown, /checkpoint: epoch 1 held by the tree owner/);
  assert.ok(!shown.includes(project), 'no absolute path');
  assert.ok(!shown.includes('native-'), 'no native session id');
  assert.ok(!shown.includes(first), 'reading never reveals a claim');
  assert.equal(readFileSync(join(agents, '_meta', 'root', 'task-memory.json'), 'utf8'), before);

  const held = run(['recovery', 'claim', 'root', 'stop-43']);
  assert.equal(held.status, 7, held.stderr);
  assert.match(held.stderr, /claim_held/);
  const second = tokenOf(ok(run(['recovery', 'claim', 'root', 'stop-43', '--take-over', '1'])));

  const published = readFileSync(document, 'utf8');
  for (const extra of [['--claim', first], []]) {
    const stale = run(['task', 'update', 'root', 'stop-43', '--status', 'review', ...extra]);
    assert.equal(stale.status, 1, stale.stdout);
    assert.match(stale.stderr, /claim_(superseded|required)/);
  }
  assert.equal(readFileSync(document, 'utf8'), published);
  ok(run(['task', 'update', 'root', 'stop-43', '--status', 'review', '--claim', second]));
  assert.ok(!readFileSync(document, 'utf8').includes(second), 'a claim is never published');
  assert.equal(calls().length, backendCalls, 'recovery launched nothing');
  assert.equal(readFileSync(passportPath, 'utf8'), passport);

  // Two leaders observe the same epoch at once: exactly one gets the attempt.
  const takers = await Promise.all([1, 2].map(() => race(['recovery', 'claim', 'root', 'stop-43', '--take-over', '2'])));
  assert.deepEqual(takers.map((result) => result.status).sort(), [0, 7]);

  const machine = ok(run(['recovery', 'show', 'root', '--output-format', 'json-v2']));
  const envelope = JSON.parse(machine);
  assert.equal(envelope.command, 'recovery show');
  assert.equal(envelope.result.claims.find((row) => row.target === brief).epoch, 3);
  assert.equal(envelope.result.next_action, 'inspect_state_no_retry');
  for (const secret of [project, project.replaceAll('\\', '/'), 'native-', second, 'check the process group']) {
    assert.ok(!machine.includes(secret), `json-v2 leaked ${secret}`);
  }
  const json = run(['recovery', 'claim', 'root', '--take-over', '1', '--output-format', 'json-v2']);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).reason_code, 'recovery_claim_text_only');
  assert.match(ok(run(['recovery', 'show', 'root'])), /checkpoint: epoch 1 held/);
  const outsider = run(['recovery', 'show', 'other'], { extra: { AGENT_TREE_CALLER: 'root' } });
  assert.equal(outsider.status, 1);
  assert.match(outsider.stderr, /outside your reach/);

  // A fresh executor is launched from the published memory, with no native id carried.
  ok(run(['session', 'new', 'root', 'heir', '--memory']));
  const launch = calls().at(-1);
  assert.equal(launch.resume, null);
  assert.match(launch.message, /Recovery summary/);
  assert.match(launch.message, /next step: inspect executors/);
  assert.match(launch.message, /Do NOT repeat/);
  for (const secret of ['native-', first, second, area]) assert.ok(!launch.message.includes(secret), secret);

  // A clean clone: published memory and settings only.
  const clone = join(base, 'clone');
  cpSync(join(agents, 'root'), join(clone, '.agents', 'root'), { recursive: true });
  cpSync(join(agents, 'config.ktav'), join(clone, '.agents', 'config.ktav'));
  mkdirSync(join(clone, '.agents', '_meta'), { recursive: true });
  cpSync(join(agents, '_meta', 'config.json'), join(clone, '.agents', '_meta', 'config.json'));
  const cloned = ok(run(['recovery', 'show', 'root'], { at: clone }));
  assert.match(cloned, /Local state: UNAVAILABLE/);
  assert.match(cloned, /Executors: unavailable/);
  assert.match(cloned, /next step: inspect executors/);
  assert.match(cloned, /Control: no claims recorded here/);
  assert.ok(!existsSync(join(clone, '.agents', '_meta', 'root')), 'reading creates no local state');
});
