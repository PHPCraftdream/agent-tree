#!/usr/bin/env node
// The `npm test` script names every test file explicitly (there is no
// `node --test test/` glob), so a newly added test file runs only once someone
// remembers to register it. This check makes forgetting a CI failure instead of
// a silently unexecuted test.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

const registered = new Set(
  (pkg.scripts?.test ?? '')
    .split(/\s+/)
    .filter((token) => token.endsWith('.test.js'))
    .map((token) => token.replace(/\\/g, '/')),
);

const onDisk = new Set(
  readdirSync(join(repoRoot, 'test'))
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => `test/${name}`),
);

const unregistered = [...onDisk].filter((f) => !registered.has(f)).sort();
const missing = [...registered].filter((f) => !onDisk.has(f)).sort();

for (const f of unregistered) {
  process.stderr.write(`not registered in the "test" script (it would never run): ${f}\n`);
}
for (const f of missing) {
  process.stderr.write(`listed in the "test" script but absent from disk: ${f}\n`);
}

if (unregistered.length > 0 || missing.length > 0) {
  process.stderr.write('\nFix package.json -> scripts.test, then re-run.\n');
  process.exit(1);
}

process.stdout.write(`test registry OK: ${onDisk.size} files\n`);
