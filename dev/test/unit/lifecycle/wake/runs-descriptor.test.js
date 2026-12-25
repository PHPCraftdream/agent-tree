// Run descriptor publication: on Windows a reader polling the JSON descriptor can hold the
// target open while another process replaces it. The writer retries once only for a Windows
// permission-class rename error, after evidence that the target is readable and a fresh probe
// file can be created. writeJsonAtomic waits for the reader instead (last tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
process.argv.push('--cwd', root);
const runs = await import('../../../../../skills/agent-new/assets/lib/foundation/state/runs.js');

const { replaceDeps, writeJsonAtomic } = await import('../../../../../skills/agent-new/assets/lib/foundation/state/paths.js');

const deps = runs.runsDeps;
const real = { ...deps };
const realReplace = { ...replaceDeps };
test.afterEach(() => { Object.assign(deps, real); Object.assign(replaceDeps, realReplace); });
let seq = 0;
const newId = () => `9${process.pid}-${++seq}`;
const denied = (code) => Object.assign(new Error(`rename failed: ${code}`), { code });
const tempOf = (id) => `${runs.runDescriptorPath(id)}.tmp-${process.pid}`;

test('descriptor publication retries once on a Windows permission-class rename collision', () => {
  const id = newId();
  runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
  let renames = 0;
  let probes = 0;
  deps.platform = 'win32';
  deps.renameSync = (from, to) => {
    renames++;
    if (renames === 1) throw denied('EPERM');
    return real.renameSync(from, to);
  };
  const realWrite = real.writeFileSync;
  deps.writeFileSync = (path, data, options) => {
    if (String(path).includes('.rename-probe-')) probes++;
    return realWrite(path, data, options);
  };
  runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'admitted' }));
  assert.equal(renames, 2);
  assert.equal(probes, 1);
  assert.equal(runs.readRunDescriptor(id).state, 'admitted');
  assert.equal(existsSync(tempOf(id)), false);
  assert.equal(readdirSync(runs.RUNS_DIR).some((name) => name.includes('.rename-probe-')), false);
});

test('only Windows permission-class rename errors enter the retry path', () => {
  for (const [platform, code] of [['linux', 'EPERM'], ['win32', 'ENOSPC']]) {
    const id = newId();
    runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
    const path = runs.runDescriptorPath(id);
    const before = readFileSync(path, 'utf8');
    let renames = 0;
    deps.platform = platform;
    deps.renameSync = () => { renames++; throw denied(code); };
    let thrown;
    try { runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'done' })); } catch (error) { thrown = error; }
    assert.equal(thrown && thrown.code, code);
    assert.equal(renames, 1);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.equal(existsSync(tempOf(id)), false);
    Object.assign(deps, real);
  }
});

test('the retry evidence fails closed when the target cannot be read or the directory refuses a probe', () => {
  for (const mode of ['target', 'probe']) {
    const id = newId();
    runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
    const path = runs.runDescriptorPath(id);
    const before = readFileSync(path, 'utf8');
    let renames = 0;
    deps.platform = 'win32';
    deps.renameSync = () => { renames++; throw denied('EBUSY'); };
    if (mode === 'target') {
      deps.readFileSync = () => { throw denied('EBUSY'); };
    } else {
      const realWrite = real.writeFileSync;
      deps.writeFileSync = (targetPath, data, options) => {
        if (String(targetPath).includes('.rename-probe-')) throw denied('EPERM');
        return realWrite(targetPath, data, options);
      };
    }
    let thrown;
    try { runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'done' })); } catch (error) { thrown = error; }
    assert.equal(thrown && thrown.code, 'EBUSY');
    assert.equal(renames, 1);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.equal(existsSync(tempOf(id)), false);
    Object.assign(deps, real);
  }
});

test('a cancellation published during a rename failure prevents a stale retry', () => {
  const id = newId();
  runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
  deps.platform = 'win32';
  let attempts = 0;
  deps.renameSync = (from, to) => {
    attempts++;
    real.writeFileSync(to, JSON.stringify({ run_id: id, state: 'starting', cancel_requested: true }, null, 2) + '\n');
    throw denied('EPERM');
  };
  assert.throws(() => runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'admitted' })), { code: 'EPERM' });
  assert.equal(attempts, 1);
  assert.equal(runs.readRunDescriptor(id).cancel_requested, true);
  assert.equal(existsSync(tempOf(id)), false);
});

test('a second rename failure rethrows the original error and removes the temp file', () => {
  const id = newId();
  runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
  const path = runs.runDescriptorPath(id);
  const before = readFileSync(path, 'utf8');
  let renames = 0;
  deps.platform = 'win32';
  deps.renameSync = () => { renames++; throw denied('EPERM'); };
  let thrown;
  try { runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'done' })); } catch (error) { thrown = error; }
  assert.equal(thrown && thrown.code, 'EPERM');
  assert.equal(renames, 2);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(existsSync(tempOf(id)), false);
});

test('probe and temp cleanup failures are best-effort and keep the publication error', () => {
  const id = newId();
  runs.writeRunDescriptor(id, { run_id: id, state: 'starting' });
  const path = runs.runDescriptorPath(id);
  let renames = 0;
  let probes = 0;
  deps.platform = 'win32';
  deps.renameSync = (from, to) => {
    renames++;
    if (renames === 1) throw denied('EPERM');
    return real.renameSync(from, to);
  };
  deps.unlinkSync = (target) => {
    if (String(target).includes('.rename-probe-')) {
      probes++;
      real.unlinkSync(target);
      throw denied('EBUSY');
    }
    return real.unlinkSync(target);
  };
  runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'admitted' }));
  assert.equal(renames, 2);
  assert.equal(probes, 1);
  assert.equal(runs.readRunDescriptor(id).state, 'admitted');

  Object.assign(deps, real);
  deps.platform = 'win32';
  deps.renameSync = () => { renames++; throw denied('EPERM'); };
  deps.unlinkSync = () => { throw denied('EBUSY'); };
  let thrown;
  try { runs.updateRunDescriptor(id, (d) => ({ ...d, state: 'done' })); } catch (error) { thrown = error; }
  assert.equal(thrown && thrown.code, 'EPERM');
  assert.equal(readFileSync(path, 'utf8').includes('admitted'), true);
});

test('writeJsonAtomic replaces a file once its reader closes it', () => {
  const target = join(root, 'held.json');
  writeFileSync(target, 'old');
  let held = openSync(target, 'r');
  let pauses = 0;
  replaceDeps.sleepMs = () => { pauses += 1; if (held !== null) closeSync(held); held = null; };
  writeJsonAtomic(target, 'new');
  if (held !== null) closeSync(held); // a system that replaces open files never paused
  assert.equal(readFileSync(target, 'utf8'), 'new');
  assert.ok(pauses <= 1, `${pauses} pauses`);
});

test('writeJsonAtomic waits only for a writable file on Windows, and not forever', () => {
  const file = join(root, 'busy.json');
  writeFileSync(file, 'old');
  const directory = join(root, 'busy-directory');
  mkdirSync(directory);
  const attempt = (target, code, over = {}) => {
    let pauses = 0;
    Object.assign(replaceDeps, realReplace, {
      platform: 'win32', sleepMs: () => { pauses += 1; }, renameSync: () => { throw denied(code); }, ...over,
    });
    assert.throws(() => writeJsonAtomic(target, 'new'), { code });
    return pauses;
  };
  assert.equal(attempt(file, 'EPERM'), 100);
  assert.equal(attempt(file, 'EPERM', { platform: 'linux' }), 0);
  assert.equal(attempt(file, 'ENOSPC'), 0);
  assert.equal(attempt(directory, 'EPERM'), 0);
  assert.equal(attempt(file, 'EACCES', { statSync: () => ({ isFile: () => true, mode: 0o444 }) }), 0);
  assert.equal(attempt(join(root, 'absent.json'), 'EBUSY'), 0);
  assert.equal(readFileSync(file, 'utf8'), 'old');
});
