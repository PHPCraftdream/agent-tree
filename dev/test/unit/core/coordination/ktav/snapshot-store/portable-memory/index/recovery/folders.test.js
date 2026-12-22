// #100: notes/ and decisions/ are listed with their subfolders, in `recovery show` and in
// the `session new --memory` message, never into another node's cell or through a link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, symlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  FOLDER_LIMITS, collectDeps, collectPublished,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/collect.js';
import {
  buildRecoveryReport, renderReport, reportDeps, summaryText,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/report.js';
import { projectRecoveryResult } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/projection.js';
import { takeClaim } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/claim.js';
import { recordTaskAttempt } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/private-state.js';
import { memoryMessage, setMemoryDeps } from '../../../../../../../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/memory.js';
import { AGENTS_ROOT, EngineDie } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { areaDir, tmpRoot, writeFile } from '../../../../../../process/knowledge-publication/fixtures.js';

const report = (root, projectDir = '/here') => {
  const saved = { ...reportDeps };
  Object.assign(reportDeps, {
    readMeta: () => ({}),
    observeExecutors: () => ({ status: 'idle', sessions: [], runs: [] }),
    observeGit: (project, agents, paths) => ({
      available: true, branch: 'main', head: 'abc', dirty: 0,
      documents: paths.map((path) => ({ path, committed: null, modified: false, commitsSince: null })),
    }),
  });
  try { return buildRecoveryReport(root, 'coord', { projectDir }); }
  finally { Object.assign(reportDeps, saved); }
};
// The indexed folders come from the engine's tree location, fixed at import: map it onto the test tree.
const launch = (t, root, { stat = lstatSync, list = readdirSync } = {}) => {
  const here = (path) => (path.startsWith(AGENTS_ROOT) ? join(root, path.slice(AGENTS_ROOT.length)) : path);
  setMemoryDeps({
    agentsRoot: root, readMeta: () => null, recoveryReport: () => report(root),
    lstatSync: (path) => stat(here(path)), readdirSync: (path, options) => list(here(path), options),
  });
  t.after(() => setMemoryDeps());
  return memoryMessage('coord', { role: 'lead', children: [] }, 'fresh');
};
const lineOf = (text, start) => text.split('\n').find((line) => line.startsWith(start));

function tree(t) {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  for (const file of [
    'notes/z.md', 'notes/git/shared.md', 'notes/git/deep/more.md', 'notes/git/raw.txt',
    // Another node's cell and private folders are never entered.
    'notes/kid/charter.md', 'notes/kid/secret.md', 'notes/prompts/p.md', 'notes/git/_meta/m.md',
    'decisions/why.md', 'decisions/api/names.md', 'decisions/kid/Charter.md', 'decisions/kid/own.md',
    'decisions/half/node.json', 'decisions/half/own.md',
  ]) writeFile(root, `coord/${file}`, 'x\n');
  const outside = areaDir(root, 'outside');
  writeFile(root, 'outside/leak.md', 'x\n');
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(outside, join(root, 'coord', 'notes', 'link'), 'junction');
  return root;
}

test('nested notes and decisions are named by relative path, in both outputs', (t) => {
  const root = tree(t);
  const facts = collectPublished(root, 'coord');
  assert.deepEqual(facts.notes, ['git/deep/more.md', 'git/shared.md', 'z.md']);
  assert.deepEqual(facts.decisions, ['api/names.md', 'why.md']);
  assert.ok(!('notesCut' in facts) && !('decisionsCut' in facts));

  const value = report(root);
  const shown = renderReport(value).join('\n');
  assert.match(shown, /notes: 3\n {2}Decision files: <agents-root>\/coord\/decisions\/api\/names\.md; <agents-root>\/coord\/decisions\/why\.md\n/);
  assert.match(shown, /\n {2}Notes: <agents-root>\/coord\/notes\/git\/deep\/more\.md; [^\n]*<agents-root>\/coord\/notes\/z\.md\n/);
  assert.match(shown, /<agents-root> in the paths below is the --agents-root directory/);
  assert.ok(!summaryText(value).includes('Notes:'), 'the launch message has its own note index');

  const notes = lineOf(launch(t, root), '- Notes');
  assert.match(notes, /: notes\/git\/deep\/more\.md; notes\/git\/raw\.txt; notes\/git\/shared\.md; notes\/z\.md$/);
  assert.doesNotMatch(notes, /secret|charter|prompts|_meta|link|leak/);
});

test('a decisions folder that is itself a child node is left alone', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/decisions/charter.md', 'a child named decisions\n');
  writeFile(root, 'coord/decisions/notes/own.md', 'x\n');
  assert.deepEqual(collectPublished(root, 'coord').decisions, []);
});

test('depth, folder and list limits are stated, never silent', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const deep = Array.from({ length: FOLDER_LIMITS.depth }, (_, i) => `d${i}`).join('/');
  writeFile(root, `coord/notes/${deep}/last.md`, 'x\n');
  writeFile(root, `coord/notes/${deep}/deeper/hidden.md`, 'x\n');
  for (let i = 0; i <= FOLDER_LIMITS.folders; i += 1) writeFile(root, `coord/decisions/f${String(i).padStart(3, '0')}/a.md`, 'x\n');
  for (let i = 0; i < 45; i += 1) writeFile(root, `coord/notes/n${String(i).padStart(2, '0')}.md`, 'x\n');

  const facts = collectPublished(root, 'coord');
  assert.equal(facts.notes.length, 46);
  assert.ok(facts.notes.includes(`${deep}/last.md`));
  assert.equal(facts.decisions.length, FOLDER_LIMITS.folders);
  assert.deepEqual([facts.notesCut, facts.decisionsCut], [true, true]);

  const shown = renderReport(report(root)).join('\n');
  assert.match(shown, /notes: 46 \(\+more in subfolders not listed\)\n {2}Decision files: [^\n]*a\.md \(\+more in subfolders not listed\)\n/);
  assert.match(lineOf(shown, '  Notes:'), /\(\+6 more not listed\) \(\+more in subfolders not listed\)$/);
  assert.match(lineOf(launch(t, root), '- Notes'), /\(\+more[^)]*not listed\)$/);

  const short = tmpRoot(t);
  writeFile(short, `coord/notes/${deep}/deeper/hidden.md`, 'x\n');
  assert.equal(lineOf(launch(t, short), '- Notes').split(': ').pop(), 'none (+more in subfolders not listed)');
});

// Every "*.md" path of a text, resolved from `from`.
function assertOpens(text, from, expected) {
  const paths = [...new Set(text.match(/[\w./-]+\.md\b/g))];
  assert.deepEqual(paths.filter((path) => !existsSync(join(from, path))), [], text);
  for (const path of expected) assert.ok(paths.includes(path), `${path} in ${text}`);
}

test('every path of both outputs opens: from --cwd, and from the cell for the launch summary', (t) => {
  const root = tree(t);
  const brief = '2026-12-22-0100-alpha.md';
  for (const file of ['checkpoint.md', 'index.md', `tasks/${brief}`, 'charter.md']) writeFile(root, `coord/${file}`, 'x\n');
  recordTaskAttempt(root, 'coord', {
    taskId: 'task', brief, attempt: 'main', executor: 'owner', worktree: '/here', changed: true, at: '2026-12-22T00:00:00.000Z',
  });
  takeClaim(root, { address: 'coord', brief, agent: null, worktree: '/here' });
  const cell = ['checkpoint.md', 'index.md', `tasks/${brief}`, 'decisions/why.md', 'decisions/api/names.md'];

  const project = dirname(root);
  const value = report(root, project);
  const prefix = `${basename(root)}/coord`;
  assertOpens(renderReport(value).join('\n'), project, [...cell, 'notes/git/deep/more.md'].map((path) => `${prefix}/${path}`));
  assertOpens(summaryText(value, 100000), join(root, 'coord'), cell);
  const message = launch(t, root);
  assert.match(message, /relative to your cell, the directory you were started in/);
  assertOpens(message, join(root, 'coord'), [...cell, 'notes/git/deep/more.md']);

  const base = { documents: basename(root), listings: prefix };
  assert.deepEqual(projectRecoveryResult('recovery show', value).path_base, base);
  const same = report(root, root);
  assertOpens(renderReport(same).join('\n'), root, cell.map((path) => `coord/${path}`));
  assert.deepEqual(projectRecoveryResult('recovery show', same).path_base, { documents: '.', listings: 'coord' });
  const outside = report(root, join(root, 'coord'));
  assert.deepEqual(projectRecoveryResult('recovery show', outside).path_base, { documents: null, listings: null });
  assert.ok(!renderReport(outside).join('\n').includes(basename(root)), 'no directory outside --cwd is named');
});

test('the summary names whole decision paths and counts the rest', (t) => {
  const root = tmpRoot(t);
  for (let i = 0; i < 30; i += 1) writeFile(root, `coord/decisions/choice-${String(i).padStart(2, '0')}.md`, 'x\n');
  const line = lineOf(summaryText(report(root)), '  Decision files:');
  assert.ok(line.length <= 302, line);
  assert.match(line, /^ {2}Decision files: (decisions\/choice-\d\d\.md; )*decisions\/choice-\d\d\.md \(\+\d+ more not listed\)$/);
  assert.equal(lineOf(renderReport(report(root)).join('\n'), '  Decision files:').split('; ').length, 30);
});

test('a subfolder that is no longer a plain directory, or cannot be listed, refuses', (t) => {
  const root = tree(t);
  const swapped = (stat) => (path) => (path.endsWith('git') ? { isSymbolicLink: () => true, isDirectory: () => false } : stat(path));
  const saved = { ...collectDeps };
  t.after(() => Object.assign(collectDeps, saved));
  collectDeps.statEntry = swapped(saved.statEntry);
  assert.throws(() => collectPublished(root, 'coord'),
    (error) => error.code === 'unsafe_path' && /coord\/notes\/git is a symbolic link/.test(error.message));
  Object.assign(collectDeps, saved);

  assert.throws(() => launch(t, root, { stat: swapped(lstatSync) }),
    (error) => error instanceof EngineDie && /unsafe \(notes\/git: it is a symbolic link or not a directory\)/.test(error.message));
  const list = (path, options) => {
    if (path.endsWith('git')) throw new Error('EACCES');
    return readdirSync(path, options);
  };
  assert.throws(() => launch(t, root, { list }),
    (error) => error instanceof EngineDie && /unreadable \(notes listing failed: EACCES\)/.test(error.message));
  writeFile(root, 'coord/tasks/t.md', 'x\n');
  const tasksDenied = (path, options) => {
    if (path.endsWith('tasks')) throw new Error('EACCES');
    return readdirSync(path, options);
  };
  assert.throws(() => launch(t, root, { list: tasksDenied }), /unreadable \(tasks listing failed: EACCES\)/);
});
