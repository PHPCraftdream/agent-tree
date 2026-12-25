// #105: inside a harness sandbox (Codex) no child process starts and .agents may be read-only.
// Real CLI processes with a preload that makes spawnSync or the writes fail that way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE, ID_A, allFiles, cleanEnv, tempProject } from '../../../../../../../../helpers/interface/mcp.js';
import { writeKtavTreeConfig } from '../../../../../../../../helpers/lifecycle/fixture.js';

const PRELOAD = `
const fs = require('node:fs');
const childProcess = require('node:child_process');
if (process.env.AT_TEST_NO_SPAWN) {
  childProcess.spawnSync = (file) => ({ pid: 0, status: null, signal: null, stdout: null, stderr: null,
    error: Object.assign(new Error('spawnSync ' + file + ' EPERM'), { code: 'EPERM' }) });
}
const code = process.env.AT_TEST_CLOSED;
if (code) {
  for (const name of ['writeFileSync', 'mkdirSync']) {
    const real = fs[name];
    fs[name] = (path, ...rest) => {
      if (String(path).includes('.agents') && !(name === 'mkdirSync' && fs.existsSync(path))) {
        throw Object.assign(new Error(code + ': ' + name), { code });
      }
      return real(path, ...rest);
    };
  }
}
require('node:module').syncBuiltinESMExports();
`;

function world(t) {
  const project = tempProject(t);
  // A .git entry is enough: git itself is never reached.
  mkdirSync(join(project, '.git'));
  writeKtavTreeConfig(join(project, '.agents'), { portable: { cell_commits: 'current' } });
  const scratch = mkdtempSync(join(tmpdir(), 'agent-tree-sandbox-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const preload = join(scratch, 'preload.cjs');
  writeFileSync(preload, PRELOAD);
  const run = (args, { input = '', env = { AT_TEST_NO_SPAWN: '1' } } = {}) => spawnSync(process.execPath,
    ['--require', preload, ENGINE, ...args, '--cwd', project],
    { cwd: project, input, encoding: 'utf8', windowsHide: true, env: cleanEnv(env), timeout: 60_000 });
  return { project, run };
}

const ok = (result) => {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
};

test('without child processes memory is saved, the skipped commit is named and the task still closes', (t) => {
  const { project, run } = world(t);
  const saved = ok(run(['checkpoint', 'save', '--area', 'coord', '--goal', 'g']));
  assert.match(saved.stdout, /git: skipped \(policy=current, reason=git was not run: the process that runs git could not be started \(EPERM\)/);
  const revision = /document: .*revision=([0-9a-f]{64})/.exec(saved.stdout)[1];
  const claimed = ok(run(['recovery', 'claim', 'coord', 'alpha']));
  const token = /^ {2}claim: (\S+)$/m.exec(claimed.stdout)[1];
  const updated = ok(run(['task', 'update', 'coord', 'alpha', '--next-step', 'close', '--claim', token]));
  assert.match(updated.stdout, /git: skipped .*reason=git was not run/);
  const closed = ok(run(['task', 'done', 'coord', 'alpha', '--claim', token, '--checkpoint', revision,
    '--verification', 'read', '--ci', 'absent', '--no-knowledge', 'none', '--output-format', 'json-v2'], { input: 'done' }));
  assert.equal(JSON.parse(closed.stdout).result.commit, 'skipped', closed.stdout);

  const files = Object.keys(allFiles(project));
  assert.ok(files.some((path) => path.startsWith('coord/tasks/done/')), files.join());
  assert.deepEqual(files.filter((path) => path.includes('suspected-orphan')), []);
  for (const out of [saved, claimed, updated, closed]) assert.doesNotMatch(out.stderr, /may still be running|suspected-orphan/);
});

test('recovery show names why git was not checked', (t) => {
  const { run } = world(t);
  assert.match(ok(run(['recovery', 'show', 'coord'])).stdout,
    /Git: not checked: git could not be started here \(EPERM\); this says nothing about the repository/);
});

test('the text close states that nothing was committed', (t) => {
  const { run } = world(t);
  const revision = /revision=([0-9a-f]{64})/.exec(ok(run(['checkpoint', 'save', '--area', 'coord', '--goal', 'g'])).stdout)[1];
  const closed = ok(run(['task', 'done', 'coord', 'alpha', '--checkpoint', revision,
    '--verification', 'read', '--ci', 'absent', '--no-knowledge', 'none'], { input: 'done' }));
  assert.match(closed.stderr, /closed; NOT committed \(git was not run: .*\) — commit by hand/);
  assert.doesNotMatch(closed.stderr, /committed to the project repository/);
});

test('a read-only .agents is named by its relative directory, before anything is written', (t) => {
  const { project, run } = world(t);
  const before = allFiles(project);
  const env = (code) => ({ AT_TEST_CLOSED: code });
  const claim = run(['recovery', 'claim', 'coord', 'alpha'], { env: env('EPERM') });
  assert.equal(claim.status, 1, claim.stderr);
  assert.match(claim.stderr, /Refused: writing in "\.agents\/_meta\/coord" is denied \(EPERM\).*sandbox.*integration\.md/);
  assert.ok(!claim.stderr.includes(project), claim.stderr);

  const close = ['task', 'done', 'coord', 'alpha', '--checkpoint', 'f'.repeat(64),
    '--verification', 'v', '--ci', 'absent', '--no-knowledge', 'none'];
  for (const [args, code, input] of [
    [['task', 'update', 'coord', 'alpha', '--goal', 'g'], 'EACCES'],
    [['checkpoint', 'save', '--area', 'coord', '--goal', 'g'], 'EROFS'],
    [['knowledge', 'save', '--area', 'coord', '--id', ID_A, '--key', 'k', '--kind', 'note'], 'EPERM', '# n\n'],
    [close, 'EPERM', 'report'],
  ]) {
    const out = run([...args, '--output-format', 'json-v2'], { env: env(code), input });
    const document = JSON.parse(out.stdout);
    assert.deepEqual([document.outcome, document.reason_code, document.work_started, out.status],
      ['pre_call_refusal', 'directory_not_writable', false, 1], `${args.join(' ')}: ${out.stdout}${out.stderr}`);
  }
  assert.deepEqual(allFiles(project), before);
});
