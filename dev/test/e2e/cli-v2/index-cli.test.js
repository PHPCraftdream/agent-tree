// Real-process e2e regression for the owner-only `index sync` / `index rebuild`
// CLI. The engine is copied from the skill assets into an isolated temporary
// tree and every assertion runs the real CLI in a fresh process with an EMPTY
// PATH directory: any attempt to spawn an external CLI or a model backend
// would fail outright, so a passing run is itself the no-model proof. The
// cells are hand-written files (no `new` births, no passports): the snapshot
// must be derivable from a clean clone of the portable tree alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));
const REVISION = /^[0-9a-f]{64}$/;

function isolatedEnv(base) {
  const env = {
    HOME: join(base, 'home'), USERPROFILE: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'home', '.config'),
    TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp'), GIT_CONFIG_NOSYSTEM: '1',
  };
  // The PATH entry is the empty directory: no external command can be found.
  const pathKey = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = join(base, 'empty-bin');
  for (const name of process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'] : []) {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key) env[key] = process.env[key];
  }
  return env;
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-tree-index-'));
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

// Windows-safe temporary-tree cleanup: a still-open handle makes rmSync fail
// with EBUSY/EPERM/ENOTEMPTY; one pause-and-retry absorbs it (see
// area-return-clone.test.js).
function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

// Write UTF-8 files at <root>/<address>/<rel> (slash-separated relative paths).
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

test('clean clone without passports: index sync publishes, json-v2 projects, rebuild replaces a lost or corrupt snapshot, and no model or backend runs', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  writeArea(agents, 'root', {
    'charter.md': '# Root\nBODY-SECRET-ROOT\n',
    'notes/a.md': '# Note A\nBODY-SECRET-NOTE\n',
    'notes/change.md': '# Change\nBODY-SECRET-CHANGE\n',
    'tasks/open.md': '# Open\nBODY-SECRET-TASK\n',
    'tasks/done/closed.md': '# Closed\nBODY-SECRET-DONE\n',
    'prompts/p.md': 'PROMPT-SECRET\n',
    'prompt-journal/j.md': 'PROMPT-SECRET-J\n',
    'node.json': '"PROFILE-SECRET-NODE"\n',
  });
  writeArea(agents, 'root/child', {
    'charter.md': '# Child\nBODY-SECRET-CHILD\n',
    'notes/child.md': '# Child note\n',
    'agent.ktav': 'PROFILE-SECRET-KTAV\n',
  });

  // First sync (text): publishes the full index from the clean portable tree.
  const first = run(['index', 'sync']);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(first.stderr, '');
  assert.ok(first.stdout.includes('Markdown index synced: published (2 area(s), 7 change(s))'), first.stdout);
  assert.ok(first.stdout.includes('added .agents/root/charter.md'), first.stdout);
  assertCleanOutput(first, project, agents, 'first sync');

  // Snapshot shape: envelope format, exactly the seven sorted document paths,
  // every record legacy, no profile/prompt/journal path indexed, no secrets.
  assert.equal(existsSync(snapshotPath), true);
  const envelope = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  assert.equal(envelope.format, 'agent-tree-markdown-index');
  const paths = envelope.snapshot.documents.map((record) => record.path);
  assert.deepEqual(paths, [
    '.agents/root/charter.md', '.agents/root/child/charter.md', '.agents/root/child/notes/child.md',
    '.agents/root/notes/a.md', '.agents/root/notes/change.md', '.agents/root/tasks/done/closed.md',
    '.agents/root/tasks/open.md',
  ]);
  assert.ok(envelope.snapshot.documents.every((record) => record.status === 'legacy'), 'non-legacy record');
  for (const forbidden of ['prompts/', 'prompt-journal/', 'node.json', 'agent.ktav']) {
    assert.ok(paths.every((path) => !path.includes(forbidden)), `indexed a forbidden path containing ${forbidden}`);
  }
  assert.ok(!readFileSync(snapshotPath, 'utf8').includes('BODY-SECRET'), 'snapshot leaked note content');
  assert.ok(!readFileSync(snapshotPath, 'utf8').includes('PROMPT-SECRET'), 'snapshot leaked prompt content');
  assert.ok(!readFileSync(snapshotPath, 'utf8').includes('PROFILE-SECRET'), 'snapshot leaked profile content');

  // Edit one note; the diff sync reports exactly one changed row via json-v2.
  writeFileSync(join(agents, 'root', 'notes', 'a.md'), '# Note A\nBODY-SECRET-NOTE\n\nEDIT-AFTER-SYNC\n', 'utf8');
  const second = run(['index', 'sync', '--output-format', 'json-v2']);
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.equal(second.stderr, '');
  const doc = parseDoc(second, 'sync json-v2');
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'index sync');
  assert.equal(doc.outcome, 'success');
  assert.equal(doc.exit_code, 0);
  assert.equal(doc.work_started, false);
  assert.equal(doc.partial, false);
  assert.equal(doc.paid_stage, 'not_started');
  assert.equal(doc.reason_code, 'command_succeeded');
  assert.deepEqual(doc.ids, {});
  assert.equal(doc.safe_next_action, 'none');
  assert.equal(doc.coverage.current_command, 'index sync');
  assert.equal(doc.result.action, 'sync');
  assert.equal(doc.result.status, 'published');
  assert.deepEqual(doc.result.areas, ['root', 'root/child']);
  assert.deepEqual(doc.result.previous, { status: 'ok', reason: null });
  assert.deepEqual(doc.result.changes, [{ kind: 'changed', path: '.agents/root/notes/a.md', id: null, previousId: null }]);
  assert.match(doc.result.revision, REVISION);
  assert.match(doc.result.snapshot_revision, REVISION);
  assert.ok(!('content' in doc.result) && !('document' in doc.result) && !('documents' in doc.result), 'result leaked document fields');
  assertCleanOutput(second, project, agents, 'sync json-v2');
  const afterEdit = JSON.parse(readFileSync(snapshotPath, 'utf8'));

  // Lost snapshot: rebuild republishes the identical index.
  rmSync(snapshotPath);
  const rebuilt = run(['index', 'rebuild', '--output-format', 'json-v2']);
  assert.equal(rebuilt.status, 0, `${rebuilt.stdout}\n${rebuilt.stderr}`);
  assert.equal(rebuilt.stderr, '');
  const rebuildDoc = parseDoc(rebuilt, 'rebuild json-v2');
  assert.equal(rebuildDoc.schema, 2);
  assert.equal(rebuildDoc.command, 'index rebuild');
  assert.equal(rebuildDoc.outcome, 'success');
  assert.equal(rebuildDoc.exit_code, 0);
  assert.equal(rebuildDoc.paid_stage, 'not_started');
  assert.deepEqual(rebuildDoc.ids, {});
  assert.equal(rebuildDoc.result.action, 'rebuild');
  assert.equal(rebuildDoc.result.status, 'published');
  assert.deepEqual(rebuildDoc.result.areas, ['root', 'root/child']);
  assert.ok(!('changes' in rebuildDoc.result), 'rebuild result carries a changes key');
  assert.deepEqual(rebuildDoc.result.previous, { status: 'missing', reason: null });
  assert.match(rebuildDoc.result.revision, REVISION);
  assert.match(rebuildDoc.result.snapshot_revision, REVISION);
  assert.deepEqual(JSON.parse(readFileSync(snapshotPath, 'utf8')), afterEdit, 'rebuilt snapshot differs from the synced one');

  // Corrupt snapshot: text rebuild reports the previous store honestly.
  writeFileSync(snapshotPath, '{"format":', 'utf8');
  const repaired = run(['index', 'rebuild']);
  assert.equal(repaired.status, 0, `${repaired.stdout}\n${repaired.stderr}`);
  assert.equal(repaired.stderr, '');
  assert.ok(repaired.stdout.includes('Markdown index rebuilt: published (2 area(s), 0 change(s))'), repaired.stdout);
  assert.ok(repaired.stdout.includes('previous: corrupt (invalid_json)'), repaired.stdout);
  assert.deepEqual(JSON.parse(readFileSync(snapshotPath, 'utf8')), afterEdit, 'repaired snapshot differs from the synced one');

  // Hand-made tree, empty PATH: no birth ever ran, so no passport can exist.
  assert.equal(existsSync(join(agents, '_meta', 'root', 'passport.json')), false);
  assert.equal(existsSync(join(agents, '_meta', 'root', 'child', 'passport.json')), false);
});

test('allowed dot-named areas .team and root/.team are discovered and indexed while private tool dirs are skipped', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  writeArea(agents, '.team', { 'charter.md': '# Team\nBODY-SECRET-TEAM\n' });
  writeArea(agents, 'root', { 'charter.md': '# Root\nBODY-SECRET-ROOT\n' });
  writeArea(agents, 'root/.team', { 'charter.md': '# Root team\nBODY-SECRET-NESTED\n' });
  writeArea(agents, '.rush', { 'notes/secret.md': 'BODY-SECRET-RUSH\n' });
  writeArea(agents, 'root/.codex', { 'notes/secret.md': 'BODY-SECRET-CODEX\n' });
  const out = run(['index', 'sync', '--output-format', 'json-v2']);
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
  assert.equal(out.stderr, '');
  const doc = parseDoc(out, 'dot areas json-v2');
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'index sync');
  assert.equal(doc.outcome, 'success');
  assert.deepEqual(doc.result.areas, ['.team', 'root', 'root/.team']);
  assertCleanOutput(out, project, agents, 'dot areas');
  const envelope = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  assert.deepEqual(envelope.snapshot.documents.map((record) => record.path), [
    '.agents/.team/charter.md', '.agents/root/.team/charter.md', '.agents/root/charter.md',
  ]);
  const raw = readFileSync(snapshotPath, 'utf8');
  assert.ok(!raw.includes('BODY-SECRET'), 'private tool directory content reached the snapshot');
});

test('conflicts, unsafe paths and agent callers fail closed and never modify the existing snapshot', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  writeArea(agents, 'root', {
    'charter.md': '# Root\nBODY-SECRET-NOTE-ROOT\n',
    'notes/a.md': '# Note A\nBODY-SECRET-NOTE\n',
    'node.json': '{}\n',
  });
  const firstSync = run(['index', 'sync']);
  assert.equal(firstSync.status, 0, `${firstSync.stdout}\n${firstSync.stderr}`);
  const before = readFileSync(snapshotPath);

  // Both profile files at one address: refuse instead of choosing a winner.
  writeFileSync(join(agents, 'root', 'agent.ktav'), 'x\n', 'utf8');
  const conflictV2 = run(['index', 'sync', '--output-format', 'json-v2']);
  assert.equal(conflictV2.status, 1, `${conflictV2.stdout}\n${conflictV2.stderr}`);
  assert.equal(conflictV2.stderr, '');
  const doc = parseDoc(conflictV2, 'conflict json-v2');
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'index sync');
  assert.equal(doc.outcome, 'pre_call_refusal');
  assert.equal(doc.reason_code, 'index_conflict');
  assert.equal(doc.exit_code, 1);
  assert.equal(doc.work_started, false);
  assert.equal(doc.partial, false);
  assert.equal(doc.paid_stage, 'not_started');
  assert.deepEqual(doc.ids, {});
  assert.equal(doc.safe_next_action, 'inspect_state_no_retry');
  assert.ok(!('result' in doc), 'refusal envelope carried a result');
  assertCleanOutput(conflictV2, project, agents, 'conflict json-v2');
  assert.deepEqual(readFileSync(snapshotPath), before, 'snapshot modified by the refused sync');
  const conflictText = run(['index', 'sync']);
  assert.equal(conflictText.status, 1, conflictText.stdout);
  assert.equal(conflictText.stdout, '');
  assert.match(conflictText.stderr, /Both node\.json and agent\.ktav exist at root/);
  assert.deepEqual(readFileSync(snapshotPath), before, 'snapshot modified by the refused sync');

  rmSync(join(agents, 'root', 'agent.ktav'));

  // A decisions-tree directory with a profile but no charter.md is ambiguous:
  // refused as a conflict and never captured as the parent's ordinary notes.
  writeArea(agents, 'root/decisions/team', { 'node.json': '{}\n', 'notes/x.md': '# X\n' });
  const decisionsV2 = run(['index', 'sync', '--output-format', 'json-v2']);
  assert.equal(decisionsV2.status, 1, `${decisionsV2.stdout}\n${decisionsV2.stderr}`);
  assert.equal(decisionsV2.stderr, '');
  const decisionsDoc = parseDoc(decisionsV2, 'decisions profile json-v2');
  assert.equal(decisionsDoc.outcome, 'pre_call_refusal');
  assert.equal(decisionsDoc.reason_code, 'index_conflict');
  assert.equal(decisionsDoc.exit_code, 1);
  assert.equal(decisionsDoc.safe_next_action, 'inspect_state_no_retry');
  assert.ok(!('result' in decisionsDoc), 'decisions refusal envelope carried a result');
  assertCleanOutput(decisionsV2, project, agents, 'decisions profile json-v2');
  assert.deepEqual(readFileSync(snapshotPath), before, 'snapshot modified by the ambiguous decisions sync');
  const decisionsText = run(['index', 'sync']);
  assert.equal(decisionsText.status, 1, decisionsText.stdout);
  assert.equal(decisionsText.stdout, '');
  assert.match(decisionsText.stderr, /without a charter\.md marker/);
  assert.deepEqual(readFileSync(snapshotPath), before, 'snapshot modified by the ambiguous decisions sync');
  rmSync(join(agents, 'root', 'decisions'), { recursive: true, force: true });

  // A symlink inside the tree is an unsafe path: refused, snapshot untouched.
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(agents, 'root', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const unsafe = run(['index', 'sync']);
  assert.equal(unsafe.status, 1, unsafe.stdout);
  assert.equal(unsafe.stdout, '');
  assert.match(unsafe.stderr, /unsafe|symlink/i);
  assert.deepEqual(readFileSync(snapshotPath), before, 'snapshot modified by the refused sync');

  // An agent caller (passport present, AGENT_TREE_CALLER set) is refused the
  // owner-only command; the snapshot stays byte-identical.
  mkdirSync(join(agents, '_meta', 'root'), { recursive: true });
  writeFileSync(join(agents, '_meta', 'root', 'passport.json'), '{}\n', 'utf8');
  const guard = readFileSync(snapshotPath);
  const agentText = run(['index', 'sync'], { AGENT_TREE_CALLER: 'root' });
  assert.equal(agentText.status, 1, agentText.stdout);
  assert.equal(agentText.stdout, '');
  assert.match(agentText.stderr, /owner-only/);
  assert.deepEqual(readFileSync(snapshotPath), guard, 'snapshot modified by the agent caller');
  const agentV2 = run(['index', 'rebuild', '--output-format', 'json-v2'], { AGENT_TREE_CALLER: 'root' });
  assert.equal(agentV2.status, 1, `${agentV2.stdout}\n${agentV2.stderr}`);
  assert.equal(agentV2.stderr, '');
  const agentDoc = parseDoc(agentV2, 'agent caller json-v2');
  assert.equal(agentDoc.schema, 2);
  assert.equal(agentDoc.command, 'index rebuild');
  assert.equal(agentDoc.exit_code, 1);
  assert.ok(!('result' in agentDoc), 'agent refusal envelope carried a result');
  assertCleanOutput(agentV2, project, agents, 'agent caller json-v2');
  assert.deepEqual(readFileSync(snapshotPath), guard, 'snapshot modified by the agent caller');
});

test('usage and unsupported flag refusals never create the snapshot', (t) => {
  const { base, project, agents, run, snapshotPath } = setup();
  t.after(() => clean(base));
  writeArea(agents, 'root', { 'charter.md': '# Root\nBODY-SECRET-NOTE\n' });

  const bare = run(['index']);
  assert.equal(bare.status, 1, bare.stdout);
  assert.equal(bare.stdout, '');
  assert.match(bare.stderr, /Unknown subcommand "\(missing\)"/);
  assert.match(bare.stderr, /index sync, index rebuild/);
  assert.equal(existsSync(snapshotPath), false);

  const bogus = run(['index', 'bogus']);
  assert.equal(bogus.status, 1, bogus.stdout);
  assert.equal(bogus.stdout, '');
  assert.match(bogus.stderr, /Unknown subcommand "bogus"/);
  assert.match(bogus.stderr, /index sync, index rebuild/);
  assert.equal(existsSync(snapshotPath), false);

  const extra = run(['index', 'sync', 'extra']);
  assert.equal(extra.status, 1, extra.stdout);
  assert.equal(extra.stdout, '');
  assert.match(extra.stderr, /Usage: index sync\|rebuild/);
  assert.equal(existsSync(snapshotPath), false);

  const unknownFlag = run(['index', 'sync', '--json']);
  assert.equal(unknownFlag.status, 1, unknownFlag.stdout);
  assert.equal(unknownFlag.stdout, '');
  assert.match(unknownFlag.stderr, /Unknown flag --json/);
  assert.match(unknownFlag.stderr, /for "index sync"/);
  assert.equal(existsSync(snapshotPath), false);

  // The only accepted form still succeeds — with the empty PATH env in force.
  const good = run(['index', 'sync', '--output-format', 'json-v2']);
  assert.equal(good.status, 0, `${good.stdout}\n${good.stderr}`);
  assert.equal(existsSync(snapshotPath), true);
  const envelope = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  assert.equal(envelope.format, 'agent-tree-markdown-index');
  assert.deepEqual(envelope.snapshot.documents.map((record) => record.path), ['.agents/root/charter.md']);
});
