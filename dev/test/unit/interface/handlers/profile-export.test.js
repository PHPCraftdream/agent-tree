import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, linkSync, lstatSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { profileFor, writeNodeProfile, removeNodeProfile, captureNodeProfile, rollbackNodeProfile, NODE_PROFILE_SCHEMA_VERSION, cmdProfile } from '../../../../../skills/agent-new/assets/lib/work/profile-export.js';
import { EngineDie } from '../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { parseProfileKtav } from '../../../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js';

// Profile-export coverage lives here to respect the interface-directory file-count limit.
function fixture(format = 6) {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-'));
  if (format === 'ktav') {
    // A format-7 Ktav tree: portable config.ktav, private local.ktav, fence config.json.
    mkdirSync(join(tree, '_meta'), { recursive: true });
    writeFileSync(join(tree, 'config.ktav'), 'format_version: 7\n');
    writeFileSync(join(tree, '_meta', 'local.ktav'), 'prompt_retention: local\n');
    writeFileSync(join(tree, '_meta', 'config.json'), '{\n  "format_version": 7\n}\n');
  } else {
    mkdirSync(join(tree, '_meta'), { recursive: true });
    writeFileSync(join(tree, '_meta', 'config.json'), JSON.stringify({ format_version: format }) + '\n');
  }
  return tree;
}
function node(tree, address, passport) {
  const meta = join(tree, '_meta', ...address.split('/'));
  const cell = join(tree, ...address.split('/'));
  mkdirSync(meta, { recursive: true }); mkdirSync(cell, { recursive: true });
  writeFileSync(join(meta, 'passport.json'), JSON.stringify(passport) + '\n');
  writeFileSync(join(cell, 'charter.md'), '# Node\n');
  return cell;
}
function invoke(tree, extra = []) {
  const output = [];
  const parsedArgs = { _: ['export'], 'agents-root': tree, ...Object.fromEntries(extra.map((item) => [item[0], item[1]])) };
  cmdProfile({ parsedArgs, output: (value) => output.push(value) });
  return output.length ? JSON.parse(output[0]) : null;
}
let dieCount = 0;
const dies = (fn) => assert.throws(fn, (error) => error instanceof EngineDie, `dies call #${++dieCount}`);

test('portable profile has only stable identity, role and lifecycle state', () => {
  const profile = profileFor('unit', { role: 'researcher', state: 'live', session_id: 'private' });
  assert.equal(profile.schema_version, NODE_PROFILE_SCHEMA_VERSION);
  assert.match(profile.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(profile), ['schema_version', 'id', 'role', 'state', 'competencies', 'boundaries']);
  assert.equal(profile.state, 'active');
  assert.equal(profileFor('unit', { role: 'researcher', state: 'retired' }, profile).id, profile.id);
  assert.equal(profileFor('unit', { role: 'researcher' }), null);
});

test('formats 5 and 6 dry-run without writes, then explicit apply is repeatable', () => {
  for (const format of [5, 6]) {
    const tree = fixture(format);
    try {
      const cell = node(tree, 'unit', { role: 'researcher', state: 'live', sessions: { main: { id: 'private' } } });
      const dry = invoke(tree);
      assert.equal(dry.source_format, format);
      assert.equal(dry.dry_run, true);
      assert.equal(existsSync(join(cell, 'node.json')), false);
      const applied = invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]);
      assert.equal(applied.dry_run, false);
      const saved = JSON.parse(readFileSync(join(cell, 'node.json'), 'utf8'));
      assert.deepEqual(Object.keys(saved), ['schema_version', 'id', 'role', 'state', 'competencies', 'boundaries']);
      assert.deepEqual(saved.competencies, []);
      assert.deepEqual(saved.boundaries, []);
      assert.equal(invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]).nodes[0].status, 'unchanged');
      assert.equal(existsSync(join(tree, '_meta', 'unit', 'prompt-journal')), false);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  }
});

test('format 7 Ktav trees export like legacy trees: dry-run without writes, then explicit apply is repeatable', () => {
  const tree = fixture('ktav');
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live', sessions: { main: { id: 'private' } } });
    const dry = invoke(tree);
    assert.equal(dry.source_format, 7);
    assert.equal(dry.dry_run, true);
    assert.equal(existsSync(join(cell, 'node.json')), false);
    assert.equal(existsSync(join(cell, 'agent.ktav')), false);
    const applied = invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]);
    assert.equal(applied.dry_run, false);
    assert.equal(existsSync(join(cell, 'node.json')), false);
    assert.equal(existsSync(join(cell, 'agent.ktav')), true);
    const saved = parseProfileKtav(readFileSync(join(cell, 'agent.ktav'), 'utf8'), 'unit');
    assert.deepEqual(Object.keys(saved), ['schema_version', 'id', 'role', 'state', 'competencies', 'boundaries']);
    assert.equal(invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]).nodes[0].status, 'unchanged');
    assert.equal(existsSync(join(tree, '_meta', 'unit', 'prompt-journal')), false);
    // The settings files are never touched by export.
    assert.equal(readFileSync(join(tree, 'config.ktav'), 'utf8'), 'format_version: 7\n');
    assert.deepEqual(JSON.parse(readFileSync(join(tree, '_meta', 'config.json'), 'utf8')), { format_version: 7 });
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('apply requires exact absolute owner confirmation and known passport fields', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    dies(() => invoke(tree, [['apply', true]]));
    assert.equal(existsSync(join(cell, 'node.json')), false);
    const unknown = fixture(9);
    try { dies(() => invoke(unknown)); } finally { rmSync(unknown, { recursive: true, force: true }); }
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), '{"role":"researcher"}');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(existsSync(join(cell, 'node.json')), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('unknown profiles, path collisions and symlinks refuse before writes', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    writeFileSync(join(cell, 'node.json'), '{"schema_version":999}');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), '{"schema_version":999}');
  } finally { rmSync(tree, { recursive: true, force: true }); }
  const linked = fixture();
  try {
    const outside = mkdtempSync(join(tmpdir(), 'node-profile-link-'));
    try {
      mkdirSync(join(linked, '_meta', 'unit'), { recursive: true });
      writeFileSync(join(linked, '_meta', 'unit', 'passport.json'), '{"role":"researcher","state":"live"}');
      symlinkSync(outside, join(linked, 'unit'), 'junction');
      dies(() => invoke(linked));
      assert.equal(existsSync(join(outside, 'node.json')), false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  } finally { rmSync(linked, { recursive: true, force: true }); }
});

test('direct writer validates addresses and rejects linked explicit-root ancestors', () => {
  const tree = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-outside-'));
  const linkedParent = join(tree, 'linked-root');
  try {
    dies(() => writeNodeProfile('../escape', { role: 'x', state: 'live' }, { root: tree }));
    assert.equal(existsSync(join(tree, 'escape', 'node.json')), false);
    symlinkSync(outside, linkedParent, 'junction');
    dies(() => writeNodeProfile('unit', { role: 'x', state: 'live' }, { root: join(linkedParent, 'tree') }));
    assert.equal(existsSync(join(outside, 'tree', 'unit', 'node.json')), false);
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('rejects duplicate IDs across passport cells and existing untracked cells before apply', () => {
  const tree = fixture();
  try {
    const first = node(tree, 'one', { role: 'researcher', state: 'live' });
    const second = node(tree, 'two', { role: 'researcher', state: 'live' });
    const id = '12345678-1234-4234-8234-123456789abc';
    const profile = { schema_version: NODE_PROFILE_SCHEMA_VERSION, id, role: 'researcher', state: 'active' };
    writeFileSync(join(first, 'node.json'), JSON.stringify(profile));
    writeFileSync(join(second, 'node.json'), JSON.stringify(profile));
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    assert.equal(existsSync(join(first, 'node.json')), true);
    assert.equal(existsSync(join(second, 'node.json')), true);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('rejects linked root ancestors, linked cell entries, and blank node roles', () => {
  const outer = mkdtempSync(join(tmpdir(), 'node-profile-parent-'));
  const linked = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-target-'));
  try {
    symlinkSync(linked, join(outer, 'root-link'), 'junction');
    dies(() => invoke(join(outer, 'root-link')));
    const cell = node(linked, 'unit', { role: 'researcher', state: 'live' });
    writeFileSync(join(cell, 'node.json'), JSON.stringify({ schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: ' ', state: 'active' }));
    dies(() => invoke(linked));
    rmSync(join(cell, 'node.json'));
    symlinkSync(outside, join(linked, 'linked-cell'), 'junction');
    dies(() => invoke(linked));
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(linked, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('refuses dangling root and cell symlinks before profile writes or export inspection', () => {
  const outer = mkdtempSync(join(tmpdir(), 'node-profile-dangling-'));
  const absentRootTarget = join(outer, 'missing-root-target');
  const danglingRoot = join(outer, 'root-link');
  const rootCell = join(outer, 'tree');
  mkdirSync(rootCell);
  const danglingCell = join(rootCell, 'unit');
  try {
    symlinkSync(absentRootTarget, danglingRoot, 'file');
    assert.equal(lstatSync(danglingRoot).isSymbolicLink(), true);
    dies(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: danglingRoot }));
    assert.equal(existsSync(join(absentRootTarget, 'unit', 'node.json')), false);

    mkdirSync(join(rootCell, '_meta', 'unit'), { recursive: true });
    writeFileSync(join(rootCell, '_meta', 'config.json'), JSON.stringify({ format_version: 5 }));
    writeFileSync(join(rootCell, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher', state: 'live' }));
    symlinkSync(join(outer, 'missing-cell-target'), danglingCell, 'file');
    assert.equal(lstatSync(danglingCell).isSymbolicLink(), true);
    dies(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: rootCell }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': rootCell } }));
    assert.equal(existsSync(join(outer, 'missing-cell-target', 'node.json')), false);
  } finally { rmSync(outer, { recursive: true, force: true }); }
});

test('profile identity validation rejects coercible non-string UUID values', () => {
  const arrayId = ['12345678-1234-4234-8234-123456789abc'];
  assert.throws(() => profileFor('unit', { role: 'r', state: 'live' }, { id: arrayId }));
});

test('clone recognizes legal root notes, tasks, and prompts nodes but excludes nested memory directories', () => {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-root-memory-'));
  try {
    for (const address of ['notes', 'tasks', 'prompts']) {
      const meta = join(tree, '_meta', address);
      const cell = join(tree, address);
      mkdirSync(meta, { recursive: true }); mkdirSync(cell, { recursive: true });
      writeFileSync(join(meta, 'passport.json'), JSON.stringify({ role: address, state: 'live' }));
      writeFileSync(join(cell, 'charter.md'), '# Root node');
    }
    mkdirSync(join(tree, 'backend', 'notes'), { recursive: true });
    mkdirSync(join(tree, 'backend', 'tasks'), { recursive: true });
    mkdirSync(join(tree, 'backend', 'prompts'), { recursive: true });
    writeFileSync(join(tree, 'backend', 'notes', 'charter.md'), '# Memory');
    writeFileSync(join(tree, 'backend', 'tasks', 'charter.md'), '# Memory');
    writeFileSync(join(tree, 'backend', 'prompts', 'charter.md'), '# Memory');
    const output = invoke(tree);
    assert.deepEqual(output.nodes.map((row) => row.address), ['notes', 'prompts', 'tasks']);
    assert.ok(output.nodes.every((row) => row.status === 'would-create'));
    const clone = mkdtempSync(join(tmpdir(), 'node-profile-no-meta-root-'));
    try {
      mkdirSync(join(clone, 'notes'), { recursive: true });
      writeFileSync(join(clone, 'notes', 'charter.md'), '# Legacy root node');
      const cloneOutput = invoke(clone);
      assert.equal(cloneOutput.source_format, null);
      assert.deepEqual(cloneOutput.nodes, [{ address: 'notes', status: 'owner-confirmation-required' }]);
    } finally { rmSync(clone, { recursive: true, force: true }); }
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('passport address collisions are rejected before any export writes', () => {
  for (const collision of ['backend/notes', 'backend/tasks', 'backend/prompts', 'legacy/notes/worker']) {
    const tree = fixture();
    try {
      node(tree, 'alpha', { role: 'researcher', state: 'live' });
      node(tree, collision, { role: 'legacy', state: 'live' });
      dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
      assert.equal(existsSync(join(tree, 'alpha', 'node.json')), false, `${collision} must be diagnosed before creating alpha`);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  }
});

test('missing legacy config requests owner confirmation and nested notes are not cells', () => {
  const tree = fixture(5);
  try {
    node(tree, 'unit', { role: 'researcher', state: 'live' });
    rmSync(join(tree, '_meta', 'config.json'));
    for (const directory of ['notes', 'tasks', 'prompts']) mkdirSync(join(tree, 'unit', directory), { recursive: true });
    writeFileSync(join(tree, 'unit', 'notes', 'node.json'), '{"unrelated":true}');
    writeFileSync(join(tree, 'unit', 'tasks', 'node.json'), '{"unrelated":true}');
    writeFileSync(join(tree, 'unit', 'prompts', 'charter.md'), '# not a node');
    const output = invoke(tree);
    assert.equal(output.source_format, null);
    const rows = output.nodes;
    assert.equal(rows.find((row) => row.address === 'unit').status, 'would-create');
    assert.equal(rows.some((row) => ['notes', 'tasks', 'prompts'].some((directory) => row.address.startsWith(`unit/${directory}`))), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('clone with cells but no _meta directory previews owner confirmation instead of failing', () => {
  const tree = mkdtempSync(join(tmpdir(), 'node-profile-old-clone-'));
  try {
    const cell = join(tree, 'legacy');
    mkdirSync(cell, { recursive: true });
    writeFileSync(join(cell, 'charter.md'), '# Legacy');
    const output = invoke(tree);
    assert.equal(output.source_format, null);
    assert.deepEqual(output.nodes, [{ address: 'legacy', status: 'owner-confirmation-required' }]);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('birth rollback retains recoverable prior bytes when restore link fails', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const path = join(cell, 'node.json');
    const priorLegacy = { schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: 'researcher', state: 'active' };
    const priorBytes = Buffer.from(`${JSON.stringify(priorLegacy, null, 2)}\n`);
    writeFileSync(path, priorBytes);
    const prior = captureNodeProfile('unit', { root: tree });
    const expected = { schema_version: 2, id: '12345678-1234-4234-8234-123456789abc', role: 'researcher', state: 'active', competencies: [], boundaries: [] };
    writeFileSync(path, `${JSON.stringify(expected, null, 2)}\n`);
    const published = captureNodeProfile('unit', { root: tree });
    assert.throws(() => rollbackNodeProfile('unit', expected, prior, published, {
      root: tree,
      publishLink: () => { throw new Error('injected restore link failure'); },
    }), /injected restore link failure/);
    assert.equal(existsSync(path), false);
    const backupPath = join(cell, readdirSync(cell).find((name) => name.startsWith('node.json.prior-')));
    assert.deepEqual(readFileSync(backupPath), priorBytes);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('birth rollback helper removes only matching identity and preserves changed profiles', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const profile = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const priorBytes = Buffer.from(`${JSON.stringify(profile, null, 2)}\n\n`);
    writeFileSync(join(cell, 'node.json'), priorBytes);
    const prior = captureNodeProfile('unit', { root: tree });
    writeFileSync(join(cell, 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
    const published = captureNodeProfile('unit', { root: tree });
    assert.equal(rollbackNodeProfile('unit', profile, prior, published, { root: tree }), true);
    assert.deepEqual(readFileSync(join(cell, 'node.json')), priorBytes);
    writeFileSync(join(cell, 'node.json'), 'foreign bytes');
    assert.equal(removeNodeProfile('unit', profile, { root: tree }), false);
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), 'foreign bytes');
    const absent = { exists: false };
    writeFileSync(join(cell, 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
    const newPublished = captureNodeProfile('unit', { root: tree });
    assert.equal(rollbackNodeProfile('unit', profile, absent, newPublished, { root: tree }), true);
    assert.equal(existsSync(join(cell, 'node.json')), false);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('export guards no-op, conflicts, malformed inputs, path safety, owner rows and apply rollback', () => {
  const tree = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'node-profile-extra-'));
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const profile = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const original = readFileSync(join(cell, 'node.json'));
    assert.deepEqual(writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree }), profile);
    for (const passport of [{ role: 'other', state: 'live' }, { role: 'researcher', state: 'retired' }]) {
      dies(() => writeNodeProfile('unit', passport, { root: tree }));
      assert.deepEqual(readFileSync(join(cell, 'node.json')), original);
    }
    dies(() => cmdProfile({ parsedArgs: { _: ['nope'], 'agents-root': tree } }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'] } }));
    dies(() => cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': tree, apply: true, 'confirm-root': resolve(tree), 'dry-run': true } }));
    const malformed = fixture();
    try {
      writeFileSync(join(malformed, '_meta', 'config.json'), '{bad');
      dies(() => invoke(malformed));
      writeFileSync(join(malformed, '_meta', 'config.json'), JSON.stringify({ format_version: 9 }));
      dies(() => invoke(malformed));
    } finally { rmSync(malformed, { recursive: true, force: true }); }
    rmSync(join(cell, 'node.json')); mkdirSync(join(cell, 'node.json'));
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'), { recursive: true });
    writeFileSync(join(cell, 'node.json'), '{bad');
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'));
    symlinkSync(join(outside, 'absent'), join(cell, 'node.json'));
    dies(() => invoke(tree));
    rmSync(join(cell, 'node.json'));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), '{bad');
    dies(() => invoke(tree));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher' }));
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    writeFileSync(join(tree, '_meta', 'unit', 'passport.json'), JSON.stringify({ role: 'researcher', state: 'live' }));
    const missing = join(tree, '_meta', 'missing');
    mkdirSync(missing);
    assert.equal(invoke(tree).nodes.some((row) => row.address === 'missing'), false); // a service folder without a passport is not a node
    rmSync(missing, { recursive: true });
    rmSync(join(tree, '_meta', 'unit'), { recursive: true });
    const orphan = join(tree, 'orphan');
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'charter.md'), '# orphan');
    assert.equal(invoke(tree).nodes[0].status, 'owner-confirmation-required');
    dies(() => invoke(tree, [['apply', true], ['confirm-root', resolve(tree)]]));
    const rollback = fixture();
    try {
      node(rollback, 'first', { role: 'r', state: 'live' });
      node(rollback, 'second', { role: 'r', state: 'live' });
      let calls = 0;
      const parsedArgs = { _: ['export'], 'agents-root': rollback, apply: true, 'confirm-root': resolve(rollback) };
      assert.throws(() => cmdProfile({ parsedArgs, output: () => {}, publishLink: (...args) => {
        if (++calls === 2) throw new Error('injected publication failure');
        return linkSync(...args);
      } }), /injected publication failure/);
      assert.equal(existsSync(join(rollback, 'first', 'node.json')), false);
      assert.equal(existsSync(join(rollback, 'second', 'node.json')), false);
    } finally { rmSync(rollback, { recursive: true, force: true }); }
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('lifecycle writer preserves identity and refuses foreign profile replacement', () => {
  const tree = fixture();
  try {
    const cell = node(tree, 'unit', { role: 'researcher', state: 'live' });
    const initial = writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree });
    const retired = writeNodeProfile('unit', { role: 'researcher', state: 'retired' }, { root: tree, lifecycle: true });
    assert.equal(retired.id, initial.id);
    assert.equal(retired.state, 'retired');
    assert.equal(JSON.parse(readFileSync(join(cell, 'node.json'), 'utf8')).state, 'retired');
    writeFileSync(join(cell, 'node.json'), 'foreign concurrent data');
    assert.throws(() => writeNodeProfile('unit', { role: 'researcher', state: 'live' }, { root: tree, lifecycle: true }));
    assert.equal(readFileSync(join(cell, 'node.json'), 'utf8'), 'foreign concurrent data');
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('a cell without a passport but with a non-file profile refuses in the cell scan', () => {
  const tree = fixture();
  try {
    mkdirSync(join(tree, 'orphan', 'node.json'), { recursive: true });
    assert.throws(() => invoke(tree), /Refused linked or non-file node\.json/);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test('export apply refuses a non-file publication and a changed created profile during rollback', () => {
  const tree = fixture();
  try {
    node(tree, 'solo', { role: 'researcher', state: 'live' });
    assert.throws(() => cmdProfile({
      parsedArgs: { _: ['export'], 'agents-root': tree, apply: true, 'confirm-root': resolve(tree) }, output: () => {},
      publishLink: (from, to) => { linkSync(from, to); rmSync(to); mkdirSync(to); },
    }), /Published profile path changed/);
    assert.equal(lstatSync(join(tree, 'solo', 'node.json')).isDirectory(), true);
  } finally { rmSync(tree, { recursive: true, force: true }); }
  const two = fixture();
  try {
    node(two, 'alpha', { role: 'researcher', state: 'live' });
    node(two, 'beta', { role: 'researcher', state: 'live' });
    let calls = 0;
    assert.throws(() => cmdProfile({
      parsedArgs: { _: ['export'], 'agents-root': two, apply: true, 'confirm-root': resolve(two) }, output: () => {},
      publishLink: (from, to) => {
        if (++calls === 1) { linkSync(from, to); writeFileSync(to, 'tampered\n'); return; }
        throw new Error('injected second publication failure');
      },
    }), /injected second publication failure/);
    assert.equal(readFileSync(join(two, 'alpha', 'node.json'), 'utf8'), 'tampered\n');
    assert.equal(existsSync(join(two, 'beta', 'node.json')), false);
  } finally { rmSync(two, { recursive: true, force: true }); }
});
