#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const targets = [
  ['skills/agent-new/assets/lib/foundation/git/runner.js', 'GIT_SUPERVISOR_SRC', 'const GIT_SUPERVISOR_SRC = [', true],
  ['skills/agent-new/assets/backends/claude/worker-src.js', 'buildWorkerSrc', 'function buildWorkerSrc(resolveTaskkillPathLines) {', true],
];

export function parseEmbedded(source, name, anchor, required = true) {
  const start = source.indexOf(anchor);
  if (start === -1) {
    if (required) throw new Error(`${name} not found`);
    return null;
  }
  const open = source.indexOf('[', start);
  const close = source.indexOf('].join', open);
  if (close === -1) throw new Error(`${name} does not end with ].join`);
  const raw = source.slice(open + 1, close).split('\n').map((line) => line.trim()).filter(Boolean);
  const literals = raw.filter((line) => line.startsWith('"'));
  const dropped = raw.filter((line) => !line.startsWith('"') && !line.startsWith('//') && !line.startsWith('...'));
  if (dropped.length) throw new Error(`${name}: unsupported array elements: ${dropped.join(' ')}`);
  const body = JSON.parse(`[${literals.join('\n').replace(/,$/, '')}]`).join('\n');
  new Function(body);
  return body;
}

export function checkEmbedded(root, definitions = targets, logger = console) {
  let failed = false;
  for (const [file, name, anchor, required] of definitions) {
    try {
      const body = parseEmbedded(readFileSync(join(root, file), 'utf8'), name, anchor, required);
      logger.log(body === null
        ? `${name} absent in recovered backend; no embedded worker to parse`
        : `${name} (${file}): parses OK, ${body.split('\n').length} lines`);
    } catch (error) {
      failed = true;
      logger.error(`${name} (${file}): ${error.message}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = checkEmbedded(fileURLToPath(new URL('../..', import.meta.url)));
}
