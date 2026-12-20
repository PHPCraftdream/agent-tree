// Prompt journal names: prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md inside a cell.
// Dates and times are local; the header carries the ISO time with its UTC offset.
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { META_ROOT, cellDir } from '../../foundation/state.js';

const pad = (n) => String(n).padStart(2, '0');
const MAX_SLUG = 40;

const localDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localClock = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
const localZone = (date) => {
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

// Local date and time with seconds and the UTC offset: `YYYY-MM-DD HH:MM:SS+01:00`. Commit subjects use it.
export function localDateTime(date) {
  return `${localDay(date)} ${localClock(date)}${localZone(date)}`;
}

// Local-time parts of one moment: the folder (YYYY-MM/DD), the file's time (HH-MM-SS) and the ISO string.
export function localStamp(date) {
  const day = localDay(date);
  const clock = localClock(date);
  return {
    folder: `${day.slice(0, 7)}/${day.slice(8)}`,
    time: clock.replace(/:/g, '-'),
    iso: `${day}T${clock}${localZone(date)}`,
  };
}

// `null` is the owner (outside the tree); addresses write "/" as ".".
export function endpointName(address) {
  return address === null ? 'user' : address.replace(/\//g, '.');
}

function clip(slug) {
  return slug.length <= MAX_SLUG ? slug : slug.slice(0, MAX_SLUG).replace(/-+$/, '');
}

// Free text: the first eight words, lowercase ASCII letters and digits joined by dashes.
export function promptSlug(text) {
  const head = String(text ?? '').trim().split(/\s+/).slice(0, 8).join(' ');
  const slug = clip(head.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
  return slug || 'prompt';
}

// A brief file name is YYYY-MM-DD-HHMM-<slug>.md (tasks/impl.js taskFileName).
export function slugOfBrief(name) {
  const m = String(name).match(/^\d{4}-\d{2}-\d{2}-\d{4}-(.+)\.md$/);
  const slug = clip((m ? m[1] : String(name).replace(/\.md$/, '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
  return slug || 'task';
}

export function promptFileName({ time, from, to, slug }) {
  return `${time}-${endpointName(from)}-to-${endpointName(to)}-${slug}.md`;
}

// The copy's folder inside a cell, as a path under the cell.
export function promptDir(address, folder) {
  return join(cellDir(address), 'prompts', ...folder.split('/'));
}

export function privatePromptDir(address, folder) {
  return join(META_ROOT, ...address.split('/'), 'prompt-journal', ...folder.split('/'));
}

export function privatePromptRoot(address) {
  return join(META_ROOT, ...address.split('/'), 'prompt-journal');
}

// One folder listing. A missing, non-directory or unreadable folder counts as empty: a damaged
// cell must not make a read-only command fail.
export function readFolder(dir, readDir = readdirSync) {
  try {
    return readDir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// Every prompt file under `root`, oldest first (folder names sort by date, times within a day by name).
// Entries that cannot be read are skipped, not reported as errors.
export function collectPromptFiles(root, readDir = readdirSync) {
  const rel = [];
  const walk = (dir, prefix) => {
    for (const entry of readFolder(dir, readDir)) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name);
      else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.')) rel.push(name);
    }
  };
  walk(root, '');
  return rel.sort().map((name) => join(root, ...name.split('/')));
}

// Derive order from the stored date folders and clock/name, independent of the storage root.
function chronologicalKey(path) {
  const parts = path.replace(/\\/g, '/').split('/');
  const file = parts.at(-1);
  const day = parts.at(-2);
  const month = parts.at(-3);
  const date = /^\d{4}-\d{2}$/.test(month) && /^(\d{2})(?:-|$)/.test(day) ? `${month}-${day.slice(0, 2)}` : '';
  const clock = /^(\d{2}-\d{2}-\d{2})-(.+)\.md$/.exec(file);
  return `${date}T${clock ? clock[1] : '99-99-99'}-${clock ? clock[2] : file}`;
}

// Read both historical tracked copies and current private copies without moving or rewriting history.
export function listPromptFiles(address) {
  const privateRoot = privatePromptRoot(address);
  const privateFiles = [];
  const walkPrivate = (dir, prefix = '') => {
    for (const entry of readFolder(dir)) {
      // A legacy child named `prompt-journal` has its metadata (and private journal)
      // nested inside this root. Do not aggregate descendant-node namespaces as ours.
      if (!prefix && entry.isDirectory() && entry.name.toLowerCase() === 'prompt-journal') continue;
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walkPrivate(join(dir, entry.name), name);
      else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.')) {
        privateFiles.push(join(privateRoot, ...name.split('/')));
      }
    }
  };
  walkPrivate(privateRoot);
  return [...collectPromptFiles(join(cellDir(address), 'prompts')), ...privateFiles]
    .sort((a, b) => chronologicalKey(a).localeCompare(chronologicalKey(b)) || basename(a).localeCompare(basename(b)));
}
