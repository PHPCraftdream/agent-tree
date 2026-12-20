import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Isolated regressions for the #41 root-name reservation of the events
// service files (`_meta/events.jsonl`, `_meta/events-key.json`): NEW creation
// and profile restore refuse the exact names AND their Windows aliases
// (case folding, trailing dot/space), while legacy POSIX nodes already named
// that way stay READABLE — the READ rules (assertValidAddress,
// existingAddressCollision) are unchanged, respecting #33. Pure path-rule
// checks: no filesystem is touched beyond the temp root that satisfies the
// module's argv parsing. NOT RUN (user forbids local execution this round).
const root = mkdtempSync(join(tmpdir(), 'agent-tree-events-names-'));
process.argv = ['node', 'events-names', '--agents-root', root];
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const { assertValidAddress, assertValidBirthAddress, existingAddressCollision, reservedRootServiceName } = state;

test.after(() => rmSync(root, { recursive: true, force: true }));

const ALIASES = ['events.jsonl', 'events-key.json', 'EVENTS-KEY.JSON', 'Events-Key.Json',
  'events.jsonl.', 'events.jsonl .', 'events.jsonl ', 'EVENTS.JSONL.', 'events-key.json.'];
// Trailing dot/space spellings die in the READ rules too (pre-existing Windows
// name rule, unchanged here); only clean-folded aliases stay legacy-readable.
const READABLE_LEGACY = ['events.jsonl', 'events-key.json', 'EVENTS-KEY.JSON', 'Events-Key.Json'];

test('legacy reads are unchanged: exact and Windows-folded event-named root cells stay addressable', () => {
  for (const address of READABLE_LEGACY) {
    assert.doesNotThrow(() => assertValidAddress(address), `READ rules must keep accepting legacy "${address}"`);
    assert.doesNotThrow(() => assertValidAddress(`${address}/worker`), `legacy "${address}" must stay a usable parent`);
    assert.equal(existingAddressCollision(address), null, `existing-node diagnosis must not flag legacy "${address}"`);
  }
  // The classic service files keep their exact-name READ reservation, and no
  // new folded READ rule sneaks in (case-aliased legacy cells stay readable).
  assert.throws(() => assertValidAddress('config.json'), /engine service file/);
  assert.doesNotThrow(() => assertValidAddress('CONFIG.JSON'), 'legacy case-aliased classic service cell must stay readable');
});

test('new creation refuses the event service files in exact and Windows-folded spellings', () => {
  for (const segment of ALIASES) {
    assert.throws(() => assertValidBirthAddress(segment),
      /events service file|must not end with/, `birth must refuse "${segment}"`);
    assert.equal(reservedRootServiceName(segment) !== null, true, `admission diagnosis must flag "${segment}"`);
  }
  // Exact classic service names keep their original refusal wording.
  assert.throws(() => assertValidBirthAddress('config.json'), /engine service file/);
  assert.throws(() => assertValidBirthAddress('CONFIG.JSON'), /engine service file/);
  assert.throws(() => assertValidBirthAddress('.git'), /Git metadata/);
});

test('near-miss names and nested uses are not over-refused', () => {
  for (const address of ['events.jsonl2', 'events-key.jsonl', 'my-events.jsonl', 'legacy/events.jsonl', 'legacy/events-key.json']) {
    assert.doesNotThrow(() => assertValidBirthAddress(address), `birth must allow "${address}"`);
  }
});

// --- profile-restore admission path (#41 review): the user-requested refusal
// must fire through cmdProfileRestore — the profile-restore validation seam —
// BEFORE any write, for exact AND Windows-folded event root names; a legacy
// same-name source profile must be READ without dying (its refusal is the
// birth admission, not a read failure). Fixture lives only under the OS
// tempdir; no .agents anywhere.
const restore = await import('../../../../../skills/agent-new/assets/lib/work/profile-restore.js');

function writeProfile(root, address, id) {
  const dir = join(root, ...address.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'node.json'), JSON.stringify({
    schema_version: 1, id, role: 'Specialist', state: 'active',
  }) + '\n');
}

function restoreRefusal(fixtures) {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-restore-names-'));
  try {
    for (const [address, id] of fixtures) writeProfile(root, address, id);
    let message = null;
    try {
      restore.cmdProfileRestore({ 'agents-root': root }, () => {});
      return { message: null, metaCreated: existsSync(join(root, '_meta')) };
    } catch (error) {
      message = error.message;
      return { message, metaCreated: existsSync(join(root, '_meta')) };
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('profile restore refuses exact and Windows-folded event service names before any writes', () => {
  for (const segment of ALIASES) {
    const r = restoreRefusal([[segment, '11111111-1111-4111-8111-111111111111']]);
    // Trailing dot/space spellings die earlier in the shared segment rules
    // (unchanged Windows behavior); the clean folded aliases die at the
    // events-service admission. Either way: refused, before any write.
    assert.match(r.message ?? '', /events service file|must not end with/,
      `restore must refuse "${segment}" at admission`);
    assert.equal(r.metaCreated, false, `restore touched _meta while refusing "${segment}"`);
  }
  for (const segment of READABLE_LEGACY) {
    const r = restoreRefusal([[segment, '11111111-1111-4111-8111-111111111111']]);
    assert.match(r.message ?? '', /events service file/, `restore must refuse readable "${segment}" at the events admission`);
  }
});

test('a legacy event-named source profile is read cleanly; the refusal is admission, not a read failure', () => {
  const r = restoreRefusal([['events.jsonl', '22222222-2222-4222-8222-222222222222']]);
  // The read path (assertValidAddress + existingAddressCollision inside the
  // walker) accepted the legacy exact name; the death comes from the birth
  // admission with the events-service wording — not from a read/"linked path"
  // refusal.
  assert.match(r.message ?? '', /events service file/);
  assert.doesNotMatch(r.message ?? '', /linked|non-file|Unknown node\.json/);
  assert.equal(r.metaCreated, false);
});
