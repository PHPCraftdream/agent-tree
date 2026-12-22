// #100: notes/ and decisions/ are listed with their subfolders, in `recovery show` and in
// the `session new --memory` message, never into another node's cell or through a link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, symlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';import {
  FOLDER_LIMITS, TITLE_LIMITS, collectDeps, collectPublished, readTitle, titleOf,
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
    readTitle: (path) => readTitle(here(path)),
  });
  t.after(() => setMemoryDeps());
  return memoryMessage('coord', { role: 'lead', children: [] }, 'fresh');
};
const lineOf = (text, start) => text.split('\n').find((line) => line.startsWith(start));
// A heading line with the more deeply indented lines under it.
const blockOf = (text, start) => {
  const lines = text.split('\n');
  const from = lines.findIndex((line) => line.startsWith(start));
  const depth = start.length - start.trimStart().length;
  let to = from + 1;
  while (to < lines.length && lines[to].startsWith(' '.repeat(depth + 1))) to += 1;
  return lines.slice(from, to).join('\n');
};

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
  assert.match(shown, /notes: 3\n {2}Decision files:\n {4}<agents-root>\/coord\/decisions\/api\/names\.md\n {4}<agents-root>\/coord\/decisions\/why\.md\n/);
  assert.match(shown, /\n {2}Notes:\n {4}<agents-root>\/coord\/notes\/git\/deep\/more\.md\n[\s\S]* {4}<agents-root>\/coord\/notes\/z\.md\n/);
  assert.match(shown, /<agents-root> in the paths below is the --agents-root directory/);
  assert.ok(!summaryText(value).includes('Notes:'), 'the launch message has its own note index');

  const notes = blockOf(launch(t, root), '- Notes');
  assert.match(notes, /:\n {2}notes\/git\/deep\/more\.md\n {2}notes\/git\/raw\.txt\n {2}notes\/git\/shared\.md\n {2}notes\/z\.md$/);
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
  assert.match(shown, /notes: 46 \(\+more in subfolders not listed\)\n {2}Decision files:\n[\s\S]*a\.md\n {4}\(\+more in subfolders not listed\)\n/);
  assert.match(blockOf(shown, '  Notes:'), /\(\+6 more not listed\) \(\+more in subfolders not listed\)$/);
  assert.match(blockOf(launch(t, root), '- Notes'), /\(\+more[^)]*not listed\)$/);

  const short = tmpRoot(t);
  writeFile(short, `coord/notes/${deep}/deeper/hidden.md`, 'x\n');
  assert.equal(blockOf(launch(t, short), '- Notes').split(': ').pop(), 'none (+more in subfolders not listed)');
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
  const block = blockOf(summaryText(report(root)), '  Decision files:');
  assert.ok(block.length <= 340, block);
  assert.match(block, /^ {2}Decision files:\n( {4}decisions\/choice-\d\d\.md\n)+ {4}\(\+\d+ more not listed\)$/);
  assert.equal(blockOf(renderReport(report(root)).join('\n'), '  Decision files:').split('\n').length, 31);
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

// #110: notes and decisions are named with their own heading.
const BLOCK = '```ktav agent-tree-metadata\nformat: agent-tree-knowledge\n```\n';

test('the title is the first heading of the body: bounded, one line, data only', () => {
  assert.equal(titleOf('intro\n## two\n```sh\n# a comment\n```\n# Real title ##\n'), 'Real title');
  assert.equal(titleOf('\uFEFF# With BOM and CRLF\r\n'), 'With BOM and CRLF');
  assert.equal(titleOf('# a\u0007b\u202Ec\u2028d\te\n'), 'a b c d e');
  const long = titleOf(`# ${'w'.repeat(300)}\n`);
  assert.equal(long.length, TITLE_LIMITS.chars);
  assert.ok(long.endsWith('…'));
  assert.equal(titleOf(`# ${'w'.repeat(98)}\u{1F600}tail\n`), `${'w'.repeat(98)}…`, 'no half of a surrogate pair');
  for (const none of ['', 'text only\n', '# \u0001\n', `${BLOCK}# after broken metadata\n`, '```ktav agent-tree-metadata\nopen\n']) {
    assert.equal(titleOf(none), null, JSON.stringify(none));
  }
  assert.equal(titleOf('text\n# cut off', true), null, 'a line cut by the read limit is not a title');
});

test('a title is read from a plain file only, and only from its head', (t) => {
  const root = tree(t);
  writeFile(root, 'coord/big.md', `${'x\n'.repeat(TITLE_LIMITS.bytes)}# too far\n`);
  writeFile(root, 'coord/head.md', `# near\n${'x\n'.repeat(TITLE_LIMITS.bytes)}`);
  assert.equal(readTitle(join(root, 'coord', 'head.md')), 'near');
  assert.equal(readTitle(join(root, 'coord', 'big.md')), null);
  for (const path of ['coord/notes', 'coord/notes/link', 'coord/missing.md']) assert.equal(readTitle(join(root, path)), null, path);
  const saved = collectDeps.statEntry;
  t.after(() => { collectDeps.statEntry = saved; });
  collectDeps.statEntry = () => { throw new Error('EACCES'); };
  assert.equal(readTitle(join(root, 'coord', 'head.md')), null);
});

test('recovery show names each file with its title; json-v2 keeps paths only', (t) => {
  const root = tree(t);
  writeFile(root, 'coord/notes/z.md', '# Delivery limits\n');
  writeFile(root, 'coord/decisions/why.md', '# Why retries stop\n');
  const value = report(root);
  const lines = renderReport(value).join('\n').split('\n');
  assert.ok(lines.includes('    <agents-root>/coord/notes/z.md — Delivery limits'));
  assert.ok(lines.includes('    <agents-root>/coord/decisions/why.md — Why retries stop'));
  assert.ok(lines.includes('    <agents-root>/coord/notes/git/shared.md'), 'no heading, path only');
  const projected = JSON.stringify(projectRecoveryResult('recovery show', value));
  assert.ok(!projected.includes('Delivery limits') && !projected.includes('Why retries'));

  const bare = summaryText(report(tree(t)));
  assert.ok(summaryText(value).includes('    decisions/why.md — Why retries stop'));
  assert.equal(summaryText(value, bare.length), bare, 'without spare room no title');
  assert.equal(summaryText(value, bare.length + 17), bare.replace('decisions/why.md', 'decisions/why.md — Why retries s…'));
});

// #115: a heading that repeats the file name says nothing; a task without fields has a topic.
test('a heading that only repeats the file name gives way to the first prose line after it', () => {
  const body = [
    '# CI_host: independence!', '', '## Section', 'Setext', '===', '---', '```', 'code', '```', '~~~', 'more code', '~~~',
    '    indented', '\tindented', '<!-- agent-tree-task:start -->', 'goal: hidden', '<!-- agent-tree-task:end -->',
    '<!-- one line -->', '<!--', 'inside', '--> ', '|---|', 'ci host independence', '  Runs\u0007 failed\u202E here. <!-- tail',
    'end -->', 'second',
  ].join('\n');
  assert.equal(titleOf(body, false, 'ci-host-independence'), 'Runs failed here.');
  assert.equal(titleOf(body, false, 'other'), 'CI_host: independence!', 'a telling heading stays');
  assert.equal(titleOf('# promote\n\n## only headings\n', false, 'promote'), null);
  assert.equal(titleOf('# a b\ntext\n# cut', true, '2026-12-22-0100-a-b'), 'text');
  const long = titleOf(`# n\n${'w'.repeat(300)}\n`, false, 'n');
  assert.equal(long.length, TITLE_LIMITS.chars);
  assert.equal(titleOf('---\nname: x\n# yaml comment\n---\n# n\nfact\n', false, 'n'), 'fact');
  assert.equal(titleOf('---\nname: open\n', false, 'n'), null);
  assert.equal(titleOf('---\n\nplain\n', false, 'n', true), 'plain', 'a rule is not front matter');
  assert.equal(titleOf('## Goal\n# Fix the lock\n', false, 'n', true), 'Fix the lock');
  assert.equal(titleOf('# n\n\nDo it.\n', false, 'n', true), 'Do it.');
  assert.equal(titleOf('Do it.\n\n---\n\n# Rules\n', false, 'n', true), 'Do it.');
  assert.equal(titleOf('## only\n', false, 'n', true), null);
});

test('a task without next step and goal is named by its topic in both outputs', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const record = (fields) => `<!-- agent-tree-task:start -->\n${fields}\n<!-- agent-tree-task:end -->\n`;
  const [bare, filled, half, mute, broken] = ['a-bare', 'b-filled', 'c-half', 'd-mute', 'e-broken']
    .map((slug) => `2026-12-22-0100-${slug}.md`);
  writeFile(root, `coord/tasks/${bare}`, `${record('status: planned')}# a bare\n\nRepair; the reader\n`);
  writeFile(root, `coord/tasks/${filled}`, `${record('goal: ship\nnext_step: test')}Hidden words\n`);
  writeFile(root, `coord/tasks/${half}`, `${record('goal: half')}Hidden words\n`);
  writeFile(root, `coord/tasks/${mute}`, '## heading only\n');
  writeFile(root, `coord/tasks/${broken}`, '<!-- agent-tree-task:start -->\n');
  writeFile(root, 'coord/notes/promote.md', '# promote\n\nMoves the frozen engine.\n');

  assert.deepEqual(collectPublished(root, 'coord').taskTopics, { [bare]: 'Repair; the reader' });
  const value = report(root);
  const lines = renderReport(value).join('\n').split('\n');
  const at = '    <agents-root>/coord';
  assert.ok(lines.includes(`${at}/tasks/${bare} [planned] — Repair; the reader`));
  assert.ok(lines.includes(`${at}/tasks/${filled} [no status] next: test; goal: ship`));
  assert.ok(lines.includes(`${at}/tasks/${half} [no status] next: none; goal: half`));
  assert.ok(lines.includes(`${at}/tasks/${mute} [no status]`));
  assert.ok(lines.includes(`${at}/notes/promote.md — Moves the frozen engine.`));
  const projected = JSON.stringify(projectRecoveryResult('recovery show', value));
  assert.ok(!projected.includes('Repair') && !projected.includes('frozen engine'));

  const message = launch(t, root);
  const list = lineOf(message, '- Open task briefs');
  assert.ok(list.endsWith(`: tasks/${bare} — Repair, the reader; tasks/${filled}; tasks/${half}; tasks/${mute}; tasks/${broken}`), list);
  assert.ok(message.split('\n').includes(`    tasks/${bare} [planned]`), 'the summary does not repeat the topic');
  assert.ok(!message.includes('Hidden words'));
  assert.match(message, /\n {2}notes\/promote\.md — Moves the frozen engine\.\n/);
});

test('brief paths come before topics in a full launch message', (t) => {
  const root = tmpRoot(t);
  const name = (i) => `2026-12-22-0100-t${String(i).padStart(2, '0')}.md`;
  for (let i = 0; i < 40; i += 1) writeFile(root, `coord/tasks/${name(i)}`, `${'topic '.repeat(30)}\n`);
  const message = launch(t, root);
  assert.ok(message.length <= 6000, String(message.length));
  const list = lineOf(message, '- Open task briefs');
  assert.match(list, /\(\+more not listed\)$/);
  assert.ok(!list.includes('— topic'), 'a clipped list takes no topics');
});

test('the launch message adds titles only from the room that paths leave', (t) => {
  const root = tree(t);
  writeFile(root, 'coord/notes/z.md', '# Delivery limits\n');
  writeFile(root, 'coord/decisions/why.md', '# Why retries stop\n');
  const message = launch(t, root);
  assert.match(message, /\n {2}notes\/z\.md — Delivery limits\n/);
  assert.match(message, /\n {4}decisions\/why\.md — Why retries stop\n/);
  assert.match(message, /\n {2}notes\/git\/raw\.txt\n/, 'only markdown files have titles');

  const many = tmpRoot(t);
  const name = (i) => `n${String(i).padStart(2, '0')}.md`;
  for (let i = 0; i < 45; i += 1) writeFile(many, `coord/notes/${name(i)}`, `# ${'title '.repeat(30)}\n`);
  const full = launch(t, many);
  assert.ok(full.length <= 6000, String(full.length));
  for (let i = 0; i < 40; i += 1) assert.match(full, new RegExp(`\\n {2}notes/${name(i).replace('.', '\\.')} — title`));
  assert.match(full, /\n {2}\(\+5 more not listed\)\n/);
});
