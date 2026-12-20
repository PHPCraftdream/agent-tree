// Temporary diagnostic: prints uncovered functions and lines from lcov.info. Removed before merge.
import { readFileSync } from 'node:fs';

let source = '';
const names = new Map();
for (const line of readFileSync('lcov.info', 'utf8').split(/\r?\n/)) {
  if (line.startsWith('SF:')) { source = line.slice(3); names.clear(); }
  else if (line.startsWith('FN:')) { const at = line.indexOf(','); names.set(line.slice(at + 1), line.slice(3, at)); }
  else if (line.startsWith('FNDA:0,')) { const name = line.slice(7); console.log(`UNCOVERED-FUNCTION ${source}:${names.get(name)} ${name}`); }
  else if (line.startsWith('DA:') && line.endsWith(',0')) console.log(`UNCOVERED-LINE ${source}:${line.slice(3, -2)}`);
}
