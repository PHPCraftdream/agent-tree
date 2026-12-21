import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { planTests, launchTests, main } from '../../../scripts/tests.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-runner-'));
  for (const scope of ['unit', 'e2e']) {
    mkdirSync(join(root, 'dev', 'test', scope), { recursive: true });
    writeFileSync(join(root, 'dev', 'test', scope, 'sample.test.js'), '');
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('runner discovers all nested tests or the requested scope', (t) => {
  const root = fixture(t);
  assert.equal(planTests(root, []).tests.length, 2);
  for (const scope of ['unit', 'e2e']) {
    const plan = planTests(root, [`--${scope}`, '--list']);
    assert.equal(plan.list, true);
    assert.deepEqual(plan.tests, [join(root, 'dev', 'test', scope, 'sample.test.js')]);
    assert.equal(plan.args[0], '--test');
  }
  assert.throws(() => planTests(root, ['--typo']), /Unknown test option/);
  assert.throws(() => planTests(root, ['--unit', '--e2e']), /Choose either/);
  rmSync(join(root, 'dev', 'test', 'unit', 'sample.test.js'));
  assert.throws(() => planTests(root, ['--unit']), /No tests found/);
});

test('coverage options respect the supported Node versions', (t) => {
  const root = fixture(t);
  const oldArgs = planTests(root, ['--coverage'], 18).args;
  assert.ok(oldArgs.includes('--experimental-test-coverage'));
  assert.ok(!oldArgs.some((arg) => arg.startsWith('--test-coverage-include')));
  assert.ok(planTests(root, ['--coverage'], 24).args.includes('--test-coverage-include=skills/**/*.js'));
  assert.ok(planTests(root, ['--coverage'], 24).args
    .includes('--test-coverage-exclude=skills/agent-new/assets/ktav/vendor/ktav-0.9.0/**/*.js'));
  assert.ok(planTests(root, ['--coverage'], 24).args.includes('--test-coverage-include=installer/lib/**/*.js'));
  assert.ok(planTests(root, ['--coverage'], 24).args.includes('--test-coverage-lines=100'));
  assert.ok(planTests(root, ['--coverage'], 24).args.includes('--test-coverage-functions=100'));
  assert.ok(!planTests(root, ['--unit', '--coverage'], 24).args.includes('--test-coverage-lines=100'));
});

test('serial option runs one file at a time on supported Node versions', (t) => {
  const root = fixture(t);
  const flag = '--test-concurrency=1';
  assert.ok(planTests(root, ['--serial'], 24).args.includes(flag));
  assert.ok(planTests(root, ['--serial'], 20, 10).args.includes(flag));
  assert.ok(planTests(root, ['--serial'], 21, 0).args.includes(flag));
  assert.ok(!planTests(root, [], 24).args.includes(flag));
  for (const scope of ['--unit', '--e2e']) {
    assert.ok(planTests(root, [scope, '--serial', '--coverage'], 24).args.includes(flag));
  }
  assert.equal(planTests(root, ['--serial', '--list'], 24).list, true);
  assert.throws(() => planTests(root, ['--serial'], 18, 17), /--serial needs Node 20.10 or later \(have 18.17\)/);
  assert.throws(() => planTests(root, ['--serial'], 20, 9), /--serial needs Node 20.10/);
  assert.throws(() => planTests(root, ['--serial', '--unit', '--e2e'], 24), /Choose either/);
});

test('serial list does not launch the runner', async (t) => {
  const root = fixture(t);
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(await main(root, ['--serial', '--list'], () => { throw new Error('Must not launch'); }, logger), 0);
  assert.equal(messages.length, 2);
});

test('runner propagates child exit status, signals and launch errors', async () => {
  const plan = { root: 'fixture', args: ['--test', 'fixture.test.js'] };
  for (const code of [0, 1, null]) {
    const pending = launchTests(plan, (binary, args, options) => {
      assert.equal(binary, process.execPath);
      assert.deepEqual(args, plan.args);
      assert.equal(options.cwd, plan.root);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', code));
      return child;
    });
    assert.equal(await pending, code ?? 1);
  }
  await assert.rejects(launchTests(plan, () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('spawn failed')));
    return child;
  }), /spawn failed/);
});

test('runner command lists, executes and reports invalid requests', async (t) => {
  const root = fixture(t);
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(await main(root, ['--list'], () => { throw new Error('Must not launch'); }, logger), 0);
  assert.equal(messages.length, 2);
  assert.equal(await main(root, [], async () => 4, logger), 4);
  assert.equal(await main(root, ['--bad'], undefined, logger), 1);
  assert.match(messages.at(-1), /Unknown test option/);
});
