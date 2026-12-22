// Task-mode branches of views/display/tasks.js via the REAL engine CLI: task open commits NOTHING (records --track), `task done` commits exactly the task's own paths with truthful stderr; refusals of --track die before any brief write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto'; import { join } from 'node:path';
import { tmpdir } from 'node:os'; import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot, writeKtavTreeConfig } from '../../helpers/lifecycle/fixture.js'; import { closeFlags } from '../../helpers/lifecycle/task-close.js';
import { createScriptedGit, captureNotes, ownerGit, makeTreeChain, normalizeFixture, PUB } from '../../fixtures/task-commits-helpers.js';

function setup(mode) {
  const root = sandbox('agent-tree-task-cli-');
  const engine = join(root, 'engine'); // owner's shell: AGENT_TREE_CALLER scrubbed (same as shared-git.test.js)
  const env = { ...process.env }; delete env.AGENT_TREE_CALLER;
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), `export const name = 'stub';
export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];
export function timeoutMs() { return 5000; }
export function call({ resumeSessionId }) {
  return { isError: false, result: resumeSessionId ? 'stub resumed' : 'stub born', sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };
}
`);
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  writeKtavTreeConfig(agents, { portable: { cell_commits: mode } });
  const owner = (args) => ownerGit(project, args);
  assert.equal(owner(['init', '-q']).status, 0);
  writeFileSync(join(project, '.git', 'info', 'exclude'), 'checkpoint.md\n'); // the close checkpoint stays outside these commit assertions
  writeFileSync(join(project, 'README.md'), 'owner\n');
  assert.equal(owner(['add', 'README.md']).status, 0);
  assert.equal(owner(['commit', '-q', '-m', 'owner init']).status, 0);
  const run = (args, input = '') => spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
    ...(args[1] === 'done' ? closeFlags(agents, args[2]) : []), '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8', windowsHide: true, env });
  const git = (args) => owner(args);
  const commitCount = () => Number(git(['rev-list', '--count', 'HEAD']).stdout.trim());
  return { run, git, project, agents, engine, commitCount };
}

function birthCell(t, address) {
  const out = t.run(['new', address, '--role', 'tester', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
}

test('cell_commits=task: task open commits nothing but records --track; done commits brief + tracked file', () => {
  const t = setup('task');
  birthCell(t, 'root');
  mkdirSync(join(t.agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'notes', 'real.md'), 'v0\n');
  const before = t.commitCount();
  const sha = createHash('sha256').update(readFileSync(join(t.agents, 'root', 'notes', 'real.md'))).digest('hex');
  const opened = t.run(['task', 'open', 'root', '--slug', 'alpha', '--track', `notes/real.md@${sha}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  assert.ok(name, `stdout should name the brief, got: ${opened.stdout}`);
  assert.match(opened.stderr, /tracking notes\/real\.md/, 'the open stderr names the bound file');
  assert.equal(t.commitCount(), before, 'task open creates NO commit in task mode');
  const store = JSON.parse(readFileSync(join(t.agents, '_meta', 'root', 'task-tracking.json'), 'utf8'));
  assert.deepEqual(store.tasks[name], [{ path: 'notes/real.md', sha256: sha, pinned: true }]);

  writeFileSync(join(t.agents, 'root', 'notes', 'real.md'), 'v1\n');
  writeFileSync(join(t.agents, 'root', 'notes', 'user.md'), 'user\n');
  const finalSha = createHash('sha256').update('v1\n').digest('hex');
  const done = t.run(['task', 'done', 'root', name, '--confirm', `notes/real.md@${finalSha}`], 'report body');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^tasks/done/${name}$`, 'm'));
  assert.match(done.stderr, /\[task done: root \| .* \| committed \(cell_commits=task: brief, report and tracked files\)\]/);
  assert.match(done.stderr, /uncommitted, not bound to this task: .*notes\/user\.md/, 'the unbound leftover is named');
  const doneShow = t.git(['show', '--name-only', '--format=%s', 'HEAD']).stdout;
  assert.match(doneShow, new RegExp(`task done: ${name}`));
  assert.deepEqual(doneShow.split('\n').slice(1).filter(Boolean).sort(), [`.agents/root/notes/real.md`, `.agents/root/tasks/done/${name}`],
    'exactly the done brief and the CONFIRMED tracked file');
  assert.equal(t.commitCount(), before + 1, 'exactly one close commit');
});

test('cell_commits=task: a changed tracked file WITHOUT --confirm stays uncommitted at close', () => {
  const t = setup('task');
  birthCell(t, 'root');
  mkdirSync(join(t.agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'notes', 'unc.md'), 'v0\n');
  const pin = createHash('sha256').update('v0\n').digest('hex');
  const opened = t.run(['task', 'open', 'root', '--slug', 'unconf', '--track', `notes/unc.md@${pin}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(t.agents, 'root', 'notes', 'unc.md'), 'v1\n');
  const done = t.run(['task', 'done', 'root', name], 'report body');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /committed \(cell_commits=task: brief and report\)/, 'only the brief commits');
  assert.match(done.stderr, new RegExp(`unconfirmed by the close, kept uncommitted .*notes\\/unc\\.md`));
  assert.match(done.stderr, /pass --confirm notes\/unc\.md@[0-9a-f]{64} to commit it/);
  const show = t.git(['show', '--name-only', '--format=']).stdout;
  assert.doesNotMatch(show, /notes\/unc\.md/, 'the unconfirmed note is in NO commit');
  const store = JSON.parse(readFileSync(join(t.agents, '_meta', 'root', 'task-tracking.json'), 'utf8'));
  assert.equal(store.tasks[name][0].contested, true, 'the binding is retained contested-unconfirmed');
  // The wrong-hash refusal runs on a FRESH task (a closed brief cannot be re-closed), pinned to the current bytes.
  const pinV1 = createHash('sha256').update('v1\n').digest('hex');
  const opened2 = t.run(['task', 'open', 'root', '--slug', 'unconf2', '--track', `notes/unc.md@${pinV1}`], 'brief two');
  assert.equal(opened2.status, 0, opened2.stderr);
  const name2 = opened2.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(t.agents, 'root', 'notes', 'unc.md'), 'v2\n');
  const done2 = t.run(['task', 'done', 'root', name2, '--confirm', `notes/unc.md@${pin}`], 'report two');
  assert.equal(done2.status, 0, done2.stderr);
  assert.match(done2.stderr, /the confirmed hash does not match the current content of notes\/unc\.md \(it hashes to [0-9a-f]{64}\)/);
  assert.match(done2.stderr, /committed \(cell_commits=task: brief and report\)/);
});

test('cell_commits=task: a real ref-lock failure prints NOT committed, and the next close retries', () => {
  const t = setup('task');
  birthCell(t, 'root');
  mkdirSync(join(t.agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'notes', 'two.md'), 'v0\n');
  const pin2 = createHash('sha256').update(readFileSync(join(t.agents, 'root', 'notes', 'two.md'))).digest('hex');
  const opened = t.run(['task', 'open', 'root', '--slug', 'gamma', '--track', `notes/two.md@${pin2}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(t.agents, 'root', 'notes', 'two.md'), 'v1\n');
  const final2 = createHash('sha256').update('v1\n').digest('hex');
  const branch = t.git(['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  mkdirSync(join(t.project, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(t.project, '.git', 'refs', 'heads', `${branch}.lock`), 'held\n');
  const done = t.run(['task', 'done', 'root', name, '--confirm', `notes/two.md@${final2}`], 'report body');
  assert.equal(done.status, 0, 'a failed commit is loud but NOT fatal');
  assert.match(done.stderr, /NOT committed \(/);
  assert.match(done.stderr, /the next task close of this cell retries it/);
  const pendingPath = join(t.agents, '_meta', 'root', 'pending-task-commits.json');
  const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
  assert.deepEqual(pending.commits.map((c) => c.message), [`task done: ${name}`]);
  assert.equal(pending.commits[0].spec.length, 2, 'done brief + tracked file');
  assert.ok(pending.commits[0].spec.some((p) => p.endsWith(`done/${name}`)) && pending.commits[0].spec.includes('notes/two.md'));
  const dirty = t.git(['status', '--porcelain', '--untracked-files=all']).stdout;
  assert.match(dirty, new RegExp(`tasks/done/${name}`), 'the files stay uncommitted on disk');
  rmSync(join(t.project, '.git', 'refs', 'heads', `${branch}.lock`));
  // A second task's close retries the pending with its ORIGINAL message.
  const second = t.run(['task', 'open', 'root', '--slug', 'delta'], 'second brief');
  assert.equal(second.status, 0, second.stderr);
  const name2 = second.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  const done2 = t.run(['task', 'done', 'root', name2], 'second report');
  assert.equal(done2.status, 0, done2.stderr);
  assert.match(done2.stderr, /retried pending commits: 1/);
  const log = t.git(['log', '--format=%s']).stdout;
  assert.match(log, new RegExp(`task done: ${name}`), 'the original pending message landed');
  assert.match(log, new RegExp(`task done: ${name2}`));
  assert.equal(JSON.parse(readFileSync(pendingPath, 'utf8')).commits.length, 0, 'the pending store is emptied');
  assert.equal(t.git(['rev-list', '--count', 'HEAD']).stdout.trim(), '3', 'owner + pending + delta: no empty commits');
});

test('task open refuses a bad --track path with exit 1 and writes NO brief', () => {
  const t = setup('task');
  birthCell(t, 'root');
  const refused = t.run(['task', 'open', 'root', '--slug', 'nope', '--track', 'notes/nope.md'], 'brief body');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--track "notes\/nope\.md" refused/);
  assert.equal(refused.stdout.trim(), '', 'no brief path is printed');
  const tasksDir = join(t.agents, 'root', 'tasks');
  const briefs = existsSync(tasksDir) ? readdirSync(tasksDir).filter((f) => f.endsWith('.md')) : [];
  assert.deepEqual(briefs, [], 'no brief was written at all');
  assert.equal(existsSync(join(t.agents, '_meta', 'root', 'task-tracking.json')), false);
});

test('cell_commits=current: the same commands keep the whole-cell behavior and wording', () => {
  const t = setup('current');
  birthCell(t, 'root');
  const before = t.commitCount();
  const opened = t.run(['task', 'open', 'root', '--slug', 'beta'], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  assert.ok(name, opened.stdout);
  assert.equal(t.commitCount(), before + 1, 'current mode: task open still commits');
  assert.match(t.git(['show', '--name-only', '--format=%s', 'HEAD']).stdout, /task open: /);
  const done = t.run(['task', 'done', 'root', name], 'report body');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /committed to the project repository/);
  assert.doesNotMatch(done.stderr, /cell_commits=task/);
});

test('cell_commits=task inside a LINKED worktree: that worktree\'s HEAD advances, bytes byte-equal, no reverse staged diff, main index untouched', () => {
  const t = setup('task');
  birthCell(t, 'root');
  const wt = join(t.project, '..', 'linked-wt');
  assert.equal(t.git(['branch', 'wt-branch']).status, 0);
  const added = spawnSync('git', ['worktree', 'add', wt, 'wt-branch'], { cwd: t.project, encoding: 'utf8', windowsHide: true });
  assert.equal(added.status, 0, `git worktree add failed: ${added.stderr}`);
  const wtAgents = join(wt, '.agents');
  writeKtavTreeConfig(wtAgents, { portable: { cell_commits: 'task' } });
  mkdirSync(join(wtAgents, '_meta', 'root'), { recursive: true }); mkdirSync(join(wtAgents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(wtAgents, '_meta', 'root', 'passport.json'), '{}\n');
  writeFileSync(join(wtAgents, 'root', 'notes', 'real.md'), 'v0\n');
  const wenv = { ...process.env }; delete wenv.AGENT_TREE_CALLER;
  const wrun = (args, input = '') => spawnSync(process.execPath, [join(t.engine, 'agent-tree.js'), ...args,
    ...(args[1] === 'done' ? closeFlags(wtAgents, args[2]) : []), '--cwd', wt, '--agents-root', wtAgents], { input, encoding: 'utf8', windowsHide: true, env: wenv });
  const wsha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const opened = wrun(['task', 'open', 'root', '--slug', 'wt', '--track', `notes/real.md@${wsha(join(wtAgents, 'root', 'notes', 'real.md'))}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(wtAgents, 'root', 'notes', 'real.md'), 'v1\n');
  const done = wrun(['task', 'done', 'root', name, '--confirm', `notes/real.md@${createHash('sha256').update('v1\n').digest('hex')}`], 'report body');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /committed \(cell_commits=task: brief, report and tracked files\)/);
  const wgit = (args) => spawnSync('git', args, { cwd: wt, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(t.git(['log', '--format=%s', 'wt-branch']).stdout.trim().split('\n'), ['task done: ' + name, 'owner init'], 'the close commit landed on the worktree\'s branch');
  const show = wgit(['show', 'HEAD:.agents/root/notes/real.md']).stdout;
  assert.equal(show, 'v1\n', 'the published blob byte-equals the confirmed content (run IN the worktree)');
  const author = wgit(['log', '-1', '--format=%an|%ae']).stdout.trim();
  assert.equal(author, 'root|root@agent-tree.local', 'the commit is authored as the node address (identity pin)');
  const staged = wgit(['diff', '--cached', '--name-only']).stdout;
  assert.equal(staged.includes('.agents/root/'), false, 'no reverse staged diff inside the worktree');
  assert.equal(t.git(['diff', '--cached', '--name-only']).stdout.includes('linked'), false, 'the MAIN worktree\'s index is untouched');
  t.git(['worktree', 'remove', '--force', wt]);
  t.git(['branch', '-D', 'wt-branch']);
});

test('task close preserves every foreign tree entry (sibling + nested cells) via the prepared-index install', () => {
  const t = setup('task');
  birthCell(t, 'root');
  mkdirSync(join(t.agents, 'other', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'other', 'notes', 'sib.md'), 'sibling\n');
  mkdirSync(join(t.agents, 'root', 'kid'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'kid', 'charter.md'), '# kid\n');
  assert.equal(t.git(['add', '.agents/other/notes/sib.md', '.agents/root/kid/charter.md']).status, 0);
  assert.equal(t.git(['commit', '-q', '-m', 'foreign cells']).status, 0);
  writeFileSync(join(t.project, 'staged.txt'), 'staged\n');
  assert.equal(t.git(['add', 'staged.txt']).status, 0);
  mkdirSync(join(t.agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'notes', 'clean.md'), 'c0\n');
  const pin = createHash('sha256').update('c0\n').digest('hex');
  const opened = t.run(['task', 'open', 'root', '--slug', 'tree', '--track', `notes/clean.md@${pin}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(t.agents, 'root', 'notes', 'clean.md'), 'worked\n');
  const done = t.run(['task', 'done', 'root', name, '--confirm', `notes/clean.md@${createHash('sha256').update('worked\n').digest('hex')}`], 'report body');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /committed \(cell_commits=task: brief, report and tracked files\)/);
  // R1: every foreign entry survives byte-for-byte; the staged foreign file stays staged; our diff is exact.
  assert.equal(t.git(['show', 'HEAD:README.md']).stdout, 'owner\n');
  assert.equal(t.git(['show', 'HEAD:.agents/other/notes/sib.md']).stdout, 'sibling\n');
  assert.equal(t.git(['show', 'HEAD:.agents/root/kid/charter.md']).stdout, '# kid\n');
  assert.equal(t.git(['show', 'HEAD:.agents/root/notes/clean.md']).stdout, 'worked\n');
  const staged = t.git(['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean);
  assert.deepEqual(staged, ['staged.txt']);
  assert.deepEqual(t.git(['diff', 'HEAD~1', 'HEAD', '--name-only']).stdout.split('\n').filter(Boolean).sort(), ['.agents/root/notes/clean.md', `.agents/root/tasks/done/${name}`].sort());
  const published = t.git(['rev-parse', 'HEAD:.agents/root/notes/clean.md']).stdout.trim();
  assert.equal(t.git(['ls-files', '-s', '.agents/root/notes/clean.md']).stdout.trim().split(' ')[1], published);
  writeFileSync(join(t.agents, 'root', 'notes', 'clean.md'), 'drift after close\n');
  assert.match(t.git(['diff', '--name-only']).stdout, /notes\/clean\.md/, 'post-close drift shows as unstaged');
  assert.equal(t.git(['diff', '--cached', '--name-only']).stdout.includes('notes/clean.md'), false, 'no worktree re-read staged the drift');
});
function pinClose(t, slug, rel, v0, v1, { birth = true } = {}) {
  if (birth) birthCell(t, 'root');
  mkdirSync(join(t.agents, 'root', rel.split('/')[0]), { recursive: true });
  writeFileSync(join(t.agents, 'root', ...rel.split('/')), v0);
  const pin = createHash('sha256').update(v0).digest('hex');
  const opened = t.run(['task', 'open', 'root', '--slug', slug, '--track', `${rel}@${pin}`], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  writeFileSync(join(t.agents, 'root', ...rel.split('/')), v1); // the agent edits after open: H7 confirm of the new bytes
  const done = t.run(['task', 'done', 'root', name, '--confirm', `${rel}@${createHash('sha256').update(v1).digest('hex')}`], 'report body');
  return { t, name, done };
}
function openOnly(t, slug) {
  birthCell(t, 'root');
  const opened = t.run(['task', 'open', 'root', '--slug', slug], 'brief body');
  assert.equal(opened.status, 0, opened.stderr);
  const name = opened.stdout.trim().match(/^tasks\/(.+\.md)$/m)?.[1];
  // The owner TRACKS the pre-move brief path: owner-commit it first, so the close's removal must de-index it.
  assert.equal(t.git(['add', `.agents/root/tasks/${name}`]).status, 0);
  assert.equal(t.git(['commit', '-q', '-m', 'brief tracked']).status, 0);
  return { name, done: t.run(['task', 'done', 'root', name], 'report body') };
}

test('task close normalizes CRLF through a root AND a NESTED .gitattributes (cell-relative --path)', () => {
  const t = setup('task');
  birthCell(t, 'root');
  writeFileSync(join(t.project, '.gitattributes'), '*.md text\n');
  // The nested rule lives IN the cell: a repo-root-relative --path would double the path and miss it.
  writeFileSync(join(t.agents, 'root', '.gitattributes'), 'notes/*.md text\n');
  assert.equal(t.git(['add', '.gitattributes']).status + t.git(['commit', '-q', '-m', 'attributes']).status, 0);
  const { done } = pinClose(t, 'crlf', 'notes/crlf.md', 'a\r\nb\r\n', 'a\r\nb\r\nv1\r\n', { birth: false });
  assert.ok(done.status === 0 && /committed \(cell_commits=task: brief, report and tracked files\)/.test(done.stderr), done.stderr);
  assert.equal(t.git(['show', 'HEAD:.agents/root/notes/crlf.md']).stdout, 'a\nb\nv1\n', 'the published blob is exactly the normalized content (no CR byte)');
  assert.equal(t.git(['status', '--porcelain', '--', '.agents/root/notes/crlf.md']).stdout.trim(), '', 'the index entry matches the filtered worktree: no phantom diff');
  const { done: done2 } = pinClose(t, 'nested', 'notes/nested.md', 'x\r\ny\r\n', 'x\r\nv2\r\n', { birth: false });
  assert.equal(done2.status, 0, done2.stderr);
  assert.equal(t.git(['show', 'HEAD:.agents/root/notes/nested.md']).stdout, 'x\nv2\n', 'the nested .gitattributes applied: CRLF published as LF');
  assert.equal(t.git(['status', '--porcelain', '--', '.agents/root/notes/nested.md']).stdout.trim(), '');
});

test('task close preserves an owner-staged CYRILLIC file verbatim through the close (-z capture, raw names)', () => {
  const t = setup('task');
  birthCell(t, 'root');
  mkdirSync(join(t.agents, 'root', 'notes'), { recursive: true });
  writeFileSync(join(t.agents, 'root', 'notes', 'заметка.md'), 'kept\n');
  assert.equal(t.git(['add', '.agents/root/notes/заметка.md']).status + t.git(['commit', '-q', '-m', 'cy']).status, 0);
  const before = t.git(['ls-files', '-s', '-z']).stdout;
  const done = pinClose(t, 'cy', 'notes/cy.md', 'a\r\nb\r\n', 'a\r\nb\r\nv1\r\n', { birth: false }).done;
  assert.ok(done.status === 0 && /committed/.test(done.stderr), done.stderr);
  const after = t.git(['ls-files', '-s', '-z']).stdout;
  const entry = (out) => out.split('\0').find((l) => l.endsWith('\t.agents/root/notes/заметка.md'));
  assert.ok(after.includes('заметка.md') && entry(after) === entry(before) && entry(after).length > 0,
    'the Cyrillic name stays RAW (unquoted) and the owner-staged index entry is byte-identical before/after the close');
});

test('task close aligns the index for a REMOVED brief: plain cell-relative --force-remove (no pathspec magic)', () => {
  const t = setup('task');
  const { name, done } = openOnly(t, 'rm');
  assert.match(done.stderr, /committed/);
  assert.ok(t.git(['ls-files', '--', `.agents/root/tasks/${name}`]).stdout.trim() === '', 'the removal alignment took the tracked pre-move brief out of the index');
  assert.ok(!t.git(['diff', '--cached', '--name-only']).stdout.includes(`tasks/${name}`), 'no staged diff remains for the removed brief');
  assert.equal(existsSync(join(t.agents, 'root', 'tasks', name)), false, 'the pre-move brief is truly gone from the worktree (the removal was proven, not assumed)');
  assert.notEqual(t.git(['cat-file', '-e', `HEAD:.agents/root/tasks/${name}`]).status, 0, 'HEAD no longer has the pre-move brief');
});

test('task close publishes a BINARY blob (NUL byte) byte-exactly (stdinB64 route)', () => {
  const t = setup('task');
  const v1 = Buffer.from([0x61, 0x00, 0xff, 0x62, 0x0a]);
  const v2 = Buffer.concat([v1, Buffer.from([0x01])]); // the agent appends a control byte
  const { done } = pinClose(t, 'bin', 'notes/bin.md', v1, v2);
  assert.equal(done.status, 0, done.stderr);
  const shown = spawnSync('git', ['show', 'HEAD:.agents/root/notes/bin.md'], { cwd: t.project, encoding: 'buffer', windowsHide: true }).stdout;
  assert.ok(shown.equals(v2), 'the published blob is the EXACT byte sequence, NUL and 0xff included');
});
// ---------- in-process scripted branch coverage of the task publisher ----------
const ibase = mkdtempSync(join(tmpdir(), 'agent-tree-task-cli-ip-')), iproj = join(ibase, 'project'), iagents = join(iproj, '.agents');
for (const d of ['ip/notes', 'ip/tasks/done']) mkdirSync(join(iagents, d), { recursive: true });
mkdirSync(join(iproj, '.git'), { recursive: true });
writeKtavTreeConfig(iagents, { portable: { cell_commits: 'task' } });
const cliArgv = process.argv; process.argv = ['node', 'task-commits-cli-ip', 'status', '--agents-root', iagents, '--cwd', iproj];
const { commitTaskCell, commitTaskSnapshot, buildTaskEntries, repositoryDeps, resetGitNotes,
  clearCellGitOrphanSuspected, setTaskCommitDeps, bindTaskFiles } = await import('../../../../skills/agent-new/assets/lib/foundation/git.js');
const ipRealGitCell = repositoryDeps.gitCell; const ipRealProjectDir = repositoryDeps.projectDir;
const IDX = join(iproj, '.git', 'index'), LOCK = join(iproj, '.git', 'index.lock');
const ipIndex = () => writeFileSync(IDX, 'base\n'); // the real-index base bytes the prepare copies
const ipSafe = { 'check-ignore': { status: 1 } };
let ipCalls = [];
const ipScriptedGit = createScriptedGit({
  repositoryDeps, realGitCell: ipRealGitCell, proj: iproj,
  delegateUnscripted: false, // this harness answers EVERY git call itself
  headDiffFallback: { status: 1 },
  onCall: (args) => ipCalls.push(args),
});
function ipScripted(script) { ipCalls = []; ipScriptedGit({ ...PUB, ...script }); return ipCalls; }
const B = () => Buffer.from('a\n'); const ROOT = 'a'.repeat(40);
const chain = makeTreeChain({ rootId: ROOT, blobId: 'h'.repeat(40), prefix: ['.agents', 'ip'] });
const heldBy = (rel) => `100644 ${'h'.repeat(40)} 0\t.agents/ip/${rel}\0`; // -z: NUL-terminated raw entries
const ipOurs = (rel, blobId = 'b'.repeat(40), mode = '100644') => `${mode} ${blobId} 0\t.agents/ip/${rel}\0`;
let snapCalls = [];
const snapshot = (script, entries) => { ipIndex(); // default: a real index file + a prepared listing (our adds in, removals out)
  if (script.prepared === undefined) {
    const blobId = (normalizeFixture(script['hash-object'] ?? {}).stdout ?? 'b'.repeat(40)).trim();
    const captureText = typeof script.capture === 'string' ? script.capture : (script.capture?.stdout ?? '');
    const base = captureText.split('\0').filter((l) => l.trim() && !entries.some((e) => e.remove && l.endsWith(`\t.agents/ip/${e.path}`))).join('\0');
    script = { ...script, prepared: (base ? `${base}\0` : '') + entries.filter((e) => !e.remove)
      .map((e) => ipOurs(e.path, blobId, e.mode ?? '100644')).join('') };
  }
  snapCalls = ipScripted(script); resetGitNotes();
  return commitTaskSnapshot('ip', 'm', entries, { fnName: 'test' });
};
test('ip task-tree: an empty tree-entry name throws corrupt; control-char and own-path non-UTF-8 names refuse before any write', () => {
  const calls = ipScripted({ [`ls-tree -z --full-tree ${ROOT}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\t\0` } }); resetGitNotes();
  let out = commitTaskSnapshot('ip', 'm', [{ path: 'x.md', blob: B() }], { fnName: 'test' });
  assert.ok(out.result === 'failed' && /a tree entry name is corrupt/.test(out.reason) && calls.some((a) => a[0] === 'commit-tree' || a[0] === 'update-ref') === false, 'the corrupt name throws before git mktree runs: ' + JSON.stringify(out) + JSON.stringify(calls));
  out = snapshot({ [`ls-tree -z --full-tree ${ROOT}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\tctl\u0001name\0` } }, [{ path: 'x.md', blob: B() }]); assert.equal(out.refused, true, 'a control character in a foreign name is the UTF-8 refusal');
  out = snapshot({}, [{ path: 'bad\uFFFD.md', blob: B() }]); assert.equal(out.refused, true, 'our OWN path is screened too');
});
test('ip publication basics: capture failure is infra; staged==HEAD publishes; explicit mode via cacheinfo; force-remove operand; mid-path non-tree predecessors refuse', () => {
  let out = snapshot({ ...PUB, capture: { status: 128, stderr: 'fatal: bad index' } }, [{ path: 'x.md', blob: B() }]);
  assert.ok(out.result === 'failed' && /git could not read the index for publication/.test(out.reason) && !snapCalls.some((a) => a[0] === 'update-ref'), 'capture failure: infrastructure, nothing published');
  out = snapshot({ ...PUB, ...chain('k.md'), capture: heldBy('k.md') }, [{ path: 'k.md', blob: Buffer.from('same\n') }]);
  assert.equal(out.result, 'committed', 'staged == HEAD entry: the close may publish it');
  out = snapshot({ ...PUB, ...chain('sh.sh'), capture: heldBy('sh.sh') }, [{ path: 'sh.sh', blob: B(), mode: '100755' }]);
  assert.ok(out.result === 'committed' && snapCalls.some((a) => a[0] === 'update-index' && a[3] === `100755,${'b'.repeat(40)},.agents/ip/sh.sh`), 'the explicit mode is published via cacheinfo');
  out = snapshot({ ...PUB, ...chain('rm.md'), capture: heldBy('rm.md') }, [{ path: 'rm.md', remove: true }]);
  assert.deepEqual(snapCalls.find((a) => a[0] === 'update-index'), ['update-index', '--force-remove', 'rm.md'], 'the removal commits and update-index takes literal file operands (git cwd is the cell): no pathspec magic, cell-relative path');
  out = snapshot({ [`ls-tree -z --full-tree ${ROOT}`]: { status: 0, stdout: `040000 tree ${'d'.repeat(40)}\t.agents\0` }, [`ls-tree -z --full-tree ${'d'.repeat(40)}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\tip\0` } }, [{ path: 'sub/x.md', blob: B() }]);
  assert.ok(out.refused === true && /\.agents\/ip conflicts with an existing non-tree entry/.test(out.reason), 'a blob where our path descends is foreign content: refusal');
  out = snapshot({ [`ls-tree -z --full-tree ${ROOT}`]: { status: 0, stdout: `040000 tree ${'d'.repeat(40)}\t.agents\0` }, [`ls-tree -z --full-tree ${'d'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'e'.repeat(40)}\tip\0` }, [`ls-tree -z --full-tree ${'e'.repeat(40)}`]: { status: 0, stdout: `040000 tree ${'f'.repeat(40)}\tsub\0` } }, [{ path: 'sub', blob: B() }]);
  assert.ok(out.refused === true && /refusing to replace the existing tree at \.agents\/ip\/sub/.test(out.reason), 'publishing a blob over a HEAD directory would DELETE the subtree: refusal');
  out = snapshot({ [`ls-tree -z --full-tree ${ROOT}`]: { status: 0, stdout: `100644 blob ${'b'.repeat(40)}\te.md\0` }, mktree: { status: 0, stdout: ROOT } }, [{ path: 'e.md', blob: Buffer.from('same bytes\n') }]); assert.ok(out.refused === true && /nothing would change/.test(out.reason), 'assembling HEAD\'s exact tree must not become an empty commit');
});
test('ip publication ownership: a busy index (wx EEXIST) is PENDING, not a refusal; stale prepare refuses after 2 attempts', () => {
  let bad = snapshot({ 'rev-parse --absolute-git-dir': { status: 128, stderr: 'fatal: boom' } }, [{ path: 'x.md', blob: B() }]);
  assert.ok(bad.result === 'failed' && /git could not report the git directory/.test(bad.reason), 'rev-parse failure is infrastructure');
  writeFileSync(LOCK, 'held\n');
  try {
    const calls = ipScripted({ ...PUB, ...chain('x.md'), capture: heldBy('x.md'), prepared: heldBy('x.md') + ipOurs('x.md') }); resetGitNotes();
    const out = commitTaskSnapshot('ip', 'm', [{ path: 'x.md', blob: B() }], { fnName: 'test' });
    assert.ok(out.result === 'failed' && out.refused === undefined && out.undetermined === undefined && /the index is locked by another git process/.test(out.reason) && !calls.some((a) => a[0] === 'update-ref'), 'wx EEXIST: TEMPORARILY busy → PENDING, nothing published');
    assert.equal(readdirSync(join(iproj, '.git')).filter((f) => f.startsWith('agent-tree-prepared-index-')).length, 0, 'the copy is removed');
  } finally { rmSync(LOCK); }
  const real = repositoryDeps.readFile; let reads = 0;
  repositoryDeps.readFile = (p) => (String(p) === IDX ? Buffer.from((++reads % 2) ? 'base\n' : 'moved\n') : real(p));
  try {
    snapshot({ ...PUB, ...chain('x.md'), capture: heldBy('x.md') }, [{ path: 'x.md', blob: B() }]);
    const out2 = commitTaskSnapshot('ip', 'm', [{ path: 'x.md', blob: B() }], { fnName: 'test' });
    assert.ok(out2.refused === true && /refusing to publish an update based on a stale index/.test(out2.reason), 'both prepare attempts re-check the bytes, then refuse (no pending)');
  } finally { repositoryDeps.readFile = real; }
});
test('ip publication failures: a prepared update-index failure is infra (no update-ref, index untouched); rename failure is committed+unaligned', () => {
  const out = snapshot({ ...PUB, ...chain('x.md'), capture: heldBy('x.md'), 'update-index': { status: 128, stderr: "fatal: Unable to create 'x/.git/index.lock': File exists" } }, [{ path: 'x.md', blob: B() }]);
  assert.ok(out.result === 'failed' && /git update-index failed for \.agents\/ip\/x\.md under the prepared index/.test(out.reason), 'a preparation failure is a named infrastructure failure, never a busy-real-index retry');
  assert.ok(snapCalls.some((a) => a[0] === 'update-ref') === false && readFileSync(IDX, 'utf8') === 'base\n' && !existsSync(LOCK), 'nothing published; the real index is byte-identical; no lock was created');
  const realRename = repositoryDeps.rename; let out2;
  try {
    repositoryDeps.rename = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    ipIndex(); // a FRESH prepare-ok script: the rename throw must be genuinely reached after prepare+publish
    const pub = ipScripted({ ...PUB, ...chain('x.md'), capture: heldBy('x.md'), prepared: heldBy('x.md') + ipOurs('x.md') });
    resetGitNotes();
    const notes = captureNotes(() => { out2 = commitTaskSnapshot('ip', 'm', [{ path: 'x.md', blob: B() }], { fnName: 'test' }); });
    assert.ok(out2.result === 'committed' && out2.unaligned?.[0] === '.agents/ip/x.md'
      && pub.some((a) => a[0] === 'update-index') && pub.some((a) => a[0] === 'update-ref'),
      'PUBLISHED-BUT-UNALIGNED is distinguishable, NEVER retried, and PHASE-PROVEN (prepare+publish ran before the rename throw)');
    assert.match(notes.join('\n'), /the commit is published; the prepared index could not be installed.*clear it and run: git update-index --add --cacheinfo 100644,b{40},'\.agents\/ip\/x\.md'/);
    assert.ok(existsSync(LOCK), 'the stale index.lock remains for the owner');
  } finally { repositoryDeps.rename = realRename; rmSync(LOCK, { force: true }); }
  // happy path: foreign staged entries survive VERBATIM; the lock is installed; no unaligned field.
  const foreign = `100644 ${'9'.repeat(40)} 0\t.agents/ip/notes/заметка.md\x00100755 ${'8'.repeat(40)} 0\t.agents/ip/other.md\0`;
  ipIndex();
  const out3 = snapshot({ ...PUB, ...chain('x.md'), capture: foreign + heldBy('x.md') }, [{ path: 'x.md', blob: B() }]);
  assert.ok(out3.result === 'committed' && out3.unaligned === undefined, 'the verify passed: foreign entries carried verbatim, our path published, NO unaligned field');
  assert.ok(!existsSync(LOCK) && readFileSync(IDX, 'utf8') === 'base\n', 'index.lock was renamed onto the index (its bytes are the prepared copy)');
  assert.ok(snapCalls.some((a) => a[0] === 'update-index' && a[3] === `100644,${'b'.repeat(40)},.agents/ip/x.md`), 'the cacheinfo argv uses the published blob and the root-relative path');
  // install: the lock receives the PREPARED bytes (read back from OUR copy — never the base); -z argv; Cyrillic -z entries survive verbatim.
  ipIndex(); // the real index file holds the ORIGINAL bytes 'base\n'
  const realRead = repositoryDeps.readFile, cyrillic = `100644 ${'7'.repeat(40)} 0\t.agents/ip/заметка.md\0`;
  try {
    repositoryDeps.readFile = (p) => String(p).includes('agent-tree-prepared-index-') ? Buffer.from('prepared\n') : String(p) === IDX ? Buffer.from('base\n') /* the ORIGINAL base — staleness source ONLY */ : realRead(p);
    const calls = ipScripted({ ...PUB, ...chain('x.md'), capture: heldBy('x.md') + cyrillic, prepared: heldBy('x.md') + cyrillic + ipOurs('x.md') }); resetGitNotes();
    assert.equal(commitTaskSnapshot('ip', 'm', [{ path: 'x.md', blob: B() }], { fnName: 'test' }).result, 'committed');
    assert.deepEqual(calls.find((a) => a[0] === 'ls-files' && !a.includes('--others')), ['ls-files', '-s', '--full-name', '-z', '--', ':/'], 'every ls-files -s runs -z --full-name -- :/');
    assert.equal(readFileSync(IDX, 'utf8'), 'prepared\n', 'the installed index equals the PREPARED copy, not the base bytes');
    assert.equal(readdirSync(join(iproj, '.git')).filter((f) => f.startsWith('agent-tree-prepared-index-')).length, 0, 'success removes the copy');
  } finally { repositoryDeps.readFile = realRead; ipIndex(); }
});
test('ip buildTaskEntries: a proven moved brief deletes; ONLY ENOENT proves absence — EPERM/non-regular/lost paths REFUSE', () => {
  writeFileSync(join(iagents, 'ip', 'tasks', 'done', 'mv.md'), 'moved\n');
  ipScripted({ [`ls-files -- :(literal)tasks/mv.md`]: { status: 0, stdout: 'tasks/mv.md\n' } });
  let r = buildTaskEntries('ip', ['tasks/mv.md', 'tasks/done/mv.md'], {}, 'mv.md'); assert.equal(r.refusal, null);
  assert.deepEqual(r.entries.map((e) => e.remove ? { path: e.path, remove: true } : e.path), [{ path: 'tasks/mv.md', remove: true }, 'tasks/done/mv.md'], 'exactly the pre-move brief is a removal (move proven)');
  r = buildTaskEntries('ip', ['tasks/mv.md'], {}, 'mv.md'); assert.match(r.refusal.reason, /could not read the confirmed bytes for tasks\/mv\.md \(missing from the worktree\)/); // no done-record: the move is unproven
  r = buildTaskEntries('ip', ['notes/lost.md'], {}, 'mv.md'); assert.match(r.refusal.reason, /could not read the confirmed bytes for notes\/lost\.md/); // a lost non-brief path refuses too
  const realLstat = repositoryDeps.lstat, realRead = repositoryDeps.readFile;
  try { // buildTaskEntries reads through repositoryDeps.lstat/readFile — inject THERE (setTaskCommitDeps is the wrong seam)
    repositoryDeps.lstat = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }; // EPERM: only ENOENT proves absence
    r = buildTaskEntries('ip', ['tasks/mv.md'], {}, 'mv.md'); // the PROVEN-MOVE brief itself: EPERM is not absence
    assert.ok(r.refusal.refused === true && /could not read the confirmed bytes for tasks\/mv\.md \(lstat failed: EPERM\)/.test(r.refusal.reason) && r.entries.length === 0, 'a non-ENOENT fs error never authorizes a deletion');
    repositoryDeps.lstat = (p) => String(p).endsWith('dir.md') ? { isFile: () => false } : realLstat(p); // non-regular confirmed path
    r = buildTaskEntries('ip', ['notes/dir.md'], { 'notes/dir.md': 'a'.repeat(64) });
    assert.ok(r.refusal.refused === true && /could not read the confirmed bytes for notes\/dir\.md \(not a regular file\)/.test(r.refusal.reason) && r.entries.length === 0, 'no deletion entry is produced for the confirmed path');
    writeFileSync(join(iagents, 'ip', 'notes', 'x.md'), 'bytes\n'); // EIO mid-read needs an EXISTING path (ENOENT would be plain absence)
    repositoryDeps.readFile = (p) => { if (String(p).endsWith('x.md')) throw new Error('EIO mid-read'); return realRead(p); };
    r = buildTaskEntries('ip', ['notes/x.md'], { 'notes/x.md': 'a'.repeat(64) });
    assert.match(r.refusal.reason, /could not read the confirmed bytes for notes\/x\.md \(EIO mid-read\)/);
  } finally { repositoryDeps.lstat = realLstat; repositoryDeps.readFile = realRead; }
});
test('ip pending retry: a vouched read failure drops the retry; an unreadable new brief stays pending', () => {
  const done = join(iagents, 'ip', 'tasks', 'done');
  const pending = join(iagents, '_meta', 'ip', 'pending-task-commits.json');
  mkdirSync(join(iagents, '_meta', 'ip'), { recursive: true });
  writeFileSync(join(done, 'pf.md'), 'moved');
  writeFileSync(join(done, 'zz.md'), 'own');
  const versions = { 'tasks/done/pf.md': createHash('sha256').update('moved').digest('hex') };
  const entry = { message: 'task done: pf.md', spec: Object.keys(versions), versions, attempts: 0 };
  writeFileSync(pending, JSON.stringify({ version: 1, commits: [entry] }));
  ipScripted({ ...ipSafe, headDiff: { status: 1 } });
  const realRead = repositoryDeps.readFile;
  try {
    repositoryDeps.readFile = () => { throw new Error('EIO'); };
    resetGitNotes();
    const outcome = commitTaskCell('ip', 'task done: zz.md', { brief: 'zz.md' });
    assert.equal(outcome.expiredPending, 1);
    assert.equal(outcome.pendingRecorded, true);
    const { commits } = JSON.parse(readFileSync(pending, 'utf8'));
    assert.deepEqual(commits.map((c) => c.message), ['task done: zz.md']);
  } finally { repositoryDeps.readFile = realRead; rmSync(pending, { force: true }); }
});
test('ip core: check-ignore -z answers raw names — a real hit drops only that path, an unmatched answer splices nothing', () => {
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  writeFileSync(join(iagents, 'ip', 'notes', 'keep.md'), 'v0\n');
  bindTaskFiles('ip', 'zz-q.md', [`notes/keep.md@${sha('v0\n')}`]);
  writeFileSync(join(iagents, 'ip', 'notes', 'keep.md'), 'v1\n'); // changed since open
  writeFileSync(join(iagents, 'ip', 'tasks', 'done', 'zz-q.md'), 'moved\n');
  const base = { ...ipSafe, [`ls-files -- :(literal)tasks/zz-q.md`]: { status: 0, stdout: '' }, [`ls-files -- :(literal)tasks/done/zz-q.md`]: { status: 0, stdout: 'tasks/done/zz-q.md\n' },
    [`ls-files -- :(literal)notes/keep.md`]: { status: 0, stdout: 'notes/keep.md\n' }, [`diff --quiet -- :(literal)notes/keep.md`]: { status: 0 }, [`diff --cached --quiet -- :(literal)notes/keep.md`]: { status: 0 },
    'ls-files -m -o -d --exclude-standard -z': { status: 0, stdout: '' }, diff: { status: 1 } };
  ipIndex(); // the real-index base bytes the prepare copies
  ipScripted({ ...base, capture: '', prepared: ipOurs('tasks/done/zz-q.md') + ipOurs('notes/keep.md'), 'check-ignore -z -- tasks/done/zz-q.md notes/keep.md': { status: 0, stdout: 'notes/\\303\\251.md\0' } }); // C-quoted style matching NO raw spec path: nothing dropped
  resetGitNotes(); let outcome = commitTaskCell('ip', 'task done: zz-q.md', { brief: 'zz-q.md', confirms: { 'notes/keep.md': sha('v1\n') } });
  assert.ok(outcome.result === 'committed' && outcome.unpublished.length === 0, 'a C-quoted answer matches nothing and drops nothing');
  // a real raw hit: exactly that path is dropped and reported as hidden (pinned at v1, then edited to v2)
  bindTaskFiles('ip', 'zz-q2.md', [`notes/keep.md@${sha('v1\n')}`]); writeFileSync(join(iagents, 'ip', 'notes', 'keep.md'), 'v2\n');
  writeFileSync(join(iagents, 'ip', 'tasks', 'done', 'zz-q2.md'), 'moved\n');
  ipIndex(); // the real-index base bytes the prepare copies
  ipScripted({ ...base, capture: '', prepared: ipOurs('tasks/done/zz-q2.md'), [`ls-files -- :(literal)tasks/zz-q2.md`]: { status: 0, stdout: '' }, [`ls-files -- :(literal)tasks/done/zz-q2.md`]: { status: 0, stdout: 'tasks/done/zz-q2.md\n' },
    'check-ignore -z -- tasks/done/zz-q2.md notes/keep.md': { status: 0, stdout: 'notes/keep.md\0' } });
  resetGitNotes(); outcome = commitTaskCell('ip', 'task done: zz-q2.md', { brief: 'zz-q2.md', confirms: { 'notes/keep.md': sha('v2\n') } });
  assert.deepEqual(outcome.unpublished, [{ path: 'notes/keep.md', kind: 'unpublished', reason: 'hidden by .gitignore' }], JSON.stringify(outcome));
  clearCellGitOrphanSuspected('ip');
});
test.after(() => {
  repositoryDeps.gitCell = ipRealGitCell; repositoryDeps.projectDir = ipRealProjectDir; process.argv = cliArgv;
  setTaskCommitDeps(); rmSync(ibase, { recursive: true, force: true });
});
