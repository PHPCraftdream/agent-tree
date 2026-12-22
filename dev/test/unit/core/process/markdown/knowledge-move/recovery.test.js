// Recovery regressions for `knowledge move` (§9, #92): untrusted stored plans,
// specialist authority, uncertain and partial git publication and journal
// ownership of on-disk bytes — real temp roots, fake git plumbing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import {
  applyKnowledgeMove, previewKnowledgeMove, resumeKnowledgeMove, rollbackKnowledgeMove,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { validatePlanRecord } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/store.js';
import { computeMovePlanDigest } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/plan.js';
import { projectKnowledgeMoveResult } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/projections.js';
import {
  NAVIGATION_END_MARKER,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/navigation.js';
import {
  ID_A, ID_B, ID_C, ID_D, OP_ID, KnowledgePublicationError, areaDir, docContent, exists,
  expectMoveError, headEntry, knowledgeMoveDeps, knowledgeMoveGitDeps, otherBlob, readFile, sha,
  tmpRoot, withDeps, withGitDeps, writeFile,
} from './fixtures.js';

const OWNER = { owner: 'owner' };
const ALPHA = { owner: 'alpha', agent: 'alpha' };
const ID_E = 'doc-55555555-5555-4555-8555-555555555555';
const NAV = '# Index\n\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const PRIVATE = 'private prompt\n';
const WATCHED = [
  'alpha/notes/x.md', 'alpha/notes/y.md', 'alpha/notes/prompts/secret.md', 'alpha/notes/cell/c.md',
  'alpha/sub/notes/n.md', 'gamma/notes/g.md', 'alpha/index.md', 'beta/index.md', 'beta/notes/x.md',
];

function buildTree(t) {
  const root = tmpRoot(t);
  for (const area of ['alpha', 'beta', 'gamma']) areaDir(root, area);
  writeFile(root, 'alpha/notes/x.md', docContent({ id: ID_A, key: 'x', body: '# X\n\n[d](../decisions/d.md)\n' }));
  writeFile(root, 'alpha/decisions/d.md', docContent({ id: ID_D, key: 'd', kind: 'decision', body: '# D\n' }));
  writeFile(root, 'alpha/notes/y.md', docContent({ id: ID_C, key: 'y', body: '# Y\n\n[x](x.md)\n' }));
  writeFile(root, 'gamma/notes/g.md', docContent({ id: ID_B, key: 'g', owner: 'gamma', body: '[x](../../alpha/notes/x.md)\n' }));
  writeFile(root, 'alpha/index.md', NAV);
  writeFile(root, 'beta/index.md', NAV);
  return root;
}

// Fake git: `log` answers from the commits this repository has published.
function fakeGit(root, overrides = {}) {
  const commits = [];
  const gitCell = (area, args) => {
    if (args[0] === 'ls-tree') return headEntry(args);
    if (args[0] !== 'log') return { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '' };
    const landed = commits.some((commit) => args.at(-1) === `--grep=${commit.message}`);
    return { status: 0, stdout: landed ? `${'a'.repeat(40)}\n` : '' };
  };
  const deps = {
    boundAgentsRoot: root, samePath: (a, b) => a === b, cellCommitsMode: () => 'current',
    taskCommitGuards: () => null, hashBlob: otherBlob,
    commitSnapshot: (area, message) => { commits.push({ area, message }); return { result: 'committed' }; },
    repositoryDeps: { ...knowledgeMoveGitDeps.repositoryDeps, gitCell, withGitMutex: (fn) => fn() },
    ...overrides,
  };
  return { commits, deps, areas: () => commits.map((commit) => commit.area) };
}

function apply(root, git, to = 'beta') {
  const request = { id: ID_A, area: 'alpha', to };
  const plan = previewKnowledgeMove(root, OWNER, request).planId;
  return withGitDeps(git.deps, () => applyKnowledgeMove(root, OWNER, { ...request, plan }));
}

function withPublish(hook, fn) {
  const publish = knowledgeMoveDeps.publishTextFile;
  return withDeps({
    publishTextFile: (root, segments, content, options) => {
      hook(segments.join('/'), content);
      return publish(root, segments, content, options);
    },
  }, fn);
}

// The destination is written, the first incoming link is not.
function interrupt(root, to = 'beta') {
  return withPublish((path) => {
    if (path === 'alpha/notes/y.md') throw new KnowledgePublicationError('stale_write', 'stale');
  }, () => apply(root, fakeGit(root), to));
}

const stateRel = (operation, file) => `_meta/knowledge-moves/${operation}/${file}`;

function journal(root, operation) {
  return readFile(root, stateRel(operation, 'journal.jsonl')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function snapshot(root, operation) {
  return [...WATCHED, stateRel(operation, 'journal.jsonl')].map((path) => (exists(root, path) ? readFile(root, path) : null));
}

function refusesBoth(root, operation, code, { git = fakeGit(root), context = OWNER, options } = {}) {
  const before = snapshot(root, operation);
  for (const run of [resumeKnowledgeMove, rollbackKnowledgeMove]) {
    expectMoveError(() => withGitDeps(git.deps, () => run(root, context, { operation }, options)), code);
    assert.deepEqual(snapshot(root, operation), before, 'refusal must not write');
  }
}

test('a record stored under another operation id or path prefix is refused', (t) => {
  const root = buildTree(t);
  const { operationId } = interrupt(root);
  for (const file of ['plan.json', 'journal.jsonl']) {
    writeFile(root, stateRel(OP_ID, file), readFile(root, stateRel(operationId, file)));
  }
  refusesBoth(root, OP_ID, 'state_invalid');
  refusesBoth(root, operationId, 'state_invalid', { options: { pathPrefix: 'tree' } });
});

function setContent(change, content) {
  Object.assign(change, { content, content_hash: sha(content) });
}

function retarget(change, rel, original) {
  Object.assign(change, { path: `.agents/${rel}`, original, expected_revision: sha(original) });
  setContent(change, 'tampered\n');
}

function moveNote(record, rel, original) {
  const create = record.changes.find((c) => c.action === 'create' && c.role === 'document');
  const remove = record.changes.find((c) => c.action === 'delete');
  record.from.path = `.agents/alpha/notes/${rel}`;
  record.from.revision = sha(original);
  record.to.path = `.agents/beta/notes/${rel}`;
  create.path = record.to.path;
  Object.assign(remove, { path: record.from.path, original, expected_revision: sha(original) });
}

function redigest(record) {
  record.plan_id = computeMovePlanDigest({
    pathPrefix: record.path_prefix, areas: record.areas, actor: record.actor, id: record.id,
    from: record.from, to: record.to, snapshotRevision: record.snapshot_revision,
    changes: record.changes.map((c) => ({
      path: c.path, action: c.action, role: c.role, expectedRevision: c.expected_revision, contentHash: c.content_hash,
    })),
    findings: record.findings,
  });
  return record;
}

test('a digest-valid tampered plan cannot reach private, nested, arbitrary or repeated paths', (t) => {
  const root = buildTree(t);
  const { operationId } = interrupt(root);
  const nested = docContent({ id: ID_E, key: 'n', body: 'nested\n' });
  writeFile(root, 'alpha/notes/prompts/secret.md', PRIVATE);
  writeFile(root, 'alpha/notes/cell/charter.md', '# Cell\n');
  writeFile(root, 'alpha/notes/cell/c.md', PRIVATE);
  writeFile(root, 'alpha/sub/notes/n.md', nested);
  const planRel = stateRel(operationId, 'plan.json');
  const original = readFile(root, planRel);
  const link = (r) => r.changes.find((c) => c.path === '.agents/alpha/notes/y.md');
  const nav = (r) => r.changes.find((c) => c.role === 'navigation');
  const create = (r) => r.changes.find((c) => c.action === 'create' && c.role === 'document');
  const cases = [
    ['state_conflict', (r) => retarget(link(r), 'alpha/notes/prompts/secret.md', PRIVATE)],
    ['state_conflict', (r) => retarget(link(r), 'alpha/sub/notes/n.md', nested)],
    ['state_conflict', (r) => retarget(link(r), 'alpha/notes/cell/c.md', PRIVATE)],
    ['state_conflict', (r) => retarget(link(r), 'alpha/preamble.md', PRIVATE)],
    ['state_conflict', (r) => moveNote(r, 'prompts/secret.md', PRIVATE)],
    ['state_conflict', (r) => moveNote(r, 'cell/c.md', PRIVATE)],
    ['state_invalid', (r) => { nav(r).path = '.agents/alpha/notes/other.md'; }],
    ['state_invalid', (r) => { r.changes.push({ ...link(r) }); }],
    ['state_invalid', (r) => { r.changes.push({ ...create(r), path: '.agents/beta/notes/extra.md' }); }],
    ['state_invalid', (r) => { r.changes.find((c) => c.action === 'delete').path = '.agents/alpha/notes/y2.md'; }],
    ['state_invalid', (r) => { r.to.path = '.agents/beta/notes/other.md'; create(r).path = r.to.path; }],
    ['state_invalid', (r) => setContent(create(r), `${create(r).content}injected\n`)],
    ['state_invalid', (r) => setContent(link(r), 'injected\n')],
    ['state_invalid', (r) => setContent(nav(r), `injected\n${nav(r).content}`)],
    ['state_invalid', (r) => setContent(nav(r), `${nav(r).content}injected\n`)],
    ['state_invalid', (r) => setContent(nav(r), nav(r).content.replace(NAVIGATION_END_MARKER, ''))],
    ['state_invalid', (r) => {
      const broken = '```ktav agent-tree-metadata\nformat: 1\n```\n';
      Object.assign(link(r), { original: broken, expected_revision: sha(broken) });
    }],
  ];
  for (const [code, mutate] of cases) {
    const record = JSON.parse(original);
    mutate(record);
    assert.doesNotThrow(() => validatePlanRecord(redigest(record)), 'the record itself stays well formed');
    writeFile(root, planRel, JSON.stringify(record));
    refusesBoth(root, operationId, code);
  }
  writeFile(root, planRel, original);
  const result = withGitDeps(fakeGit(root).deps, () => rollbackKnowledgeMove(root, OWNER, { operation: operationId }));
  assert.equal(result.status, 'rolled_back');
  assert.equal(readFile(root, 'alpha/notes/prompts/secret.md'), PRIVATE);
});

test('a destination inside a nested cell blocks the plan', (t) => {
  const root = buildTree(t);
  writeFile(root, 'alpha/notes/sub/s.md', docContent({ id: ID_E, key: 's', body: 's\n' }));
  writeFile(root, 'beta/notes/sub/charter.md', '# Cell\n');
  const result = previewKnowledgeMove(root, OWNER, { id: ID_E, area: 'alpha', to: 'beta' });
  assert.equal(result.status, 'blocked');
  assert.ok(result.findings.some((f) => f.code === 'destination_conflict'));
});

test('a specialist cannot write a child area through preview, apply, resume or rollback', (t) => {
  const root = buildTree(t);
  writeFile(root, 'alpha/sub/notes/n.md', docContent({ id: ID_E, key: 'n', body: '[x](../../notes/x.md)\n' }));
  const request = { id: ID_A, to: 'alpha/sub' };
  const preview = previewKnowledgeMove(root, ALPHA, request);
  assert.ok(preview.findings.some((f) => f.code === 'incoming_link_forbidden' && f.area === 'alpha/sub'));
  expectMoveError(() => applyKnowledgeMove(root, ALPHA, { ...request, plan: preview.planId }), 'blockers_present');
  assert.equal(exists(root, '_meta/knowledge-moves'), false);
  const { operationId } = interrupt(root, 'alpha/sub');
  refusesBoth(root, operationId, 'forbidden', { context: ALPHA });
});

test('a commit published before its journal row is adopted, never repeated or rolled back', (t) => {
  const root = buildTree(t);
  const git = fakeGit(root);
  const operation = () => readdirSync(join(root, '_meta', 'knowledge-moves'))[0];
  const commit = git.deps.commitSnapshot;
  const intents = [];
  git.deps.commitSnapshot = (area, message) => {
    intents.push(journal(root, operation()).some((r) => r.step === 'git' && r.status === 'intent' && r.area === area));
    return commit(area, message);
  };
  expectMoveError(() => withPublish((path, content) => {
    if (content.includes('"status":"done","area":"beta","note":"committed"')) throw new Error('killed');
  }, () => apply(root, git)), 'state_conflict');
  const operationId = operation();
  assert.deepEqual(intents, [true], 'intent is durable before the commit');
  assert.deepEqual(git.areas(), ['beta']);

  const before = snapshot(root, operationId);
  const rollback = (deps) => () => withGitDeps(deps, () => rollbackKnowledgeMove(root, OWNER, { operation: operationId }));
  expectMoveError(rollback(git.deps), 'git_committed');
  const broken = (gitCell) => ({ ...git.deps, repositoryDeps: { ...git.deps.repositoryDeps, gitCell } });
  const unreadable = broken(() => ({ status: 128, stdout: '' }));
  expectMoveError(rollback(unreadable), 'state_conflict');
  expectMoveError(rollback(broken(() => { throw new Error('git'); })), 'state_conflict');
  expectMoveError(rollback({ ...git.deps, samePath: () => false }), 'state_conflict');
  assert.deepEqual(snapshot(root, operationId), before);

  const resume = (deps) => withGitDeps(deps, () => resumeKnowledgeMove(root, OWNER, { operation: operationId }));
  const unknown = resume(unreadable);
  assert.equal(unknown.status, 'partial');
  assert.equal(unknown.git.reason, 'cannot confirm whether an earlier git commit landed');
  const done = resume(git.deps);
  assert.equal(done.status, 'published');
  assert.equal(done.git.status, 'committed');
  assert.ok(done.git.committed.includes('.agents/beta/notes/x.md'));
  assert.deepEqual(git.areas(), ['beta', 'alpha', 'gamma'], 'one commit per area');
});

test('a partly skipped publication is reported and stays resumable', (t) => {
  const root = buildTree(t);
  const guarded = fakeGit(root, { taskCommitGuards: (area) => (area === 'alpha' ? { result: 'skipped' } : null) });
  const partial = apply(root, guarded);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.git.status, 'partial');
  assert.equal(partial.error.code, 'git_partial');
  assert.equal(projectKnowledgeMoveResult(partial).git.status, 'partial');
  const operation = partial.operationId;
  const rows = journal(root, operation);
  assert.ok(rows.some((r) => r.step === 'git' && r.status === 'failed' && r.area === 'alpha' && r.note === 'skipped'));
  assert.equal(rows.some((r) => r.step === 'complete'), false);

  const resume = (git) => withGitDeps(git.deps, () => resumeKnowledgeMove(root, OWNER, { operation }));
  assert.equal(resume(guarded).status, 'partial');
  const off = resume(fakeGit(root, { cellCommitsMode: () => 'off' }));
  assert.equal(off.status, 'published', 'an owner policy switch ends the operation');
  assert.equal(off.git.status, 'partial');

  const unfinished = journal(root, operation).filter((r) => r.step !== 'complete');
  writeFile(root, stateRel(operation, 'journal.jsonl'), `${unfinished.map((r) => JSON.stringify(r)).join('\n')}\n`);
  assert.equal(resume(fakeGit(root)).status, 'published', 'settled rows never halt a resume again');

  const later = fakeGit(root);
  const before = snapshot(root, operation);
  const again = resume(later);
  assert.equal(again.status, 'published');
  assert.equal(again.git.status, 'partial');
  assert.deepEqual(later.commits, [], 'a completed operation never publishes again');
  assert.deepEqual(snapshot(root, operation), before);
});

test('resume of a completed operation never publishes, even with a git row missing', (t) => {
  const root = buildTree(t);
  const { operationId } = apply(root, fakeGit(root));
  const rows = journal(root, operationId).filter((r) => !(r.step === 'git' && r.area === 'gamma'));
  writeFile(root, stateRel(operationId, 'journal.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const git = fakeGit(root);
  const result = withGitDeps(git.deps, () => resumeKnowledgeMove(root, OWNER, { operation: operationId }));
  assert.equal(result.git.status, 'partial');
  assert.deepEqual(git.commits, []);
});

test('a foreign file with the planned bytes is never taken over after a refused create', (t) => {
  const root = buildTree(t);
  const partial = withPublish((path, content) => {
    if (path === 'beta/notes/x.md') writeFile(root, path, content);
  }, () => apply(root, fakeGit(root)));
  assert.equal(partial.error.code, 'stale_write');
  refusesBoth(root, partial.operationId, 'state_conflict');
  assert.equal(exists(root, 'beta/notes/x.md'), true);
});

test('matching bytes without a journaled intent are refused for create and delete', (t) => {
  const root = buildTree(t);
  const { operationId } = interrupt(root);
  const journalRel = stateRel(operationId, 'journal.jsonl');
  const full = readFile(root, journalRel);
  const rows = journal(root, operationId).filter((r) => r.path !== '.agents/beta/notes/x.md');
  writeFile(root, journalRel, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  refusesBoth(root, operationId, 'state_conflict');
  assert.equal(exists(root, 'beta/notes/x.md'), true);
  writeFile(root, journalRel, full);
  unlinkSync(join(root, 'alpha', 'notes', 'x.md'));
  refusesBoth(root, operationId, 'state_conflict');
});

test('navigation blocks appended to or creating an index keep the authored text', (t) => {
  const root = buildTree(t);
  writeFile(root, 'beta/index.md', '# Beta');
  unlinkSync(join(root, 'alpha', 'index.md'));
  const { operationId } = interrupt(root);
  const planRel = stateRel(operationId, 'plan.json');
  const original = readFile(root, planRel);
  for (const path of ['.agents/alpha/index.md', '.agents/beta/index.md']) {
    const record = JSON.parse(original);
    const nav = record.changes.find((c) => c.path === path);
    setContent(nav, `injected ${nav.content}`);
    writeFile(root, planRel, JSON.stringify(redigest(record)));
    refusesBoth(root, operationId, 'state_invalid');
  }
  writeFile(root, planRel, original);
  const result = withGitDeps(fakeGit(root).deps, () => rollbackKnowledgeMove(root, OWNER, { operation: operationId }));
  assert.equal(result.status, 'rolled_back');
  assert.equal(readFile(root, 'beta/index.md'), '# Beta');
  assert.equal(exists(root, 'alpha/index.md'), false);
});

function nestedTree(t) {
  const root = buildTree(t);
  writeFile(root, 'alpha/notes/a/b.md', docContent({ id: ID_E, key: 'b', body: 'b\n' }));
  const request = { id: ID_E, area: 'alpha', to: 'beta' };
  const plan = previewKnowledgeMove(root, OWNER, request).planId;
  const run = (deps) => withDeps(deps, () => withGitDeps(fakeGit(root).deps, () =>
    applyKnowledgeMove(root, OWNER, { ...request, plan })));
  return { root, run };
}

// Runs `hook` right before the destination sub-directories are created.
function beforeParents(hook) {
  const ensure = knowledgeMoveDeps.ensureSafeDirectories;
  return {
    ensureSafeDirectories: (root, segments, what) => {
      if (what === 'knowledge document directory') hook();
      return ensure(root, segments, what);
    },
  };
}

test('a nested note creates the missing destination directories after its intent', (t) => {
  const { root, run } = nestedTree(t);
  const intents = [];
  const result = run(beforeParents(() => {
    const operation = readdirSync(join(root, '_meta', 'knowledge-moves'))[0];
    intents.push(journal(root, operation).some((r) => r.status === 'intent' && r.path === '.agents/beta/notes/a/b.md'));
  }));
  assert.equal(result.status, 'published');
  assert.deepEqual(intents, [true]);
  assert.equal(exists(root, 'beta/notes/a/b.md'), true);
});

test('a symlink on the destination path is never followed', (t) => {
  const { root, run } = nestedTree(t);
  const outside = tmpRoot(t);
  const result = run(beforeParents(() => symlinkSync(outside, join(root, 'beta', 'notes'), 'junction')));
  assert.equal(result.status, 'partial');
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(exists(root, 'alpha/notes/a/b.md'), true);
});

test('rollback recreates a removed source sub-directory', (t) => {
  const { root, run } = nestedTree(t);
  const partial = run({ syncMarkdownMemory: () => { throw new Error('sync'); } });
  rmdirSync(join(root, 'alpha', 'notes', 'a'));
  const result = withGitDeps(fakeGit(root).deps, () =>
    rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assert.equal(exists(root, 'alpha/notes/a/b.md'), true);
});

test('areas HEAD already holds finish the operation without a commit', (t) => {
  const root = buildTree(t);
  const git = fakeGit(root, { hashBlob: () => '0'.repeat(40) });
  const gitCell = git.deps.repositoryDeps.gitCell;
  git.deps.repositoryDeps.gitCell = (area, args) => (
    args[0] === 'ls-tree' && area === 'alpha' && args.at(-1) === 'notes/x.md'
      ? { status: 0, stdout: '' } : gitCell(area, args));
  const applied = apply(root, git);
  assert.equal(applied.status, 'published');
  assert.deepEqual(applied.git, { policy: 'current', status: 'not_needed', reason: null, committed: [] });
  const rows = journal(root, applied.operationId);
  assert.equal(rows.filter((r) => r.step === 'git' && r.status === 'done' && r.note === 'unchanged').length, 3);
  assert.ok(rows.some((r) => r.step === 'complete'));
  const again = withGitDeps(git.deps, () => resumeKnowledgeMove(root, OWNER, { operation: applied.operationId }));
  assert.equal(again.git.status, 'not_needed');
  assert.deepEqual(git.commits, []);
});
