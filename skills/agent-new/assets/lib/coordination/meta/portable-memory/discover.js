// portable-memory/discover.js — discovery of ALL allowed portable-memory area
// addresses under an agents root (§6 index integration). Fail-closed: any
// missing, unsafe or unreadable ingredient aborts the whole discovery before a
// partial area list can be returned. Privacy by construction: the walk never
// reads document or profile CONTENTS (markers are recognised by filename
// presence only, never parsed), never consults `_meta`, and skips known
// private/service/tool directories before any probe, so their contents are
// not even lstat'd. Allowed dot-named addresses such as `.team` and
// `root/.team` ARE walked; only the known private names below are skipped.
// Legacy cells (no charter.md yet) and current cells are both discovered by
// structural presence; document contents are validated later by
// collectMarkdownDocuments during the actual sync/rebuild read.
import { join } from 'node:path';
import { assertSameDirectories, requireDirectory, statEntry } from '../../../../markdown/snapshot-fs.js';
import { KNOWN_TRANSIENT_TOOL_DIRS } from '../../../foundation/git/repository.js';
import {
  PortableMemoryError, portableMemoryDeps, resolveRoot, translateFsError,
  validateAreaAddresses,
} from './collect.js';

// Known transient tool directories (single source: the Git bookkeeping list;
// entries there carry a trailing slash) plus the harness config directory.
const TOOL_DIR_NAMES = KNOWN_TRANSIENT_TOOL_DIRS.map((name) => name.replace(/\/$/, '').toLowerCase());
// Root-level entries never descended into or probed: engine service data,
// Git metadata, the harness config directory and the known transient tool
// directories. Every other dot name (e.g. `.team`) is an allowed root area.
const ROOT_SKIP_NAMES = new Set(['_meta', '.git', '.claude', ...TOOL_DIR_NAMES]);
// Entries inside a cell directory never probed: the cell's knowledge/service
// subdirectories, Git metadata, the harness config directory and the known
// transient tool directories. Other dot-named child directories (e.g.
// `.team`) are legitimate child cells; `.gitignore` is a private nested entry
// (reserved nested cell name), while a root `.gitignore` remains allowed.
const AREA_SKIP_NAMES = new Set([
  'notes', 'tasks', 'prompts', 'prompt-journal', '_meta',
  '.git', '.gitignore', '.claude', ...TOOL_DIR_NAMES,
]);
// Cell marker and profile files; presence is noted, contents never read here.
const PROFILE_FILE_KINDS = new Set(['node.json', 'agent.ktav']);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRootSkip(name) {
  return ROOT_SKIP_NAMES.has(name.toLowerCase());
}

function isAreaSkip(name) {
  return AREA_SKIP_NAMES.has(name.toLowerCase());
}

function profileEntry(name) {
  const kind = name.toLowerCase();
  return PROFILE_FILE_KINDS.has(kind) ? { kind, name } : null;
}

// Profile ambiguity is a refusal, never a guessed winner: both kinds present
// is the legacy/Ktav conflict; several case variants of ONE kind (on a
// case-sensitive filesystem) are also ambiguous and are never named as two
// different formats. Any number of conflicting variants is caught.
function profileConflict(address, profiles) {
  if (profiles.length === 0) return null;
  const kinds = new Set(profiles.map((profile) => profile.kind));
  if (kinds.size > 1) {
    return `Both node.json and agent.ktav exist at ${address}; refusing to choose a winner`;
  }
  if (profiles.length > 1) {
    const names = profiles.map((profile) => profile.name).sort(compareText).join(', ');
    return `Multiple ${profiles[0].kind} profile files exist at ${address} (${names}); refusing to choose a winner`;
  }
  return null;
}

// List one real directory through the test seam, sorted with a code-unit
// compare, then re-verify the ancestor directory chain before trusting names.
function listEntries(absDir, chain, what) {
  let names;
  try {
    names = portableMemoryDeps.readdirSync(absDir);
  } catch (error) {
    throw new PortableMemoryError('incomplete_scan', `${what} could not be listed`, error);
  }
  names.sort(compareText);
  translateFsError(what, () => assertSameDirectories(chain));
  return names;
}

// lstat one listed entry (no-follow). Missing after listing fails the scan;
// symlinks and special files are refused outright.
function lstatEntry(name, absPath, what) {
  const entry = translateFsError(`${what}/${name}`, () => statEntry(absPath));
  if (entry === null) {
    throw new PortableMemoryError('incomplete_scan', `entry ${name} of ${what} vanished after listing`);
  }
  if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
    throw new PortableMemoryError('unsafe_path', `entry ${name} of ${what} is a symlink or special file`);
  }
  return entry;
}

function addArea(address, state) {
  validateAreaAddresses([address]);
  const key = address.toLowerCase();
  if (state.seen.has(key)) {
    throw new PortableMemoryError('invalid_scope', `area address ${address} is listed more than once`);
  }
  state.seen.add(key);
  state.areas.push(address);
}

// Area mode: a real cell directory. Every visited directory is itself an area
// (so legacy cells without charter/profile are discovered too); `decisions`
// children are knowledge directories handled by walkDecisions, every other
// non-skipped child (including allowed dot names like `.team`) is a structural
// child cell handled recursively.
function walkArea(absDir, chain, what, address, state) {
  const names = listEntries(absDir, chain, what);
  const profiles = [];
  const children = [];
  for (const name of names) {
    if (isAreaSkip(name)) continue;
    const childPath = join(absDir, name);
    const child = lstatEntry(name, childPath, what);
    const childWhat = `${what}/${name}`;
    if (child.isFile()) {
      const profile = profileEntry(name);
      if (profile !== null) profiles.push(profile);
      continue;
    }
    children.push([childPath, [...chain, [childPath, child, childWhat]], childWhat, name]);
  }
  const conflict = profileConflict(address, profiles);
  if (conflict !== null) throw new PortableMemoryError('conflict', conflict);
  addArea(address, state);
  for (const [childPath, childChain, childWhat, name] of children) {
    if (name === 'decisions') walkDecisions(childPath, childChain, childWhat, `${address}/decisions`, state);
    else walkArea(childPath, childChain, childWhat, `${address}/${name}`, state);
  }
}

// Decisions mode: the directory (whose full address is passed in) is a
// knowledge directory unless it carries a `charter.md` marker, in which case
// it is itself a cell. Without the marker it contributes no area and all
// child directories stay knowledge directories (each recursed with its own
// full address, so `coord/decisions/team` with a charter.md is discovered as
// `coord/decisions/team`); with the marker, children follow area-mode rules.
// A profile marker without charter.md is ambiguous — it could be another
// specialist's cell missing its charter — so it is refused (conflict) rather
// than silently captured as this parent's ordinary knowledge notes.
function walkDecisions(absDir, chain, what, address, state) {
  const names = listEntries(absDir, chain, what);
  const profiles = [];
  const children = [];
  let hasCharter = false;
  for (const name of names) {
    if (isAreaSkip(name)) continue;
    const childPath = join(absDir, name);
    const child = lstatEntry(name, childPath, what);
    const childWhat = `${what}/${name}`;
    if (child.isFile()) {
      if (name.toLowerCase() === 'charter.md') hasCharter = true;
      else {
        const profile = profileEntry(name);
        if (profile !== null) profiles.push(profile);
      }
      continue;
    }
    children.push([childPath, [...chain, [childPath, child, childWhat]], childWhat, name]);
  }
  const conflict = profileConflict(address, profiles);
  if (conflict !== null) throw new PortableMemoryError('conflict', conflict);
  if (!hasCharter) {
    if (profiles.length > 0) {
      const profileNames = profiles.map((profile) => profile.name).sort(compareText).join(', ');
      throw new PortableMemoryError('conflict', `Portable profile ${profileNames} exists at ${address} without a charter.md marker; the directory is ambiguous, refusing to treat it as ordinary knowledge notes`);
    }
    for (const [childPath, childChain, childWhat, name] of children) {
      walkDecisions(childPath, childChain, childWhat, `${address}/${name}`, state);
    }
    return;
  }
  addArea(address, state);
  for (const [childPath, childChain, childWhat, name] of children) {
    if (name === 'decisions') walkDecisions(childPath, childChain, childWhat, `${address}/${name}`, state);
    else walkArea(childPath, childChain, childWhat, `${address}/${name}`, state);
  }
}

// Discover every allowed portable-memory area address under an agents root.
// The returned array is deterministically code-unit sorted as a whole
// (depth-first push order is not enough: `a-b` sorts before `a/...`), so the
// final list is sorted explicitly like collect.js sorts document paths.
// Root mode scans the root's real directories (known private/service/tool
// entries skipped before lstat; allowed dot names such as `.team` included);
// each remaining directory becomes a root area and is walked in area mode.
export function discoverAllowedAreas(agentsRoot) {
  const root = resolveRoot(agentsRoot);
  const rootEntry = translateFsError('agents root', () => requireDirectory(root, 'agents root'));
  if (rootEntry === null) {
    throw new PortableMemoryError('incomplete_scan', 'agents root is missing from the filesystem');
  }
  const chain = [[root, rootEntry, 'agents root']];
  const state = { seen: new Set(), areas: [] };
  for (const name of listEntries(root, chain, 'agents root')) {
    if (isRootSkip(name)) continue;
    const childPath = join(root, name);
    const child = lstatEntry(name, childPath, 'agents root');
    if (!child.isDirectory()) continue;
    const childChain = [...chain, [childPath, child, name]];
    walkArea(childPath, childChain, name, name, state);
  }
  return state.areas.sort(compareText);
}
