import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-state-'));
process.argv = ['node', 'state-more', 'status', '--agents-root', root, '--session', 'Main'];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');

function code(fn, expected = 1) {
  assert.throws(fn, (e) => e && e.code === expected);
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test('backend registry can be imported independently of CLI arguments', () => {
  const url = new URL('../../../../skills/agent-new/assets/lib/foundation/state/registry.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('state paths and names cover valid and invalid boundaries', () => {
  assert.equal(state.requireFlagValue('session', 'usage'), 'Main');
  assert.equal(state.requireFlagValue('missing', 'usage'), undefined);
  assert.equal(state.resolveSessionFlag(), 'Main');
  assert.equal(state.shortName('a/b'), 'b');
  assert.equal(state.shortName('a'), 'a');
  assert.equal(state.toGlobPath('a\\b'), 'a/b');
  assert.equal(state.caseInsensitiveNameClash(['Main', 'worker'], 'main'), 'Main');
  assert.equal(state.caseInsensitiveNameClash(['Main'], 'other'), null);
  assert.equal(state.unsafeSegmentReason('ok'), null);
  for (const value of ['__proto__', 'parent', 'x(y', 'NUL', 'x.', 'x ', 'x:y']) {
    assert.notEqual(state.unsafeSegmentReason(value), null);
  }
  code(() => state.assertValidName('x/y'));
  assert.doesNotThrow(() => state.assertValidName('valid'));
  code(() => state.assertValidAddress('a//b'));
  code(() => state.assertValidAddress('config.json'));
  assert.equal(state.isSafeShortName('safe'), true);
  assert.equal(state.isSafeShortName('../bad'), false);
  assert.equal(state.cellDir('a/b'), join(root, 'a', 'b'));
  assert.equal(state.charterPath('a'), join(root, 'a', 'charter.md'));
  assert.equal(state.notesDir('a'), join(root, 'a', 'notes'));
  assert.equal(state.tasksDoneDir('a'), join(root, 'a', 'tasks', 'done'));
  assert.equal(state.passportPath('a'), join(root, '_meta', 'a', 'passport.json'));
  assert.equal(state.dialogPath('a'), join(root, '_meta', 'a', 'dialog.md'));
  assert.equal(state.lockPath('a', 'Main'), join(root, '_meta', 'a', 'locks', 'Main.json'));
});

test('state persistence and malformed flags are atomic', () => {
  const target = join(root, 'nested', 'value.json');
  mkdirSync(join(root, 'nested'), { recursive: true });
  state.writeJsonAtomic(target, '{"ok":true}');
  assert.equal(readFileSync(target, 'utf8'), '{"ok":true}');
  assert.equal(existsSync(`${target}.tmp-${process.pid}`), false);
  state.clearBackendMalformed();
  state.setBackendMalformed('raw');
  assert.equal(state.backendReturnedMalformed, true);
  assert.equal(state.backendMalformedRaw, 'raw');
  state.restoreBackendMalformedFlag(true);
  assert.equal(state.backendMalformedRaw, null);
  state.clearBackendMalformed();
});

test('typed state errors retain codes and causes', () => {
  const mutex = new state.MutexTimeoutError('unit');
  assert.equal(mutex.code, 7);
  const cause = new Error('bookkeeping');
  const post = new state.PostCallBookkeepingError(cause);
  assert.equal(post.postCall, true);
  assert.equal(post.cause, cause);
  const orphan = new state.OrphanSuspectWakeError('orphan', { orphanPossible: true });
  assert.equal(orphan.code, 4);
  assert.deepEqual(orphan.out, { orphanPossible: true });
});

test('backend registry helpers apply optional backend contracts', () => {
  assert.equal(state.resolveBackendModule('claude').name, 'claude');
  assert.equal(state.backendTimeoutMs('claude', {}), 20 * 60 * 1000);
  assert.doesNotThrow(() => state.validateBackendOpts('claude', {}));
  const fake = state.backendRegistry.fake = {
    timeoutMs: () => 0,
    validateOpts: () => { throw new Error('bad option'); },
  };
  try {
    assert.equal(state.backendTimeoutMs('fake', {}), null);
    code(() => state.validateBackendOpts('fake', {}));
    fake.timeoutMs = () => { throw new Error('invalid'); };
    assert.equal(state.backendTimeoutMs('fake', {}), null);
  } finally {
    delete state.backendRegistry.fake;
  }
  code(() => state.resolveBackendModule('does-not-exist'));
});

test('backend discovery validates every optional module and skips cold commands', async () => {
  const registry = await import('../../../../skills/agent-new/assets/lib/foundation/state/registry.js');
  const loaded = await registry.registryDeps.importModule(registry.registryDeps.pathToFileURL(join(process.cwd(), 'skills/agent-new/assets/backends/claude.js')).href);
  assert.equal(loaded.name, 'claude');
  let loads = 0;
  const modules = {
    'good.js': { name: 'good', permissionModel: 'sandbox', call() {} },
    'no-call.js': { name: 'no-call', permissionModel: 'sandbox' },
    'no-name.js': { permissionModel: 'sandbox', call() {} },
    'mismatch.js': { name: 'other', permissionModel: 'sandbox', call() {} },
    'no-permission.js': { name: 'no-permission', call() {} },
    'bad-permission.js': { name: 'bad-permission', permissionModel: 'unknown', call() {} },
    'throws.js': null,
  };
  const deps = {
    existsSync: () => true,
    readdirSync: () => Object.keys(modules),
    pathToFileURL: (file) => ({ href: file }),
    importModule: async (url) => { loads++; if (url.endsWith('throws.js')) throw new Error('broken'); return modules[url.split(/[\\/]/).pop()]; },
  };
  await registry.discoverBackends('status', '', deps);
  assert.equal(loads, 0);
  await registry.discoverBackends('send', '', deps);
  assert.equal(loads, 7);
  assert.equal(registry.resolveBackendModule('good').name, 'good');
  for (const name of ['no-call', 'no-name', 'mismatch', 'no-permission', 'bad-permission', 'throws']) {
    assert.throws(() => registry.resolveBackendModule(name), (e) => e.code === 1 && e.message.includes('backends/'));
  }
});
