// Real-process e2e regression for the knowledge-write CLI (§8 #91):
// `knowledge save|link|archive` and `decision record` over the unchanged
// publication service, in a format-7 tree with cell_commits=off so Git
// publication is skipped and no git repository/model is needed. Follows
// impact-cli.test.js's isolated child-process style: the engine is copied
// from the skill assets into a temporary tree and every run is a fresh child
// process. Covers the owner workflow (retries, revisions, text + json-v2,
// privacy), unchanged/idempotent repeats, stale-revision refusals, decision
// records, specialist authority (own area only), spoof/arbitrary-path flag
// refusals, the owner-only impact regression and the partial-write path.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeKtavTreeConfig } from '../../helpers/lifecycle/fixture.js';
import { parseMarkdownDocument } from '../../../../skills/agent-new/assets/markdown/index.js';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));

// Stable 40-character document ids (doc-<uuid>) — the shape every planner,
// the metadata schema and the json-v2 projection require.
export const ID_A = 'doc-a0a0a0a0-0000-4000-8000-00000000000a';
export const ID_B = 'doc-b0b0b0b0-0000-4000-8000-00000000000b';
export const ID_C = 'doc-c0c0c0c0-0000-4000-8000-00000000000c';
export const ID_D = 'doc-d0d0d0d0-0000-4000-8000-00000000000d';
export const ID_E = 'doc-e0e0e0e0-0000-4000-8000-00000000000e';

function writeFileAt(root, rel, content) {
  const file = join(root, ...rel.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function shaText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function clean(base) {
  try { rmSync(base, { recursive: true, force: true }); }
  catch (error) {
    if (!busyCodes.has(error.code)) throw error;
    Atomics.wait(cleanupPause, 0, 0, 100);
    rmSync(base, { recursive: true, force: true });
  }
}

// Isolated setup: temp base, project/.agents/engine, copied engine, format-7
// tree config with cell_commits=off (no git repository, no git model).
function setup(prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const project = join(base, 'project'), agents = join(project, '.agents'), engine = join(base, 'engine');
  mkdirSync(project, { recursive: true });
  mkdirSync(agents, { recursive: true });
  cpSync(assets, engine, { recursive: true });
  writeKtavTreeConfig(agents, { portable: { cell_commits: 'off' } });
  const run = (args, { input = '', env = {} } = {}) => {
    const out = spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args, '--cwd', project],
      { cwd: project, input, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };
  return { base, project, agents, run };
}

function assertClean(text, project, agents, label, secrets) {
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
  }
  assert.ok(!text.includes(project), `${label} leaked the absolute project path`);
  assert.ok(!text.includes(agents), `${label} leaked the absolute agents-root path`);
}

const BODY_ONE = '# One\r\nBODY-SECRET-A\r\nUnicode ✓\r\n';

test('owner workflow: save/link/archive/decision with retries, revisions, text and json-v2, privacy', (t) => {
  const { base, project, agents, run } = setup('agent-tree-kwrite-owner-');
  t.after(() => clean(base));
  const noteOne = join(agents, 'coord', 'notes', 'note-one.md');
  const noteTwo = join(agents, 'coord', 'notes', 'note-two.md');
  const noteThree = join(agents, 'coord', 'notes', 'note-three.md');
  const noteFour = join(agents, 'coord', 'notes', 'note-four.md');
  const decisionsDir = join(agents, 'coord', 'decisions');
  const secrets = ['BODY-SECRET'];

  // The coord area must exist so discovery sees it.
  mkdirSync(join(agents, 'coord'), { recursive: true });

  // 1. First save: created, published, git skipped, exact body preserved.
  const first = run(['knowledge', 'save', '--area', 'coord', '--id', ID_A, '--key', 'note-one',
    '--kind', 'note', '--expected-revision', 'null'], { input: BODY_ONE });
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(first.stderr, '');
  assert.ok(first.stdout.includes('Knowledge save: published (area=coord, id=' + ID_A + ')'), first.stdout);
  assert.ok(first.stdout.includes('document: create .agents/coord/notes/note-one.md'), first.stdout);
  assert.ok(first.stdout.includes('git: skipped (policy=off'), first.stdout);
  const saved = readFileSync(noteOne, 'utf8');
  const parsedOne = parseMarkdownDocument(saved);
  assert.equal(parsedOne.metadata.id, ID_A);
  assert.equal(parsedOne.metadata.key, 'note-one');
  assert.equal(parsedOne.metadata.kind, 'note');
  assert.equal(parsedOne.metadata.owner, 'owner');
  assert.equal(parsedOne.body, BODY_ONE);
  assertClean(`${first.stdout}\n${first.stderr}`, project, agents, 'first save', secrets);

  // 2. Exact same save again: unchanged, one file, bytes untouched.
  const bytesOne = readFileSync(noteOne);
  const repeat = run(['knowledge', 'save', '--area', 'coord', '--id', ID_A, '--key', 'note-one',
    '--kind', 'note', '--expected-revision', 'null'], { input: BODY_ONE });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.ok(repeat.stdout.includes('Knowledge save: unchanged'), repeat.stdout);
  assert.equal(readdirSync(join(agents, 'coord', 'notes')).length, 1);
  assert.deepEqual(readFileSync(noteOne), bytesOne);

  // 3. json-v2 save: full schema-2 success envelope, privacy held in JSON too.
  const jsonSave = run(['knowledge', 'save', '--area', 'coord', '--id', ID_B, '--key', 'note-two',
    '--kind', 'note', '--expected-revision', 'null', '--output-format', 'json-v2'],
  { input: '# Two\nBODY-SECRET-B\n' });
  assert.equal(jsonSave.status, 0, `${jsonSave.stdout}\n${jsonSave.stderr}`);
  assert.equal(jsonSave.stderr, '');
  const doc3 = JSON.parse(jsonSave.stdout.trim());
  assert.equal(doc3.schema, 2);
  assert.equal(doc3.command, 'knowledge save');
  assert.equal(doc3.outcome, 'success');
  assert.equal(doc3.exit_code, 0);
  assert.equal(doc3.work_started, false);
  assert.equal(doc3.partial, false);
  assert.equal(doc3.paid_stage, 'not_started');
  assert.equal(doc3.reason_code, 'knowledge_save_published');
  assert.deepEqual(doc3.ids, {});
  assert.equal(doc3.safe_next_action, 'none');
  assert.equal(doc3.result.version, 1);
  assert.equal(doc3.result.operation, 'save');
  assert.equal(doc3.result.status, 'published');
  assert.equal(doc3.result.partial, false);
  assert.equal(doc3.result.area, 'coord');
  assert.equal(doc3.result.id, ID_B);
  assert.equal(doc3.result.document.path, '.agents/coord/notes/note-two.md');
  assert.equal(doc3.result.document.action, 'create');
  assert.equal(doc3.result.document.changed, true);
  assert.equal(doc3.result.document.published, true);
  assert.match(doc3.result.document.revision, /^[0-9a-f]{64}$/);
  assert.equal(doc3.result.navigation.path, '.agents/coord/index.md');
  assert.equal(doc3.result.index.status, 'synced');
  assert.equal(doc3.result.git.policy, 'off');
  assert.equal(doc3.result.git.status, 'skipped');
  assertClean(JSON.stringify(doc3), project, agents, 'json save', secrets);

  // 4. Two more owner saves for the link/archive targets.
  const saveC = run(['knowledge', 'save', '--area', 'coord', '--id', ID_C, '--key', 'note-three',
    '--kind', 'note', '--expected-revision', 'null'], { input: '# Three\n' });
  assert.equal(saveC.status, 0, saveC.stderr);
  const saveD = run(['knowledge', 'save', '--area', 'coord', '--id', ID_D, '--key', 'note-four',
    '--kind', 'note', '--expected-revision', 'null'], { input: '# Four\n' });
  assert.equal(saveD.status, 0, saveD.stderr);
  assert.equal(existsSync(noteThree), true);
  assert.equal(existsSync(noteFour), true);

  // 5. Link A -> B with the current revision; repeat with the same revision
  //    is unchanged and leaves the bytes untouched.
  const revisionOne = shaText(readFileSync(noteOne, 'utf8'));
  const link = run(['knowledge', 'link', '--area', 'coord', '--source', ID_A, '--target', ID_B,
    '--expected-revision', revisionOne], { input: '' });
  assert.equal(link.status, 0, `${link.stdout}\n${link.stderr}`);
  assert.ok(link.stdout.includes('Knowledge link: published'), link.stdout);
  const parsedLink = parseMarkdownDocument(readFileSync(noteOne, 'utf8'));
  assert.deepEqual(parsedLink.metadata.links, [ID_B]);
  assert.equal(parsedLink.body, BODY_ONE);
  const linkBytes = readFileSync(noteOne);
  const linkRepeat = run(['knowledge', 'link', '--area', 'coord', '--source', ID_A, '--target', ID_B,
    '--expected-revision', revisionOne], { input: '' });
  assert.equal(linkRepeat.status, 0, linkRepeat.stderr);
  assert.ok(linkRepeat.stdout.includes('Knowledge link: unchanged'), linkRepeat.stdout);
  assert.deepEqual(readFileSync(noteOne), linkBytes);

  // 6. Archive note-three superseded by note-four; repeat is unchanged.
  const revisionThree = shaText(readFileSync(noteThree, 'utf8'));
  const archive = run(['knowledge', 'archive', '--area', 'coord', '--id', ID_C,
    '--superseded-by', ID_D, '--expected-revision', revisionThree], { input: '' });
  assert.equal(archive.status, 0, `${archive.stdout}\n${archive.stderr}`);
  assert.ok(archive.stdout.includes('Knowledge archive: published'), archive.stdout);
  const parsedArchive = parseMarkdownDocument(readFileSync(noteThree, 'utf8'));
  assert.equal(parsedArchive.metadata.superseded_by, ID_D);
  assert.equal(parsedArchive.body, '# Three\n');
  const archiveBytes = readFileSync(noteThree);
  const archiveRepeat = run(['knowledge', 'archive', '--area', 'coord', '--id', ID_C,
    '--superseded-by', ID_D, '--expected-revision', revisionThree], { input: '' });
  assert.equal(archiveRepeat.status, 0, archiveRepeat.stderr);
  assert.ok(archiveRepeat.stdout.includes('Knowledge archive: unchanged'), archiveRepeat.stdout);
  assert.deepEqual(readFileSync(noteThree), archiveBytes);

  // 7. Stale revision: text refusal, then json-v2 pre_call_refusal, no writes.
  const bytesTwo = readFileSync(noteTwo);
  const stale = run(['knowledge', 'save', '--area', 'coord', '--id', ID_B, '--key', 'note-two',
    '--kind', 'note', '--expected-revision', 'f'.repeat(64)], { input: '# Changed\n' });
  assert.equal(stale.status, 1);
  assert.equal(stale.stdout, '');
  assert.match(stale.stderr, /Knowledge save refused \(revision_conflict\)/);
  assert.deepEqual(readFileSync(noteTwo), bytesTwo);
  const staleJson = run(['knowledge', 'save', '--area', 'coord', '--id', ID_B, '--key', 'note-two',
    '--kind', 'note', '--expected-revision', 'f'.repeat(64), '--output-format', 'json-v2'],
  { input: '# Changed\n' });
  assert.equal(staleJson.status, 1);
  assert.equal(staleJson.stderr, '');
  const doc7 = JSON.parse(staleJson.stdout.trim());
  assert.equal(doc7.schema, 2);
  assert.equal(doc7.command, 'knowledge save');
  assert.equal(doc7.outcome, 'pre_call_refusal');
  assert.equal(doc7.reason_code, 'knowledge_revision_conflict');
  assert.equal(doc7.exit_code, 1);
  assert.equal(doc7.work_started, false);
  assert.equal(doc7.partial, false);
  assert.equal(doc7.paid_stage, 'not_started');
  assert.deepEqual(doc7.ids, {});
  assert.equal(doc7.safe_next_action, 'retry_from_start');
  assert.ok(!('result' in doc7));
  assert.deepEqual(readFileSync(noteTwo), bytesTwo);
  assertClean(`${staleJson.stdout}\n${staleJson.stderr}`, project, agents, 'stale json', secrets);

  // 8. Decision record with links/sources/verified; repeat unchanged; a
  //    different body on the same id is already_exists.
  const decision = run(['decision', 'record', '--area', 'coord', '--id', ID_E, '--key', 'adopt-x',
    '--links', ID_A, '--sources', 'src/a.js', '--superseded-by', 'null',
    '--verified', '{"at":"2026-12-21","revision":"git-abc1234","by":"owner"}'],
  { input: '# Decision\r\nBODY-SECRET-D\r\n' });
  assert.equal(decision.status, 0, `${decision.stdout}\n${decision.stderr}`);
  assert.equal(decision.stderr, '');
  assert.ok(decision.stdout.includes('Decision record: published (area=coord, id=' + ID_E + ')'), decision.stdout);
  const decisionFile = join(decisionsDir, 'adopt-x.md');
  const decisionBytes = readFileSync(decisionFile);
  const parsedDecision = parseMarkdownDocument(readFileSync(decisionFile, 'utf8'));
  assert.equal(parsedDecision.metadata.owner, 'owner');
  assert.equal(parsedDecision.metadata.kind, 'decision');
  assert.equal(parsedDecision.metadata.key, 'adopt-x');
  assert.deepEqual(parsedDecision.metadata.links, [ID_A]);
  assert.deepEqual(parsedDecision.metadata.sources, ['src/a.js']);
  assert.equal(parsedDecision.metadata.superseded_by, null);
  assert.deepEqual(parsedDecision.metadata.verified, { at: '2026-12-21', revision: 'git-abc1234', by: 'owner' });
  assert.equal(parsedDecision.body, '# Decision\r\nBODY-SECRET-D\r\n');
  const decisionRepeat = run(['decision', 'record', '--area', 'coord', '--id', ID_E, '--key', 'adopt-x',
    '--links', ID_A, '--sources', 'src/a.js', '--superseded-by', 'null',
    '--verified', '{"at":"2026-12-21","revision":"git-abc1234","by":"owner"}'],
  { input: '# Decision\r\nBODY-SECRET-D\r\n' });
  assert.equal(decisionRepeat.status, 0, decisionRepeat.stderr);
  assert.ok(decisionRepeat.stdout.includes('Decision record: unchanged'), decisionRepeat.stdout);
  assert.equal(readdirSync(decisionsDir).length, 1);
  assert.deepEqual(readFileSync(decisionFile), decisionBytes);
  const conflict = run(['decision', 'record', '--area', 'coord', '--id', ID_E, '--key', 'adopt-x',
    '--links', ID_A, '--sources', 'src/a.js', '--superseded-by', 'null',
    '--verified', '{"at":"2026-12-21","revision":"git-abc1234","by":"owner"}'],
  { input: '# Other\n' });
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /Decision record refused \(already_exists\)/);
  assert.deepEqual(readFileSync(decisionFile), decisionBytes);
  assert.equal(parseMarkdownDocument(readFileSync(decisionFile, 'utf8')).body, '# Decision\r\nBODY-SECRET-D\r\n');

  // Privacy across every command run in this test.
  for (const [label, out] of [['save 1', first], ['save repeat', repeat], ['save json', jsonSave],
    ['save C', saveC], ['save D', saveD], ['link', link], ['link repeat', linkRepeat],
    ['archive', archive], ['archive repeat', archiveRepeat], ['stale', stale], ['stale json', staleJson],
    ['decision', decision], ['decision repeat', decisionRepeat], ['conflict', conflict]]) {
    assertClean(`${out.stdout}\n${out.stderr}`, project, agents, label, secrets);
  }
});

test('specialist authority, spoof refusal, owner-only impact regression and partial write', (t) => {
  const { base, project, agents, run } = setup('agent-tree-kwrite-agent-');
  t.after(() => clean(base));
  writeFileAt(agents, '_meta/coord/passport.json', '{}\n');
  writeFileAt(agents, '_meta/other/passport.json', '{}\n');
  writeFileAt(agents, 'coord/charter.md', '# Coord\n');
  writeFileAt(agents, 'other/charter.md', '# Other\n');
  const secrets = ['BODY-SECRET'];

  // 1. Specialist may write its own area (owner inferred from the caller).
  const own = run(['knowledge', 'save', '--id', ID_A, '--key', 'own-note', '--kind', 'note',
    '--expected-revision', 'null'], { input: '# Own\n', env: { AGENT_TREE_CALLER: 'coord' } });
  assert.equal(own.status, 0, `${own.stdout}\n${own.stderr}`);
  const ownFile = join(agents, 'coord', 'notes', 'own-note.md');
  assert.equal(existsSync(ownFile), true);
  assert.equal(parseMarkdownDocument(readFileSync(ownFile, 'utf8')).metadata.owner, 'coord');

  // 2. Specialist may not write a foreign area.
  const foreign = run(['knowledge', 'save', '--area', 'other', '--id', ID_B, '--key', 'foreign',
    '--kind', 'note', '--expected-revision', 'null'], { input: '# Foreign\n', env: { AGENT_TREE_CALLER: 'coord' } });
  assert.equal(foreign.status, 1);
  assert.equal(foreign.stdout, '');
  assert.match(foreign.stderr, /Knowledge save refused \(forbidden\)/);
  assert.equal(existsSync(join(agents, 'other', 'notes', 'foreign.md')), false);

  // 3. Owner without --area is an invalid request.
  const noArea = run(['knowledge', 'save', '--id', ID_C, '--key', 'no-area', '--kind', 'note'],
    { input: '# X\n' });
  assert.equal(noArea.status, 1);
  assert.equal(noArea.stdout, '');
  assert.match(noArea.stderr, /Knowledge save refused \(invalid_request\)/);
  assert.match(noArea.stderr, /request\.area is required/);
  assert.equal(existsSync(join(agents, 'coord', 'notes', 'no-area.md')), false);
  assert.equal(existsSync(join(agents, 'notes', 'no-area.md')), false);

  // 4. Spoof/arbitrary path flags are unknown flags for `knowledge save`.
  const spoof = run(['knowledge', 'save', '--area', 'coord', '--id', ID_D, '--key', 'spoof',
    '--kind', 'note', '--owner', 'evil', '--path', 'evil.md'], { input: '# E\n' });
  assert.equal(spoof.status, 1);
  assert.equal(spoof.stdout, '');
  assert.match(spoof.stderr, /Unknown flag/);
  assert.match(spoof.stderr, /--owner/);
  assert.match(spoof.stderr, /--path/);
  assert.equal(existsSync(join(agents, 'coord', 'notes', 'spoof.md')), false);
  assert.equal(existsSync(join(project, 'evil.md')), false);
  assert.equal(existsSync(join(agents, 'evil.md')), false);

  // 5. Decisions are allowed for specialists in their own area.
  const specDecision = run(['decision', 'record', '--id', ID_B, '--key', 'spec-decision'],
    { input: '# Spec\n', env: { AGENT_TREE_CALLER: 'coord' } });
  assert.equal(specDecision.status, 0, `${specDecision.stdout}\n${specDecision.stderr}`);
  const specFile = join(agents, 'coord', 'decisions', 'spec-decision.md');
  assert.equal(existsSync(specFile), true);
  assert.equal(parseMarkdownDocument(readFileSync(specFile, 'utf8')).metadata.owner, 'coord');

  // 6. `knowledge impact` stays owner-only.
  const impact = run(['knowledge', 'impact', '--base', 'HEAD'],
    { env: { AGENT_TREE_CALLER: 'coord' } });
  assert.equal(impact.status, 1);
  assert.equal(impact.stdout, '');
  assert.match(impact.stderr, /owner-only/);
  assert.match(impact.stderr, /knowledge impact/);

  // 7. Partial write: the document is published but the pending-state refresh
  //    fails, so text reports partial with exit 1 and json-v2 carries the
  //    partial envelope; the body still never leaks.
  writeFileAt(agents, '_meta/knowledge-publication-pending.json', '{not json\n');
  const partial = run(['knowledge', 'save', '--area', 'coord', '--id', ID_C, '--key', 'partial-one',
    '--kind', 'note', '--expected-revision', 'null'], { input: '# Partial\nBODY-SECRET-P\n' });
  assert.equal(partial.status, 1);
  assert.equal(partial.stderr, '');
  assert.ok(partial.stdout.includes('Knowledge save: partial'), partial.stdout);
  assert.ok(partial.stdout.includes('git: failed'), partial.stdout);
  assert.ok(partial.stdout.includes('pending publication state is invalid'), partial.stdout);
  const partialFile = join(agents, 'coord', 'notes', 'partial-one.md');
  assert.equal(existsSync(partialFile), true);
  assert.ok(readFileSync(partialFile, 'utf8').includes('BODY-SECRET-P'));
  assertClean(partial.stdout, project, agents, 'partial text', secrets);
  const partialJson = run(['knowledge', 'save', '--area', 'coord', '--id', ID_D, '--key', 'partial-two',
    '--kind', 'note', '--expected-revision', 'null', '--output-format', 'json-v2'],
  { input: '# Partial two\n' });
  assert.equal(partialJson.status, 1);
  assert.equal(partialJson.stderr, '');
  const doc7 = JSON.parse(partialJson.stdout.trim());
  assert.equal(doc7.schema, 2);
  assert.equal(doc7.command, 'knowledge save');
  assert.equal(doc7.outcome, 'partial');
  assert.equal(doc7.partial, true);
  assert.equal(doc7.exit_code, 1);
  assert.equal(doc7.work_started, false);
  assert.equal(doc7.paid_stage, 'not_started');
  assert.equal(doc7.reason_code, 'knowledge_save_partial');
  assert.deepEqual(doc7.ids, {});
  assert.equal(doc7.safe_next_action, 'review_partial_result_no_automatic_retry');
  assert.equal(doc7.result.status, 'partial');
  assert.equal(doc7.result.partial, true);
  assert.equal(doc7.result.document.published, true);
  assert.equal(doc7.result.git.status, 'failed');
  assertClean(partialJson.stdout, project, agents, 'partial json', secrets);
});
