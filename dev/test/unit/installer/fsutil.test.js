import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  listFilesRel, pruneOrphanDirs, pruneOrphans, readFileMaybe, TMP_RETRIES, writeFileAtomic,
} from '../../../../installer/lib/fsutil.js';
import { SKILL_MANIFEST_LEAF } from '../../../../installer/lib/scope.js';
import { LegacyAgentTree, SetForAgentTree, SentinelAgentTree } from '../../../../installer/lib/sentinel.js';
import { tempRoot } from '../../helpers/installer/fixtures.js';

test('writes exact bytes atomically, overwrites, and creates nested directories', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'nested', 'tree', 'payload.bin');
  const first = Buffer.from([0, 1, 255]);
  writeFileAtomic(dest, first);
  assert.deepEqual(readFileSync(dest), first);
  const second = Buffer.from('replacement');
  writeFileAtomic(dest, second);
  assert.deepEqual(readFileSync(dest), second);
});

test('atomic rename succeeds once with a unique exclusive temp path', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'recorded.txt');
  const calls = [];
  writeFileAtomic(dest, Buffer.from('payload'), (from, to) => {
    calls.push([from, to]);
    renameSync(from, to);
  });
  assert.equal(calls.length, 1);
  const [from, to] = calls[0];
  assert.equal(to, dest);
  assert.notEqual(from, dest);
  assert.ok(from.startsWith(`${dest}.`));
  assert.ok(from.includes(String(process.pid)));
  assert.equal(readFileSync(dest, 'utf8'), 'payload');
  assert.deepEqual(readdirSync(root), ['recorded.txt']);
});

test('atomic rename retries transient errors five times and cleans up', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'locked.txt');
  const failure = Object.assign(new Error('locked'), { code: 'EPERM' });
  let calls = 0;
  const bystander = join(root, 'locked.txt.user');
  writeFileSync(bystander, 'user file');
  assert.throws(() => writeFileAtomic(dest, 'payload', () => { calls++; throw failure; }), (error) => error === failure);
  assert.equal(calls, 5);
  assert.deepEqual(readdirSync(root), ['locked.txt.user']);
  assert.equal(readFileSync(bystander, 'utf8'), 'user file');
});

test('atomic rename does not retry permanent errors', (t) => {
  const root = tempRoot(t);
  const failure = Object.assign(new Error('invalid'), { code: 'EINVAL' });
  let calls = 0;
  assert.throws(() => writeFileAtomic(join(root, 'invalid.txt'), 'payload', () => {
    calls++;
    throw failure;
  }), (error) => error === failure);
  assert.equal(calls, 1);
  assert.deepEqual(readdirSync(root), []);
});

test('atomic rename retries once and then succeeds', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'retry.txt');
  const failure = Object.assign(new Error('busy'), { code: 'EPERM' });
  let calls = 0;
  writeFileAtomic(dest, 'payload', (from, to) => {
    calls++;
    if (calls === 1) throw failure;
    renameSync(from, to);
  });
  assert.equal(calls, 2);
  assert.equal(readFileSync(dest, 'utf8'), 'payload');
  assert.deepEqual(readdirSync(root), ['retry.txt']);
});

test('reads present and missing files', (t) => {
  const root = tempRoot(t);
  const present = join(root, 'present');
  writeFileSync(present, 'bytes');
  const [found, bytes] = readFileMaybe(present);
  assert.equal(found, true);
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(bytes.toString(), 'bytes');
  assert.deepEqual(readFileMaybe(join(root, 'missing')), [false, null]);
});

test('lists only files with slash-separated relative paths', (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, 'nested', 'deeper'), { recursive: true });
  writeFileSync(join(root, 'top.txt'), 'top');
  writeFileSync(join(root, 'nested', 'deeper', 'leaf.txt'), 'leaf');
  assert.deepEqual(listFilesRel(root).sort(), ['nested/deeper/leaf.txt', 'top.txt']);
  assert.deepEqual(listFilesRel(join(root, 'missing')), []);
});

test('prunes only loose owned files', (t) => {
  const root = tempRoot(t);
  writeFileSync(join(root, 'known.md'), SentinelAgentTree);
  writeFileSync(join(root, 'current.md'), SentinelAgentTree);
  writeFileSync(join(root, 'legacy.md'), LegacyAgentTree);
  writeFileSync(join(root, 'foreign.md'), 'user content');
  assert.equal(pruneOrphans(root, new Set(['known.md']), SetForAgentTree), 2);
  assert.deepEqual(readdirSync(root).sort(), ['foreign.md', 'known.md']);
  assert.equal(pruneOrphans(join(root, 'missing'), new Set(), SetForAgentTree), 0);
});

test('prunes clean owned orphan directories and preserves foreign or user data', (t) => {
  const root = tempRoot(t);
  for (const [name, body] of [
    ['current', SentinelAgentTree],
    ['legacy', LegacyAgentTree],
    ['foreign', 'user content'],
  ]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, SKILL_MANIFEST_LEAF), body);
  }
  mkdirSync(join(root, 'no-manifest'));
  mkdirSync(join(root, 'extra'));
  writeFileSync(join(root, 'extra', SKILL_MANIFEST_LEAF), SentinelAgentTree);
  writeFileSync(join(root, 'extra', 'notes.txt'), 'keep me');

  assert.deepEqual(pruneOrphanDirs(root, new Set(), SKILL_MANIFEST_LEAF, SetForAgentTree), {
    pruned: 2,
    preserved: ['extra'],
  });
  assert.deepEqual(readdirSync(root).sort(), ['extra', 'foreign', 'no-manifest']);
  assert.equal(readFileSync(join(root, 'extra', 'notes.txt'), 'utf8'), 'keep me');
  assert.deepEqual(pruneOrphanDirs(join(root, 'missing'), new Set(), SKILL_MANIFEST_LEAF, SetForAgentTree), {
    pruned: 0,
    preserved: [],
  });
});

test('readFileMaybe and pruneOrphans propagate non-ENOENT failures', (t) => {
  const dir = tempRoot(t);
  const cursed = join(dir, 'bad\0name');
  assert.throws(() => readFileMaybe(cursed));
  assert.throws(() => pruneOrphans(cursed, new Set(), SetForAgentTree));
});

test('an occupied generated name is skipped and its file survives', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'target.txt');
  const occupied = `${dest}.occupied.tmp`;
  writeFileSync(occupied, 'user scratch');
  let calls = 0;
  writeFileAtomic(dest, 'payload', renameSync, (path, attempt) => {
    calls++;
    return attempt === 0 ? occupied : `${path}.fallback.${attempt}.tmp`;
  });
  assert.equal(calls, 2);
  assert.equal(readFileSync(dest, 'utf8'), 'payload');
  assert.equal(readFileSync(occupied, 'utf8'), 'user scratch');
  assert.deepEqual(readdirSync(root).sort(), ['target.txt', 'target.txt.occupied.tmp']);
});

test('always occupied names exhaust retries without touching the file', (t) => {
  const root = tempRoot(t);
  const dest = join(root, 'guarded.txt');
  const occupied = `${dest}.taken.tmp`;
  writeFileSync(occupied, 'user scratch');
  let calls = 0;
  assert.throws(() => writeFileAtomic(dest, 'payload', renameSync, () => {
    calls++;
    return occupied;
  }));
  assert.equal(calls, TMP_RETRIES);
  assert.equal(readFileSync(occupied, 'utf8'), 'user scratch');
  assert.deepEqual(readdirSync(root), ['guarded.txt.taken.tmp']);
});
