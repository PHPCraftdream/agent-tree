import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeKtav } from '../../../../skills/agent-new/assets/ktav/index.js';

export const KTAV_FORMAT = 7;

export function writeKtavTreeConfig(root, { portable = {}, local = {} } = {}) {
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(join(root, 'config.ktav'), serializeKtav({ format_version: 7, ...portable }));
  if (Object.keys(local).length > 0) writeFileSync(join(root, '_meta', 'local.ktav'), serializeKtav(local));
  writeFileSync(join(root, '_meta', 'config.json'), JSON.stringify({ format_version: 7 }, null, 2) + '\n');
}

export function sandbox(prefix = 'agent-tree-lifecycle-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
export function useAgentsRoot(root) {
  process.argv = [process.execPath, 'unit', 'status', '--agents-root', root];
}

export function assetsRoot() {
  return resolve(fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url)));
}
