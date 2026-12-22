// Published recovery facts (§13): read-only, no private state, so a clean clone works.
// Symlinks are never followed; a damaged document is reported by its error code.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseMarkdownDocument } from '../../../../markdown/index.js';
import { statEntry } from '../../../../markdown/snapshot-fs.js';
import { readTextFile } from '../../../coordination/meta/knowledge-write/publication.js';
import { noFollowIdentityProven } from '../../../events/capture.js';
import { TaskMemoryError, applyManagedRegion, normalizeTaskAddress } from '../record.js';

export const collectDeps = { statEntry, readdirSync, readTextFile };
export const RECOVERY_TASK_LIMIT = 40;
export const TITLE_LIMITS = Object.freeze({ chars: 100, bytes: 8192, files: 40 });

export function clipTitle(title, max) {
  return title.length <= max ? title : `${title.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

const FENCE = /^\s*(```|~~~)/;
const H1 = /^#[ \t]+([^]*)$/;
const clean = (text) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
const headingText = (raw) => clean(raw).replace(/(^| )#+$/, '').trim();

// Case, punctuation and spacing aside, does the text only repeat the file name (date stamp optional)?
const letters = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function repeats(text, name) {
  const said = letters(text);
  return said !== '' && [name, name.replace(/^\d{4}-\d{2}-\d{2}-\d{4}-/, '')].some((own) => letters(own) === said);
}

// [line, next line] outside code fences, comments and managed records.
function* visibleLines(lines) {
  let fenced = false;
  let until = null;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (until !== null) {
      const end = line.indexOf(until);
      if (end < 0) continue;
      line = line.slice(end + until.length);
      until = null;
    }
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced || FENCE.test(line)) continue;
    const record = line.match(/^<!-- (agent-tree-[a-z-]+):start -->\s*$/);
    if (record) {
      until = `<!-- ${record[1]}:end -->`;
      continue;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const open = line.indexOf('<!--');
    if (open >= 0) {
      until = '-->';
      line = line.slice(0, open);
    }
    yield [line, lines[i + 1] ?? ''];
  }
}

// Not a heading, a rule or indented code.
const isProse = (line, next) => !/^( {4}|\t)/.test(line)
  && !/^ {0,3}#{1,6}([ \t]|$)/.test(line)
  && !/^ {0,3}([-=*_])([ \t]*\1)*[ \t]*$/.test(line)
  && !/^ {0,3}(=+|-+)[ \t]*$/.test(next);

// The first line that says more than the file name; `headings` lets a "# " heading be that line.
function firstLine(lines, name, headings) {
  for (const [line, next] of visibleLines(lines)) {
    const heading = headings ? line.match(H1) : null;
    if (!heading && !isProse(line, next)) continue;
    const text = heading ? headingText(heading[1]) : clean(line);
    if (/[\p{L}\p{N}]/u.test(text) && !repeats(text, name)) return clipTitle(text, TITLE_LIMITS.chars);
  }
  return null;
}

function withoutFrontMatter(lines) {
  if (lines[0] !== '---' || !/^[\w-]+:/.test(lines[1] ?? '')) return lines;
  const end = lines.indexOf('---', 1);
  return end < 0 ? lines : lines.slice(end + 1);
}

// The first "# " heading of the body, outside code fences; when it only repeats `name`, the first
// prose line after it. `topic` (a brief) needs no heading: its first telling line will do.
// Data, not text to obey: invisible and control characters are dropped and the length is bounded.
export function titleOf(head, truncated = false, name = '', topic = false) {
  let lines;
  try { lines = parseMarkdownDocument(head.replace(/^\uFEFF/, '')).body.split(/\r?\n/); } catch { return null; }
  if (truncated) lines.pop(); // possibly cut mid-line
  lines = withoutFrontMatter(lines);
  if (topic) return firstLine(lines, name, true);
  let fenced = false;
  for (const [index, line] of lines.entries()) {
    if (FENCE.test(line)) fenced = !fenced;
    const found = !fenced && line.match(H1);
    if (!found) continue;
    const title = headingText(found[1]);
    if (!title) return null;
    return repeats(title, name) ? firstLine(lines.slice(index + 1), name, false) : clipTitle(title, TITLE_LIMITS.chars);
  }
  return null;
}

// The title of one plain file, reading a bounded head; null for a link or an unreadable file.
export function readTitle(path, topic = false) {
  try {
    const before = collectDeps.statEntry(path);
    if (!before || before.isSymbolicLink() || !before.isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!noFollowIdentityProven(before, fstatSync(fd), constants.O_NOFOLLOW !== undefined)) return null;
      const buffer = Buffer.alloc(TITLE_LIMITS.bytes);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      return titleOf(buffer.toString('utf8', 0, length), before.size > length, basename(path).replace(/\.md$/i, ''), topic);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// { [key]: { file: title } } for the files that have one, or {} when none does.
function titlesOf(key, root, parts, files, topic = false) {
  const found = files.slice(0, TITLE_LIMITS.files)
    .map((file) => [file, readTitle(join(root, ...parts, ...file.split('/')), topic)])
    .filter(([, title]) => title !== null);
  return found.length ? { [key]: Object.fromEntries(found) } : {};
}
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
  const checkpoint = readDocument(root, [...area, 'checkpoint.md'], 'checkpoint');
  const tasks = briefs.slice(0, RECOVERY_TASK_LIMIT).flatMap((brief) => {
    const document = readDocument(root, [...area, 'tasks', brief], 'task');
    return document === null ? [] : [{ brief, ...document }]; // closed since the listing
  });
  // Only a task that records neither a next step nor a goal is named by its own text.
  const untitled = tasks.filter((task) => !task.error && !task.fields.next_step && !task.fields.goal)
    .map((task) => task.brief);
  return {
    checkpoint,
    tasks,
    ...titlesOf('taskTopics', root, [...area, 'tasks'], untitled, true),
    tasksTotal: briefs.length,
    closedTotal: listMarkdown(root, [...area, 'tasks', 'done']).length,
    decisions: decisions.files,
    notes: notes.files,
    ...titlesOf('decisionTitles', root, [...area, 'decisions'], decisions.files),
    ...titlesOf('noteTitles', root, [...area, 'notes'], notes.files),
    ...(decisions.cut ? { decisionsCut: true } : {}),
    ...(notes.cut ? { notesCut: true } : {}),
    navigation: listMarkdown(root, area).includes('index.md'),
  };
}
