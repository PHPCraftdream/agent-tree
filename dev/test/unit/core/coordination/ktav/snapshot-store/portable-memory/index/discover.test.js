// Discovery regression tests for portable-memory/discover.js (part C1).
// Covers: complete sorted area discovery without ever reading file contents,
// root contract names and allowed dot areas (.team, root/.team) with known
// private/service/tool directories skipped before any probe, profile
// ambiguity refusal for multiple or case-variant profile markers, the
// decisions-tree profile-without-charter refusal, legacy node.json +
// agent.ktav presence acceptance and conflicts, the refusal matrix on
// invalid/unsafe roots, and the fail-closed traversal matrix through
// seam-injected failures (no real symlinks; Windows-host compatible).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { discoverAllowedAreas } from '../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';
import {
  areaFiles, expectMemoryError, fakeStats, join, realLstat, realReaddir,
  portableMemoryDeps, snapshotStoreDeps, tmpRoot, withOverrides, writeTree,
} from '../fixtures.js';

const noReadStore = { readFileSync: () => { throw new Error('discovery must not read file contents'); } };

// Simulate case-variant names in one real directory without creating two
// names that collapse on case-insensitive filesystems.
function withVirtualListing(dir, names, fn) {
  return withOverrides({
    memory: { readdirSync: (p) => p === dir ? [...names] : realReaddir(p) },
    store: {
      lstatSync: (p) => {
        const matched = names.find((name) => join(dir, name) === p);
        return matched !== undefined && !existsSync(p) ? fakeStats({ kind: 'file' }) : realLstat(p);
      },
    },
  }, fn);
}

test('discoverAllowedAreas lists every clean-clone area sorted, reading no contents and writing nothing', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'a', { 'charter.md': '# A\n' });
  areaFiles(root, 'a/c', { 'notes/x.md': '# X\n' });
  areaFiles(root, 'a-b', { 'charter.md': '# AB\n' });
  areaFiles(root, 'coord', {
    'charter.md': '# C\n', 'notes/a.md': '# A\n', 'prompts/p.md': '# P\n',
    'decisions/d.md': '# D\n', 'node.json': '{}',
  });
  areaFiles(root, 'coord/worker', { 'charter.md': '# W\n', 'notes/b.md': '# B\n' });
  areaFiles(root, 'coord/decisions/team', { 'charter.md': '# T\n', 'notes/t.md': '# T\n' });
  areaFiles(root, 'other', { 'notes/s.md': '# S\n' });
  withOverrides({ store: noReadStore }, () => {
    assert.deepEqual(discoverAllowedAreas(root), [
      'a', 'a-b', 'a/c', 'coord', 'coord/decisions/team', 'coord/worker', 'other',
    ]);
  });
  assert.equal(existsSync(join(root, '_meta')), false);
});

test('root contract names and allowed dot areas are discovered; known private entries are skipped and never probed', (t) => {
  const root = tmpRoot(t);
  for (const name of ['notes', 'tasks', 'prompts', 'charter.md', '.gitignore', 'events.jsonl', '.team']) {
    areaFiles(root, name, { 'charter.md': `# ${name}\n` });
  }
  areaFiles(root, 'root', { 'charter.md': '# Root\n' });
  areaFiles(root, 'root/.team', { 'charter.md': '# Nested team\n' });
  writeTree(root, { 'stray.txt': 'stray' });
  const rootPrivate = ['_meta', '.git', '.rush', '.crush', '.codex', '.gemini', '.opencode', '.dsh', '.claude'];
  for (const private_ of rootPrivate) {
    areaFiles(root, private_, { 'private/file.txt': 'secret' });
  }
  areaFiles(root, 'coord', {
    'charter.md': '# C\n',
    'checkpoints/cp.md': '# CP\n',
    'config.json/keep.txt': 'x', 'events.jsonl/e.md': '# E\n',
    'decisions/d.md': '# D\n',
    'decisions/team/charter.md': '# T\n', 'decisions/team/sub/notes/x.md': '# X\n',
    'prompts/p.md': '# P\n', 'notes/a.md': '# A\n', 'tasks/t.md': '# T\n',
    'prompt-journal/j.md': '# J\n',
    '.team/charter.md': '# CTeam\n',
  });
  const nestedPrivate = ['.gitignore', '_meta', '.git', '.claude', '.rush', '.crush', '.codex', '.gemini', '.opencode', '.dsh'];
  for (const private_ of nestedPrivate) {
    areaFiles(root, `coord/${private_}`, { 'g.md': 'g' });
  }
  areaFiles(root, 'coord/checkpoint.md', { 'charter.md': '# Marker\n' });
  const coord = join(root, 'coord');
  const listed = [];
  const probed = [];
  withOverrides({
    memory: { readdirSync: (p) => { listed.push(p); return realReaddir(p); } },
    store: { lstatSync: (p) => { probed.push(p); return realLstat(p); } },
  }, () => {
    assert.deepEqual(discoverAllowedAreas(root), [
      '.gitignore', '.team', 'charter.md', 'coord', 'coord/.team', 'coord/checkpoint.md',
      'coord/checkpoints', 'coord/config.json', 'coord/decisions/team', 'coord/decisions/team/sub',
      'coord/events.jsonl', 'events.jsonl', 'notes', 'prompts', 'root', 'root/.team', 'tasks',
    ]);
  });
  for (const private_ of rootPrivate) {
    const dir = join(root, private_);
    assert.ok(!listed.includes(dir), `readdir must not list ${private_}`);
    assert.ok(!probed.includes(dir), `lstat must not probe ${private_}`);
  }
  for (const private_ of ['prompts', 'notes', 'tasks', 'prompt-journal', ...nestedPrivate]) {
    const dir = join(coord, private_);
    assert.ok(!listed.includes(dir), `readdir must not list coord/${private_}`);
    assert.ok(!probed.includes(dir), `lstat must not probe coord/${private_}`);
  }
});

test('legacy node.json and agent.ktav presence is accepted unparsed; doubles conflict', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'legacy', { 'node.json': '{}' });
  areaFiles(root, 'ktav', { 'agent.ktav': 'not valid ktav' });
  areaFiles(root, 'plain', { 'charter.md': '# P\n' });
  withOverrides({ store: noReadStore }, () => {
    assert.deepEqual(discoverAllowedAreas(root), ['ktav', 'legacy', 'plain']);
  });
  // `legacy` alone is fine; the conflict fires only once both profiles exist.
  areaFiles(root, 'legacy', { 'agent.ktav': 'ktav' });
  withOverrides({ store: noReadStore }, () => {
    const error = expectMemoryError(() => discoverAllowedAreas(root), 'conflict');
    assert.ok(error.message.includes('legacy'), error.message);
  });
  const root2 = tmpRoot(t);
  areaFiles(root2, 'coord/decisions', { 'charter.md': '# C\n', 'node.json': '{}' });
  withOverrides({ store: noReadStore }, () => {
    assert.deepEqual(discoverAllowedAreas(root2), ['coord', 'coord/decisions']);
  });
  areaFiles(root2, 'coord/decisions', { 'agent.ktav': 'ktav' });
  withOverrides({ store: noReadStore }, () => {
    const error = expectMemoryError(() => discoverAllowedAreas(root2), 'conflict');
    assert.ok(error.message.includes('coord/decisions'), error.message);
  });
});

test('profile ambiguity refuses any multiple or case-variant profile marker without naming two formats for one kind', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'three', { 'charter.md': '# C\n' });
  withVirtualListing(join(root, 'three'), ['NODE.JSON', 'agent.ktav', 'charter.md', 'node.json'], () => {
    withOverrides({ store: noReadStore }, () => {
      const error = expectMemoryError(() => discoverAllowedAreas(root), 'conflict');
      assert.ok(error.message.includes('three'), error.message);
      assert.ok(error.message.includes('Both node.json and agent.ktav'), error.message);
    });
  });
  const sameKind = tmpRoot(t);
  areaFiles(sameKind, 'legacy', { 'charter.md': '# C\n' });
  withVirtualListing(join(sameKind, 'legacy'), ['NODE.JSON', 'Node.Json', 'charter.md', 'node.json'], () => {
    withOverrides({ store: noReadStore }, () => {
      const error = expectMemoryError(() => discoverAllowedAreas(sameKind), 'conflict');
      assert.match(error.message, /Multiple node\.json profile files exist at legacy/);
      assert.ok(error.message.includes('NODE.JSON') && error.message.includes('Node.Json') && error.message.includes('node.json'), error.message);
      assert.equal(error.message.includes('Both node.json and agent.ktav'), false);
    });
  });
  const ktavOnly = tmpRoot(t);
  areaFiles(ktavOnly, 'ktav', { 'charter.md': '# C\n' });
  withVirtualListing(join(ktavOnly, 'ktav'), ['AGENT.KTAV', 'agent.ktav', 'charter.md'], () => {
    withOverrides({ store: noReadStore }, () => {
      const error = expectMemoryError(() => discoverAllowedAreas(ktavOnly), 'conflict');
      assert.match(error.message, /Multiple agent\.ktav profile files exist at ktav/);
      assert.equal(error.message.includes('Both node.json and agent.ktav'), false);
    });
  });
});

test('a decisions-tree directory with a profile but no charter.md refuses as ambiguous, not parent notes', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': '# C\n',
    'decisions/decision.md': '# D\n',
    'decisions/team/notes/x.md': '# X\n',
    'decisions/team/node.json': '{}',
  });
  withOverrides({ store: noReadStore }, () => {
    const error = expectMemoryError(() => discoverAllowedAreas(root), 'conflict');
    assert.ok(error.message.includes('coord/decisions/team'), error.message);
    assert.match(error.message, /without a charter\.md marker/);
  });
  const direct = tmpRoot(t);
  areaFiles(direct, 'coord', { 'charter.md': '# C\n', 'decisions/AGENT.KTAV': 'x' });
  withOverrides({ store: noReadStore }, () => {
    const error = expectMemoryError(() => discoverAllowedAreas(direct), 'conflict');
    assert.ok(error.message.includes('coord/decisions'), error.message);
  });
  // A real decisions cell (charter.md present) is a normal cell; child dirs named
  // decisions inside it are handled recursively and case duplicates still conflict.
  const cell = tmpRoot(t);
  areaFiles(cell, 'coord', {
    'charter.md': '# C\n',
    'decisions/charter.md': '# DC\n',
    'decisions/node.json': '{}',
    'decisions/decisions/charter.md': '# Nested decisions\n',
  });
  withOverrides({ store: noReadStore }, () => {
    assert.deepEqual(discoverAllowedAreas(cell), ['coord', 'coord/decisions', 'coord/decisions/decisions']);
  });
  withVirtualListing(join(cell, 'coord', 'decisions'), ['NODE.JSON', 'charter.md', 'node.json'], () => {
    withOverrides({ store: noReadStore }, () => {
      const error = expectMemoryError(() => discoverAllowedAreas(cell), 'conflict');
      assert.match(error.message, /Multiple node\.json profile files exist at coord\/decisions/);
    });
  });
});

test('discovery refuses invalid roots without touching anything', (t) => {
  for (const value of [undefined, null, 42, '', 'a\u0000b']) {
    expectMemoryError(() => discoverAllowedAreas(value), 'invalid_root');
  }
});

test('a missing root path fails the scan without a cause', (t) => {
  const root = tmpRoot(t);
  expectMemoryError(() => discoverAllowedAreas(join(root, 'absent')), 'incomplete_scan');
});

test('a root path that is a regular file is refused as unsafe', (t) => {
  const root = tmpRoot(t);
  const file = join(writeTree(join(root, 'outer'), { 'file.txt': 'x' }), 'file.txt');
  const error = expectMemoryError(() => discoverAllowedAreas(file), 'unsafe_path', { cause: true });
  assert.ok(error.message.includes('agents root'), error.message);
});

test('a symlinked root (seam) is refused as unsafe', (t) => {
  const root = tmpRoot(t);
  const fake = join(root, 'link');
  withOverrides({ store: { lstatSync: (p) => p === fake ? fakeStats({ kind: 'symlink' }) : realLstat(p) } }, () => {
    expectMemoryError(() => discoverAllowedAreas(fake), 'unsafe_path', { cause: true });
  });
});

test('a root area named parent (reserved segment) is invalid_scope', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'parent', { 'charter.md': '# P\n' });
  expectMemoryError(() => discoverAllowedAreas(root), 'invalid_scope');
});

test('a nested reserved cell name (coord/node.json directory) is invalid_scope', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', { 'charter.md': '# C\n', 'node.json/keep.txt': 'x' });
  expectMemoryError(() => discoverAllowedAreas(root), 'invalid_scope');
});

test('a duplicate area listing (seam) is invalid_scope', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    memory: { readdirSync: (p) => p === root ? [...realReaddir(p), 'coord'] : realReaddir(p) },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'invalid_scope');
  });
});

test('a symlink entry inside a cell is refused as unsafe', (t) => {
  const root = tmpRoot(t);
  const coord = join(root, 'coord');
  const marker = join(coord, 'charter.md');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    store: { lstatSync: (p) => p === marker ? fakeStats({ kind: 'symlink' }) : realLstat(p) },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'unsafe_path');
  });
});

test('a special (non-file non-directory) entry is refused as unsafe', (t) => {
  const root = tmpRoot(t);
  const coord = join(root, 'coord');
  const pipe = join(coord, 'pipe');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    memory: { readdirSync: (p) => p === coord ? [...realReaddir(p), 'pipe'] : realReaddir(p) },
    store: { lstatSync: (p) => p === pipe ? fakeStats({ kind: 'other' }) : realLstat(p) },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'unsafe_path');
  });
});

test('an entry that vanishes after listing fails the scan without a cause', (t) => {
  const root = tmpRoot(t);
  const ghost = join(root, 'ghost');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    memory: { readdirSync: (p) => p === root ? [...realReaddir(p), 'ghost'] : realReaddir(p) },
    store: { lstatSync: (p) => { if (p === ghost) { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } return realLstat(p); } },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'incomplete_scan');
  });
});

test('an EACCES lstat failure for a cell path fails the scan with a cause', (t) => {
  const root = tmpRoot(t);
  const coord = join(root, 'coord');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    store: { lstatSync: (p) => { if (p === coord) { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } return realLstat(p); } },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'incomplete_scan', { cause: true });
  });
});

test('a readdir failure for a cell path fails the scan with a cause', (t) => {
  const root = tmpRoot(t);
  const coord = join(root, 'coord');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  withOverrides({
    memory: { readdirSync: (p) => { if (p === coord) { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } return realReaddir(p); } },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'incomplete_scan', { cause: true });
  });
});

test('a directory identity change after listing is refused as unsafe', (t) => {
  const root = tmpRoot(t);
  const coord = join(root, 'coord');
  areaFiles(root, 'coord', { 'charter.md': '# C\n' });
  const real = realLstat(coord);
  let coordLstats = 0;
  withOverrides({
    store: {
      lstatSync: (p) => {
        if (p !== coord) return realLstat(p);
        coordLstats += 1;
        return coordLstats === 1 ? real : fakeStats({ kind: 'dir', dev: real.dev + 1, ino: real.ino });
      },
    },
  }, () => {
    expectMemoryError(() => discoverAllowedAreas(root), 'unsafe_path', { cause: true });
  });
  assert.ok(coordLstats >= 2, 'the cell directory must have been re-verified');
});
