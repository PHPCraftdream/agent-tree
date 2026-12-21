// Collect-contract tests for the portable memory collector (collect.js).
// Covers: exported constants, the allowed layout and every exclusion, explicit
// areas only, deterministic ordering and path prefixes, the full input
// validation matrix, and the fail-closed unsafe/incomplete traversal matrix
// through seam-injected failures (fake lstat identities, injected open/readdir
// errors). No real symlinks are created; Windows-host compatible throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  DEFAULT_AGENTS_PREFIX, PORTABLE_MEMORY_DIRECTORIES, PORTABLE_MEMORY_FILES,
  collectMarkdownDocuments,
} from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';
import {
  ID_A, ID_B, ID_C, areaFiles, doc, expectMemoryError, fakeStats, join, realLstat,
  realOpen, realReaddir, portableMemoryDeps, snapshotStoreDeps, tmpRoot,
  withOverrides, writeTree,
} from './fixtures.js';

const charter = () => doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n');
const checkpoint = () => doc({ id: ID_B, key: 'checkpoint', kind: 'checkpoint' }, '# Checkpoint\n');
const decisionD = () => doc({ id: ID_C, key: 'decision-d', kind: 'decision' }, '# D\n');
const noteC = () => doc({ id: ID_C, key: 'note-c', kind: 'note' }, '# Note C\n');

const EXPECTED_COORD = [
  '.agents/coord/charter.md', '.agents/coord/checkpoint.md', '.agents/coord/decisions/d.md',
  '.agents/coord/notes/a.md', '.agents/coord/notes/nested/b.md',
  '.agents/coord/tasks/done/closed.md', '.agents/coord/tasks/open.md',
];
const EXPECTED_ALL = [...EXPECTED_COORD,
  '.agents/coord/worker/charter.md', '.agents/coord/worker/notes/child.md',
  '.agents/other/charter.md', '.agents/other/notes/sibling.md'];

function buildTree(root) {
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'checkpoint.md': checkpoint(),
    'notes/a.md': noteC(),
    'notes/nested/b.md': '# Nested\n',
    'notes/readme.txt': 'ignore me',
    'decisions/d.md': decisionD(),
    'tasks/open.md': '# Open\n',
    'tasks/done/closed.md': '# Closed\n',
    'prompts/p.md': '# Prompt\n',
    'prompt-journal/pj.md': '# Journal\n',
    'other.md': '# Other\n',
    'node.json': '{}',
  });
  areaFiles(root, 'coord/worker', { 'charter.md': '# Worker\n', 'notes/child.md': '# Child\n' });
  areaFiles(root, 'other', { 'charter.md': '# Other cell\n', 'notes/sibling.md': '# Sibling\n' });
}

const CONTENT_BY_PATH = () => ({
  '.agents/coord/charter.md': charter(),
  '.agents/coord/checkpoint.md': checkpoint(),
  '.agents/coord/decisions/d.md': decisionD(),
  '.agents/coord/notes/a.md': noteC(),
  '.agents/coord/notes/nested/b.md': '# Nested\n',
  '.agents/coord/tasks/done/closed.md': '# Closed\n',
  '.agents/coord/tasks/open.md': '# Open\n',
  '.agents/coord/worker/charter.md': '# Worker\n',
  '.agents/coord/worker/notes/child.md': '# Child\n',
  '.agents/other/charter.md': '# Other cell\n',
  '.agents/other/notes/sibling.md': '# Sibling\n',
});

test('exported constants describe the allowed portable memory layout', () => {
  assert.equal(DEFAULT_AGENTS_PREFIX, '.agents');
  assert.deepEqual(PORTABLE_MEMORY_FILES, ['charter.md', 'checkpoint.md']);
  assert.deepEqual(PORTABLE_MEMORY_DIRECTORIES, ['notes', 'decisions', 'tasks']);
});

test('allowed layout is indexed exactly; everything else is excluded', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord']);
  assert.deepEqual(documents.map((entry) => entry.path), EXPECTED_COORD);
  const contents = CONTENT_BY_PATH();
  for (const entry of documents) assert.equal(entry.content, contents[entry.path]);
  const indexed = new Set(documents.map((entry) => entry.path));
  for (const forbidden of [
    '.agents/coord/other.md', '.agents/coord/node.json', '.agents/coord/notes/readme.txt',
    '.agents/coord/prompts/p.md', '.agents/coord/prompt-journal/pj.md',
    '.agents/coord/worker/charter.md', '.agents/coord/worker/notes/child.md',
    '.agents/other/charter.md', '.agents/other/notes/sibling.md',
  ]) {
    assert.equal(indexed.has(forbidden), false, `${forbidden} must not be indexed`);
  }
});

test('explicit area lists are order-independent and never implicitly extended', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['other', 'coord', 'coord/worker']);
  assert.deepEqual(documents.map((entry) => entry.path), EXPECTED_ALL);
  assert.equal(new Set(documents.map((entry) => entry.path)).size, EXPECTED_ALL.length);
});

test('options.pathPrefix changes the indexed document prefix', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord'], { pathPrefix: 'memory' });
  assert.deepEqual(documents.map((entry) => entry.path),
    EXPECTED_COORD.map((path) => `memory/${path.slice('.agents/'.length)}`));
});

test('an empty cell and a cell with no .md files collect to an empty array', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'empty', {});
  areaFiles(root, 'onlytxt', { 'notes/readme.txt': 'not a document' });
  assert.deepEqual(collectMarkdownDocuments(root, ['empty']), []);
  assert.deepEqual(collectMarkdownDocuments(root, ['onlytxt']), []);
  assert.deepEqual(collectMarkdownDocuments(root, ['empty', 'onlytxt']), []);
});

test('invalid roots, options and area lists are refused without touching the tree', (t) => {
  const root = tmpRoot(t);
  for (const bad of [undefined, null, 42, '', 'x\u0000y']) {
    expectMemoryError(() => collectMarkdownDocuments(bad, []), 'invalid_root');
  }
  for (const badOptions of [null, [], 'nope']) {
    expectMemoryError(() => collectMarkdownDocuments(root, [], badOptions), 'invalid_scope');
  }
  for (const prefix of ['/abs', '../escape', 'a//b', 'a/', '', 'bad\\path', 'con', 'bad:prefix']) {
    expectMemoryError(() => collectMarkdownDocuments(root, [], { pathPrefix: prefix }), 'invalid_path');
  }
  for (const badAreas of [null, 'coord', {}]) {
    expectMemoryError(() => collectMarkdownDocuments(root, badAreas), 'invalid_scope');
  }
  assert.equal(existsSync(join(root, '_meta')), false);
});

test('reserved, traversal and unsafe area addresses are refused', (t) => {
  const root = tmpRoot(t);
  const badAddresses = [
    42, '', 'a\u0001b', 'a\\b', '/abs', 'abs/', 'a//b', '.', '..', 'a/../b',
    '_meta', '_meta/x', 'config.json', 'cost-journal.jsonl',
    'config.ktav', 'LOCAL.ktav', 'coord/agent.ktav', 'coord/Agent.Ktav',
    'root_orphan_ledger.json', 'preamble.md', '.git',
    'coord/notes', 'coord/tasks', 'coord/charter.md', 'coord/prompts',
    'coord/prompt-journal', 'coord/node.json', 'coord/_meta', 'coord/Notes',
    'coord/preamble.md', 'coord/.git', 'coord/.gitignore',
    'con', '__proto__', 'parent', 'a(b)', 'a:b', 'bad.', 'bad ',
  ];
  for (const address of badAddresses) {
    expectMemoryError(() => collectMarkdownDocuments(root, [address]), 'invalid_scope');
  }
  expectMemoryError(() => collectMarkdownDocuments(root, ['coord', 'coord']), 'invalid_scope');
  expectMemoryError(() => collectMarkdownDocuments(root, ['Coord', 'coord']), 'invalid_scope');
  assert.equal(existsSync(join(root, '_meta')), false);
});

test('missing or wrong-kind roots and areas fail closed', (t) => {
  expectMemoryError(() => collectMarkdownDocuments(join(tmpRoot(t), 'missing'), []), 'incomplete_scan');
  const root = tmpRoot(t);
  writeTree(root, { 'plain.txt': 'not a directory', 'cellfile/keep.txt': 'x' });
  expectMemoryError(() => collectMarkdownDocuments(join(root, 'plain.txt'), []), 'unsafe_path', { cause: true });
  expectMemoryError(() => collectMarkdownDocuments(root, ['ghost']), 'incomplete_scan');
  expectMemoryError(() => collectMarkdownDocuments(root, ['cellfile/keep.txt']), 'unsafe_path', { cause: true });
  const fakeRoot = tmpRoot(t);
  withOverrides({ store: { lstatSync: (path) => path === fakeRoot ? fakeStats({ kind: 'symlink' }) : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(fakeRoot, []), 'unsafe_path', { cause: true }));
});

// Safety tree: a valid coord cell plus a nested knowledge directory.
function safetyTree(t) {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'notes/a.md': noteC(),
    'notes/sub/keep.md': '# Keep\n',
  });
  return { root, cell: join(root, 'coord'), notes: join(root, 'coord', 'notes') };
}

test('symlinked cell document or knowledge directory is refused as unsafe', (t) => {
  const { root, cell, notes } = safetyTree(t);
  withOverrides({ store: { lstatSync: (path) => path === join(cell, 'charter.md') ? fakeStats({ kind: 'symlink' }) : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path', { cause: true }));
  withOverrides({ store: { lstatSync: (path) => path === notes ? fakeStats({ kind: 'symlink' }) : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path', { cause: true }));
});

test('probing failures of knowledge directories fail the scan as incomplete', (t) => {
  const { root, notes } = safetyTree(t);
  const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  withOverrides({ store: { lstatSync: (path) => path === notes ? denied() : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan', { cause: true }));
  const entry = join(notes, 'a.md');
  withOverrides({ store: { lstatSync: (path) => path === entry ? denied() : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan', { cause: true }));
});

test('entries that vanish after listing fail the scan as incomplete', (t) => {
  const { root, notes } = safetyTree(t);
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
  const entry = join(notes, 'a.md');
  // vanished between the walk lstat and the read bracket
  let reads = 0;
  withOverrides({ store: { lstatSync: (path) => path === entry && ++reads >= 2 ? gone() : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan'));
  // vanished between the listing and the walk lstat
  reads = 0;
  withOverrides({ store: { lstatSync: (path) => path === entry && ++reads >= 1 ? gone() : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan'));
  // nested directory vanishes between the parent lstat and the recursion's requireDirectory probe (call 1 = walk lstat, call 2 = recursion's requireDirectory; the cell-marker probe is on sub/charter.md)
  const sub = join(notes, 'sub');
  reads = 0;
  withOverrides({ store: { lstatSync: (path) => path === sub && ++reads >= 2 ? gone() : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan'));
});

test('symlink and special-file entries inside knowledge directories are unsafe', (t) => {
  const { root, notes } = safetyTree(t);
  const entry = join(notes, 'a.md');
  withOverrides({ store: { lstatSync: (path) => path === entry ? fakeStats({ kind: 'symlink' }) : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path'));
  const special = join(notes, 'pipe');
  withOverrides({
    memory: { readdirSync: (path) => path === notes ? [...realReaddir(path), 'pipe'] : realReaddir(path) },
    store: { lstatSync: (path) => path === special ? fakeStats({ kind: 'other' }) : realLstat(path) },
  }, () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path'));
});

test('injected open failures classify ELOOP as unsafe and other errors as incomplete', (t) => {
  const { root, cell } = safetyTree(t);
  const charterPath = join(cell, 'charter.md');
  const failWith = (code) => withOverrides({
    store: { openSync: (path, ...rest) => path === charterPath ? (() => { throw Object.assign(new Error(code), { code }); })() : realOpen(path, ...rest) },
  }, () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), code === 'ELOOP' ? 'unsafe_path' : 'incomplete_scan', { cause: true }));
  failWith('EACCES');
  failWith('ELOOP');
});

// В этих проверках первым читаемым документом должна быть сама заметка.
function notesOnlyTree(t) {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', { 'notes/a.md': noteC() });
  return { root, notes: join(root, 'coord', 'notes') };
}

test('a changed parent directory identity refuses the read', (t) => {
  const { root, notes } = notesOnlyTree(t);
  const entry = join(notes, 'a.md');
  let opened = false;
  let readFileRan = false;
  withOverrides({
    store: {
      openSync: (path, ...rest) => {
        const fd = realOpen(path, ...rest);
        if (path === entry) opened = true;
        return fd;
      },
      lstatSync: (path) => opened && path === notes ? fakeStats({ kind: 'dir', dev: 999, ino: 999 }) : realLstat(path),
      readFileSync: () => { readFileRan = true; throw new Error('must not read'); },
    },
  }, () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path', { cause: true }));
  assert.equal(readFileRan, false);
});

test('a changed file identity between open and read refuses the read', (t) => {
  const { root, notes } = notesOnlyTree(t);
  const entry = join(notes, 'a.md');
  const real = realLstat(entry);
  let reads = 0;
  let readFileRan = false;
  withOverrides({
    store: {
      lstatSync: (path) => {
        if (path !== entry) return realLstat(path);
        reads += 1;
        return reads >= 3 ? fakeStats({ kind: 'file', dev: real.dev, ino: real.ino === 1 ? 2 : 1 }) : realLstat(path);
      },
      readFileSync: () => { readFileRan = true; throw new Error('must not read'); },
    },
  }, () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path', { cause: true }));
  assert.equal(readFileRan, false);
});

test('a replaced knowledge directory identity after listing is unsafe', (t) => {
  const { root, notes } = safetyTree(t);
  let reads = 0;
  withOverrides({ store: { lstatSync: (path) => path === notes && ++reads >= 2 ? fakeStats({ kind: 'dir', dev: 999, ino: 999 }) : realLstat(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'unsafe_path', { cause: true }));
});

test('a failing directory listing fails the scan as incomplete', (t) => {
  const { root, notes } = safetyTree(t);
  withOverrides({ memory: { readdirSync: (path) => path === notes ? (() => { throw new Error('boom'); })() : realReaddir(path) } },
    () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan', { cause: true }));
});

test('non-UTF-8 document bytes are refused as invalid content', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', { 'notes/bad.md': Buffer.from([0xc3, 0x28]) });
  expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'invalid_content');
});

test('a non-portable collected path is refused before the file is read', (t) => {
  const { root, notes } = notesOnlyTree(t);
  let readFileRan = false;
  withOverrides({
    memory: { readdirSync: (path) => path === notes ? ['bad:name.md'] : realReaddir(path) },
    store: {
      lstatSync: (path) => path === join(notes, 'bad:name.md') ? fakeStats({ kind: 'file', dev: 1, ino: 2 }) : realLstat(path),
      readFileSync: () => { readFileRan = true; throw new Error('must not read'); },
    },
  }, () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'invalid_path'));
  assert.equal(readFileRan, false);
});

test('a child agent named decisions is skipped implicitly but collected explicitly', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', { 'charter.md': charter(), 'notes/a.md': noteC() });
  areaFiles(root, 'coord/decisions', {
    'charter.md': '# Child charter\n',
    'notes/child.md': '# Child note\n',
    'tasks/t.md': '# Child task\n',
    'prompts/p.md': '# Prompt\n',
    'prompt-journal/j.md': '# Journal\n',
    '.git/g.md': '# Git\n',
    '_meta/m.md': '# Meta\n',
  });
  const implicit = collectMarkdownDocuments(root, ['coord']);
  assert.deepEqual(implicit.map((entry) => entry.path),
    ['.agents/coord/charter.md', '.agents/coord/notes/a.md']);
  const explicit = collectMarkdownDocuments(root, ['coord', 'coord/decisions']);
  assert.deepEqual(explicit.map((entry) => entry.path), [
    '.agents/coord/charter.md', '.agents/coord/decisions/charter.md',
    '.agents/coord/decisions/notes/child.md', '.agents/coord/decisions/tasks/t.md',
    '.agents/coord/notes/a.md',
  ]);
  const indexed = explicit.map((entry) => entry.path).join('\n');
  for (const forbidden of ['prompts/p.md', 'prompt-journal/j.md', '.git/g.md', '_meta/m.md']) {
    assert.equal(indexed.includes(forbidden), false, `${forbidden} must not be indexed`);
  }
});

test('genuine decisions, nested neighbour cells and private entries are separated', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'decisions/decision.md': '# Decision\n',
    'decisions/team/charter.md': '# Team\n',
    'decisions/team/notes/team-note.md': '# Team note\n',
    'notes/_meta/x.md': '# X\n',
    'notes/prompts/x.md': '# X\n',
    'notes/prompt-journal/x.md': '# X\n',
    'notes/.git/x.md': '# X\n',
    'notes/archive/deep.md': '# Deep\n',
    'notes/node.json': '{}',
    'notes/preamble.md': '# Preamble\n',
    'notes/.gitignore': 'ignored',
    'notes/ignored.txt': 'ignored',
    'tasks/done/closed.md': '# Closed\n',
    'tasks/prompts/x.md': '# X\n',
    'tasks/archive/old.md': '# Old\n',
  });
  const documents = collectMarkdownDocuments(root, ['coord']);
  assert.deepEqual(documents.map((entry) => entry.path), [
    '.agents/coord/charter.md', '.agents/coord/decisions/decision.md',
    '.agents/coord/notes/archive/deep.md', '.agents/coord/tasks/archive/old.md',
    '.agents/coord/tasks/done/closed.md',
  ]);
  const explicit = collectMarkdownDocuments(root, ['coord/decisions/team']);
  assert.deepEqual(explicit.map((entry) => entry.path), [
    '.agents/coord/decisions/team/charter.md',
    '.agents/coord/decisions/team/notes/team-note.md',
  ]);
});

test('legitimate engine-colliding addresses are accepted and collected', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord/checkpoints', { 'charter.md': '# Cell\n' });
  areaFiles(root, 'coord/checkpoint.md', { 'charter.md': '# Cell\n' });
  areaFiles(root, 'coord/config.json', { 'charter.md': '# Cell\n' });
  areaFiles(root, 'coord/events.jsonl', { 'charter.md': '# Cell\n' });
  areaFiles(root, 'notes', { 'charter.md': '# Cell\n' });
  areaFiles(root, '.gitignore', { 'charter.md': '# Cell\n' });
  areaFiles(root, 'events.jsonl', { 'charter.md': '# Cell\n' });
  const addresses = ['coord/checkpoints', 'coord/checkpoint.md', 'coord/config.json',
    'coord/events.jsonl', 'notes', '.gitignore', 'events.jsonl'];
  const documents = collectMarkdownDocuments(root, addresses);
  assert.deepEqual(documents.map((entry) => entry.path),
    addresses.map((address) => `.agents/${address}/charter.md`).sort());
});

test('a failing cell-marker probe fails the scan as incomplete', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'decisions/decision.md': '# Decision\n',
  });
  const marker = join(root, 'coord', 'decisions', 'charter.md');
  withOverrides({ store: { lstatSync: (path) => path === marker
    ? (() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); })()
    : realLstat(path) } },
  () => expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'incomplete_scan', { cause: true }));
});

test('a decisions-tree profile marker without charter.md is refused as ambiguous', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'decisions/team/notes/x.md': '# Team note\n',
    'decisions/team/node.json': '{}',
  });
  expectMemoryError(() => collectMarkdownDocuments(root, ['coord']), 'conflict');
  const direct = tmpRoot(t);
  areaFiles(direct, 'coord', { 'charter.md': charter(), 'decisions/AGENT.KTAV': 'x' });
  expectMemoryError(() => collectMarkdownDocuments(direct, ['coord']), 'conflict');
  const notesTree = tmpRoot(t);
  areaFiles(notesTree, 'coord', {
    'charter.md': charter(),
    'notes/sub/node.json': '{}',
    'notes/sub/agent.ktav': 'x',
    'notes/sub/a.md': '# A\n',
  });
  const documents = collectMarkdownDocuments(notesTree, ['coord']);
  assert.deepEqual(documents.map((entry) => entry.path), [
    '.agents/coord/charter.md', '.agents/coord/notes/sub/a.md',
  ]);
});

test('the portable-memory seams are distinct mutable objects', () => {
  assert.equal(typeof portableMemoryDeps.readdirSync, 'function');
  assert.equal(typeof snapshotStoreDeps.lstatSync, 'function');
  assert.notEqual(portableMemoryDeps.readdirSync, snapshotStoreDeps.lstatSync);
});
