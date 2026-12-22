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

// Markdown file names of one folder below the agents root; [] when absent.
function listMarkdown(root, parts) {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const entry = collectDeps.statEntry(current);
    if (entry === null) return [];
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new TaskMemoryError('unsafe_path', `${parts.join('/')} is a symbolic link or not a directory`);
    }
  }
  return collectDeps.readdirSync(current, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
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
  return {
    checkpoint: readDocument(root, [...area, 'checkpoint.md'], 'checkpoint'),
    tasks: briefs.slice(0, RECOVERY_TASK_LIMIT).flatMap((brief) => {
      const document = readDocument(root, [...area, 'tasks', brief], 'task');
      return document === null ? [] : [{ brief, ...document }]; // closed since the listing
    }),
    tasksTotal: briefs.length,
    closedTotal: listMarkdown(root, [...area, 'tasks', 'done']).length,
    decisions: listMarkdown(root, [...area, 'decisions']),
    notes: listMarkdown(root, [...area, 'notes']),
    navigation: listMarkdown(root, area).includes('index.md'),
  };
}
