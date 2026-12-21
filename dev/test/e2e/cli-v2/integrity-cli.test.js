// Real-process e2e regression for the owner-only `integrity check|repair` and
// `doctor` CLI (#87), using the same isolated setup as index-cli.test.js: the
// engine is copied from the skill assets into a temporary tree and every run
// is a fresh process with an EMPTY PATH directory, so no model or backend can
// ever be reached. The cells are hand-written files (no `new` births, no
// passports): the derived snapshot must be repairable from the portable tree
// alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doc, ID_STALE as GHOST_ID } from '../../unit/core/coordination/ktav/snapshot-store/fixtures.js';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));
const HEX64 = /^[0-9a-f]{64}$/;

function isolatedEnv(base) {
  const env = {
    HOME: join(base, 'home'), USERPROFILE: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'home', '.config'),
    TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp'), GIT_CONFIG_NOSYSTEM: '1',
  };
  const pathKey = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = join(base, 'empty-bin');
  for (const name of process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'] : []) {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key) env[key] = process.env[key];
  }
  return env;
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-integrity-'));
  const project = join(base, 'project'), agents = join(project, '.agents'), engine = join(base, 'engine');
  for (const dir of [project, agents, join(base, 'home'), join(base, 'tmp'), join(base, 'empty-bin')]) {
    mkdirSync(dir, { recursive: true });
  }
  cpSync(assets, engine, { recursive: true });
  const run = (args, extraEnv = {}) => {
    const out = spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
      { cwd: project, env: { ...isolatedEnv(base), ...extraEnv }, encoding: 'utf8', windowsHide: true });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  return { base, project, agents, engine, run, snapshotPath: join(agents, '_meta', 'markdown-index.json') };
}

function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

function writeArea(root, address, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, ...address.split('/'), ...rel.split('/'));
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content, 'utf8');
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

function parseDoc(out, label) {
  return JSON.parse(out.stdout.trim());
}

const cleanTree = (agents) => writeArea(agents, 'root', {
  'charter.md': '# Root\nBODY-SECRET-ROOT\n',
  'notes/a.md': '# Note A\nBODY-SECRET-NOTE\n',
  'tasks/open.md': '# Open\nBODY-SECRET-TASK\n',
  'prompts/p.md': 'PROMPT-SECRET\n',
  'prompt-journal/j.md': 'PROMPT-SECRET-J\n',
  'node.json': '"PROFILE-SECRET-NODE"\n',
});

function repairViaCli(run, label) {
  const preview = run(['integrity', 'repair', '--output-format', 'json-v2']);
  assert.equal(preview.status, 0, `${label} preview: ${preview.stdout}\n${preview.stderr}`);
  const planId = parseDoc(preview, label).result.plan_id;
  assert.match(planId, HEX64);
  const applied = run(['integrity', 'repair', '--confirm', planId, '--output-format', 'json-v2']);
  assert.equal(applied.status, 0, `${label} apply: ${applied.stdout}\n${applied.stderr}`);
  return parseDoc(applied, label).result;
}

test('clean clone without passports: check reports missing snapshot, repair previews and applies, doctor is healthy', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  cleanTree(agents);
  const authorBytes = ['charter.md', 'notes/a.md', 'tasks/open.md', 'prompts/p.md', 'node.json']
    .map((rel) => [rel, readFileSync(join(agents, 'root', ...rel.split('/')))]);

  // Check on a clean clone: findings present, snapshot missing, nothing written.
  const check = run(['integrity', 'check', '--output-format', 'json-v2']);
  assert.equal(check.status, 1, `${check.stdout}\n${check.stderr}`);
  assert.equal(check.stderr, '');
  const doc1 = parseDoc(check, 'clean check');
  assert.equal(doc1.schema, 2);
  assert.equal(doc1.command, 'integrity check');
  assert.equal(doc1.outcome, 'success');
  assert.equal(doc1.exit_code, 1);
  assert.equal(doc1.reason_code, 'integrity_findings_present');
  assert.equal(doc1.safe_next_action, 'review_findings_no_automatic_fix');
  assert.deepEqual(doc1.ids, {});
  assert.equal(doc1.result.ok, false);
  assert.deepEqual(doc1.result.snapshot, { status: 'missing', reason: null });
  assert.deepEqual(doc1.result.findings, [{ code: 'index_mismatch', severity: 'error' }]);
  assert.equal(existsSync(snapshotPath), false);
  assert.equal(existsSync(join(agents, '_meta')), false);
  assertCleanOutput(check, project, agents, 'clean check');

  // Preview: repair plan over additions, exit 0, nothing written.
  const preview = run(['integrity', 'repair', '--output-format', 'json-v2']);
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.equal(preview.stderr, '');
  const previewDoc = parseDoc(preview, 'clean preview');
  assert.equal(previewDoc.exit_code, 0);
  assert.equal(previewDoc.reason_code, 'command_succeeded');
  assert.equal(previewDoc.result.action, 'preview');
  assert.equal(previewDoc.result.status, 'repair');
  const planId = previewDoc.result.plan_id;
  assert.match(planId, HEX64);
  assert.ok(previewDoc.result.changes.length === 3);
  assert.ok(previewDoc.result.changes.every((change) => change.kind === 'added'));
  assert.deepEqual(previewDoc.result.findings, []);
  assert.equal(existsSync(snapshotPath), false);
  assertCleanOutput(preview, project, agents, 'clean preview');

  // Apply the confirmed plan: repaired, snapshot published, documents untouched.
  const applied = run(['integrity', 'repair', '--confirm', planId, '--output-format', 'json-v2']);
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const applyDoc = parseDoc(applied, 'clean apply');
  assert.equal(applyDoc.result.action, 'apply');
  assert.equal(applyDoc.result.status, 'repaired');
  assert.match(applyDoc.result.revision, HEX64);
  assert.match(applyDoc.result.snapshot_revision, HEX64);
  assert.deepEqual(applyDoc.result.findings, []);
  assert.equal(existsSync(snapshotPath), true);
  for (const [rel, bytes] of authorBytes) {
    assert.deepEqual(readFileSync(join(agents, 'root', ...rel.split('/'))), bytes, `${rel} changed`);
  }
  assert.equal(existsSync(join(agents, '_meta', 'root', 'passport.json')), false);
  assertCleanOutput(applied, project, agents, 'clean apply');

  // Check and doctor are now healthy.
  const okCheck = run(['integrity', 'check', '--output-format', 'json-v2']);
  assert.equal(okCheck.status, 0, `${okCheck.stdout}\n${okCheck.stderr}`);
  const okDoc = parseDoc(okCheck, 'clean ok check');
  assert.equal(okDoc.exit_code, 0);
  assert.equal(okDoc.reason_code, 'integrity_ok');
  assert.equal(okDoc.safe_next_action, 'none');
  assert.equal(okDoc.result.ok, true);
  assert.deepEqual(okDoc.result.snapshot, { status: 'ok', reason: null });
  assert.deepEqual(okDoc.result.findings, []);
  const doctor = run(['doctor', '--output-format', 'json-v2']);
  assert.equal(doctor.status, 0, `${doctor.stdout}\n${doctor.stderr}`);
  const doctorDoc = parseDoc(doctor, 'clean doctor');
  assert.equal(doctorDoc.command, 'doctor');
  assert.equal(doctorDoc.exit_code, 0);
  assert.equal(doctorDoc.reason_code, 'doctor_ok');
  assert.equal(doctorDoc.result.status, 'ok');
  assert.equal(doctorDoc.result.ok, true);
  assert.equal(doctorDoc.result.repair_needed, false);
  assert.equal(doctorDoc.result.area_count, 1);
  assert.equal(doctorDoc.result.document_count, 3);
  assertCleanOutput(okCheck, project, agents, 'clean ok check');
  assertCleanOutput(doctor, project, agents, 'clean doctor');

  // Text outputs: exact deterministic lines.
  const textCheck = run(['integrity', 'check']);
  assert.equal(textCheck.status, 0, textCheck.stderr);
  assert.ok(textCheck.stdout.startsWith('Integrity check: ok (1 area(s), 3 document(s), 0 error(s), 0 warning(s))\n'), textCheck.stdout);
  assert.ok(textCheck.stdout.includes('  snapshot: ok'), textCheck.stdout);
  const textDoctor = run(['doctor']);
  assert.equal(textDoctor.status, 0, textDoctor.stderr);
  assert.ok(textDoctor.stdout.includes('Portable memory doctor: ok (1 area(s), 3 document(s))'), textDoctor.stdout);
  assert.ok(textDoctor.stdout.includes('  repair: none'), textDoctor.stdout);
  const textPreview = run(['integrity', 'repair']);
  assert.equal(textPreview.status, 0, textPreview.stderr);
  const textPlan = /Integrity repair plan: none \(plan ([0-9a-f]{64})\)/.exec(textPreview.stdout);
  assert.ok(textPlan, textPreview.stdout);
  assert.ok(textPreview.stdout.includes('  changes: 0'), textPreview.stdout);
  const textApply = run(['integrity', 'repair', '--confirm', textPlan[1]]);
  assert.equal(textApply.status, 0, textApply.stderr);
  assert.ok(textApply.stdout.startsWith('Integrity repair: unchanged (0 change(s), 0 error(s), 0 warning(s))'), textApply.stdout);
  assert.ok(textApply.stdout.includes('  revision: '), textApply.stdout);
  assert.ok(textApply.stdout.includes('  snapshot revision: '), textApply.stdout);
});

test('a same-size, same-mtime edit is caught by the full re-read and restored by repair', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  cleanTree(agents);
  repairViaCli(run, 'same-size setup');
  const target = join(agents, 'root', 'notes', 'a.md');
  const before = statSync(target);
  writeFileSync(target, '# Note Z\nBODY-SECRET-NOTZ\n', 'utf8');
  utimesSync(target, before.atime, before.mtime);
  assert.equal(statSync(target).size, before.size);

  const text = run(['integrity', 'check']);
  assert.equal(text.status, 1, text.stderr);
  assert.ok(text.stdout.includes('Integrity check: findings (1 area(s), 3 document(s), 1 error(s), 0 warning(s))'), text.stdout);
  assert.ok(text.stdout.includes('  index_mismatch (error)'), text.stdout);
  const json = run(['integrity', 'check', '--output-format', 'json-v2']);
  assert.equal(json.status, 1, json.stderr);
  const doc1 = parseDoc(json, 'same-size json');
  assert.equal(doc1.result.ok, false);
  assert.deepEqual(doc1.result.snapshot, { status: 'ok', reason: null });
  assert.deepEqual(doc1.result.findings, [{ code: 'index_mismatch', severity: 'error' }]);
  const doctor = run(['doctor', '--output-format', 'json-v2']);
  assert.equal(doctor.status, 1, doctor.stderr);
  const doctorDoc = parseDoc(doctor, 'same-size doctor');
  assert.equal(doctorDoc.reason_code, 'doctor_findings_present');
  assert.equal(doctorDoc.result.status, 'issues');
  assert.equal(doctorDoc.result.repair_needed, true);
  const repaired = repairViaCli(run, 'same-size repair');
  assert.equal(repaired.status, 'repaired');
  const restored = run(['integrity', 'check']);
  assert.equal(restored.status, 0, restored.stderr);
  assert.ok(restored.stdout.startsWith('Integrity check: ok'), restored.stdout);
  assertCleanOutput(text, project, agents, 'same-size check');
  assertCleanOutput(doctor, project, agents, 'same-size doctor');
});

test('known facts flags: unavailable by default, authoritative empty list reports, matching list clears', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  cleanTree(agents);
  writeArea(agents, 'root', {
    'notes/ghost.md': doc(
      { id: GHOST_ID, key: 'ghost-note', owner: 'ghost', sources: ['src/missing.js'] },
      '# Ghost\nBODY-SECRET-GHOST\n',
    ),
  });
  repairViaCli(run, 'facts setup');

  const plain = run(['integrity', 'check', '--output-format', 'json-v2']);
  assert.equal(plain.status, 0, `${plain.stdout}\n${plain.stderr}`);
  const plainDoc = parseDoc(plain, 'facts plain');
  assert.equal(plainDoc.result.ok, true, JSON.stringify(plainDoc.result));
  assert.deepEqual(plainDoc.result.findings, []);

  const empty = run(['integrity', 'check', '--owners', '', '--sources', '', '--output-format', 'json-v2']);
  assert.equal(empty.status, 1, `${empty.stdout}\n${empty.stderr}`);
  const emptyDoc = parseDoc(empty, 'facts empty');
  assert.equal(emptyDoc.reason_code, 'integrity_findings_present');
  const codes = Object.fromEntries(emptyDoc.result.findings.map((finding) => [finding.code, finding]));
  assert.equal(codes.unknown_owner.severity, 'error');
  assert.equal(codes.unknown_owner.owner, 'ghost');
  assert.equal(codes.missing_source.severity, 'warn');
  assert.equal(codes.missing_source.source, 'src/missing.js');

  const matching = run(['integrity', 'check', '--owners', 'ghost', '--sources', 'src/missing.js', '--output-format', 'json-v2']);
  assert.equal(matching.status, 0, `${matching.stdout}\n${matching.stderr}`);
  const matchingDoc = parseDoc(matching, 'facts matching');
  assert.equal(matchingDoc.result.ok, true);
  assert.deepEqual(matchingDoc.result.findings, []);
  assertCleanOutput(empty, project, agents, 'facts empty');
  assertCleanOutput(matching, project, agents, 'facts matching');
});

test('stale plans, usage refusals, unsafe trees and agent callers fail closed', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  cleanTree(agents);
  repairViaCli(run, 'refusal setup');

  // A stale plan: preview id, document edit, apply the old id.
  const preview = run(['integrity', 'repair', '--output-format', 'json-v2']);
  const oldPlan = parseDoc(preview, 'stale preview').result.plan_id;
  const beforeSnapshot = readFileSync(snapshotPath);
  writeFileSync(join(agents, 'root', 'charter.md'), '# Root edited\n', 'utf8');
  const stale = run(['integrity', 'repair', '--confirm', oldPlan, '--output-format', 'json-v2']);
  assert.equal(stale.status, 1, `${stale.stdout}\n${stale.stderr}`);
  const staleDoc = parseDoc(stale, 'stale apply');
  assert.equal(staleDoc.outcome, 'pre_call_refusal');
  assert.equal(staleDoc.reason_code, 'integrity_stale_plan');
  assert.equal(staleDoc.safe_next_action, 'retry_from_start');
  assert.equal(staleDoc.exit_code, 1);
  assert.ok(!('result' in staleDoc), 'stale refusal carried a result');
  assert.deepEqual(readFileSync(snapshotPath), beforeSnapshot);
  assertCleanOutput(stale, project, agents, 'stale apply');

  // Usage and flag refusals never touch the snapshot.
  const cases = [
    [['integrity'], /Unknown subcommand "\(missing\)"/],
    [['integrity', 'bogus'], /Unknown subcommand "bogus"/],
    [['integrity', 'check', 'extra'], /Usage: integrity check\|repair/],
    [['integrity', 'check', '--json'], /Unknown flag --json/],
    [['doctor', 'extra'], /Usage: doctor/],
  ];
  for (const [args, pattern] of cases) {
    const out = run(args);
    assert.equal(out.status, 1, `${args.join(' ')}: ${out.stdout}`);
    assert.equal(out.stdout, '', `${args.join(' ')} wrote to stdout`);
    assert.match(out.stderr, pattern);
    assert.deepEqual(readFileSync(snapshotPath), beforeSnapshot);
    assertCleanOutput(out, project, agents, `usage ${args.join(' ')}`);
  }

  // A symlink inside the tree is an unsafe path; the snapshot stays identical.
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(agents, 'root', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const unsafe = run(['integrity', 'check']);
  assert.equal(unsafe.status, 1, unsafe.stdout);
  assert.equal(unsafe.stdout, '');
  assert.match(unsafe.stderr, /unsafe|symlink/i);
  assert.deepEqual(readFileSync(snapshotPath), beforeSnapshot);
  assertCleanOutput(unsafe, project, agents, 'unsafe symlink');

  // A stored snapshot path that is a directory refuses unsafe_path fail-closed.
  rmSync(snapshotPath);
  mkdirSync(snapshotPath, { recursive: true });
  const sentinel = join(snapshotPath, 'sentinel');
  writeFileSync(sentinel, 'FOREIGN-SENTINEL', 'utf8');
  const unsafeStored = run(['integrity', 'check', '--output-format', 'json-v2']);
  assert.equal(unsafeStored.status, 1, `${unsafeStored.stdout}\n${unsafeStored.stderr}`);
  const storedDoc = parseDoc(unsafeStored, 'unsafe stored check');
  assert.equal(storedDoc.outcome, 'pre_call_refusal');
  assert.equal(storedDoc.reason_code, 'integrity_unsafe_path');
  assert.ok(!('result' in storedDoc), 'unsafe stored refusal carried a result');
  const unsafeRepair = run(['integrity', 'repair']);
  assert.equal(unsafeRepair.status, 1, unsafeRepair.stdout);
  assert.match(unsafeRepair.stderr, /Integrity repair refused \(unsafe_path\)/);
  assert.equal(existsSync(sentinel), true, 'foreign sentinel was removed');
  assertCleanOutput(unsafeStored, project, agents, 'unsafe stored');
  assertCleanOutput(unsafeRepair, project, agents, 'unsafe stored repair');

  // Agent callers are refused both owner-only commands.
  mkdirSync(join(agents, '_meta', 'root'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'root', 'passport.json'), '{}\n', 'utf8');
  const agentCheck = run(['integrity', 'check'], { AGENT_TREE_CALLER: 'root' });
  assert.equal(agentCheck.status, 1, agentCheck.stdout);
  assert.equal(agentCheck.stdout, '');
  assert.match(agentCheck.stderr, /owner-only/);
  const agentDoctor = run(['doctor'], { AGENT_TREE_CALLER: 'root' });
  assert.equal(agentDoctor.status, 1, agentDoctor.stdout);
  assert.match(agentDoctor.stderr, /owner-only/);
  assertCleanOutput(agentCheck, project, agents, 'agent check');
  assertCleanOutput(agentDoctor, project, agents, 'agent doctor');
});
