import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listFilesRel } from './fsutil.js';

export const ALL_SKILLS = ['agent', 'agent-memory', 'agent-new'];

// Repo/package root holds skills/; installer/lib is two levels below it.
const BUNDLED_SKILLS = join(fileURLToPath(new URL('../..', import.meta.url)), 'skills');

export function bundledSource(root = BUNDLED_SKILLS) {
  return {
    root,
    skillTree(name) {
      if (!ALL_SKILLS.includes(name)) throw new Error(`bundledSource: unknown skill "${name}"`);
      const dir = join(root, name);
      if (!existsSync(dir)) throw new Error(`bundledSource: skill "${name}" not found under ${root}`);
      return listFilesRel(dir).map((relPath) => ({ relPath, bytes: readFileSync(join(dir, relPath)) }));
    },
  };
}
