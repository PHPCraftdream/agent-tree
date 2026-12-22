// Real-git integration tests for the knowledge publication pipeline (§8, #90):
// a temporary project repository with a real git binary, a foreign staged
// change, private _meta data, legacy adoption, a staged-path conflict and its
// retry — exercised through the full service/git publication in a child Node
// process (CI-only: skipped when git is unavailable; never run by this task).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ID_A, ID_B, sha } from './fixtures.js';

const GIT_AVAILABLE = (() => {
  const probe = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  return !probe.error && probe.status === 0;
})();

const SERVICE_URL = new URL(
  '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js',
  import.meta.url,
).href;
const GIT_URL = new URL(
  '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/git.js',
  import.meta.url,
).href;

const CHILD_SCRIPT = [
  "const svc = await import(process.env.KNOWLEDGE_SERVICE_URL);",
  "const git = await import(process.env.KNOWLEDGE_GIT_URL);",
  "git.knowledgeGitDeps.cellCommitsMode = () => 'current';",
  "git.knowledgeGitDeps.taskCommitGuards = () => null;",
  "const result = svc.publishKnowledgeSave(process.env.KNOWLEDGE_ROOT, JSON.parse(process.env.KNOWLEDGE_CONTEXT), JSON.parse(process.env.KNOWLEDGE_REQUEST));",
  "process.stdout.write(JSON.stringify(result));",
].join('\n');

const COORD = { owner: 'coord', agent: 'coord' };

// Pinned commit identity for every git invocation (parent setup and child
// publisher) so the tests never depend on ambient owner/global git config
// and never modify it.
const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'knowledge-test',
  GIT_AUTHOR_EMAIL: 'knowledge-test@example.invalid',
  GIT_COMMITTER_NAME: 'knowledge-test',
  GIT_COMMITTER_EMAIL: 'knowledge-test@example.invalid',
};

function realGitTest(name, fn) {
  return test(name, { skip: GIT_AVAILABLE ? false : 'git binary is not available' }, fn);
}

// setupProject(t): a temp git repository with an initialized HEAD commit, an
// agents root holding a coord area, and a staged foreign change that must
// survive every knowledge publication untouched.
function setupProject(t) {
  const project = mkdtempSync(join(tmpdir(), 'knowledge-pub-real-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const agentsRoot = join(project, '.agents');
  mkdirSync(join(agentsRoot, 'coord', 'notes'), { recursive: true });
  const runGit = (args, opts = {}) => spawnSync('git', args, {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: project, ...GIT_IDENTITY_ENV, ...opts.env },
  });
  const gitOk = (args, opts) => {
    const res = runGit(args, opts);
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res;
  };
  gitOk(['init', '-q']);
  writeFileSync(join(project, 'README.md'), 'owner\n');
  writeFileSync(join(project, 'foreign.txt'), 'base\n');
  gitOk(['add', 'README.md', 'foreign.txt']);
  gitOk(['-c', 'user.name=owner', '-c', 'user.email=owner@example.com', 'commit', '-q', '-m', 'init']);
  writeFileSync(join(project, 'foreign.txt'), 'staged-foreign\n');
  gitOk(['add', 'foreign.txt']);
  return {
    project, agentsRoot, runGit, gitOk,
    headNames: () => gitOk(['show', '--name-only', '--format=', 'HEAD']).stdout.split('\n').filter(Boolean).sort(),
    stagedNames: () => gitOk(['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean),
    commitCount: () => Number(gitOk(['rev-list', '--count', 'HEAD']).stdout.trim()),
    showHead: (path) => gitOk(['show', `HEAD:${path}`]).stdout,
  };
}

function runChild(context, request, rootArg) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
    cwd: rootArg.cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      KNOWLEDGE_ROOT: rootArg.root,
      KNOWLEDGE_SERVICE_URL: SERVICE_URL,
      KNOWLEDGE_GIT_URL: GIT_URL,
      KNOWLEDGE_CONTEXT: JSON.stringify(context),
      KNOWLEDGE_REQUEST: JSON.stringify(request),
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: rootArg.cwd,
      ...GIT_IDENTITY_ENV,
    },
  });
  assert.equal(res.status, 0, `child publisher failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function saveRequest(area, id, key, extra = {}) {
  return { area, id, key, kind: 'note', body: '# Note A\n', expectedRevision: null, ...extra };
}

realGitTest('a clean save commits exactly the document and navigation index, never _meta or foreign staged data', (t) => {
  const s = setupProject(t);
  const result = runChild(COORD, saveRequest('coord', ID_A, 'note-a'), { cwd: s.project, root: s.agentsRoot });
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.deepEqual(result.git, { policy: 'current', status: 'committed', reason: null, committed: ['.agents/coord/notes/note-a.md', '.agents/coord/index.md'] });
  assert.deepEqual(s.headNames(), ['.agents/coord/index.md', '.agents/coord/notes/note-a.md']);
  assert.equal(s.commitCount(), 2);
  assert.equal(s.showHead('foreign.txt'), 'base\n', 'the staged foreign change never entered the commit');
  assert.ok(s.stagedNames().includes('foreign.txt'), 'the foreign staged change stays staged');
  const note = s.showHead('.agents/coord/notes/note-a.md');
  assert.ok(note.includes('# Note A'));
  assert.ok(note.includes('agent-tree-metadata'));
  assert.ok(s.showHead('.agents/coord/index.md').includes('note-a'));
  const tracked = s.gitOk(['ls-files']).stdout;
  assert.ok(!tracked.includes('_meta'), 'no private _meta state is tracked');
  assert.ok(!tracked.includes('knowledge-publication-pending.json'));
  assert.ok(existsSync(join(s.agentsRoot, '_meta', 'markdown-index.json')), 'the snapshot index lives on disk');
  const pending = JSON.parse(readFileSync(join(s.agentsRoot, '_meta', 'knowledge-publication-pending.json'), 'utf8'));
  assert.deepEqual(pending.entries, [], 'the pending intent is cleared after the commit');
});

realGitTest('a staged publication path conflicts, records a pending intent, and the retry commits', (t) => {
  const s = setupProject(t);
  const legacy = '# Legacy\r\nBody\r\n';
  writeFileSync(join(s.agentsRoot, 'coord', 'notes', 'staged.md'), legacy);
  s.gitOk(['add', '.agents/coord/notes/staged.md']);
  const request = saveRequest('coord', ID_B, 'staged', { body: undefined, expectedRevision: sha(legacy) });
  delete request.body;

  const conflicted = runChild(COORD, request, { cwd: s.project, root: s.agentsRoot });
  assert.equal(conflicted.status, 'partial');
  assert.equal(conflicted.partial, true);
  assert.deepEqual(conflicted.git, { policy: 'current', status: 'conflict', reason: 'the git index already holds staged changes for a publication path', committed: [] });
  assert.equal(s.commitCount(), 1, 'no commit on conflict');
  const staged = s.stagedNames();
  assert.ok(staged.includes('foreign.txt'));
  assert.ok(staged.includes('.agents/coord/notes/staged.md'));
  const adopted = readFileSync(join(s.agentsRoot, 'coord', 'notes', 'staged.md'), 'utf8');
  assert.ok(adopted.includes(ID_B), 'legacy adoption recorded the metadata in the worktree');
  const pending = JSON.parse(readFileSync(join(s.agentsRoot, '_meta', 'knowledge-publication-pending.json'), 'utf8'));
  assert.equal(pending.entries.length, 1);
  assert.deepEqual(pending.entries[0].files.map((file) => file.path), ['.agents/coord/notes/staged.md', '.agents/coord/index.md']);
  for (const file of pending.entries[0].files) assert.match(file.contentHash, /^[0-9a-f]{64}$/);

  s.gitOk(['reset', '-q', '--', '.agents/coord/notes/staged.md']);
  assert.deepEqual(s.stagedNames(), ['foreign.txt'], 'only the publication path was unstaged');
  const retry = runChild(COORD, request, { cwd: s.project, root: s.agentsRoot });
  assert.equal(retry.status, 'published');
  assert.equal(retry.partial, false);
  assert.equal(retry.document.action, 'none');
  assert.equal(retry.navigation.action, 'none');
  assert.equal(retry.index.status, 'unchanged');
  assert.deepEqual(retry.git, { policy: 'current', status: 'committed', reason: null, committed: ['.agents/coord/notes/staged.md', '.agents/coord/index.md'] });
  assert.equal(s.commitCount(), 2);
  assert.deepEqual(s.headNames(), ['.agents/coord/index.md', '.agents/coord/notes/staged.md']);
  assert.equal(s.showHead('foreign.txt'), 'base\n');
  assert.ok(s.stagedNames().includes('foreign.txt'), 'the staged foreign change survives the retry');
  const committedNote = s.showHead('.agents/coord/notes/staged.md');
  assert.ok(committedNote.includes(ID_B));
  assert.ok(committedNote.includes('# Legacy\r\nBody\r\n'), 'the legacy body bytes are preserved');
  const cleared = JSON.parse(readFileSync(join(s.agentsRoot, '_meta', 'knowledge-publication-pending.json'), 'utf8'));
  assert.deepEqual(cleared.entries, []);
});

realGitTest('a publication whose agents root is not the bound project tree refuses git without committing', (t) => {
  const s = setupProject(t);
  const otherRoot = mkdtempSync(join(tmpdir(), 'knowledge-pub-other-'));
  t.after(() => rmSync(otherRoot, { recursive: true, force: true }));
  mkdirSync(join(otherRoot, 'coord', 'notes'), { recursive: true });
  const before = s.commitCount();
  const result = runChild(COORD, saveRequest('coord', ID_B, 'note-b', { body: '# Note B\n' }), { cwd: s.project, root: otherRoot });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.git, { policy: null, status: 'failed', reason: 'agents root is not the bound project tree; git publication refused', committed: [] });
  assert.equal(s.commitCount(), before, 'no commit was created in the project repository');
  assert.deepEqual(s.stagedNames(), ['foreign.txt']);
  assert.equal(existsSync(join(otherRoot, '_meta', 'knowledge-publication-pending.json')), false, 'no pending intent is stored outside the bound tree');
});
