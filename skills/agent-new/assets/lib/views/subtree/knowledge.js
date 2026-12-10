// What a cell knows, for `subtree --knowledge`: the charter head, a digest of notes/, and
// the open brief names. Reads only; a missing file or folder is absent, never an error.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { charterPath, notesDir, projectDir, tasksDir } from '../../foundation/state.js';
import { openTaskFiles } from '../../work/tasks.js';
import { listPromptFiles } from '../../work/prompts/layout.js';

export const SUMMARY_CHARS = 120;

// Output paths are relative to the project root, with forward slashes, so an agent can open them.
export function projectRelative(path) {
  return relative(projectDir, path).split(sep).join('/');
}

function clip(text) {
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 3)}...` : text;
}

// The first heading of the note when it has one, else the first sentence of its first text line.
// Fenced code is skipped, so a `# comment` inside a code block is not a heading.
export function digestNote(text) {
  let fenced = false;
  let firstLine = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (/^```/.test(line)) { fenced = !fenced; continue; }
    if (fenced || !line) continue;
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) return clip(heading[1]);
    if (firstLine === null) firstLine = line;
  }
  return clip((firstLine ?? '').split(/(?<=[.!?])\s/)[0]);
}

// The first `lines` lines of charter.md; null when the cell has no charter.
export function readCharter(address, lines) {
  const path = charterPath(address);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  const all = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  return {
    path: projectRelative(path),
    total_lines: all.length,
    shown_lines: Math.min(lines, all.length),
    truncated: all.length > lines,
    lines: all.slice(0, lines),
  };
}

// Every regular file in notes/, by name, with its size and digest.
export function readNotes(address) {
  const dir = notesDir(address);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return {
        path: projectRelative(path),
        size: statSync(path).size,
        summary: digestNote(readFileSync(path, 'utf8')),
      };
    });
}

// Project-relative paths of the open briefs at the top of tasks/ (closed ones live in done/).
export function openBriefPaths(address) {
  return openTaskFiles(address).sort().map((name) => projectRelative(join(tasksDir(address), name)));
}

// Prompts copied into this cell: how many, and the last five (oldest first), as project-relative paths.
export function promptSummary(address) {
  const files = listPromptFiles(address);
  return { count: files.length, last: files.slice(-5).map(projectRelative) };
}

export function readKnowledge(address, lines) {
  return {
    charter: readCharter(address, lines),
    notes: readNotes(address),
    open_tasks: { briefs: openBriefPaths(address) },
    prompts: promptSummary(address),
  };
}
