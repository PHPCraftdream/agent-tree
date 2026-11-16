import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_SKILLS, bundledSource } from './source.js';
import { SetForAgentTree, SentinelAgentTree, classifyContent, Ownership } from './sentinel.js';
import { SKILL_MANIFEST_LEAF } from './scope.js';
import { readFileMaybe, listFilesRel, pruneOrphanDirs, writeFileAtomic } from './fsutil.js';

/**
 * Install both agent-tree skills (agent, agent-new) under
 * scope.resolveSkillsDir(). Ownership is decided solely by the manifest
 * (SKILL.md) sentinel: a manifest without it is foreign and blocks that skill
 * — reported, never overwritten. Otherwise every owned file is unconditionally
 * overwritten (atomically) — including files written by an older release of
 * this tool — while extra non-owned files are preserved and reported.
 */
export function install(source, scope) {
  if (!source) throw new Error('install: nil source');
  const root = scope.resolveSkillsDir();

  let written = 0;
  const skipped = [];
  const preserved = [];

  for (const name of ALL_SKILLS) {
    const destDir = join(root, name);
    const files = source.skillTree(name);
    if (files.length === 0) throw new Error(`agent-tree skill ${name}: empty source tree`);
    const owned = new Map(files.map((f) => [f.relPath, f]));

    const manifestPath = join(destDir, SKILL_MANIFEST_LEAF);
    const [present, content] = readFileMaybe(manifestPath);
    const ownership = classifyContent(present, content, SetForAgentTree);
    if (ownership === Ownership.foreign) {
      skipped.push(name);
      continue;
    }

    // Anything we don't own is left untouched and reported upward.
    for (const rel of listFilesRel(destDir)) {
      if (!owned.has(rel)) preserved.push(`${name}/${rel}`);
    }

    for (const f of files) {
      let payload = f.bytes;
      if (f.relPath === SKILL_MANIFEST_LEAF && !payload.includes(SentinelAgentTree)) {
        payload = Buffer.concat([payload, Buffer.from(`\n${SentinelAgentTree}\n`)]);
      }
      writeFileAtomic(join(destDir, f.relPath), payload);
    }
    written++;
  }

  const { pruned, preserved: prunedKept } = pruneOrphanDirs(
    root, new Set(ALL_SKILLS), SKILL_MANIFEST_LEAF, SetForAgentTree,
  );
  for (const n of prunedKept) preserved.push(`${n}/ (orphan dir with user files)`);
  return { written, skipped, pruned, preserved };
}

/**
 * Remove both agent-tree skills. `source` is required (same as install) so a
 * skill's asset subtree is recognized as ours rather than lumped in with
 * genuinely foreign user-added files. Only owned files are removed; a skill
 * dir holding extras keeps them and is reported.
 */
export function uninstall(source, scope) {
  if (!source) throw new Error('uninstall: nil source');
  const root = scope.resolveSkillsDir();

  let removed = 0;
  const skipped = [];
  const preserved = [];

  for (const name of ALL_SKILLS) {
    const destDir = join(root, name);
    const manifestPath = join(destDir, SKILL_MANIFEST_LEAF);
    const [present, content] = readFileMaybe(manifestPath);

    const ownership = classifyContent(present, content, SetForAgentTree);
    if (ownership === Ownership.missing) continue;
    if (ownership === Ownership.foreign) {
      skipped.push(name);
      continue;
    }

    const files = source.skillTree(name);
    const ownedRel = new Set(files.map((f) => f.relPath));

    const extras = listFilesRel(destDir).filter((rel) => !ownedRel.has(rel));
    if (extras.length > 0) {
      for (const rel of ownedRel) rmSync(join(destDir, rel), { force: true });
      preserved.push(name);
    } else {
      rmSync(destDir, { recursive: true, force: true });
      removed++;
    }
  }
  return { removed, skipped, preserved };
}

/**
 * Inspect the current install state per file, for `list` and `doctor`. One row
 * per owned file: { name: '<skill>/<rel>', kind: 'skill-file', state }. The
 * manifest row gets the manifest classification; another owned file is 'mine'
 * only when the manifest is ours AND the file exists on disk, else 'missing'.
 * Files a user dropped inside a skill dir appear as kind 'user-file' with
 * state 'user' — informational only: preserved by install/uninstall and never
 * counted by doctor.
 */
export function inspectInstall(source, scope) {
  if (!source) source = bundledSource();
  const root = scope.resolveSkillsDir();
  const rows = [];
  for (const name of ALL_SKILLS) {
    const destDir = join(root, name);
    const files = source.skillTree(name);
    const owned = new Set(files.map((f) => f.relPath));
    const manifestPath = join(destDir, SKILL_MANIFEST_LEAF);
    const [mPresent, mContent] = readFileMaybe(manifestPath);
    const ownership = classifyContent(mPresent, mContent, SetForAgentTree);
    for (const f of files) {
      let state;
      if (f.relPath === SKILL_MANIFEST_LEAF) {
        state = ownership;
      } else if (ownership !== Ownership.mine) {
        state = Ownership.missing;
      } else {
        state = readFileMaybe(join(destDir, f.relPath))[0] ? Ownership.mine : Ownership.missing;
      }
      rows.push({
        name: `${name}/${f.relPath}`,
        kind: 'skill-file',
        state: state.toString(),
      });
    }
    // Files a user dropped inside a skill dir: present, informational only.
    for (const rel of listFilesRel(destDir)) {
      if (!owned.has(rel)) {
        rows.push({ name: `${name}/${rel}`, kind: 'user-file', state: Ownership.user });
      }
    }
  }
  return rows;
}

/**
 * Doctor health gate: exit 2 when a skill is BLOCKED — its SKILL.md carries no
 * sentinel of ours (foreign beats missing), 1 when expected files are simply
 * missing, 0 when healthy. Neutral user files never affect the code.
 */
export function doctorStatus(source, scope) {
  const rows = inspectInstall(source, scope);
  let foreign = 0, missing = 0;
  for (const r of rows) {
    if (r.state === 'foreign') foreign++;
    else if (r.state === 'missing') missing++;
  }
  if (foreign > 0) return { code: 2, foreign, missing, rows };
  if (missing > 0) return { code: 1, foreign, missing, rows };
  return { code: 0, foreign, missing, rows };
}
