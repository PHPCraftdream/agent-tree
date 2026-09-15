#!/usr/bin/env node
// The supervisor/worker bodies are string arrays executed via `node -e`, so a
// syntax error in them is invisible to `node --check` and only surfaces at
// runtime. Parse each one the way V8 will.
import { readFileSync } from 'node:fs';

// The recovered claude backend predates buildWorkerSrc; git's supervisor is
// required, while the backend worker is checked only if present.
const targets = [
  ['skills/agent-new/assets/lib/git.js', 'GIT_SUPERVISOR_SRC', 'const GIT_SUPERVISOR_SRC = [', true],
  ['skills/agent-new/assets/backends/claude.js', 'buildWorkerSrc', 'function buildWorkerSrc(resolveTaskkillPathLines) {', false],
];

let failed = false;
for (const [file, name, anchor, required] of targets) {
  const src = readFileSync(file, 'utf8');
  const start = src.indexOf(anchor);
  if (start === -1) {
    if (required) {
      failed = true;
      console.error(`${name} not found in ${file}`);
    } else {
      console.log(`${name} absent in recovered backend; no embedded worker to parse`);
    }
    continue;
  }
  const open = src.indexOf('[', start);
  const close = src.indexOf('].join', open);
  if (close === -1) {
    failed = true;
    console.error(`${name} in ${file} does not end with ].join`);
    continue;
  }
  // Only double-quoted string literals can be parsed as JSON. claude.js splices
  // in a parameterized block (`...resolveTaskkillPathLines`) which legitimately
  // is not one — but anything ELSE dropped here would shrink what this check
  // covers without saying so, which is exactly the silence it exists to remove.
  const raw = src.slice(open + 1, close).split('\n').map((l) => l.trim()).filter(Boolean);
  const literals = raw.filter((l) => l.startsWith('"'));
  const dropped = raw.filter((l) => !l.startsWith('"') && !l.startsWith('//') && !l.startsWith('...'));
  if (dropped.length > 0) {
    failed = true;
    console.error(`${name} (${file}): ${dropped.length} array element(s) are not double-quoted string literals, so they are NOT covered by this check:`);
    for (const l of dropped) console.error(`  ${l}`);
    continue;
  }
  const body = JSON.parse(`[${literals.join('\n').replace(/,$/, '')}]`).join('\n');
  try {
    new Function(body);
    console.log(`${name} (${file}): parses OK, ${body.split('\n').length} lines`);
  } catch (e) {
    failed = true;
    console.error(`${name} (${file}): SYNTAX ERROR: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
