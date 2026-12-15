import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const fixture = fileURLToPath(new URL('../../fixtures/portability-v5/', import.meta.url));
const normalizeNewlines = (text) => text.replace(/\r\n?/g, '\n');
const readText = (path) => normalizeNewlines(readFileSync(path, 'utf8'));

// Allowlist a minimal Git environment from the host: inherited GIT_DIR,
// GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_COUNT/key/value, and other Git
// overrides cannot redirect writes or inject config. HOME/TMPDIR and config
// are isolated inside the test's own base directory.
function testGitEnv(base) {
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  const globalConfig = join(home, 'gitconfig');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(globalConfig, '');
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: '0',
  };
  const inheritedKeys = process.platform === 'win32'
    ? ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec']
    : ['PATH'];
  for (const name of inheritedKeys) {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key) env[key] = process.env[key];
  }
  return env;
}

const run = (cwd, args, env) => spawnSync('git', args, {
  cwd, encoding: 'utf8', windowsHide: true, env,
});
const git = (cwd, args, env) => {
  const result = run(cwd, args, env);
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
  return result.stdout.trim();
};
// user.name/user.email configure both author and committer identities for
// commits and the merge itself; global/system Git configs are disabled.
const identity = (args) => [
  '-c', 'user.name=Portability Test',
  '-c', 'user.email=portability@example.test',
  '-c', 'commit.gpgsign=false',
  ...args,
];

const CLEANUP_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
const cleanupSleep = new Int32Array(new SharedArrayBuffer(4));
// Remove only the test's own mkdtemp root; retry transient Windows handle races
// without widening the delete path or ignoring other errors.
function removeTestTree(dir) {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 49 || !CLEANUP_RETRY_CODES.has(error.code)) throw error;
      Atomics.wait(cleanupSleep, 0, 0, 200);
    }
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-portability-v5-'));
  try {
    const source = join(base, 'source');
    const local = join(base, 'local-clone');
    const nativeHome = join(base, 'backend-home');
    const env = testGitEnv(base);
    mkdirSync(source);
    cpSync(fixture, source, { recursive: true });
    git(source, identity(['-c', 'init.defaultBranch=main', 'init', '-q']), env);
    writeFileSync(join(source, '.gitignore'), '.agents/_meta/\n.codex/\n');
    git(source, identity(['add', '-A']), env);
    git(source, identity(['commit', '-q', '-m', 'fixture baseline']), env);
    git(base, ['clone', '--no-hardlinks', '--quiet', source, local], env);
    return { base, source, local, nativeHome, env };
  } catch (error) {
    try { removeTestTree(base); } catch { /* keep the setup failure */ }
    throw error;
  }
}

test('format 5 cell memory is portable; local service and backend session state are distinct', (t) => {
  const { base, source, local, nativeHome, env } = setup();
  t.after(() => removeTestTree(base));
  assert.equal(existsSync(join(fixture, '.agents', '_meta', 'config.json')), true);
  const sourceConfig = join(source, '.agents', '_meta', 'config.json');
  assert.equal(existsSync(sourceConfig), true);
  assert.equal(JSON.parse(readText(sourceConfig)).format_version, 5);
  assert.equal(git(source, ['check-ignore', '--', '.agents/_meta/config.json'], env), '.agents/_meta/config.json');
  assert.equal(existsSync(join(local, '.agents', '_meta', 'config.json')), false);
  const tracked = git(local, ['ls-files', '.agents'], env).split(/\r?\n/).filter(Boolean).sort();
  assert.ok(tracked.includes('.agents/coordinator/charter.md'));
  assert.ok(tracked.includes('.agents/coordinator/notes/portability.md'));
  assert.ok(tracked.includes('.agents/coordinator/decisions/portable-memory.md'));
  assert.ok(tracked.includes('.agents/coordinator/tasks/2026-12-15-portability-open.md'));
  assert.ok(tracked.includes('.agents/coordinator/tasks/done/2026-12-14-fixture.md'));
  assert.ok(tracked.includes('.agents/coordinator/worker/charter.md'));

  const servicePath = join(local, '.agents', '_meta', 'config.json');
  mkdirSync(dirname(servicePath), { recursive: true });
  writeFileSync(servicePath, '{"format_version":5,"local":"service-state"}\n');
  const ignored = git(local, ['check-ignore', '--', '.agents/_meta/config.json'], env);
  assert.equal(ignored, '.agents/_meta/config.json');
  assert.equal(git(local, ['status', '--porcelain'], env), '');

  const nativeSession = join(nativeHome, 'sessions', 'session.jsonl');
  mkdirSync(dirname(nativeSession), { recursive: true });
  writeFileSync(nativeSession, '{"session":"native-backend-state"}\n');
  assert.equal(relative(local, nativeSession).startsWith('..'), true);
  assert.equal(existsSync(join(local, '.codex', 'sessions')), false);
  assert.match(readFileSync(nativeSession, 'utf8'), /native-backend-state/);

  // A genuine local clone has the tracked cell memory, but not the ignored service record
  // or the backend session stored outside this project repository.
  const second = join(base, 'second-clone');
  git(base, ['clone', '--no-hardlinks', '--quiet', local, second], env);
  const clonedNote = join(second, '.agents', 'coordinator', 'notes', 'portability.md');
  const clonedChildNote = join(second, '.agents', 'coordinator', 'worker', 'notes', 'child.md');
  const clonedDecision = join(second, '.agents', 'coordinator', 'decisions', 'portable-memory.md');
  assert.equal(existsSync(clonedChildNote), true);
  assert.equal(readText(clonedNote),
    readText(join(fixture, '.agents', 'coordinator', 'notes', 'portability.md')));
  assert.equal(readText(clonedChildNote),
    readText(join(fixture, '.agents', 'coordinator', 'worker', 'notes', 'child.md')));
  assert.equal(readText(clonedDecision),
    readText(join(fixture, '.agents', 'coordinator', 'decisions', 'portable-memory.md')));
  assert.match(readText(clonedChildNote), /Child cell knowledge is included in the portable fixture\./);
  assert.match(readText(clonedDecision), /Cell files are project memory/);
  assert.equal(existsSync(join(second, '.agents', '_meta', 'config.json')), false);
  assert.equal(existsSync(join(second, '.codex', 'sessions')), false);
});

test('an unrelated local conflict leaves pre-existing service and native state intact', (t) => {
  const { base, local, nativeHome, env } = setup();
  t.after(() => removeTestTree(base));
  assert.equal(git(local, ['ls-files', 'conflict.txt'], env), 'conflict.txt');
  assert.equal(readText(join(local, 'conflict.txt')), 'base\n');
  const servicePath = join(local, '.agents', '_meta', 'config.json');
  mkdirSync(dirname(servicePath), { recursive: true });
  writeFileSync(servicePath, 'local service bytes\n');
  const nativeSession = join(nativeHome, 'sessions', 'session.jsonl');
  mkdirSync(dirname(nativeSession), { recursive: true });
  writeFileSync(nativeSession, 'native session bytes\n');

  git(local, identity(['checkout', '-q', '-b', 'conflict-side']), env);
  writeFileSync(join(local, 'conflict.txt'), 'side\n');
  git(local, identity(['add', 'conflict.txt']), env);
  git(local, identity(['commit', '-q', '-m', 'side']), env);
  git(local, identity(['checkout', '-q', 'main']), env);
  writeFileSync(join(local, 'conflict.txt'), 'main\n');
  git(local, identity(['add', 'conflict.txt']), env);
  git(local, identity(['commit', '-q', '-m', 'main']), env);

  const merge = run(local, identity(['merge', 'conflict-side']), env);
  assert.notEqual(merge.status, 0, `the tracked conflict must be reported\n${merge.stderr}`);
  assert.match(git(local, ['status', '--porcelain'], env), /UU conflict\.txt/);
  assert.equal(readFileSync(servicePath, 'utf8'), 'local service bytes\n');
  assert.equal(readFileSync(nativeSession, 'utf8'), 'native session bytes\n');
  assert.equal(readText(join(local, '.agents', 'coordinator', 'notes', 'portability.md')),
    readText(join(fixture, '.agents', 'coordinator', 'notes', 'portability.md')));
  git(local, ['merge', '--abort'], env);
  assert.equal(readFileSync(servicePath, 'utf8'), 'local service bytes\n');
  assert.equal(readFileSync(nativeSession, 'utf8'), 'native session bytes\n');
});
