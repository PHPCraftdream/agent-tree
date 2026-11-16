import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
export const BIN = join(ROOT, 'installer', 'bin', 'subagent-tree.js');

export function tempRoot(t, prefix = 'agent-tree-installer-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function fakeSource(tree) {
  return {
    skillTree(name) {
      if (!Object.hasOwn(tree, name)) throw new Error(`fakeSource: no tree for ${name}`);
      return Object.entries(tree[name]).map(([relPath, payload]) => ({
        relPath,
        bytes: Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
      }));
    },
  };
}

export function throwingSource(message = 'boom') {
  return { skillTree() { throw new Error(message); } };
}

export function runInstaller(args, cwd = ROOT, extraEnv = undefined) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return { ...result, stdout: result.stdout || '', stderr: result.stderr || '' };
}

export function captureWrites(t) {
  const collector = { out: [], err: [] };
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { collector.out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { collector.err.push(String(chunk)); return true; };
  t.after(() => {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  });
  return collector;
}
