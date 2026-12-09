// Prompt journal names: prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md inside a cell.
// Dates and times are local; the header carries the ISO time with its UTC offset.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cellDir } from '../../foundation/state.js';

const pad = (n) => String(n).padStart(2, '0');
const MAX_SLUG = 40;

// Local-time parts of one moment: the folder (YYYY-MM/DD), the file's time (HH-MM-SS) and the ISO string.
export function localStamp(date) {
  const y = date.getFullYear();
  const mo = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  const zone = `${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { folder: `${y}-${mo}/${d}`, time: `${h}-${mi}-${s}`, iso: `${y}-${mo}-${d}T${h}:${mi}:${s}${zone}` };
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

export function listPromptFiles(address) {
  return collectPromptFiles(join(cellDir(address), 'prompts'));
}
