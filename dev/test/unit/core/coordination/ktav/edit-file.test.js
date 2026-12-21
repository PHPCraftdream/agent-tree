import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KtavError, KtavFileError, KtavValidationError, setKtavValue, updateKtavFile, writeKtavFile,
} from '../../../../../../skills/agent-new/assets/ktav/index.js';

test('point edits splice source text and preserve comments', () => {
  const source = '## keep\nport: 8080\nhost: localhost\n';
  assert.equal(setKtavValue(source, ['port'], 9090), '## keep\nport: 9090\nhost: localhost\n');
  const recorded = setKtavValue('## header\nport: 8080\n', ['host'], 'localhost');
  assert.equal(recorded, '## header\nport: 8080\nhost: localhost\n');
  assert.equal(setKtavValue('a.b: 1\na.c: 2\n', ['a', 'b'], 5), 'a.b: 5\na.c: 2\n');
  assert.equal(setKtavValue('## x\n"a.b": 1\n', ['a.b'], 2), '## x\n"a.b": 2\n');
  const source2 = '## c\nport: 8080\n';
  assert.equal(setKtavValue(source2, ['port'], 8080), source2);
  const schema = { type: 'object', fields: { port: { type: 'integer', min: 0 } }, required: ['port'] };
  assert.equal(setKtavValue('port: 8080\n', ['port'], 1, { schema }), 'port: 1\n');
  assert.throws(() => setKtavValue('port: 8080\n', ['port'], -1, { schema }), KtavValidationError);
});

test('unsafe or impossible edits refuse with a KtavError explanation', () => {
  const commented = 'settings: {\n    ## keep\n    port: 8080\n}\n';
  assert.throws(() => setKtavValue(commented, ['settings'], { port: 9090 }), (error) => (
    error instanceof KtavError && error.error === 'EditUnsupported' && /comment/.test(error.body)
  ));
  assert.throws(() => setKtavValue('a.b: 1\na.c: 2\n', ['a'], { b: 3 }), (error) => (
    error instanceof KtavError && error.error === 'EditUnsupported' && /noncontiguous/.test(error.body)
  ));
  assert.throws(() => setKtavValue('port: 8080\n', ['missing', 'field'], 1), (error) => (
    error instanceof KtavError && error.error === 'EditNotFound'
  ));
  assert.throws(() => setKtavValue('port: 8080\n', ['port', 'nested'], 1), (error) => (
    error instanceof KtavError && error.error === 'EditNotFound'
  ));
  assert.throws(() => setKtavValue('list: [a]\n', ['list', '1'], 'b'), (error) => (
    error instanceof KtavError && error.error === 'EditUnsupported'
  ));
  assert.throws(() => setKtavValue('port: [\n', ['port'], 1), (error) => (
    error instanceof KtavError && error.error === 'UnclosedCompound'
  ));
});

test('file writes are validated before atomic replacement and invalid input leaves the file unchanged', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-ktav-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'sample.ktav');
  const schema = { type: 'object', fields: { port: { type: 'integer', min: 0 } }, required: ['port'] };
  writeKtavFile(file, '## sample\nport: 8080\n', { schema });
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 8080\n');
  assert.throws(() => writeKtavFile(file, 'port: [\n', { schema }), KtavError);
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 8080\n');
  assert.equal(readdirSync(root).filter((name) => name.endsWith('.tmp')).length, 0);
  assert.throws(() => writeKtavFile(file, 'port: -1\n', { schema }), KtavValidationError);
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 8080\n');
  const missing = join(root, 'never.ktav');
  assert.throws(() => writeKtavFile(missing, 'port: -1\n', { schema }), KtavValidationError);
  assert.equal(existsSync(missing), false);
  assert.throws(() => writeKtavFile(missing, Buffer.from('port: 1\n')), /Ktav source must be a string/);
  assert.equal(existsSync(missing), false);
  assert.equal(updateKtavFile(file, ['port'], 9090, { schema }), '## sample\nport: 9090\n');
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 9090\n');
  assert.equal(updateKtavFile(file, ['port'], 9090, { schema }), '## sample\nport: 9090\n');
  assert.throws(() => updateKtavFile(file, ['port'], -5, { schema }), KtavValidationError);
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 9090\n');
  assert.throws(() => updateKtavFile(file, ['settings'], {}, { schema }), KtavValidationError);
  assert.equal(readFileSync(file, 'utf8'), '## sample\nport: 9090\n');
  assert.equal(readdirSync(root).filter((name) => name.endsWith('.tmp')).length, 0);
});

test('writes refuse symlinks and non-regular targets and preserve private file modes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-ktav-mode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'private.ktav');
  writeKtavFile(file, 'port: 8080\n');
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o077, 0);
    chmodSync(file, 0o600);
  }
  assert.equal(updateKtavFile(file, ['port'], 9090), 'port: 9090\n');
  assert.equal(readFileSync(file, 'utf8'), 'port: 9090\n');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  const directory = join(root, 'directory.ktav');
  mkdirSync(directory);
  assert.throws(() => writeKtavFile(directory, 'port: 1\n'), (error) => (
    error instanceof KtavFileError && error.code === 'unsafe_target' && error.path === directory
  ));
  assert.throws(() => updateKtavFile(directory, ['port'], 1), (error) => (
    error instanceof KtavFileError && error.code === 'unsafe_target'
  ));
  assert.throws(() => updateKtavFile(join(root, 'absent.ktav'), ['port'], 1), (error) => (
    error instanceof KtavFileError && error.code === 'missing_target'
  ));

  const linkOps = {
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => true, mode: 0o600 }),
    readFileSync: () => { throw new Error('must not read a link'); },
  };
  assert.throws(() => writeKtavFile('virtual.ktav', 'port: 1\n', { deps: linkOps }), (error) => (
    error instanceof KtavFileError && error.code === 'unsafe_target'
  ));
  assert.throws(() => updateKtavFile('virtual.ktav', ['port'], 1, { deps: linkOps }), (error) => (
    error instanceof KtavFileError && error.code === 'unsafe_target'
  ));
});

test('input is validated before edits and no-op updates still enforce strict mode', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-ktav-strict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => setKtavValue('a: +1\n', ['a'], 2, { strict: true }), (error) => (
    error instanceof KtavError && error.error === 'LossyScalar'
  ));
  assert.throws(() => setKtavValue(Buffer.from('a: 1'), ['a'], 2), /Ktav source must be a string/);
  const schema = { type: 'object', fields: { a: { type: 'integer', min: 0 } }, required: ['a'] };
  assert.throws(() => setKtavValue('a: -1\n', ['a'], 2, { schema }), KtavValidationError);
  const file = join(root, 'lossy.ktav');
  writeFileSync(file, 'a: +1\n');
  assert.throws(() => updateKtavFile(file, ['a'], 1, { strict: true }), (error) => (
    error instanceof KtavError && error.error === 'LossyScalar'
  ));
  assert.equal(readFileSync(file, 'utf8'), 'a: +1\n');
  assert.equal(updateKtavFile(file, ['a'], 1), 'a: +1\n');
  assert.equal(readFileSync(file, 'utf8'), 'a: +1\n');
});

test('publication uses exclusive unique temporaries, preserves target mode and cleans up only its own temp', () => {
  const events = [];
  let opens = 0;
  const collisionOps = {
    lstatSync: () => {
      const error = new Error('missing');
      error.code = 'ENOENT';
      throw error;
    },
    openSync: (path, flags, mode) => {
      opens++;
      events.push(['open', path, flags, mode]);
      if (opens === 1) {
        const error = new Error('exists');
        error.code = 'EEXIST';
        throw error;
      }
      return 42;
    },
    writeFileSync: (fd, data, encoding) => events.push(['write', fd, data, encoding]),
    closeSync: (fd) => events.push(['close', fd]),
    renameSync: (from, to) => events.push(['rename', from, to]),
    unlinkSync: (path) => events.push(['unlink', path]),
  };
  writeKtavFile('virtual.ktav', 'a: 1\n', { deps: collisionOps });
  assert.equal(opens, 2);
  assert.deepEqual(events[0].slice(2), ['wx', 0o600]);
  const renamed = events.find(([name]) => name === 'rename');
  assert.ok(renamed[1].includes('virtual.ktav.') && renamed[1].endsWith('.tmp'));
  assert.equal(renamed[2], 'virtual.ktav');
  assert.equal(events.some(([name]) => name === 'unlink'), false);
  assert.ok(events.findIndex(([name]) => name === 'write') < events.findIndex(([name]) => name === 'rename'));

  let attempts = 0;
  let unlinked = 0;
  const collisionOnly = {
    lstatSync: collisionOps.lstatSync,
    openSync: () => {
      attempts++;
      const error = new Error('exists');
      error.code = 'EEXIST';
      throw error;
    },
    unlinkSync: () => { unlinked++; },
  };
  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', { deps: collisionOnly }), (error) => (
    error instanceof KtavFileError && error.code === 'temp_collision'
  ));
  assert.equal(attempts, 5);
  assert.equal(unlinked, 0);

  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', {
    deps: {
      lstatSync: collisionOps.lstatSync,
      openSync: () => {
        const error = new Error('open denied');
        error.code = 'EACCES';
        throw error;
      },
    },
  }), /open denied/);

  let existingTemp;
  const unlinkedPaths = [];
  const existingOps = {
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, mode: 0o640 }),
    openSync: (path, flags, mode) => {
      assert.equal(flags, 'wx');
      assert.equal(mode, 0o640);
      existingTemp = path;
      return 9;
    },
    writeFileSync: () => {},
    closeSync: () => {},
    renameSync: () => { throw new Error('rename failed'); },
    unlinkSync: (path) => unlinkedPaths.push(path),
  };
  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', { deps: existingOps }), /rename failed/);
  assert.deepEqual(unlinkedPaths, [existingTemp]);

  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', {
    deps: { ...existingOps, unlinkSync: () => { throw new Error('cleanup failed'); } },
  }), /rename failed/);

  let closed = false;
  let writeTemp;
  const writeFailOps = {
    lstatSync: collisionOps.lstatSync,
    openSync: (path) => {
      writeTemp = path;
      return 11;
    },
    writeFileSync: () => { throw new Error('disk full'); },
    closeSync: () => { closed = true; },
    renameSync: () => { throw new Error('must not rename'); },
    unlinkSync: (path) => { assert.equal(path, writeTemp); },
  };
  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', { deps: writeFailOps }), /disk full/);
  assert.equal(closed, true);

  const lstatDenied = () => {
    const error = new Error('stat denied');
    error.code = 'EACCES';
    throw error;
  };
  assert.throws(() => writeKtavFile('virtual.ktav', 'a: 1\n', { deps: { lstatSync: lstatDenied } }), /stat denied/);
  assert.throws(() => updateKtavFile('virtual.ktav', ['a'], 2, { deps: { lstatSync: lstatDenied } }), /stat denied/);
});
