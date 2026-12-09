import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  localStamp, localDateTime, endpointName, promptSlug, slugOfBrief, promptFileName, collectPromptFiles,
} from '../../../../skills/agent-new/assets/lib/work/prompts/layout.js';
import { treePath } from '../../../../skills/agent-new/assets/lib/work/prompts/chain.js';
import { freeName, promptHeader, recordPrompt } from '../../../../skills/agent-new/assets/lib/work/prompts/record.js';

test('localStamp gives local folder, dashed time and ISO time with the UTC offset', () => {
  const date = new Date(2026, 11, 9, 16, 59, 35);
  const stamp = localStamp(date);
  assert.equal(stamp.folder, '2026-12/09');
  assert.equal(stamp.time, '16-59-35');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const mm = String(Math.abs(offset) % 60).padStart(2, '0');
  assert.equal(stamp.iso, `2026-12-09T16:59:35${sign}${hh}:${mm}`);
});

test('localDateTime is the journal clock with a space and seconds: YYYY-MM-DD HH:MM:SS+HH:MM', () => {
  const date = new Date(2026, 11, 9, 16, 59, 35);
  assert.equal(localDateTime(date), localStamp(date).iso.replace('T', ' '));
  assert.match(localDateTime(new Date()), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

test('file names: from and to with "." for "/", "user" for the owner, dashes only', () => {
  assert.equal(promptFileName({ time: '16-59-35', from: 'backend/db', to: 'root', slug: 'schema-check' }),
    '16-59-35-backend.db-to-root-schema-check.md');
  assert.equal(promptFileName({ time: '08-00-01', from: null, to: 'root/child', slug: 'prompt' }),
    '08-00-01-user-to-root.child-prompt.md');
  assert.equal(endpointName(null), 'user');
});

test('promptSlug: first words, lowercase ASCII, dashes, at most 40 characters, no trailing dash', () => {
  assert.equal(promptSlug('Please, check the DB schema! Now.'), 'please-check-the-db-schema-now');
  assert.equal(promptSlug('   '), 'prompt');
  assert.equal(promptSlug('Привет мир'), 'prompt');
  const long = promptSlug('alpha beta gamma delta epsilon zeta eta theta iota kappa');
  assert.equal(long, 'alpha-beta-gamma-delta-epsilon-zeta-eta');
  assert.ok(long.length <= 40);
});

test('slugOfBrief reads the slug out of a brief file name', () => {
  assert.equal(slugOfBrief('2026-12-09-1601-prompt-journal.md'), 'prompt-journal');
  assert.equal(slugOfBrief('weird.name_x.md'), 'weird-name-x');
});

test('treePath: owner, child to parent, parent to child, sibling through the parent, peers in other roots', () => {
  assert.deepEqual(treePath(null, 'a/b'), ['a', 'a/b']);
  assert.deepEqual(treePath(null, 'a'), ['a']);
  assert.deepEqual(treePath('a/b', 'a'), ['a/b', 'a']);
  assert.deepEqual(treePath('a', 'a/b'), ['a', 'a/b']);
  assert.deepEqual(treePath('a/b', 'a/c'), ['a/b', 'a', 'a/c']);
  assert.deepEqual(treePath('a/b', 'a/b'), ['a/b']);
  assert.deepEqual(treePath('a/b/c', 'a/d'), ['a/b/c', 'a/b', 'a', 'a/d']);
  assert.deepEqual(treePath('x/y', 'z'), ['x/y', 'x', 'z']);
});

test('freeName never returns an existing file: -2, -3 suffixes before .md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-journal-unit-'));
  try {
    const base = '16-59-35-user-to-root-x.md';
    assert.equal(freeName(dir, base), base);
    writeFileSync(join(dir, base), 'first');
    assert.equal(freeName(dir, base), '16-59-35-user-to-root-x-2.md');
    writeFileSync(join(dir, '16-59-35-user-to-root-x-2.md'), 'second');
    assert.equal(freeName(dir, base), '16-59-35-user-to-root-x-3.md');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('promptHeader lists the fields, and the copies-not-written line only when something is missing', () => {
  const base = {
    kind: 'up', from: 'root/child', to: 'root', session: 'main', iso: '2026-12-09T16:59:35+03:00',
    chain: ['root/child', 'root'], brief: null, slug: 'x', caller: { agent: 'root/child', via: 'env' },
  };
  const plain = promptHeader({ ...base, missing: [] });
  assert.match(plain, /^# Prompt up: root\.child -> root\n/);
  assert.match(plain, /- kind: up\n- from: root\.child\n- to: root\n- session: main\n- time: 2026-12-09T16:59:35\+03:00\n- chain: root\/child, root\n/);
  assert.match(plain, /- caller: agent root\/child \(via env\)\n/);
  assert.doesNotMatch(plain, /copies not written/);
  const withBrief = promptHeader({ ...base, brief: '2026-12-09-1601-x.md', slug: 'x', caller: null, missing: [{ node: 'root', reason: 'boom' }] });
  assert.match(withBrief, /- task slug: x\n- brief file: tasks\/2026-12-09-1601-x\.md\n/);
  assert.match(withBrief, /- caller: owner\n/);
  assert.match(withBrief, /- copies not written: root \(boom\)\n/);
});

test('recordPrompt with the journal off writes nothing and returns null', () => {
  assert.equal(recordPrompt({ kind: 'send', to: 'root', text: 'hi', enabled: false }), null);
});

// The reader behind `subtree --knowledge`: a damaged prompts/ never makes it throw.
function withTempCell(fn) {
  const cell = mkdtempSync(join(tmpdir(), 'prompt-journal-reader-'));
  try { return fn(join(cell, 'prompts')); } finally { rmSync(cell, { recursive: true, force: true }); }
}

test('reader: a prompts entry that is a file, not a folder, lists no prompts', () => withTempCell((prompts) => {
  writeFileSync(prompts, 'a file where the folder should be');
  assert.deepEqual(collectPromptFiles(prompts), []);
}));

test('reader: a missing prompts folder lists no prompts', () => withTempCell((prompts) => {
  assert.deepEqual(collectPromptFiles(prompts), []);
}));

test('reader: an unreadable subfolder is skipped; the readable prompts are still listed, oldest first', () => withTempCell((prompts) => {
  mkdirSync(join(prompts, '2026-11', '30'), { recursive: true });
  writeFileSync(join(prompts, '2026-11', '30', '09-00-00-user-to-root-a.md'), 'x');
  mkdirSync(join(prompts, '2026-12', '09'), { recursive: true });
  writeFileSync(join(prompts, '2026-12', '09', '16-59-35-user-to-root-b.md'), 'y');
  const denied = (dir, opts) => {
    if (dir.endsWith(join('2026-11', '30'))) {
      const error = new Error('EACCES: permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return readdirSync(dir, opts);
  };
  const files = collectPromptFiles(prompts, denied);
  assert.deepEqual(files.map((f) => f.slice(prompts.length + 1).split(/[\\/]/).join('/')), ['2026-12/09/16-59-35-user-to-root-b.md']);
  // Without the injected failure the same tree lists both, oldest first.
  assert.equal(collectPromptFiles(prompts).length, 2);
}));
