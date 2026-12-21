import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const generated = new Set(['.git', 'node_modules', 'coverage']);
// Git-ignored local tool data (task runner, Claude Code, engine agent trees,
// session checkpoints);
// skipped only in the root so a real source folder with the same name deeper
// down is still checked.
const rootLocal = new Set(['.rush', 'worktrees', '.claude', '.agents', 'docs']);
// Vendored third-party runtime: its upstream file layout is not own code, so the
// per-directory entry and line limits do not apply; symlinks inside it are still reported.
const THIRD_PARTY_VENDOR = 'skills/agent-new/assets/ktav/vendor/ktav-0.9.0';
const isCode = (name) => /\.(?:[cm]?js|ts)$/.test(name);

function isThirdPartyVendor(root, directory) {
  const rel = relative(root, directory).replaceAll('\\', '/');
  return rel === THIRD_PARTY_VENDOR || rel.startsWith(`${THIRD_PARTY_VENDOR}/`);
}

function checkVendorLinks(root, directory, errors) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      errors.push(`${relative(root, path)}: symbolic links are not checked`);
    } else if (entry.isDirectory()) {
      checkVendorLinks(root, path, errors);
    }
  }
}

export function checkStructure(root) {
  const errors = [];
  function walk(directory) {
    if (isThirdPartyVendor(root, directory)) {
      checkVendorLinks(root, directory, errors);
      return;
    }
    const entries = readdirSync(directory, { withFileTypes: true });
    const counted = entries.filter((entry) => !generated.has(entry.name)
      && !(directory === root && rootLocal.has(entry.name)));
    // The entry limit is a code limit: folders and code files count; docs,
    // configs, licenses and other data files do not.
    const budget = counted.filter((entry) => entry.isDirectory() || entry.isSymbolicLink() || isCode(entry.name));
    if (budget.length > 7) {
      errors.push(`${relative(root, directory) || '.'}: ${budget.length} folders and code files (limit 7)`);
    }
    for (const entry of counted) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        errors.push(`${relative(root, path)}: symbolic links are not checked`);
      } else if (entry.isDirectory()) {
        walk(path);
      } else if (isCode(entry.name)) {
        const text = readFileSync(path, 'utf8');
        const lines = text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
        if (lines > 500) errors.push(`${relative(root, path)}: ${lines} lines (limit 500)`);
      }
    }
  }
  walk(root);
  return errors;
}

export function reportStructure(root, logger = console) {
  const errors = checkStructure(root);
  for (const error of errors) logger.error(error);
  if (errors.length) return 1;
  logger.log('Structure OK: <=500 lines per code file, <=7 folders and code files per directory');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = reportStructure(fileURLToPath(new URL('../..', import.meta.url)));
}
