// Temporary diagnostic: lists uncovered functions. Removed before merge.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { discoverTests } from '../dev/scripts/files.js';

const tests = discoverTests(join(process.cwd(), 'dev', 'test'));
spawnSync(process.execPath, [
  '--test', '--experimental-test-coverage',
  '--test-coverage-include=skills/**/*.js', '--test-coverage-include=dev/scripts/*.js', '--test-coverage-include=installer/lib/**/*.js',
  '--test-reporter=lcov', '--test-reporter-destination=lcov.info',
  '--test-reporter=dot', '--test-reporter-destination=stdout', ...tests,
], { stdio: 'inherit' });
