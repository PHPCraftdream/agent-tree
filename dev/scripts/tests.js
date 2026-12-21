import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTests } from './files.js';

export function planTests(
  root, argv,
  nodeMajor = Number(process.versions.node.split('.')[0]),
  nodeMinor = Number(process.versions.node.split('.')[1]),
) {
  const options = new Set(argv);
  const allowed = new Set(['--unit', '--e2e', '--list', '--coverage', '--serial']);
  for (const option of options) {
    if (!allowed.has(option)) throw new Error(`Unknown test option: ${option}`);
  }
  if (options.has('--unit') && options.has('--e2e')) {
    throw new Error('Choose either --unit or --e2e, or neither for all tests');
  }
  const scope = options.has('--unit') ? 'unit' : options.has('--e2e') ? 'e2e' : '';
  const tests = discoverTests(join(root, 'dev', 'test', scope));
  if (!tests.length) throw new Error(`No tests found in ${scope || 'test tree'}`);
  const args = ['--test'];
  if (options.has('--serial')) {
    // --test-concurrency exists from Node 20.10 (and 21); --list never launches, so it stays usable.
    const supported = nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 10);
    if (!supported && !options.has('--list')) {
      throw new Error(`--serial needs Node 20.10 or later (have ${nodeMajor}.${nodeMinor})`);
    }
    args.push('--test-concurrency=1');
  }
  if (options.has('--coverage')) {
    args.push('--experimental-test-coverage');
    if (nodeMajor >= 22) {
      args.push(
        '--test-coverage-include=skills/**/*.js',
        '--test-coverage-exclude=skills/agent-new/assets/ktav/vendor/ktav-0.9.0/**/*.js',
        '--test-coverage-include=dev/scripts/*.js',
        '--test-coverage-include=installer/lib/**/*.js',
      );
      if (!scope) args.push('--test-coverage-lines=100', '--test-coverage-functions=100');
    }
  }
  return { root, tests, args: [...args, ...tests], list: options.has('--list') };
}

export function launchTests(plan, spawnImpl = spawn) {
  return new Promise((resolveResult, reject) => {
    const child = spawnImpl(process.execPath, plan.args, {
      cwd: plan.root, stdio: 'inherit', env: process.env,
    });
    child.on('error', reject);
    child.on('exit', (code) => resolveResult(code ?? 1));
  });
}

export async function main(root, argv, launch = launchTests, logger = console) {
  try {
    const plan = planTests(root, argv);
    if (plan.list) {
      for (const test of plan.tests) logger.log(test.slice(root.length).replaceAll('\\', '/'));
      return 0;
    }
    return await launch(plan);
  } catch (error) { logger.error(error.message); return 1; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(fileURLToPath(new URL('../..', import.meta.url)), process.argv.slice(2));
}
