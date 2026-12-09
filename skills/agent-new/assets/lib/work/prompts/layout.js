// Prompt journal names: prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md inside a cell.
// Dates and times are local; the header carries the ISO time with its UTC offset.
import { existsSync, readdirSync } from 'node:fs';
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

// Every prompt file of a cell, oldest first (folder names sort by date, times within a day by name).
export function listPromptFiles(address) {
  const root = join(cellDir(address), 'prompts');
  if (!existsSync(root)) return [];
  const rel = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name);
      else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.')) rel.push(name);
    }
  };
  walk(root, '');
  return rel.sort().map((name) => join(root, ...name.split('/')));
}
