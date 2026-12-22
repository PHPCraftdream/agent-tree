import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Refusal, blockingLocks, defaultDeps, engineFormatAt, main, parseArgs, parseWorktrees, runCommand, stableTagName, treeFormat,
} from '../../../scripts/promote.js';
import { ENGINE_FORMAT_VERSION } from '../../../../skills/agent-new/assets/lib/coordination/format.js';
import { TREE_KTAV_FORMAT } from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const ROOT = '/repo';
// The stable engine these fixtures pretend to be. A "newer" tree is MOCK_ENGINE_FORMAT + 1.
const MOCK_ENGINE_FORMAT = 1;
const STABLE = '/repo/worktrees/engine-stable';
const CONFIG = join(ROOT, '.agents', '_meta', 'config.json');
const MAIN_SHA = 'a'.repeat(40);
const STABLE_SHA = 'b'.repeat(40);
const TARGET_SHA = 'c'.repeat(40);
const OLD_SHA = 'd'.repeat(40);
const TAG = 'stable/2026-12-09-13-14-05';
const OLD_TAG = 'stable/2026-12-08-10-00-00';
const NOW = new Date(2026, 11, 9, 13, 14, 5);
const WORKTREES = [
  `worktree ${ROOT}`, `HEAD ${MAIN_SHA}`, 'branch refs/heads/main', '',
  `worktree ${STABLE}`, `HEAD ${STABLE_SHA}`, 'branch refs/heads/dev/engine-stable', '',
].join('\n');

// Answers match by substring of "[<cwd basename>] <command> <args>"; the first match wins.
function fakeRunner(answers) {
  const calls = [];
  const run = (command, args, cwd) => {
    const line = `[${basename(cwd)}] ${command === process.execPath ? 'node' : command} ${args.join(' ')}`;
    calls.push(line);
    const hit = answers.find(([pattern]) => line.includes(pattern));
    if (!hit) throw new Error(`unexpected call: ${line}`);
    const result = typeof hit[1] === 'function' ? hit[1](line) : hit[1];
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  return { calls, run };
}

const DEFAULTS = [
  ['[repo] git worktree list', { stdout: WORKTREES }],
  ['[engine-stable] git status --porcelain', {}],
  ['[engine-stable] git rev-parse HEAD', { stdout: `${STABLE_SHA}\n` }],
  ['[repo] git status --porcelain --untracked-files=no', {}],
  ['[repo] git rev-parse HEAD', { stdout: `${TARGET_SHA}\n` }],
  ['[repo] git rev-parse --verify --quiet main^{commit}', { stdout: `${TARGET_SHA}\n` }],
  ['artifacts.js', {}],
  ['[repo] git merge-base --is-ancestor', {}],
  [`refs/tags/${TAG}`, { status: 1 }],
  ['locks list --json', { stdout: '[]' }],
  ['[repo] git cat-file -e', {}],
  ['[repo] git show', { stdout: `export const ENGINE_FORMAT_VERSION = ${MOCK_ENGINE_FORMAT};\n` }],
  ['[engine-stable] git merge --ff-only', {}],
  ['[engine-stable] git reset --keep', {}],
  ['migrate --check', { stdout: 'up to date: no migration needed\n' }],
  [`git tag ${TAG} ${TARGET_SHA}`, {}],
];

// Overrides go first: they win because the first matching answer is used.
const happy = (overrides = []) => [...overrides, ...DEFAULTS];

function run(argv, answers = happy(), extra = {}) {
  const fake = fakeRunner(answers);
  const logs = [];
  const errors = [];
  const deps = {
    root: ROOT,
    here: ROOT,
    run: fake.run,
    exists: () => true,
    readFile: (path) => (path === CONFIG ? `{"format_version":${MOCK_ENGINE_FORMAT}}` : null),
    now: () => NOW,
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    ...extra,
  };
  const code = main(argv, deps);
  return { code, logs, errors, calls: fake.calls };
}

const called = (calls, text) => calls.some((call) => call.includes(text));

test('parseArgs accepts the documented flags and refuses the rest', () => {
  assert.deepEqual(parseArgs([]), { apply: false, rollback: false, migrate: false, to: null });
  assert.deepEqual(parseArgs(['--apply', '--migrate', '--to', 'v2']), { apply: true, rollback: false, migrate: true, to: 'v2' });
  assert.deepEqual(parseArgs(['--rollback', '--apply']), { apply: true, rollback: true, migrate: false, to: null });
  assert.throws(() => parseArgs(['--force']), /Unknown option: --force/);
  assert.throws(() => parseArgs(['--to']), Refusal);
  assert.throws(() => parseArgs(['--to', '--apply']), Refusal);
  assert.throws(() => parseArgs(['--rollback', '--migrate']), /takes no --to and no --migrate/);
  assert.throws(() => parseArgs(['--rollback', '--to', 'main']), /takes no --to/);
});

test('parseWorktrees reads branches and detached entries', () => {
  assert.deepEqual(parseWorktrees(`worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\n`), [
    { path: '/a', branch: 'main' }, { path: '/b', branch: null },
  ]);
});

test('stable tag name is local time with every separator a dash', () => {
  assert.equal(stableTagName(new Date(2026, 11, 9, 3, 4, 5)), 'stable/2026-12-09-03-04-05');
});

test('only reclaimable and stranded-guard locks do not block', () => {
  const rows = [{ status: 'reclaimable' }, { status: 'reclaim-guard-stranded' }, { status: 'mutex-reclaim-guard-stranded' }, { status: 'live' }];
  assert.deepEqual(blockingLocks(rows), [{ status: 'live' }]);
  assert.deepEqual(blockingLocks([{ status: 'future-status' }]), [{ status: 'future-status' }]);
});

test('tree format: missing config or field is 0; malformed values are refused', () => {
  const deps = (text) => ({ root: ROOT, readFile: () => text });
  assert.equal(treeFormat(deps(null)), 0);
  assert.equal(treeFormat(deps('{}')), 0);
  assert.equal(treeFormat(deps('{"format_version":1}')), 1);
  assert.throws(() => treeFormat(deps('{bad')), /not valid JSON/);
  assert.throws(() => treeFormat(deps('[]')), /not a JSON object/);
  assert.throws(() => treeFormat(deps('{"format_version":-1}')), /non-negative integer/);
  assert.throws(() => treeFormat(deps('{"format_version":1.5}')), /non-negative integer/);
});

test('engine format: commit without the format module is 0; missing constant is refused', () => {
  const at = (stdout, status = 0) => ({ root: ROOT, run: () => (stdout === undefined ? { status: 1, stdout: '', stderr: '' } : { status, stdout, stderr: '' }) });
  assert.equal(engineFormatAt(at(undefined), TARGET_SHA), 0);
  assert.equal(engineFormatAt(at('export const ENGINE_FORMAT_VERSION = 3;\n'), TARGET_SHA), 3);
  assert.throws(() => engineFormatAt(at('export const OTHER = 1;\n'), TARGET_SHA), /ENGINE_FORMAT_VERSION not found/);
});

test('engine format: the constant is readable from the real module source', () => {
  const source = readFileSync(new URL('../../../../skills/agent-new/assets/lib/coordination/format.js', import.meta.url), 'utf8');
  const deps = { root: ROOT, run: () => ({ status: 0, stdout: source, stderr: '' }) };
  assert.equal(engineFormatAt(deps, TARGET_SHA), ENGINE_FORMAT_VERSION);
  assert.equal(ENGINE_FORMAT_VERSION, TREE_KTAV_FORMAT);
});

test('main takes the project root from the first worktree when none is given', () => {
  const r = run(['--apply'], happy(), { root: undefined });
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.equal(r.calls[0], '[repo] git worktree list --porcelain');
});

test('dry run prints the plan, changes nothing and prints no absolute path', () => {
  const r = run([]);
  assert.equal(r.code, 0, r.errors.join('\n'));
  for (const mutating of ['merge --ff-only', 'git tag ', 'reset --keep', 'migrate', ' migrate --check']) {
    assert.ok(!called(r.calls, mutating), `dry run called ${mutating}`);
  }
  assert.ok(r.logs.some((line) => line.includes('dry run: nothing changed')));
  assert.ok(!r.logs.join('\n').includes(ROOT));
});

test('--to selects the target commit', () => {
  const answers = happy([
    ['[repo] git rev-parse --verify --quiet v2^{commit}', { stdout: `${TARGET_SHA}\n` }],
  ]);
  const r = run(['--to', 'v2'], answers);
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(called(r.calls, 'v2^{commit}'));
});

test('apply fast-forwards, verifies with the new engine, then tags', () => {
  const r = run(['--apply']);
  assert.equal(r.code, 0, r.errors.join('\n'));
  const at = (text) => r.calls.findIndex((call) => call.includes(text));
  const ff = at('merge --ff-only');
  const check = at('migrate --check');
  const tag = at(`git tag ${TAG} ${TARGET_SHA}`);
  assert.ok(ff > 0 && ff < check && check < tag, r.calls.join('\n'));
  assert.ok(!called(r.calls, 'migrate --cwd'));
});

test('--migrate runs migrate when the new engine reports migration needed', () => {
  let checks = 0;
  const answers = happy([
    ['migrate --check', () => (checks++ === 0
      ? { status: 1, stderr: 'migration needed: run "migrate" (remove legacy cell lock.json files)' }
      : { stdout: 'up to date: no migration needed\n' })],
    ['migrate --cwd', { stdout: `migrated tree format 0 -> ${MOCK_ENGINE_FORMAT}: remove legacy cell lock.json files` }],
  ]);
  const r = run(['--apply', '--migrate'], answers, { readFile: () => null });
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.equal(checks, 2);
  assert.ok(called(r.calls, 'migrate --cwd'));
  assert.ok(called(r.calls, `git tag ${TAG} ${TARGET_SHA}`));
});

test('a migration is planned in the dry run when --migrate is given', () => {
  const r = run(['--migrate'], happy(), { readFile: () => null });
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(r.logs.some((line) => line.includes('migration will run')));
  assert.ok(r.logs.some((line) => line.includes('then migrate')));
});

// The artifact check's own output: one line per finding on stderr, then the count (exit 1).
const artifactsFail = (count) => ['artifacts.js', {
  status: 1,
  stderr: [...Array.from({ length: count }, (_, i) => `dev/x${i}.md:${i + 1}: finding ${i + 1}`), `${count} artifact finding(s)`].join('\n') + '\n',
}];

const REFUSALS = [
  ['artifact findings refuse (apply)', ['--apply'], happy([artifactsFail(2)]), {}, /artifact check fails on main \(c{7}\): 2 finding\(s\):\ndev\/x0\.md:1: finding 1\ndev\/x1\.md:2: finding 2\n/],
  ['artifact findings refuse (dry run)', [], happy([artifactsFail(1)]), {}, /artifact check fails on main \(c{7}\): 1 finding\(s\)/],
  ['artifact check cannot run', ['--apply'], happy([['artifacts.js', { status: 2, stderr: 'boom' }]]), {}, /artifact check could not run \(exit 2\): boom/],
  ['--to a commit other than the main checkout HEAD', ['--to', 'v2'], happy([
    ['[repo] git rev-parse --verify --quiet v2^{commit}', { stdout: `${'e'.repeat(40)}\n` }],
  ]), {}, /v2 is eeeeeee but the main checkout is at ccccccc: the artifact check runs on the main checkout/],
  ['main checkout on another branch than the target', ['--apply'], happy([
    ['[repo] git rev-parse HEAD', { stdout: `${'f'.repeat(40)}\n` }],
  ]), {}, /main is ccccccc but the main checkout is at fffffff/],
  ['no worktree on the stable branch', ['--apply'], happy([
    ['[repo] git worktree list', { stdout: `worktree ${ROOT}\nHEAD ${MAIN_SHA}\nbranch refs/heads/main\n` }],
  ]), {}, /no worktree on dev\/engine-stable/],
  ['stable worktree not clean', ['--apply'], happy([
    ['[engine-stable] git status --porcelain', { stdout: ' M lib/x.js' }],
  ]), {}, /is not clean/],
  ['stable worktree without the engine file', ['--apply'], happy(), { exists: (path) => !path.endsWith('agent-tree.js') }, /no engine at/],
  ['main checkout with tracked changes', ['--apply'], happy([
    ['[repo] git status --porcelain --untracked-files=no', { stdout: ' M dev/x.js' }],
  ]), {}, /uncommitted tracked changes/],
  ['target is not a commit', ['--apply'], happy([
    ['[repo] git rev-parse --verify --quiet main^{commit}', { status: 1 }],
  ]), {}, /"main" is not a commit/],
  ['target already at the stable head', ['--apply'], happy([
    ['[repo] git rev-parse --verify --quiet main^{commit}', { stdout: `${STABLE_SHA}\n` }],
  ]), {}, /nothing to promote/],
  ['target not a descendant (no fast-forward)', ['--apply'], happy([
    ['[repo] git merge-base --is-ancestor', { status: 1 }],
  ]), {}, /only fast-forward promotions are allowed/],
  ['tag with the same name already exists', ['--apply'], happy([
    [`refs/tags/${TAG}`, { status: 0 }],
  ]), {}, /already exists/],
  ['locks list fails on the stable engine', ['--apply'], happy([
    ['locks list --json', { status: 1, stderr: 'boom' }],
  ]), {}, /locks list failed/],
  ['locks list prints no JSON', ['--apply'], happy([
    ['locks list --json', { stdout: 'nope' }],
  ]), {}, /printed no JSON/],
  ['locks list prints a non-array', ['--apply'], happy([
    ['locks list --json', { stdout: '{}' }],
  ]), {}, /did not print a lock list/],
  ['tree newer than the target engine', ['--apply'], happy(), { readFile: () => `{"format_version":${MOCK_ENGINE_FORMAT + 1}}` }, /is newer than format 1/],
  ['migration needed without --migrate', ['--apply'], happy(), { readFile: () => null }, /migration needed: tree format 0/],
  ['corrupt config', ['--apply'], happy(), { readFile: () => '{bad' }, /not valid JSON/],
  ['target engine without the format constant', ['--apply'], happy([
    ['[repo] git show', { stdout: 'export const OTHER = 1;\n' }],
  ]), {}, /ENGINE_FORMAT_VERSION not found/],
  ['unknown option', ['--force'], happy(), {}, /Unknown option: --force/],
];

for (const [name, argv, answers, extra, pattern] of REFUSALS) {
  test(`refuses and moves nothing: ${name}`, () => {
    const r = run(argv, answers, extra);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), pattern);
    assert.ok(!called(r.calls, 'merge --ff-only') && !called(r.calls, 'git tag '), 'nothing was moved');
  });
}

for (const status of ['live', 'suspected-orphan', 'unknown', 'git-suspected-orphan']) {
  test(`a "${status}" lock blocks the promotion`, () => {
    const rows = [{ agent: 'worker', session: 'main', call: 'send', ageMin: 1, pid: 1, status }];
    const r = run(['--apply'], happy([['locks list --json', { stdout: JSON.stringify(rows) }]]));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), new RegExp(`live locks block promotion: worker main \\(${status}\\)`));
    assert.ok(!called(r.calls, 'merge --ff-only'));
  });
}

test('a schema-1 locks document is read like the bare array of an older engine', () => {
  const doc = { schema: 1, scope: null, locks: [{ agent: 'worker', session: 'main', call: 'send', age_min: 1, pid: 1, status: 'live' }] };
  const r = run(['--apply'], happy([['locks list --json', { stdout: JSON.stringify(doc) }]]));
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /live locks block promotion: worker main \(live\)/);
  const none = run(['--apply'], happy([['locks list --json', { stdout: JSON.stringify({ schema: 1, scope: null, locks: [] }) }]]));
  assert.equal(none.code, 0, none.errors.join('\n'));
});

test('a reclaimable lock does not block the promotion', () => {
  const rows = [{ agent: 'worker', session: 'main', call: 'send', ageMin: 99, pid: 1, status: 'reclaimable' }];
  const r = run(['--apply'], happy([['locks list --json', { stdout: JSON.stringify(rows) }]]));
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(r.logs.some((line) => line.includes('1 listed, none blocking')));
});

test('a newer-engine verdict after the fast-forward refuses and makes no tag', () => {
  const answers = happy([
    ['migrate --check', { status: 1, stderr: `Refused: the agent tree is format ${MOCK_ENGINE_FORMAT + 1}, newer than this engine (format ${MOCK_ENGINE_FORMAT}).` }],
  ]);
  const r = run(['--apply'], answers);
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /migrate --check failed/);
  assert.ok(called(r.calls, 'merge --ff-only'));
  assert.ok(!called(r.calls, 'git tag '));
});

test('a failing migrate refuses and makes no tag', () => {
  const answers = happy([
    ['migrate --check', { status: 1, stderr: 'migration needed: run "migrate"' }],
    ['migrate --cwd', { status: 7, stderr: 'Refused: node lock(s) are live' }],
  ]);
  const r = run(['--apply', '--migrate'], answers, { readFile: () => null });
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /migrate failed \(exit 7\)/);
  assert.ok(!called(r.calls, 'git tag '));
});

const ROLLBACK_TAGS = [
  ['[repo] git tag --list stable/*', { stdout: `${OLD_TAG}\n${TAG}\n` }],
  [`--quiet ${TAG}^{commit}`, { stdout: `${STABLE_SHA}\n` }],
  [`--quiet ${OLD_TAG}^{commit}`, { stdout: `${OLD_SHA}\n` }],
];

test('rollback moves the stable branch to the newest stable tag behind it', () => {
  const r = run(['--rollback', '--apply'], happy(ROLLBACK_TAGS));
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(called(r.calls, `[engine-stable] git reset --keep ${OLD_SHA}`));
});

test('rollback refuses while a lock is live, before any tag or format work', () => {
  const rows = [{ agent: 'worker', session: 'main', call: 'send', ageMin: 1, pid: 1, status: 'live' }];
  const answers = happy([['locks list --json', { stdout: JSON.stringify(rows) }], ...ROLLBACK_TAGS]);
  for (const argv of [['--rollback', '--apply'], ['--rollback']]) {
    const r = run(argv, answers);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /live locks block rollback: worker main \(live\)/);
    assert.ok(!called(r.calls, 'reset --keep'), 'nothing was moved');
    assert.ok(!called(r.calls, 'tag --list'), 'refused before the tag lookup');
  }
});

test('rollback lists locks from the current stable engine first', () => {
  const r = run(['--rollback', '--apply'], happy(ROLLBACK_TAGS));
  assert.equal(r.code, 0, r.errors.join('\n'));
  const at = (text) => r.calls.findIndex((call) => call.includes(text));
  assert.ok(at('locks list --json') >= 0, r.calls.join('\n'));
  assert.ok(at('locks list --json') < at('tag --list'), r.calls.join('\n'));
  assert.ok(called(r.calls, 'reset --keep'));
});

test('rollback dry run moves nothing', () => {
  const r = run(['--rollback'], happy(ROLLBACK_TAGS));
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(!called(r.calls, 'reset --keep'));
  assert.ok(r.logs.some((line) => line.includes(`would move dev/engine-stable to ${OLD_SHA.slice(0, 7)}`)));
});

test('rollback refuses when no stable tag lies behind the head', () => {
  const answers = happy([
    ['[repo] git tag --list stable/*', { stdout: `${TAG}\n` }],
    [`--quiet ${TAG}^{commit}`, { stdout: `${STABLE_SHA}\n` }],
  ]);
  const r = run(['--rollback', '--apply'], answers);
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /no stable\/\* tag behind/);
  assert.ok(!called(r.calls, 'reset --keep'));
});

test('rollback refuses a tree newer than the rollback target engine', () => {
  const r = run(['--rollback', '--apply'], happy(ROLLBACK_TAGS), { readFile: () => `{"format_version":${MOCK_ENGINE_FORMAT + 1}}` });
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /is newer than format 1 of stable\/2026-12-08/);
  assert.ok(!called(r.calls, 'reset --keep'));
});

test('rollback to a commit before the format module refuses a format 1 tree', () => {
  const answers = happy([
    ...ROLLBACK_TAGS,
    [`${OLD_SHA}:skills/agent-new/assets/lib/coordination/format.js`, { status: 1 }],
  ]);
  const r = run(['--rollback', '--apply'], answers);
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /is newer than format 0 of stable\/2026-12-08/);
  assert.ok(!called(r.calls, 'reset --keep'));
});

test('a clean artifact check runs before the fast-forward and the tag, in dry runs too', () => {
  const dry = run([]);
  assert.equal(dry.code, 0, dry.errors.join('\n'));
  assert.ok(called(dry.calls, '[repo] node '), dry.calls.join('\n'));
  assert.ok(dry.logs.some((line) => line.includes('5. artifact check: main = ccccccc passes')));
  const applied = run(['--apply']);
  const at = (text) => applied.calls.findIndex((call) => call.includes(text));
  assert.ok(at('artifacts.js') >= 0 && at('artifacts.js') < at('merge --ff-only') && at('merge --ff-only') < at(`git tag ${TAG}`), applied.calls.join('\n'));
});

test('artifact findings print at most ten lines and the total count, and move nothing', () => {
  const r = run(['--apply'], happy([artifactsFail(12)]));
  assert.equal(r.code, 1);
  const text = r.errors.join('\n');
  assert.match(text, /artifact check fails on main \(c{7}\): 12 finding\(s\) \(2 more not shown\):/);
  assert.ok(text.includes('dev/x9.md:10: finding 10'));
  assert.ok(!text.includes('finding 11'), text);
  assert.ok(!called(r.calls, 'merge --ff-only') && !called(r.calls, 'git tag '));
});

test('--to a commit equal to the main checkout HEAD passes the rule', () => {
  const r = run(['--to', 'v2'], happy([
    ['[repo] git rev-parse --verify --quiet v2^{commit}', { stdout: `${TARGET_SHA}\n` }],
  ]));
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(called(r.calls, 'artifacts.js'));
});

test('rollback does not run the artifact check, so it stays possible while the tree is red', () => {
  const r = run(['--rollback', '--apply'], happy([...ROLLBACK_TAGS, artifactsFail(3)]));
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.ok(!called(r.calls, 'artifacts.js'), r.calls.join('\n'));
  assert.ok(called(r.calls, 'reset --keep'));
});

test('a git merge-base failure other than exit 0 or 1 refuses with the git error, and moves nothing', () => {
  const answers = happy([['[repo] git merge-base --is-ancestor', { status: 128, stderr: 'fatal: bad object\n' }]]);
  const r = run(['--apply'], answers);
  assert.equal(r.code, 1);
  assert.match(r.errors.join('\n'), /git merge-base failed: fatal: bad object/);
  assert.ok(!called(r.calls, 'merge --ff-only') && !called(r.calls, 'git tag '));
});

test('runCommand returns the child status and output, and a missing program is status 1 with its error', () => {
  const script = 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3';
  assert.deepEqual(runCommand(process.execPath, ['-e', script], process.cwd()), { status: 3, stdout: 'out', stderr: 'err' });
  const missing = runCommand('agent-tree-no-such-program', [], process.cwd());
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /ENOENT/);
});

test('defaultDeps points at this checkout, the real runners, and the console and filesystem', (t) => {
  const checkout = fileURLToPath(new URL('../../../..', import.meta.url));
  const deps = defaultDeps();
  assert.equal(deps.here, checkout);
  assert.equal(deps.run, runCommand);
  assert.equal(deps.exists, existsSync);
  assert.ok(deps.now() instanceof Date);
  const dir = mkdtempSync(join(tmpdir(), 'promote-deps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'config.json'), '{"format_version":1}');
  assert.equal(deps.readFile(join(dir, 'config.json')), '{"format_version":1}');
  assert.equal(deps.readFile(join(dir, 'missing.json')), null);
  const logs = [];
  const errors = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  t.mock.method(console, 'error', (line) => errors.push(line));
  deps.log('a line');
  deps.error('an error');
  assert.deepEqual(logs, ['a line']);
  assert.deepEqual(errors, ['an error']);
});
