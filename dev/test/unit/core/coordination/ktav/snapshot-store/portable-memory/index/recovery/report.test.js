// #94 (§13): published facts, Git and executor observations, the recovery report and
// its launch-message summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectDeps, collectPublished } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/collect.js';
import {
  observeDeps, observeExecutors, observeGit, relateWorktree,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/observe.js';
import {
  buildRecoveryReport, renderReport, reportDeps, summaryText,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/report.js';
import { releaseClaim, takeClaim } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/claim.js';
import { recordCheckpointAttempt, recordTaskAttempt } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/private-state.js';
import { applyManagedRegion } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';
import { publishCheckpointSave } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/service.js';
import {
  MEMORY_MESSAGE_MAX, memoryMessage, setMemoryDeps,
} from '../../../../../../../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/memory.js';
import { EngineDie } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import {
  ID_A, areaDir, tmpRoot, withServiceDeps, writeFile,
} from '../../../../../../process/knowledge-publication/fixtures.js';

const BRIEF = '2026-12-22-0100-alpha.md';
const OTHER = '2026-12-22-0101-beta.md';
const fakeLink = { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
const IDLE = { status: 'idle', sessions: [], runs: [] };
const NO_GIT = { available: false, reason: 'not_a_git_repository' };

function withDeps(target, overrides, fn) {
  const saved = { ...target };
  Object.assign(target, overrides);
  try { return fn(); } finally { Object.assign(target, saved); }
}
const managed = (kind, fields) => applyManagedRegion('author body\n', kind, fields).body;
const report = (root, overrides = {}) => withDeps(reportDeps, {
  readMeta: () => ({}), observeExecutors: () => IDLE, observeGit: () => NO_GIT, ...overrides,
}, () => buildRecoveryReport(root, 'coord', { projectDir: '/here' }));
const textOf = (value) => renderReport(value).join('\n');

function published(t) {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  withServiceDeps({ publishGitChanges: () => ({ policy: 'off', status: 'skipped', reason: 'off', committed: [] }) },
    () => publishCheckpointSave(root, { owner: 'owner', agent: null, worktree: '/here' }, {
      area: 'coord', goal: 'ship it', done: ['parsed'], decisions: ['keep one writer'], blockers: ['CI red'],
      verification: 'unit tests green', next_step: 'write the report', links: [ID_A],
    }));
  writeFile(root, `coord/tasks/${BRIEF}`, managed('task', { status: 'blocked', goal: 'alpha goal', next_step: 'ask owner' }));
  writeFile(root, `coord/tasks/${OTHER}`, '\uFEFFplain legacy brief\n');
  writeFile(root, 'coord/tasks/done/old.md', 'closed\n');
  writeFile(root, 'coord/decisions/why.md', 'because\n');
  writeFile(root, 'coord/notes/n.md', 'note\n');
  writeFile(root, 'coord/index.md', '# index\n');
  return root;
}

test('published facts need no local state and report damaged documents by code', (t) => {
  const empty = tmpRoot(t);
  assert.deepEqual(collectPublished(empty, 'coord'), {
    checkpoint: null, tasks: [], tasksTotal: 0, closedTotal: 0, decisions: [], notes: [], navigation: false,
  });
  const root = published(t);
  const facts = collectPublished(root, 'coord');
  assert.equal(facts.checkpoint.fields.next_step, 'write the report');
  assert.deepEqual(facts.checkpoint.links, [ID_A]);
  assert.deepEqual(facts.tasks.map((task) => [task.brief, task.fields.status ?? null]), [[BRIEF, 'blocked'], [OTHER, null]]);
  assert.equal(facts.closedTotal, 1);
  assert.deepEqual(facts.decisions, ['why.md']);
  assert.equal(facts.navigation, true);

  writeFile(root, `coord/tasks/${OTHER}`, '<!-- agent-tree-task:start -->\nunterminated\n');
  writeFile(root, 'coord/checkpoint.md', [
    '```ktav agent-tree-metadata', 'format: 1', `id: ${ID_A}`, 'key: alpha', 'owner: coord', 'kind: note',
    'links: []', 'sources: []', 'superseded_by: null', 'verified: null', '```', 'Body', '',
  ].join('\n'));
  const damaged = collectPublished(root, 'coord');
  assert.equal(damaged.checkpoint.error, 'wrong_kind');
  assert.equal(damaged.tasks[1].error, 'ambiguous_markup');
  const text = textOf(report(root));
  assert.match(text, /Checkpoint: unreadable \(wrong_kind\)/);
  assert.match(text, /unreadable \(ambiguous_markup\)/);

  const realStat = collectDeps.statEntry;
  assert.throws(() => withDeps(collectDeps, {
    statEntry: (path) => (path.endsWith('decisions') ? fakeLink : realStat(path)),
  }, () => collectPublished(root, 'coord')), (error) => error.code === 'unsafe_path');
  const failing = (error) => withDeps(collectDeps, { readTextFile: () => { throw error; } },
    () => collectPublished(root, 'coord'));
  assert.throws(() => failing(Object.assign(new Error('link'), { code: 'unsafe_path' })), /link/);
  assert.equal(failing(new Error('boom')).checkpoint.error, 'unreadable');
  assert.deepEqual(withDeps(collectDeps, { readTextFile: () => null }, () => collectPublished(root, 'coord')).tasks, []);
});

function gitRun(directory, ...args) {
  const result = spawnSync('git', ['-C', directory, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}

test('git reconciliation reads branch, dirt, document history and worktrees without paths', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'recovery-git-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, 'project');
  const agents = join(project, '.agents');
  mkdirSync(join(agents, 'coord', 'tasks'), { recursive: true });
  assert.deepEqual(observeGit(project, agents, []), NO_GIT);
  gitRun(project, 'init');
  gitRun(project, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const unborn = observeGit(project, agents, []);
  assert.equal(unborn.head, null);
  assert.equal(unborn.branch, null);

  writeFileSync(join(agents, 'coord', 'checkpoint.md'), 'one\n');
  writeFileSync(join(project, 'code.txt'), 'code\n');
  gitRun(project, 'add', '-A');
  gitRun(project, 'commit', '-m', 'checkpoint');
  gitRun(project, 'commit', '--allow-empty', '-m', 'later work');
  writeFileSync(join(agents, 'coord', 'checkpoint.md'), 'two\n');
  writeFileSync(join(agents, 'coord', 'tasks', 'a.md'), 'brief\n');
  gitRun(project, 'mv', 'code.txt', 'moved.txt');
  const facts = observeGit(project, agents, ['coord/checkpoint.md', 'coord/tasks/a.md']);
  assert.equal(facts.branch, 'main');
  assert.match(facts.head, /^[0-9a-f]+$/);
  assert.equal(facts.dirty, 3, 'a rename counts once');
  assert.equal(facts.documents[0].modified, true);
  assert.equal(facts.documents[0].commitsSince, 1);
  assert.match(facts.documents[0].committed.at, /^\d{4}-/);
  assert.equal(facts.documents[1].committed, null);
  assert.equal(facts.documents[1].commitsSince, null);
  assert.equal(facts.documents[0].outsideSince, 0, 'an empty commit changes no project file');
  assert.ok(!('outsideSince' in facts.documents[1]), 'counted for the checkpoint only');
  gitRun(project, 'commit', '-m', 'project file');
  gitRun(project, 'add', '.agents/coord/tasks/a.md');
  gitRun(project, 'commit', '-m', 'memory only');
  const [later] = observeGit(project, agents, ['coord/checkpoint.md']).documents;
  assert.deepEqual([later.commitsSince, later.outsideSince], [3, 1], 'memory commits are not project work');
  assert.equal(observeGit(project, agents, ['none/checkpoint.md']).documents[0].outsideSince, null);

  const side = join(base, 'side');
  gitRun(project, 'worktree', 'add', side, '-b', 'side');
  assert.deepEqual(relateWorktree(project, project), { relation: 'current' });
  assert.deepEqual(relateWorktree(project, side), { relation: 'other', branch: 'side', dirty: 0 });
  assert.deepEqual(relateWorktree(project, base), { relation: 'foreign' });
  assert.deepEqual(relateWorktree(project, join(base, 'gone')), { relation: 'missing' });
  assert.deepEqual(relateWorktree(project, ''), { relation: 'unknown' });
  assert.deepEqual(relateWorktree(base, side), { relation: 'foreign' });

  const failing = (result, fn) => withDeps(observeDeps, { spawnSync: () => ({ status: null, stdout: null, ...result }) }, fn);
  const observed = (result) => failing(result, () => observeGit(project, agents, []));
  const denied = { pid: 0, error: Object.assign(new Error('denied'), { code: 'EPERM' }) };
  assert.deepEqual(observed({ pid: 7, status: 128 }), { available: false, reason: 'git_failed', cause: 'exit 128' });
  assert.deepEqual(observed({ pid: 7, error: { code: 'ETIMEDOUT' } }), { available: false, reason: 'git_failed', cause: 'ETIMEDOUT' });
  assert.deepEqual(observed(denied), { available: false, reason: 'git_not_started', cause: 'EPERM' });
  assert.equal(observed({ pid: 0, error: new Error('no code') }).cause, 'no error code');
  assert.deepEqual(failing(denied, () => relateWorktree(project, side)), { relation: 'unknown' }, 'without git a worktree is not called foreign');
});

test('executor facts: a leftover lock or lost run is unknown, never idle', () => {
  const absent = () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); };
  const base = {
    readMeta: () => ({ sessions: { main: { backend: 'claude', id: 'native-secret' }, old: { state: 'closed' } } }),
    walkMeta: () => ['coord', 'coord/kid'], lockEntriesReadOnly: () => [], readdirSync: absent,
  };
  const observe = (extra = {}) => withDeps(observeDeps, { ...base, ...extra }, () => observeExecutors('coord'));
  const idle = observe();
  assert.equal(idle.status, 'idle');
  assert.deepEqual(idle.sessions.map((row) => [row.name, row.state, row.call]), [['main', 'open', 'none'], ['old', 'closed', 'none']]);
  assert.ok(!JSON.stringify(idle).includes('native-secret'));

  const locked = (at, lock) => observe({ lockEntriesReadOnly: (address) => (address === at ? [lock] : []) });
  const live = locked('coord/kid', { session: 'main', status: 'live' });
  assert.equal(live.status, 'active');
  assert.ok(live.sessions.some((row) => row.address === 'coord/kid' && row.call === 'live'));
  const dead = locked('coord', { session: 'born', status: 'reclaimable' });
  assert.equal(dead.status, 'unknown', 'a dead wrapper does not prove the executor group ended');
  assert.equal(dead.sessions.find((row) => row.name === 'born').backend, null);
  assert.equal(locked('coord', { session: 'g', guard: true }).status, 'idle');
  assert.equal(locked('coord', { session: '.git', gitOrphanSuspected: true }).status, 'unknown');

  const descriptors = {
    '1-1': { run_id: '1-1', address: 'coord', session: 'main' },
    '3-3': { run_id: '3-3', address: 'elsewhere' },
    '4-4': { run_id: '4-4', address: 'coord/kid' },
  };
  const runs = (names, state) => observe({
    readdirSync: () => names, readRunDescriptor: (id) => descriptors[id] ?? null,
    effectiveRunState: (descriptor) => (descriptor.run_id === '4-4' ? 'done' : state),
  });
  const running = runs(['1-1.json', '3-3.json', '4-4.json', 'x.tmp'], 'running');
  assert.equal(running.status, 'active');
  assert.deepEqual(running.runs, [{ run_id: '1-1', address: 'coord', session: 'main', state: 'running' }]);
  assert.equal(runs(['1-1.json'], 'lost').status, 'unknown');
  assert.equal(runs(['2-2.json'], 'done').status, 'unknown', 'an unreadable descriptor');
  assert.equal(observe({ readdirSync: () => { throw new Error('denied'); } }).status, 'unknown');
  assert.equal(observe({ readMeta: () => ({ restored_from_profile: true }), walkMeta: () => [] }).status, 'unavailable');
  assert.deepEqual(observe({ readMeta: () => null }), { status: 'unavailable', sessions: [], runs: [] });
});

test('a clean clone says local state is unavailable', (t) => {
  const root = published(t);
  const value = report(root, {
    readMeta: () => null, observeExecutors: () => ({ status: 'unavailable', sessions: [], runs: [] }),
  });
  // publication above recorded a private attempt; drop it, as a clone would.
  rmSync(join(root, '_meta'), { recursive: true, force: true });
  const clone = report(root, { readMeta: () => null, observeExecutors: () => ({ status: 'unavailable', sessions: [], runs: [] }) });
  assert.equal(value.local_state, 'partial');
  assert.equal(clone.local_state, 'unavailable');
  assert.equal(clone.history, 'absent');
  assert.equal(clone.safe_next_action, 'inspect_state_no_retry');
  const text = textOf(clone);
  assert.match(text, /UNAVAILABLE/);
  assert.match(text, /Do NOT repeat/);
  assert.match(text, /grants no permission/);
  assert.match(text, /next step: write the report/);
  assert.match(text, /last confirmation \(as reported\): unit tests green/);
  assert.match(text, /Control: no claims recorded here/);
  assert.match(text, /Attempts: none recorded here/);
  assert.match(text, /Git: unavailable \(not_a_git_repository\)/);
  const gitText = (git) => textOf(report(root, { observeGit: () => ({ available: false, ...git }) }));
  assert.match(gitText({ reason: 'git_failed', cause: 'exit 128' }), /Git: unavailable \(git_failed: exit 128\)/);
});

test('claims, attempts, git and executors are reconciled into one report', (t) => {
  const root = published(t);
  const attempt = (name, at, worktree) => recordTaskAttempt(root, 'coord', {
    taskId: 'task', brief: BRIEF, attempt: name, executor: 'owner', worktree, changed: true, at,
  });
  attempt('first', '2026-12-20T00:00:00.000Z', '/there');
  attempt('second', '2026-12-21T00:00:00.000Z', '/there');
  attempt('same', '2026-12-21T00:00:00.000Z', '/there');
  recordCheckpointAttempt(root, 'coord', {
    checkpointId: 'cp', area: 'coord', attempt: 'main', executor: 'owner', worktree: '/here', changed: true, at: '2026-12-19T00:00:00.000Z',
  });
  takeClaim(root, { address: 'coord', brief: null, agent: null, worktree: '/here' });
  const claim = takeClaim(root, { address: 'coord', brief: BRIEF, agent: null, worktree: '/there' });
  releaseClaim(root, { address: 'coord', brief: BRIEF, agent: null, claim: claim.token });
  const related = [];
  const value = report(root, {
    relateWorktree: (project, path) => {
      related.push(path);
      return path === '/here' ? { relation: 'current' } : { relation: 'other', branch: null, dirty: null };
    },
    observeGit: (project, agents, paths) => ({
      available: true, branch: null, head: null, dirty: 2,
      documents: paths.map((path, index) => ({
        path, committed: index ? null : { commit: 'abc1234', at: '2026-12-21' }, modified: index > 0, commitsSince: null,
      })),
    }),
    observeExecutors: () => ({
      status: 'idle',
      sessions: [{ address: 'coord', name: 'main', backend: null, state: 'open', call: 'none' }],
      runs: [{ run_id: '1-1', address: 'coord', session: null, state: 'lost' }],
    }),
  });
  assert.equal(value.safe_next_action, 'none');
  assert.equal(value.history, 'available');
  assert.equal(new Set(related).size, related.length, 'each worktree is inspected once');
  assert.deepEqual(value.claims.map((row) => [row.target, row.active]), [['checkpoint', true], [BRIEF, false]]);
  assert.equal(value.attempts.find((row) => row.target === BRIEF).count, 3);
  const text = textOf(value);
  assert.match(text, /checkpoint: epoch 1 held by the tree owner \(attempt epoch-1, worktree current\)/);
  assert.match(text, /alpha\.md: epoch 1 released/);
  assert.match(text, /other \(branch detached, unknown uncommitted\)/);
  assert.match(text, /never committed; uncommitted changes/);
  assert.match(text, /committed abc1234 at 2026-12-21, unknown commit\(s\) since/);
  assert.match(text, /branch none at no commit, 2 uncommitted/);
  assert.match(text, /session coord\/main \(backend unknown, open\), call: none/);
  assert.match(text, /run 1-1 on coord\/\?: lost/);

  assert.equal(report(root, { readMeta: () => ({ restored_from_profile: true }) }).local_state, 'restored');
  writeFile(root, '_meta/coord/task-memory.json', '{');
  const invalid = report(root);
  assert.equal(invalid.history, 'invalid');
  assert.equal(invalid.safe_next_action, 'inspect_state_no_retry');
  assert.match(textOf(invalid), /history is damaged/);
});

test('a next step older than later project commits says so beside it', (t) => {
  const root = published(t);
  const seen = (facts, git = { available: true }) => report(root, {
    observeGit: () => ({
      branch: 'main', head: 'def5678', dirty: 0, ...git,
      documents: [{ path: 'coord/checkpoint.md', committed: { commit: 'abc1234', at: '2026-12-21' }, modified: false, commitsSince: 9, ...facts }],
    }),
  });
  const line = /next step: write the report\n *may be done already: 4 later commit\(s\) changed project files; compare with git log abc1234\.\.HEAD first\n/;
  assert.match(textOf(seen({ outsideSince: 4 })), line);
  assert.match(summaryText(seen({ outsideSince: 4 })), line, 'the launch message carries it');
  for (const quiet of [seen({ outsideSince: 0 }), seen({ outsideSince: null }), seen({ outsideSince: 4, modified: true }),
    seen({ outsideSince: 4 }, { available: false }), seen({ outsideSince: 4, path: 'coord/tasks/x.md' }), report(root)]) {
    assert.doesNotMatch(textOf(quiet), /may be done already/);
  }
  writeFile(root, 'coord/checkpoint.md', managed('checkpoint', { goal: 'ship it' }));
  const without = textOf(seen({ outsideSince: 4 }));
  assert.match(without, /next step: none/);
  assert.doesNotMatch(without, /may be done already/);
});

test('the summary is bounded and keeps the safety rules first', (t) => {
  const root = published(t);
  for (let index = 0; index < 41; index += 1) writeFile(root, `coord/tasks/t-${String(index).padStart(2, '0')}.md`, 'x\n');
  writeFile(root, `coord/tasks/${BRIEF}`, managed('task', { goal: 'g'.repeat(900) }));
  const value = report(root, { observeExecutors: () => ({ status: 'unknown', sessions: [], runs: [] }) });
  assert.match(textOf(value), /Open tasks: 43 \(3 not shown\); closed: 1/);
  const short = summaryText(value, 200);
  assert.ok(short.length <= 200);
  assert.ok(short.startsWith('  Do NOT repeat'));
  assert.ok(short.endsWith('(+more not listed)'));
  const usual = summaryText(value);
  assert.ok(usual.endsWith('(+more not listed)'), 'many open tasks overflow the launch summary');
  assert.ok(usual.includes('Decision files:\n    decisions/why.md') && usual.includes('next step:'), 'decisions and the next step survive it');
  assert.ok(summaryText(value, 100000).split('\n').every((line) => line.length <= 302));
});

test('a memory launch carries the summary; unsafe documents refuse it, other failures are stated', (t) => {
  const root = published(t);
  const message = (deps = {}) => {
    setMemoryDeps({
      agentsRoot: root, readMeta: () => null, readdirSync: () => [],
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }), ...deps,
    });
    return memoryMessage('coord', { role: 'lead', children: [] }, 'fresh');
  };
  t.after(() => setMemoryDeps());
  const launched = withDeps(reportDeps, { observeGit: () => NO_GIT }, () => message());
  assert.match(launched, /Recovery summary[^\n]*taken NO control/);
  assert.match(launched, /next step: write the report/);
  assert.ok(!launched.includes('author body'), 'document bodies are never copied');
  assert.ok(launched.length <= MEMORY_MESSAGE_MAX);
  const failing = (error) => message({ recoveryReport: () => { throw error; } });
  assert.throws(() => failing(new EngineDie('stop', 1)), /stop/);
  assert.throws(() => failing(Object.assign(new Error('linked'), { code: 'unsafe_path' })),
    (error) => error instanceof EngineDie && /recovery documents: linked/.test(error.message));
  assert.match(failing(new Error('boom')), /unavailable \(unreadable\)/);
  assert.match(failing(Object.assign(new Error('boom'), { code: 'ENAMETOOLONG' })), /unavailable \(ENAMETOOLONG\)/);
});
