import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Unexpected link: ${path}`);
    return entry.isDirectory() ? filesUnder(path) : [path];
  }).sort();
}

export function discoverTests(directory) {
  return filesUnder(directory).filter((path) => path.endsWith('.test.js'));
}
