// Git privacy guards for the reversible settings migration. Git answers are
// read fail-closed: an unexpected status is never "untracked" or "ignored".
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { projectDir, CONFIG_PATH, CONFIG_KTAV_PATH } from '../lib/foundation/state/paths.js';
import { die } from '../lib/foundation/state/errors.js';

export function insideProject(path) {
  const rel = relative(resolve(projectDir), resolve(path));
  return !!rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function relToProject(path) {
  return insideProject(path) ? relative(resolve(projectDir), resolve(path)).split('\\').join('/') : null;
}

// A .git entry in the project OR any ancestor means `git add -A` from the
// project can reach it; only a complete walk without one is "no repository".
export function projectHasGitRepository(dir = projectDir) {
  let current = resolve(dir);
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function gitAnswer(spawnSync, argv) {
  const res = spawnSync('git', argv, { cwd: projectDir, windowsHide: true, encoding: 'utf8' });
  if (res.error || typeof res.status !== 'number') {
    die(`Refused: git could not answer "git ${argv[0]}" in ${projectDir}: ${res.error ? res.error.message : 'no exit status'}; no settings migration step will run.`, 1);
  }
  return res;
}

export function gitTrackedIn(spawnSync, rel) {
  const res = gitAnswer(spawnSync, ['ls-files', '--error-unmatch', '--', rel]);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  die(`Refused: git ls-files failed with exit ${res.status} for ${rel} in ${projectDir}: ${(res.stderr || '').trim() || '(no stderr)'}; refusing to treat the path as untracked.`, 1);
}

export function gitIgnoredIn(spawnSync, rel) {
  const res = gitAnswer(spawnSync, ['check-ignore', '-q', '--', rel]);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  die(`Refused: git check-ignore failed with exit ${res.status} for ${rel} in ${projectDir}: ${(res.stderr || '').trim() || '(no stderr)'}; refusing to guess ignore state.`, 1);
}

export function protectPrivateGitPaths(deps, paths, ensureOptions) {
  if (!deps.isProjectGitRepo()) return;
  const rels = paths.map(relToProject).filter(Boolean);
  if (!rels.length) return;
  for (const rel of rels) {
    if (deps.gitTracked(rel)) {
      die(`Refused: private settings path ${rel} is tracked in Git; untrack it in an explicit Git operation before migration.`, 1);
    }
  }
  if (typeof deps.ensureProjectGitignore === 'function') {
    deps.ensureProjectGitignore(ensureOptions);
  }
  for (const rel of rels) {
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : null;
    const ignored = deps.gitIgnored(rel) || (parent !== null && deps.gitIgnored(parent));
    if (!ignored) {
      die(`Refused: private settings path ${rel} is not ignored by the project git; "git add -A" could publish it. Fix the ignore rules, then retry.`, 1);
    }
  }
}

export function assertRollbackPrivacySafe(deps, originalPresent) {
  if (!deps.isProjectGitRepo()) return;
  const relFence = relToProject(CONFIG_PATH);
  const relConfigKtav = relToProject(CONFIG_KTAV_PATH);
  if (!relFence || !relConfigKtav) return;
  if (deps.gitTracked(relConfigKtav)) {
    die('Refused: config.ktav is tracked in Git; remove/untrack public portable files in an explicit Git operation before rollback.', 1);
  }
  if (deps.gitTracked(relFence)) {
    die('Refused: the format fence is tracked in Git; untrack it and restore ignore rules in an explicit Git operation before rollback.', 1);
  }
  if (originalPresent && !deps.gitIgnored(relFence)) {
    die(`Refused: ${relFence} is not ignored by the project git; restoring the private configuration there could publish it. `
      + 'Add an ignore rule in an explicit Git operation first, then roll back.', 1);
  }
}
