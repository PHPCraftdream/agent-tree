import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Isolated regressions for the #41 no-follow rule: the events journal and its
// signing key are never read or written THROUGH a substituted symlink or other
// non-regular file. Everything runs inside its own mkdtemp directories under
// the OS tempdir (never .agents); the journal path seam and the key path seam
// point the modules at those directories. All tests are NOT RUN here (user
// forbids local execution this round).
const root = mkdtempSync(join(tmpdir(), 'agent-tree-events-links-'));
process.argv = ['node', 'events-links', '--agents-root', root];
const capture = await import('../../../../../skills/agent-new/assets/lib/events/capture.js');
const keyMod = await import('../../../../../skills/agent-new/assets/lib/events/key.js');
const readMod = await import('../../../../../skills/agent-new/assets/lib/events/read.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

// Symlink creation needs privileges on some Windows setups: skip cleanly.
const link = (target, path, type = 'file') => {
  try { symlinkSync(target, path, type); return true; } catch { return false; }
};
function refusalCode(fn) {
  try { fn(); return null; } catch (error) { return { code: error.code, message: error.message }; }
}
const VALID_EVENT = { kind: 'run_started', fields: { agent: 'root', run: '1-2', call: 'send', status: 'started' } };

test('a symlinked journal is never followed: the append silently drops, the cold read refuses', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-journal-'));
  const target = join(dir, 'outside-target.jsonl');
  const SENTINEL = 'SENTINEL-UNTOUCHED\n';
  writeFileSync(target, SENTINEL);
  const journalPath = join(dir, 'events.jsonl');
  if (!link(target, journalPath)) return t.skip('symlink unavailable on this platform');
  const restore = capture.setEventsJournalPathForTests(journalPath);
  try {
    // Best-effort append: refused (the link is not followed, the target keeps
    // its exact content) without throwing.
    assert.equal(capture.appendEvent(VALID_EVENT.kind, VALID_EVENT.fields), false);
    assert.equal(readFileSync(target, 'utf8'), SENTINEL, 'the out-of-tree sentinel was written through');
    assert.equal(existsSyncAny(dir, 'events.jsonl.tmp'), false, 'no temp file leaked beside the journal');
    // Cold read: diagnose safely, never follow.
    const r = refusalCode(() => readMod.readEventsPage({ scope: null, limit: 10 }));
    assert.equal(r.code, 2);
    assert.match(r.message, /not a regular file/);
    assert.ok(!r.message.includes(dir), 'absolute path leaked in the read refusal');
    assert.equal(readFileSync(target, 'utf8'), SENTINEL, 'the read touched the out-of-tree target');
  } finally { restore(); }
});

test('a journal name occupied by a directory (legacy root node) is dropped/refused, not followed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-dir-'));
  const journalPath = join(dir, 'events.jsonl');
  mkdirSync(journalPath, { recursive: true });
  const restore = capture.setEventsJournalPathForTests(journalPath);
  try {
    assert.equal(capture.appendEvent(VALID_EVENT.kind, VALID_EVENT.fields), false);
    const r = refusalCode(() => readMod.readEventsPage({ scope: null, limit: 10 }));
    assert.equal(r.code, 2);
    assert.match(r.message, /not a regular file/);
  } finally { restore(); }
});

test('a symlinked events key fails closed without reading the linked key', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-key-'));
  const keyPath = join(dir, 'events-key.json');
  // A perfectly VALID key behind the link: following it would succeed, which
  // is exactly what must NOT happen.
  writeFileSync(join(dir, 'valid-key.json'), JSON.stringify({ tree_id: '1'.repeat(32), key: '2'.repeat(64) }) + '\n');
  if (!link('valid-key.json', keyPath)) return t.skip('symlink unavailable on this platform');
  const restore = keyMod.setEventsKeyDepsForTests({ keyPath });
  try {
    const r = refusalCode(() => keyMod.loadEventsKey());
    assert.equal(r.code, 2);
    assert.match(r.message, /events-key\.json is unreadable or not a valid events key/);
    assert.ok(!r.message.includes(dir), 'absolute path leaked in the key refusal');
    // The reader refuses too (the key load happens first), still without following.
    const restoreJournal = capture.setEventsJournalPathForTests(join(dir, 'missing-journal.jsonl'));
    try {
      const rr = refusalCode(() => readMod.readEventsPage({ scope: null, limit: 10 }));
      assert.equal(rr.code, 2);
    } finally { restoreJournal(); }
  } finally { restore(); }
});

test('a key name occupied by a directory fails closed, and no key is created over it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-keydir-'));
  const keyPath = join(dir, 'events-key.json');
  mkdirSync(keyPath, { recursive: true });
  const restore = keyMod.setEventsKeyDepsForTests({ keyPath });
  try {
    const r = refusalCode(() => keyMod.loadEventsKey());
    assert.equal(r.code, 2);
    assert.match(r.message, /events key could not be created|not a valid events key/);
    // The directory is still a directory: nothing was replaced or followed.
    const stat = lstatSync(keyPath);
    assert.ok(stat.isDirectory(), 'the directory occupant was silently replaced');
  } finally { restore(); }
});

test('an ordinary journal in a real directory still appends and reads (sanity, isolated)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-ok-'));
  const journalPath = join(dir, 'events.jsonl');
  const restore = capture.setEventsJournalPathForTests(journalPath);
  const restoreKey = keyMod.setEventsKeyDepsForTests({ keyPath: join(dir, 'events-key.json') });
  try {
    assert.equal(capture.appendEvent(VALID_EVENT.kind, VALID_EVENT.fields), true);
    assert.equal(capture.appendEvent('run_ended', { agent: 'root', run: '1-2', outcome: 'ok', cost_usd: 0 }), true);
    const page = readMod.readEventsPage({ scope: null, limit: 10 });
    assert.equal(page.count, 2);
    assert.deepEqual(page.events.map((e) => e.kind).sort(), ['run_ended', 'run_started']);
    // A known zero cost stays a zero (never mapped away, never invented).
    assert.equal(page.events.find((e) => e.kind === 'run_ended').cost_usd, 0);
  } finally { restore(); restoreKey(); }
});

function existsSyncAny(dir, name) {
  try { return readdirSync(dir).includes(name); } catch { return false; }
}

test('a symlinked key parent directory fails closed before any traversal beneath it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-events-keyparent-'));
  const real = join(dir, 'real-meta');
  mkdirSync(real, { recursive: true });
  // A perfectly VALID key behind the symlinked parent: following it would
  // succeed, which is exactly what must NOT happen.
  writeFileSync(join(real, 'events-key.json'), JSON.stringify({ tree_id: '1'.repeat(32), key: '2'.repeat(64) }) + '\n');
  const linkedMeta = join(dir, '_meta');
  if (!link('real-meta', linkedMeta, 'dir')) return t.skip('symlink unavailable on this platform');
  const restore = keyMod.setEventsKeyDepsForTests({ keyPath: join(linkedMeta, 'events-key.json') });
  try {
    const r = refusalCode(() => keyMod.loadEventsKey());
    assert.equal(r.code, 2);
    assert.match(r.message, /service directory \(_meta\)/, 'the parent refusal names the service directory');
    assert.ok(!r.message.includes(dir), 'absolute path leaked in the parent refusal');
    assert.ok(!r.message.includes('real-meta'), 'the link target name leaked');
    assert.equal(readFileSync(join(real, 'events-key.json'), 'utf8').includes('1'.repeat(32)), true,
      'the valid key behind the link was untouched');
  } finally { restore(); }
});

test('the no-follow identity decision fails closed when identity cannot be proven (pure seam)', () => {
  // Pure decision seam (no filesystem): the same helper gates every journal
  // open and the key open.
  const { noFollowIdentityProven } = capture;
  const file = (dev, ino) => ({ isFile: () => true, dev, ino });
  const dir = { isFile: () => false, dev: 1, ino: 2 };
  // Kernel nofollow: the open itself refused a link, so a regular fstat suffices.
  assert.equal(noFollowIdentityProven(file(0, 0), file(9, 9), true), true);
  assert.equal(noFollowIdentityProven(file(1, 1), dir, true), false, 'non-regular is refused even with kernel nofollow');
  // Without kernel nofollow, a meaningful matching dev/ino pair is required.
  assert.equal(noFollowIdentityProven(file(1, 2), file(1, 2), false), true);
  assert.equal(noFollowIdentityProven(file(1, 2), file(1, 3), false), false, 'mismatched ino is refused');
  assert.equal(noFollowIdentityProven(file(1, 2), file(2, 2), false), false, 'mismatched dev is refused');
  // DEGENERATE identity (dev and ino both 0) proves nothing: fail closed,
  // never silently trust the two-stat bracket.
  assert.equal(noFollowIdentityProven(file(0, 0), file(0, 0), false), false);
  assert.equal(noFollowIdentityProven({ isFile: () => true, dev: 0, ino: 5 }, { isFile: () => true, dev: 0, ino: 5 }, false), false,
    'a zero dev with a nonzero ino is still degenerate (dev/ino cannot both be trusted)');
});
