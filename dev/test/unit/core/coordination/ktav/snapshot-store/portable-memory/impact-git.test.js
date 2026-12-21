// Git adapter tests for the knowledge impact reader (impact.js): the
// readGitChanges Buffer parser, readKnowledgeImpact composition, untrusted
// argument refusals, unknown-base handling, env isolation and the read-only
// git invocation contract. Fake-git tests inject `knowledgeImpactDeps.spawnSync`
// and always restore it in finally; one end-to-end test runs REAL git inside a
// throwaway temp fixture directory (for GitHub CI) and never touches the
// working repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  computeKnowledgeImpact, knowledgeImpactDeps, KnowledgeImpactError,
  readGitChanges, readKnowledgeImpact,
} from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js';
import { ID_A, doc } from './fixtures.js';

// Real binding captured at module load, BEFORE any seam override.
const REAL_SPAWN = knowledgeImpactDeps.spawnSync;

const OID = 'a'.repeat(40);
const OID64 = 'b'.repeat(64);
const REPO = '/repo/root';

function expectImpactError(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected KnowledgeImpactError ${code}, nothing thrown`);
  assert.ok(thrown instanceof KnowledgeImpactError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'KnowledgeImpactError');
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, `expected cause, message: ${thrown.message}`);
  else assert.equal(thrown.cause, undefined, `expected no cause, got: ${String(thrown.cause)}`);
  return thrown;
}

// Fake spawnSync: records { program, args, options } per call; returns
// `probe` for the rev-parse call (first) and `diff` for the diff call (second).
function fakeGit({ probe, diff }) {
  const calls = [];
  const spawnSync = (program, args, options) => {
    calls.push({ program, args, options });
    return args.includes('rev-parse') ? probe : diff;
  };
  return { spawnSync, calls };
}

// Run fn with an injected spawnSync seam, restoring the previous binding in
// finally even when fn throws.
function withSpawn(fake, fn) {
  const saved = knowledgeImpactDeps.spawnSync;
  knowledgeImpactDeps.spawnSync = fake;
  try { return fn(); } finally { knowledgeImpactDeps.spawnSync = saved; }
}

// Case-insensitive host env lookup (Windows-safe).
function hostEnv(name) {
  const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : process.env[key];
}

const FIXED_GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
const HOSTILE_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME'];

function assertInvocationContract(call) {
  assert.equal(call.program, 'git');
  assert.ok(Array.isArray(call.args), 'args must be an argv array (no shell string)');
  assert.equal(call.options.encoding, 'buffer');
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.maxBuffer, 16 * 1024 * 1024);
  const env = call.options.env;
  for (const [name, value] of Object.entries(FIXED_GIT_ENV)) assert.equal(env[name], value, name);
  for (const hostile of HOSTILE_ENV_KEYS) {
    assert.equal(env[hostile], undefined, `${hostile} must never reach the child git process`);
  }
}

// Composite key comparator mirroring impact.js ordering (path, kind, from).
function byChangeKey(left, right) {
  const key = (change) => `${change.path}\u0000${change.kind}\u0000${change.from ?? ''}`;
  return key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;
}

const PROBE_OK = { status: 0, stdout: Buffer.from(`${OID}\n`), stderr: Buffer.alloc(0) };
const DIFF_OK = (stdout) => ({ status: 0, stdout: Buffer.from(stdout, 'utf8'), stderr: Buffer.alloc(0) });
const probe = (stdout) => ({ status: 0, stdout, stderr: Buffer.alloc(0) });

test('successful read: exact argv order, resolved-OID diff and full mixed-status parsing', () => {
  const diff = [
    'M\0docs/with space.js\0',
    'A\0docs/added.txt\0',
    'D\0docs/deleted.md\0',
    'T\0src/typechange.js\0',
    'R100\0old "quoted".js\0новый путь.js\0',
    'C075\0-dashed.js\0new\nline.js\0',
  ].join('');
  const fake = fakeGit({ probe: PROBE_OK, diff: DIFF_OK(diff) });
  const changes = withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main'));
  assert.equal(fake.calls.length, 2, 'exactly two git invocations (rev-parse + diff)');
  for (const call of fake.calls) assertInvocationContract(call);
  assert.deepEqual(fake.calls[0].args,
    ['-C', REPO, 'rev-parse', '--verify', '--quiet', '--end-of-options', 'main^{commit}']);
  assert.deepEqual(fake.calls[1].args,
    ['-C', REPO, '--no-pager', '-c', 'core.quotepath=false', 'diff', '--name-status', '-z',
      '--find-renames', '--find-copies', '--no-ext-diff', '--no-textconv', '--no-color', OID, '--']);
  assert.deepEqual(changes, [
    { kind: 'copied', from: '-dashed.js', path: 'new\nline.js' },
    { kind: 'added', from: null, path: 'docs/added.txt' },
    { kind: 'deleted', from: null, path: 'docs/deleted.md' },
    { kind: 'modified', from: null, path: 'docs/with space.js' },
    { kind: 'modified', from: null, path: 'src/typechange.js' },
    { kind: 'renamed', from: 'old "quoted".js', path: 'новый путь.js' },
  ].sort(byChangeKey));
});

test('empty Buffer output parses to no changes; non-empty output without trailing NUL is truncated', () => {
  const empty = fakeGit({ probe: PROBE_OK, diff: { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } });
  assert.deepEqual(withSpawn(empty.spawnSync, () => readGitChanges(REPO, 'main')), []);
  assert.equal(empty.calls.length, 2);
  // Valid output may lack a trailing newline but must end with exactly one NUL.
  const valid = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('M\0src/a.js\0') });
  assert.deepEqual(withSpawn(valid.spawnSync, () => readGitChanges(REPO, 'main')),
    [{ kind: 'modified', from: null, path: 'src/a.js' }]);
  const truncated = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('M\0src/a.js') });
  expectImpactError(() => withSpawn(truncated.spawnSync, () => readGitChanges(REPO, 'main')),
    'invalid_git_output');
});

test('64-hex OIDs from sha256 repositories are accepted and trimmed', () => {
  const fake = fakeGit({ probe: probe(Buffer.from(`  ${OID64}\n\n`)), diff: DIFF_OK('A\0src/new.js\0') });
  const changes = withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main'));
  assert.deepEqual(changes, [{ kind: 'added', from: null, path: 'src/new.js' }]);
  assert.deepEqual(fake.calls[1].args.slice(-2), [OID64, '--'],
    'diff must use the trimmed resolved OID');
});

test('unknown or failing base never reaches the diff invocation', () => {
  const cases = [
    { probe: { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, code: 'unknown_base' },
    { probe: probe(Buffer.from('not-an-oid\n')), code: 'unknown_base' },
    { probe: { status: 0, stdout: null, stderr: Buffer.alloc(0) }, code: 'unknown_base' },
    { probe: { status: 0, stdout: undefined, stderr: Buffer.alloc(0) }, code: 'unknown_base' },
    { probe: probe(Buffer.from(`${OID}x\n`)), code: 'unknown_base' },
    { probe: { error: new Error('spawn gone'), status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
      code: 'git_failed', cause: true },
  ];
  for (const { probe: caseProbe, code, cause } of cases) {
    const fake = fakeGit({ probe: caseProbe, diff: DIFF_OK('A\0never.js\0') });
    const thrown = expectImpactError(() => withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main')),
      code, { cause: cause === true });
    assert.equal(thrown.code, code);
    assert.equal(fake.calls.length, 1, `${code}: diff must not run for an unresolved base`);
    assert.ok(fake.calls[0].args.includes('rev-parse'));
  }
});

test('untrusted repository and base arguments are refused before any spawn', () => {
  const fake = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('') });
  withSpawn(fake.spawnSync, () => {
    for (const repoRoot of [undefined, null, '', 42, {}, 'repo\u0000root', 'repo\nroot']) {
      expectImpactError(() => readGitChanges(repoRoot, 'main'), 'invalid_repository');
    }
    for (const base of [undefined, null, '', 42, 'main branch', 'HEAD\n', 'HEAD\t',
      '--output=/tmp/x', '-p', '--', 'a'.repeat(1025), 'base\u0000x']) {
      expectImpactError(() => readGitChanges(REPO, base), 'invalid_base');
    }
  });
  assert.equal(fake.calls.length, 0, 'invalid arguments must never reach spawnSync');
});

test('safe revision forms are forwarded verbatim to the rev-parse probe', () => {
  for (const base of ['HEAD~1', 'origin/main', 'v1.2.3', 'refs/heads/x']) {
    const fake = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('') });
    withSpawn(fake.spawnSync, () => readGitChanges(REPO, base));
    assert.equal(fake.calls.length, 2, 'rev-parse probe + diff on a resolved base');
    assertInvocationContract(fake.calls[0]);
    assert.ok(fake.calls[0].args.includes(`${base}^{commit}`), base);
    assert.ok(fake.calls[0].args.includes('--end-of-options'), base);
    assert.equal(fake.calls[1].args.includes('rev-parse'), false, base);
  }
});

test('diff infrastructure failures: spawn error, nonzero status, non-Buffer stdout', () => {
  const errFake = fakeGit({ probe: PROBE_OK,
    diff: { error: new Error('diff spawn failed'), status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } });
  const spawnErr = expectImpactError(() => withSpawn(errFake.spawnSync, () => readGitChanges(REPO, 'main')),
    'git_failed', { cause: true });
  assert.ok(spawnErr.cause instanceof Error);

  for (const status of [1, 128]) {
    const fake = fakeGit({ probe: PROBE_OK, diff: { status, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } });
    const thrown = expectImpactError(() => withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main')),
      'git_failed');
    assert.ok(thrown.message.includes(`status ${status}`), thrown.message);
  }
  const badStdout = fakeGit({ probe: PROBE_OK, diff: { status: 0, stdout: 'M\0x\0', stderr: Buffer.alloc(0) } });
  expectImpactError(() => withSpawn(badStdout.spawnSync, () => readGitChanges(REPO, 'main')),
    'invalid_git_output');
});

test('malformed --name-status -z output is refused as invalid_git_output', () => {
  const malformed = [
    Buffer.from('U\0x\0'),            // unknown status letter
    Buffer.from('R\0old\0new\0'),     // rename without score
    Buffer.from('R101\0old\0new\0'),  // rename score > 100
    Buffer.from('R100\0old\0\0'),     // rename missing/empty destination
    Buffer.from('R100\0same\0same\0'), // rename with identical from/path
    Buffer.from('M100\0x\0'),         // non-rename with unexpected score
    Buffer.from('M\0'),               // non-rename missing path
    Buffer.from('M\0\0'),             // non-rename empty path
    Buffer.from('\0x\0'),             // malformed/empty status token
    Buffer.from('XY\0x\0'),           // multi-letter status token
    Buffer.from([0]),                 // lone NUL byte: no records at all
    Buffer.concat([Buffer.from('M\0'), Buffer.from([0xc3, 0x28]), Buffer.from('\0')]), // invalid UTF-8 token
  ];
  for (const stdout of malformed) {
    const fake = fakeGit({ probe: PROBE_OK, diff: { status: 0, stdout, stderr: Buffer.alloc(0) } });
    expectImpactError(() => withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main')),
      'invalid_git_output');
    assert.equal(fake.calls.length, 2);
  }
});

test('readKnowledgeImpact composes git changes with computeKnowledgeImpact and forwards options', () => {
  const documents = [
    { path: 'notes/a.md', content: doc({ id: ID_A, key: 'note-a', owner: 'backend', sources: ['src/a.js'] }, '# A\n') },
  ];
  const changes = [{ kind: 'modified', path: 'src/a.js', from: null }];
  const fake = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('M\0src/a.js\0') });
  const result = withSpawn(fake.spawnSync, () => readKnowledgeImpact(REPO, 'main', documents));
  assert.equal(fake.calls.length, 2, 'only the two read-only git calls');
  assert.equal(result.ok, true);
  assert.deepEqual(result, computeKnowledgeImpact(documents, changes));
  assert.deepEqual(result.documents.map((record) => record.path), ['notes/a.md']);
  assert.ok(result.findings.some((finding) =>
    finding.code === 'possibly_stale' && finding.path === 'notes/a.md' && finding.owner === 'backend'));

  const restricted = withSpawn(fake.spawnSync,
    () => readKnowledgeImpact(REPO, 'main', documents, { owners: ['other'] }));
  assert.equal(fake.calls.length, 4, 'options forwarding adds no extra git calls');
  assert.equal(restricted.ok, false);
  assert.ok(restricted.findings.some((finding) =>
    finding.code === 'unknown_owner' && finding.severity === 'error'));

  const unknown = fakeGit({ probe: { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
    diff: DIFF_OK('') });
  expectImpactError(() => withSpawn(unknown.spawnSync,
    () => readKnowledgeImpact(REPO, 'no-such-base', documents)), 'unknown_base');
  assert.equal(unknown.calls.length, 1, 'unknown base spends exactly one rev-parse spawn');
  expectImpactError(() => withSpawn(unknown.spawnSync,
    () => readKnowledgeImpact(REPO, 'bad base', documents)), 'invalid_base');
  assert.equal(unknown.calls.length, 1, 'invalid base refused before any spawn');
});

test('child git environment is isolated: hostile GIT_*/XDG vars are dropped, only fixed GIT_* remain', () => {
  const hostile = {
    GIT_DIR: '/evil/objects', GIT_WORK_TREE: '/evil/tree', GIT_INDEX_FILE: '/evil/index',
    GIT_OBJECT_DIRECTORY: '/evil/objects', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/evil/alt',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.someKey', GIT_CONFIG_VALUE_0: 'evil',
    GIT_CONFIG_GLOBAL: '/evil/config', XDG_CONFIG_HOME: '/evil/xdg',
  };
  const saved = {};
  for (const [name, value] of Object.entries(hostile)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  let call;
  try {
    const fake = fakeGit({ probe: PROBE_OK, diff: DIFF_OK('M\0src/a.js\0') });
    withSpawn(fake.spawnSync, () => readGitChanges(REPO, 'main'));
    call = fake.calls[0];
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assertInvocationContract(call);
  const env = call.options.env;
  assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase().startsWith('GIT_')).sort(),
    ['GIT_CONFIG_NOSYSTEM', 'GIT_OPTIONAL_LOCKS', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT']);
  for (const hostileKey of HOSTILE_ENV_KEYS) assert.equal(env[hostileKey], undefined, hostileKey);
  const path = hostEnv('PATH');
  if (path !== undefined) assert.equal(env.PATH, path, 'canonical PATH must be inherited');
});

// --- Real git, temp fixture only (CI-safe; never the working repository) ---

function fixtureEnv(base) {
  const writeEmptyConfig = (name) => {
    writeFileSync(join(base, name), '');
    return join(base, name);
  };
  mkdirSync(join(base, 'xdg'), { recursive: true });
  const env = {
    HOME: base,
    USERPROFILE: base,
    XDG_CONFIG_HOME: join(base, 'xdg'),
    TMPDIR: base, TMP: base, TEMP: base,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: writeEmptyConfig('gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec']) {
    const value = hostEnv(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function fixtureGit(repo, args, env) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env, windowsHide: true });
  assert.equal(result.status, 0,
    `fixture git ${args.join(' ')} failed: status ${result.status} stderr: ${result.stderr}`);
  return result;
}

test('real git end-to-end on a throwaway temp fixture: modified, renamed, oddly named additions', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'knowledge-impact-git-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const env = fixtureEnv(base);
  const dashTarget = join(repo, '-leading-dash.js');

  writeFileSync(join(repo, 'src', 'old.js'), 'export const original = 1;\n');
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  fixtureGit(repo, ['init', '-q'], env);
  fixtureGit(repo, ['add', '-A'], env);
  fixtureGit(repo, ['-c', 'user.name=Impact Test', '-c', 'user.email=impact@example.test',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], env);

  // Mutate the fixture only: modify, rename, and add unusually named files.
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
  renameSync(join(repo, 'src', 'old.js'), join(repo, 'src', 'new name.js'));
  writeFileSync(join(repo, 'src', 'with space.js'), 'spaced content for a file with a space\n');
  writeFileSync(join(repo, 'src', 'Моя заметка.js'), 'кириллическое содержимое заметки\n');
  writeFileSync(dashTarget, 'dash content\n');
  fixtureGit(repo, ['add', '-A'], env);

  const before = readFileSync(dashTarget);
  const changes = withSpawn(REAL_SPAWN, () => readGitChanges(repo, 'HEAD'));
  assert.deepEqual(changes, [
    { kind: 'added', from: null, path: '-leading-dash.js' },
    { kind: 'modified', from: null, path: 'src/a.js' },
    { kind: 'added', from: null, path: 'src/Моя заметка.js' },
    { kind: 'added', from: null, path: 'src/with space.js' },
    { kind: 'renamed', from: 'src/old.js', path: 'src/new name.js' },
  ].sort(byChangeKey));
  assert.deepEqual(readFileSync(dashTarget), before, 'the read must not touch fixture bytes');

  expectImpactError(() => withSpawn(REAL_SPAWN, () => readGitChanges(repo, 'no-such-base')), 'unknown_base');

  const documents = [
    { path: 'notes/a.md', content: doc({ id: ID_A, key: 'note-real', owner: 'backend', sources: ['src/a.js'] }, '# A\n') },
  ];
  const impact = withSpawn(REAL_SPAWN, () => readKnowledgeImpact(repo, 'HEAD', documents));
  assert.equal(impact.ok, true);
  assert.deepEqual(impact.owners, ['backend']);
  assert.ok(impact.findings.some((finding) =>
    finding.code === 'possibly_stale' && finding.path === 'notes/a.md'));
});
