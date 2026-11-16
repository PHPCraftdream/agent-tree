import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { sameAbsPath } from './argv.js';

// Proactive `claude` lookup, mirroring what `shell: true` would resolve at
// spawn time: PATH order, and per directory the cmd.exe-executable extensions
// in PATHEXT order (POSIX: an executable regular file). Deliberately NOT the
// current directory — cmd.exe searches the cwd before PATH, so an agent could
// plant `claude.cmd` in its own cell and have the next wake execute it
// (round-15 hijack). Relative/`.` PATH entries are resolved to absolute, and
// entries equal to this process's cwd are skipped outright.
//
// This exists for the launchFailed classification (backends/README.md item 4):
// a binary that isn't installed must be reported as never-started BEFORE we
// spawn, not inferred from cmd.exe's `is not recognized` + 9009 afterwards —
// the agent's own Bash produces that exact stderr, so a post-hoc match
// misclassifies calls that DID run. Absolute path, or null. call() spawns THIS
// resolved path (quoted, verbatim — never re-resolved by the shell).
export function findClaudeExecutable({ env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
  const dirs = (env.PATH || '').split(delimiter).filter(Boolean);
  const exts = platform === 'win32'
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
      .filter(e => ['.COM', '.EXE', '.BAT', '.CMD'].includes(e.toUpperCase()))
    : [''];
  const cwdAbs = resolve(cwd);
  for (const dir of dirs) {
    const absDir = resolve(dir);
    if (sameAbsPath(absDir, cwdAbs, platform)) continue;
    for (const ext of exts) {
      const candidate = join(absDir, `claude${ext}`);
      let st;
      try { st = statSync(candidate); } catch { continue; }
      if (!st.isFile()) continue;
      try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* unreadable → keep looking */ }
    }
  }
  return null;
}
