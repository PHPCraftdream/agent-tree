// Test-only: a saved area checkpoint and the acceptance flags `task done` requires (§12).
// Imports no engine module, so a test may load it before it sets process.argv.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CHECKPOINT_ID = 'doc-cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export function markdownDoc(kind, id, key, body) {
  return ['```ktav agent-tree-metadata', 'format: 1', `id: ${id}`, `key: ${key}`, 'owner: owner', `kind: ${kind}`,
    'links: []', 'sources: []', 'superseded_by: null', 'verified: null', '```', body].join('\n');
}

export const sha = (content) => createHash('sha256').update(content).digest('hex');

export function writeCheckpoint(agents, address, note = 'work finished') {
  const content = markdownDoc('checkpoint', CHECKPOINT_ID, 'checkpoint',
    `<!-- agent-tree-checkpoint:start -->\nverification: ${note}\n<!-- agent-tree-checkpoint:end -->\n`);
  const cell = join(agents, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'checkpoint.md'), content);
  return sha(content);
}

export const closeArgs = (revision) => ['--checkpoint', revision, '--verification', 'reviewed the diff',
  '--ci', 'absent', '--no-knowledge', 'no knowledge changed'];

export const closeFlags = (agents, address) => closeArgs(writeCheckpoint(agents, address));
