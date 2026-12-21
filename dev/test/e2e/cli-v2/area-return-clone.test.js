// Real-process proof that `area return` commits its portable results and a clean
// git clone restores them: the actual CLI runs against a real git repository
// with cell_commits at its `current` default, then the project is cloned and the
// returned note, the owner map and the retired agent.ktav must all be present.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProfileKtav } from '../../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));
// Birth makes one backend call; the stub answers it deterministically (no model, no cost).
const stubBackend = [
  "export const name='fixture';", "export const permissionModel='sandbox';",
  "export const policyKeys=['agent_engine','agent_push','initiative'];", "export const policyEnforced=['agent_engine','agent_push'];",
  'export const envKeys=[];', 'export function timeoutMs(){return 10000;}', 'export function validateOpts(){}',
  "export function call(){return {isError:false,result:'fixture ok',sessionId:'fixture-session',costUsd:0,costAvailable:true};}",
].join('\n');
function isolatedEnv(base, extra = {}) {
  const env = { HOME: join(base, 'home'), USERPROFILE: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'home', '.config'),
    TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(base, 'git-home', 'config'), GIT_TERMINAL_PROMPT: '0' };
  for (const name of process.platform === 'win32' ? ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec'] : ['PATH']) {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}
function git(cwd, args, env) {
  const out = spawnSync('git', ['-c', 'user.name=Agent Tree test', '-c', 'user.email=at47@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(out.status, 0, `git ${args.join(' ')}\n${out.stderr}`);
  return out.stdout.trim();
}
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-at47-'));
  const project = join(base, 'project'), agents = join(project, '.agents'), engine = join(base, 'engine');
  for (const dir of [project, join(base, 'home'), join(base, 'tmp'), join(base, 'git-home')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(base, 'git-home', 'config'), '');
  cpSync(assets, engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'fixture.js'), stubBackend);
  writeFileSync(join(project, '.gitignore'), '.agents/_meta/\n');
  git(project, ['init', '-q'], isolatedEnv(base));
  const run = (args, { caller } = {}) => {
    const env = isolatedEnv(base);
    if (caller) env.AGENT_TREE_CALLER = caller;
    return spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
      { cwd: project, env, encoding: 'utf8', windowsHide: true });
  };
  return { base, project, agents, run };
}
function ok(out, status = 0) { assert.equal(out.status, status, `${out.stdout}\n${out.stderr}`); return out; }
function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

test('area return commits its portable results and a clean clone restores them', (t) => {
  const { base, project, agents, run } = setup();
  t.after(() => clean(base));
  const operation = '47000000-0000-4000-8000-000000000047';
  ok(run(['new', 'root', '--role', 'Owner', '--backend', 'fixture', '--model', 'fixture']));
  ok(run(['new', 'root/lead', '--role', 'Senior', '--backend', 'fixture', '--model', 'fixture']));
  ok(run(['new', 'root/lead/specialist', '--role', 'Returner', '--backend', 'fixture', '--model', 'fixture']));
  const topic = '# Specialist topic\nEvidence: CLONE_RETURN_OK.\n';
  writeFileSync(join(agents, 'root', 'lead', 'specialist', 'notes', 'topic.md'), topic);
  ok(run(['area', 'return', 'request', 'root/lead/specialist', '--operation', operation, '--notes', 'topic.md', '--topic', 'Clone return'],
    { caller: 'root/lead/specialist' }), 5);
  ok(run(['area', 'return', 'accept', operation]));
  const subjects = git(project, ['log', '--format=%s'], isolatedEnv(base));
  for (const message of [`area return: ${operation} returned notes`, `area return: ${operation} owner map`, 'retire: mark cell retired']) {
    assert.ok(subjects.includes(message), `missing commit: ${message}\n${subjects}`);
  }
  const clone = join(base, 'restored-clone');
  git(base, ['clone', '--no-hardlinks', '--quiet', project, clone], isolatedEnv(base));
  const cloneAgents = join(clone, '.agents');
  assert.equal(existsSync(join(cloneAgents, '_meta')), false, 'private state is never committed');
  assert.equal(existsSync(join(cloneAgents, 'root', 'lead', 'specialist', 'node.json')), false);
  assert.equal(parseProfileKtav(readFileSync(join(cloneAgents, 'root', 'lead', 'specialist', 'agent.ktav'), 'utf8'), 'clone').state, 'retired');
  assert.equal(readFileSync(join(cloneAgents, 'root', 'lead', 'notes', 'topic.md'), 'utf8'), topic);
  assert.equal(existsSync(join(cloneAgents, 'root', 'lead', 'notes', 'area-handoffs', `${operation}.md`)), true);
});
