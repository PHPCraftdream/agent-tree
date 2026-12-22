// Published recovery facts (§13): read-only, no private state, so a clean clone works.
// Symlinks are never followed; a damaged document is reported by its error code.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseMarkdownDocument } from '../../../../markdown/index.js';
import { statEntry } from '../../../../markdown/snapshot-fs.js';
import { readTextFile } from '../../../coordination/meta/knowledge-write/publication.js';
import { TaskMemoryError, applyManagedRegion, normalizeTaskAddress } from '../record.js';

export const collectDeps = { statEntry, readdirSync, readTextFile };
export const RECOVERY_TASK_LIMIT = 40;
export const FOLDER_LIMITS = Object.freeze({ depth: 4, folders: 100 });
const PRIVATE_FOLDERS = new Set(['_meta', 'prompts', 'prompt-journal', '.git']);

// Files of one knowledge folder and its subfolders, as sorted relative paths. A subfolder carrying a
// cell marker is another node's area and private folders are skipped; links are never followed.
// `cut`: the depth or folder limit left a subfolder out. `cellRoot`: the folder itself may be a node.
export function walkFolder(dir, {
  stat, readdir, accept, unsafe, markers = ['charter.md'], cellRoot = false,
}) {
  const files = [];
  let folders = 0;
  let cut = false;
  const visit = (path, parts) => {
    const entries = readdir(path, { withFileTypes: true });
    if ((parts.length || cellRoot) && entries.some((entry) => markers.includes(entry.name.toLowerCase()))) return;
    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isSymbolicLink()) continue;
      const relative = [...parts, entry.name];
      if (entry.isFile() && accept(entry.name)) files.push(relative.join('/'));
      if (!entry.isDirectory() || PRIVATE_FOLDERS.has(entry.name.toLowerCase())) continue;
      if (parts.length >= FOLDER_LIMITS.depth || folders >= FOLDER_LIMITS.folders) {
        cut = true;
        continue;
      }
      folders += 1;
      const child = join(path, entry.name);
      const found = stat(child);
      if (!found || found.isSymbolicLink() || !found.isDirectory()) unsafe(relative.join('/'));
      visit(child, relative);
    }
  };
  visit(dir, []);
  return { files: files.sort(), cut };
}

const isMarkdown = (name) => name.endsWith('.md');
const notPlain = (what) => new TaskMemoryError('unsafe_path', `${what} is a symbolic link or not a directory`);

// One folder below the agents root, every component checked; null when absent.
function folderPath(root, parts) {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const entry = collectDeps.statEntry(current);
    if (entry === null) return null;
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw notPlain(parts.join('/'));
  }
  return current;
}

// Markdown file names directly in one folder; [] when absent.
function listMarkdown(root, parts) {
  const dir = folderPath(root, parts);
  if (dir === null) return [];
  return collectDeps.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && isMarkdown(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// The same including subfolders, as relative paths.
function walkMarkdown(root, parts, options) {
  const dir = folderPath(root, parts);
  if (dir === null) return { files: [], cut: false };
  return walkFolder(dir, {
    ...options,
    stat: collectDeps.statEntry,
    readdir: collectDeps.readdirSync,
    accept: isMarkdown,
    unsafe: (relative) => { throw notPlain(`${parts.join('/')}/${relative}`); },
  });
}

function readDocument(root, segments, kind) {
  const path = segments.join('/');
  const empty = { path, id: null, fields: {}, links: [], error: null };
  try {
    const stored = collectDeps.readTextFile(root, segments, `${kind} document`);
    if (stored === null) return null;
    const parsed = parseMarkdownDocument(stored.content);
    if (parsed.legacy) {
      const text = stored.content.startsWith('\uFEFF') ? stored.content.slice(1) : stored.content;
      return { ...empty, fields: applyManagedRegion(text, kind, {}).fields };
    }
    if (parsed.metadata.kind !== kind) return { ...empty, id: parsed.id, error: 'wrong_kind' };
    return {
      ...empty, id: parsed.id, links: [...parsed.metadata.links],
      fields: applyManagedRegion(parsed.body, kind, {}).fields,
    };
  } catch (error) {
    if (error.code === 'unsafe_path') throw error;
    return { ...empty, error: typeof error.code === 'string' ? error.code : 'unreadable' };
  }
}

export function collectPublished(root, address) {
  const area = normalizeTaskAddress(address).split('/');
  const briefs = listMarkdown(root, [...area, 'tasks']);
  // `decisions` may name a child node; a profile without charter.md is ambiguous and left out too.
  const decisions = walkMarkdown(root, [...area, 'decisions'], { markers: ['charter.md', 'node.json', 'agent.ktav'], cellRoot: true });
  const notes = walkMarkdown(root, [...area, 'notes']);
  return {
    checkpoint: readDocument(root, [...area, 'checkpoint.md'], 'checkpoint'),
    tasks: briefs.slice(0, RECOVERY_TASK_LIMIT).flatMap((brief) => {
      const document = readDocument(root, [...area, 'tasks', brief], 'task');
      return document === null ? [] : [{ brief, ...document }]; // closed since the listing
    }),
    tasksTotal: briefs.length,
    closedTotal: listMarkdown(root, [...area, 'tasks', 'done']).length,
    decisions: decisions.files,
    notes: notes.files,
    ...(decisions.cut ? { decisionsCut: true } : {}),
    ...(notes.cut ? { notesCut: true } : {}),
    navigation: listMarkdown(root, area).includes('index.md'),
  };
}
