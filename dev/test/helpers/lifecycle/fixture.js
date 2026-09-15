import { mkdtempSync, rmSync } from 'node:fs';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
