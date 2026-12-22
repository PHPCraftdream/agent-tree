// Real-process e2e regression for the owner-only `knowledge impact --base`
// CLI (§10 #89), following integrity-cli.test.js's isolated setup but with a
// REAL git repository and the real PATH (the impact path must run git): the
// engine is copied from the skill assets into a temporary tree and every run
// is a fresh child process with an isolated HOME/XDG/TMP and no readable git
// config. Clean-clone privacy (no `_meta`, no passports), exact text/json-v2
// output, refusals, owner rights, structural failures and the dev/checks CI
// wrapper are covered; nothing is written to the tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doc, ID_A } from '../../unit/core/coordination/ktav/snapshot-store/fixtures.js';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const ciScript = fileURLToPath(new URL('../../../../dev/checks/portable-memory.js', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));
const TASK_COMMIT = 'skills/agent-new/assets/lib/foundation/git/task-commit.js';

function hostEnv(name) {
  const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : process.env[key];
}

// Isolated environment for git AND the engine: isolated HOME/XDG/TMP and an
// empty explicit git config, but the REAL PATH so `git` is found (the impact
// path shells out to git with an allowlisted child env of its own).
function gitEnv(base) {
  mkdirSync(join(base, 'home'), { recursive: true });
  mkdirSync(join(base, 'xdg'), { recursive: true });
  mkdirSync(join(base, 'tmp'), { recursive: true });
  writeFileSync(join(base, 'gitconfig'), '');
  const env = {
    HOME: join(base, 'home'), USERPROFILE: join(base, 'home'),
    XDG_CONFIG_HOME: join(base, 'xdg'),
    TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'HOMEDRIVE', 'HOMEPATH']) {
    const value = hostEnv(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function fixtureGit(repo, args, env) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env, windowsHide: true });
  assert.equal(result.status, 0, `fixture git ${args.join(' ')} failed: ${result.stderr}`);
}

function writeFileAt(root, rel, content) {
  const file = join(root, ...rel.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-impact-'));
  const project = join(base, 'project'), agents = join(project, '.agents'), engine = join(base, 'engine');
  mkdirSync(project, { recursive: true });
  mkdirSync(agents, { recursive: true });
  cpSync(assets, engine, { recursive: true });
  const env = gitEnv(base);
  const run = (args, extraEnv = {}) => {
    const out = spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
      { cwd: project, env: { ...env, ...extraEnv }, encoding: 'utf8', windowsHide: true });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  const runCi = (args, extraEnv = {}) => {
    const out = spawnSync(process.execPath, [ciScript, ...args],
      { cwd: project, env: { ...env, ...extraEnv }, encoding: 'utf8', windowsHide: true });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  return { base, env, project, agents, engine, run, runCi };
}

function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

// Hand-written clean clone: two areas (backend owned, backend/helper
// ownerless), one metadata note citing task-commit.js, no `_meta`.
function buildFixture(project, agents, env, { broken = false } = {}) {
  writeFileAt(project, '.gitignore', '.agents/_meta/\n');
  writeFileAt(project, TASK_COMMIT, 'export const commit = 1;\n');
  writeFileAt(project, 'skills/agent-new/assets/lib/foundation/git/old-name.js', 'export const old = 1;\n');
  writeFileAt(agents, 'backend/charter.md', '# Backend\nBODY-SECRET-CHARTER\n');
  writeFileAt(agents, 'backend/notes/task-commit.md', doc({
    id: ID_A, key: 'task-commit-notes', owner: 'backend', kind: 'note',
    sources: [TASK_COMMIT],
    verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'backend' },
  }, '# Task commit\nBODY-SECRET-NOTE\n'));
  writeFileAt(agents, 'backend/notes/legacy.md', '# Legacy\nBODY-SECRET-LEGACY\n');
  writeFileAt(agents, 'backend/helper/charter.md', '# Helper\nBODY-SECRET-HELPER\n');
  writeFileAt(agents, 'backend/prompts/p.md', 'PROMPT-SECRET\n');
  writeFileAt(agents, 'backend/node.json', '{"secret":"PROFILE-SECRET"}\n');
  if (broken) {
    writeFileAt(agents, 'backend/notes/broken.md',
      '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\nBODY-SECRET-BROKEN\n');
  }
  fixtureGit(project, ['init', '-q'], env);
  fixtureGit(project, ['add', '-A'], env);
  fixtureGit(project, ['-c', 'user.name=Impact Test', '-c', 'user.email=impact@example.test',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], env);
  if (!broken) {
    writeFileAt(project, TASK_COMMIT, 'export const commit = 2;\n');
    renameSync(join(project, 'skills/agent-new/assets/lib/foundation/git/old-name.js'),
      join(project, 'skills/agent-new/assets/lib/foundation/git/new-name.js'));
    writeFileAt(project, 'skills/agent-new/assets/lib/foundation/git/other-helper.js', 'export const other = 1;\n');
    fixtureGit(project, ['add', '-A'], env);
  }
}

function assertCleanOutput(out, project, agents, label) {
  const text = `${out.stdout}\n${out.stderr}`;
  for (const secret of ['BODY-SECRET', 'PROMPT-SECRET', 'PROFILE-SECRET']) {
    assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
  }
  assert.ok(!text.includes(project), `${label} leaked the absolute project path`);
  assert.ok(!text.includes(agents), `${label} leaked the absolute agents-root path`);
}

const expectedTextLines = () => [
  'Knowledge impact: ok (2 area(s), 3 change(s), 1 affected document(s), 0 error(s), 1 warning(s))',
  '  ownerless areas: backend/helper',
  '  unlinked paths: skills/agent-new/assets/lib/foundation/git/new-name.js,'
    + ' skills/agent-new/assets/lib/foundation/git/old-name.js,'
    + ' skills/agent-new/assets/lib/foundation/git/other-helper.js',
  '  renamed skills/agent-new/assets/lib/foundation/git/old-name.js'
    + ' -> skills/agent-new/assets/lib/foundation/git/new-name.js: documents=none owners=none',
  '  added skills/agent-new/assets/lib/foundation/git/other-helper.js: documents=none owners=none',
  '  modified skills/agent-new/assets/lib/foundation/git/task-commit.js:'
    + ' documents=.agents/backend/notes/task-commit.md owners=backend',
  '  possibly_stale (warn): path=.agents/backend/notes/task-commit.md owner=backend',
];

const expectedJsonResult = () => ({
  ok: true,
  findings: [{ code: 'possibly_stale', severity: 'warn', path: '.agents/backend/notes/task-commit.md', owner: 'backend' }],
  documents: [{
    path: '.agents/backend/notes/task-commit.md', id: ID_A, owner: 'backend', kind: 'note',
    ambiguous: false, verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'backend' },
    matchedSources: [TASK_COMMIT],
  }],
  owners: ['backend'],
  changes: [
    { kind: 'renamed', path: 'skills/agent-new/assets/lib/foundation/git/new-name.js',
      from: 'skills/agent-new/assets/lib/foundation/git/old-name.js', documents: [], owners: [] },
    { kind: 'added', path: 'skills/agent-new/assets/lib/foundation/git/other-helper.js',
      from: null, documents: [], owners: [] },
    { kind: 'modified', path: TASK_COMMIT, from: null,
      documents: ['.agents/backend/notes/task-commit.md'], owners: ['backend'] },
  ],
  unlinkedPaths: [
    'skills/agent-new/assets/lib/foundation/git/new-name.js',
    'skills/agent-new/assets/lib/foundation/git/old-name.js',
    'skills/agent-new/assets/lib/foundation/git/other-helper.js',
  ],
  areas: ['backend', 'backend/helper'],
  ownerlessAreas: ['backend/helper'],
});

function assertNoWrites(agents, docFile, beforeBytes) {
  assert.equal(existsSync(join(agents, '_meta')), false, '_meta must never be created');
  assert.deepEqual(readFileSync(docFile), beforeBytes, 'document bytes changed');
}

test('clean clone: exact text and json-v2 output, privacy, no writes, CI wrapper passes', (t) => {
  const { base, project, agents, run, runCi } = setup();
  t.after(() => clean(base));
  buildFixture(project, agents, gitEnv(base));
  const docFile = join(agents, 'backend', 'notes', 'task-commit.md');
  const before = readFileSync(docFile);

  const text = run(['knowledge', 'impact', '--base', 'HEAD']);
  assert.equal(text.status, 0, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stderr, '');
  assert.deepEqual(text.stdout.split('\n'), [...expectedTextLines(), '']);
  assertCleanOutput(text, project, agents, 'text run');
  assertNoWrites(agents, docFile, before);

  const json = run(['knowledge', 'impact', '--base', 'HEAD', '--output-format', 'json-v2']);
  assert.equal(json.status, 0, `${json.stdout}\n${json.stderr}`);
  assert.equal(json.stderr, '');
  const doc1 = JSON.parse(json.stdout.trim());
  assert.equal(doc1.schema, 2);
  assert.equal(doc1.command, 'knowledge impact');
  assert.equal(doc1.outcome, 'success');
  assert.equal(doc1.exit_code, 0);
  assert.equal(doc1.work_started, false);
  assert.equal(doc1.partial, false);
  assert.equal(doc1.paid_stage, 'not_started');
  assert.equal(doc1.reason_code, 'knowledge_impact_ok');
  assert.deepEqual(doc1.ids, {});
  assert.equal(doc1.safe_next_action, 'none');
  assert.deepEqual(doc1.result, expectedJsonResult());
  assert.ok(!('integrity' in doc1.result), 'the internal integrity object must not be projected');
  assertCleanOutput(json, project, agents, 'json run');
  assertNoWrites(agents, docFile, before);

  const ciEnv = runCi([], { KNOWLEDGE_IMPACT_BASE: 'HEAD' });
  assert.equal(ciEnv.status, 0, `${ciEnv.stdout}\n${ciEnv.stderr}`);
  assert.equal(ciEnv.stderr, '');
  assert.ok(ciEnv.stdout.includes('Knowledge impact: ok'), ciEnv.stdout);
  assert.ok(ciEnv.stdout.includes('possibly_stale (warn)'), ciEnv.stdout);
  assertCleanOutput(ciEnv, project, agents, 'ci run');
  const ciArgs = runCi(['--base', 'HEAD']);
  assert.equal(ciArgs.status, 0, ciArgs.stderr);
  assert.ok(ciArgs.stdout.startsWith('Knowledge impact: ok'), ciArgs.stdout);
  assertNoWrites(agents, docFile, before);
});

test('usage refusals, unknown base, invalid base and owner-only rights fail closed without writes', (t) => {
  const { base, project, agents, run } = setup();
  t.after(() => clean(base));
  buildFixture(project, agents, gitEnv(base));
  const docFile = join(agents, 'backend', 'notes', 'task-commit.md');
  const before = readFileSync(docFile);

  const refusals = [
    [['knowledge'], /Unknown subcommand "\(missing\)"/, /knowledge impact/],
    [['knowledge', 'bogus'], /Unknown subcommand "bogus"/, null],
    [['knowledge', 'impact', '--base', 'HEAD', 'extra'], /Usage: knowledge impact --base <ref>/, null],
    [['knowledge', 'impact'], /Usage: knowledge impact --base <ref>/, null],
    [['knowledge', 'impact', '--base', 'HEAD', '--json'], /Unknown flag --json/, /for "knowledge impact"/],
    [['knowledge', 'impact', '--base', 'no-such-base'], /Knowledge impact refused \(unknown_base\)/, null],
    [['knowledge', 'impact', '--base', 'bad base'], /Knowledge impact refused \(invalid_base\)/, null],
  ];
  for (const [args, pattern, extra] of refusals) {
    const out = run(args);
    assert.equal(out.status, 1, `${args.join(' ')}: ${out.stdout}`);
    assert.equal(out.stdout, '', `${args.join(' ')} wrote to stdout`);
    assert.match(out.stderr, pattern);
    if (extra) assert.match(out.stderr, extra);
    assertCleanOutput(out, project, agents, `refusal ${args.join(' ')}`);
    assertNoWrites(agents, docFile, before);
  }

  const jsonRefusal = run(['knowledge', 'impact', '--base', 'no-such-base', '--output-format', 'json-v2']);
  assert.equal(jsonRefusal.status, 1, jsonRefusal.stderr);
  assert.equal(jsonRefusal.stderr, '');
  const doc1 = JSON.parse(jsonRefusal.stdout.trim());
  assert.equal(doc1.schema, 2);
  assert.equal(doc1.command, 'knowledge impact');
  assert.equal(doc1.outcome, 'pre_call_refusal');
  assert.equal(doc1.reason_code, 'knowledge_unknown_base');
  assert.equal(doc1.exit_code, 1);
  assert.equal(doc1.work_started, false);
  assert.equal(doc1.partial, false);
  assert.equal(doc1.paid_stage, 'not_started');
  assert.deepEqual(doc1.ids, {});
  assert.equal(doc1.safe_next_action, 'correct_request');
  assert.ok(!('result' in doc1), 'a refusal must carry no result');
  const missingJson = run(['knowledge', 'impact', '--output-format', 'json-v2']);
  assert.equal(missingJson.status, 1);
  const doc2 = JSON.parse(missingJson.stdout.trim());
  assert.equal(doc2.reason_code, 'knowledge_invalid_request');
  assert.equal(doc2.safe_next_action, 'correct_request');
  assert.ok(!('result' in doc2));
  assertNoWrites(agents, docFile, before);

  mkdirSync(join(agents, '_meta', 'backend'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'backend', 'passport.json'), '{}\n', 'utf8');
  const agentText = run(['knowledge', 'impact', '--base', 'HEAD'], { AGENT_TREE_CALLER: 'backend' });
  assert.equal(agentText.status, 1, agentText.stdout);
  assert.equal(agentText.stdout, '');
  assert.match(agentText.stderr, /owner-only/);
  assert.match(agentText.stderr, /knowledge impact/);
  const agentJson = run(['knowledge', 'impact', '--base', 'HEAD', '--output-format', 'json-v2'],
    { AGENT_TREE_CALLER: 'backend' });
  assert.equal(agentJson.status, 1);
  const doc3 = JSON.parse(agentJson.stdout.trim());
  assert.equal(doc3.command, 'knowledge impact');
  assert.equal(doc3.exit_code, 1);
  assert.ok(!('result' in doc3));
  assert.equal(existsSync(join(agents, '_meta', 'markdown-index.json')), false, 'no snapshot may be written');
});

test('structural errors block the run in text, json-v2 and the CI wrapper', (t) => {
  const { base, project, agents, run, runCi } = setup();
  t.after(() => clean(base));
  buildFixture(project, agents, gitEnv(base), { broken: true });
  const docFile = join(agents, 'backend', 'notes', 'task-commit.md');
  const before = readFileSync(docFile);

  const text = run(['knowledge', 'impact', '--base', 'HEAD']);
  assert.equal(text.status, 1, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stderr, '');
  assert.ok(text.stdout.includes('Knowledge impact: findings'), text.stdout);
  assert.ok(text.stdout.includes('invalid_document (error): path=.agents/backend/notes/broken.md reason=invalid_metadata'), text.stdout);
  assertCleanOutput(text, project, agents, 'broken text');
  assertNoWrites(agents, docFile, before);

  const json = run(['knowledge', 'impact', '--base', 'HEAD', '--output-format', 'json-v2']);
  assert.equal(json.status, 1, json.stderr);
  const doc1 = JSON.parse(json.stdout.trim());
  assert.equal(doc1.schema, 2);
  assert.equal(doc1.command, 'knowledge impact');
  assert.equal(doc1.outcome, 'success');
  assert.equal(doc1.exit_code, 1);
  assert.equal(doc1.work_started, false);
  assert.equal(doc1.partial, false);
  assert.equal(doc1.paid_stage, 'not_started');
  assert.equal(doc1.reason_code, 'knowledge_impact_findings_present');
  assert.deepEqual(doc1.ids, {});
  assert.equal(doc1.safe_next_action, 'review_findings_no_automatic_fix');
  assert.equal(doc1.result.ok, false);
  assert.ok(doc1.result.findings.some((finding) =>
    finding.code === 'invalid_document' && finding.severity === 'error'), JSON.stringify(doc1.result.findings));
  assert.equal(existsSync(join(agents, '_meta')), false);

  const ci = runCi([], { KNOWLEDGE_IMPACT_BASE: 'HEAD' });
  assert.equal(ci.status, 1, `${ci.stdout}\n${ci.stderr}`);
  assert.equal(ci.stderr, '');
  assert.ok(ci.stdout.includes('Knowledge impact: findings'), ci.stdout);
  assert.ok(ci.stdout.includes('invalid_document (error)'), ci.stdout);
  assertCleanOutput(ci, project, agents, 'broken ci');
  assert.equal(existsSync(join(agents, '_meta')), false);
});

test('projects without an installed tree are skipped by the CI wrapper; a tree without a base fails loudly', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-impact-skip-'));
  t.after(() => clean(base));
  const env = gitEnv(base);
  const project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  const runCi = (args, extraEnv = {}) => {
    const out = spawnSync(process.execPath, [ciScript, ...args],
      { cwd: project, env: { ...env, ...extraEnv }, encoding: 'utf8', windowsHide: true });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  const skipped = runCi([], { KNOWLEDGE_IMPACT_BASE: 'HEAD' });
  assert.equal(skipped.status, 0, `${skipped.stdout}\n${skipped.stderr}`);
  assert.equal(skipped.stderr, '');
  assert.equal(skipped.stdout, 'Portable memory check: no .agents tree; skipped\n');
  assert.deepEqual(readdirSync(project), [], 'the skip path must not create anything');
  mkdirSync(join(project, '.agents'), { recursive: true });
  const missingBase = runCi([]);
  assert.equal(missingBase.status, 1, missingBase.stdout);
  assert.equal(missingBase.stdout, '');
  assert.match(missingBase.stderr, /Usage: knowledge impact --base <ref>/);
});
