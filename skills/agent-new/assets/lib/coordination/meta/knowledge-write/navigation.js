// Pure, I/O-free planning of the derived navigation index (`index.md`) for
// knowledge write (§8, #88). The planner renders the managed navigation region
// of an index document from the derived index records; physical writes and
// index storage belong to the integrator (#66).
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { buildMarkdownIndex } from '../../../../markdown/derived-index.js';
import { MARKDOWN_FORMAT, validateMarkdownMetadata } from '../../../../markdown/index.js';
import { KNOWLEDGE_WRITE_PLAN_VERSION, KnowledgeWriteError } from './write.js';

export const NAVIGATION_START_MARKER = '<!-- agent-tree-navigation:start -->';
export const NAVIGATION_END_MARKER = '<!-- agent-tree-navigation:end -->';

const NAVIGATION_TOKEN = 'agent-tree-navigation';
const REVISION_PATTERN = /^[0-9a-f]{64}$/;
const CONTEXT_PROBE_ID = 'doc-00000000-0000-4000-8000-000000000000';
const NAVIGATION_REQUEST_KEYS = new Set(['path', 'expectedRevision']);
const SAFE_DESTINATION_PATTERN = /^[A-Za-z0-9._~/-]+$/;
const ESCAPE_PATTERN = /([\\`*_{}[\]()#+<>|~&!])/g;
const DESTINATION_ESCAPES = {
  '%': '%25',
  '<': '%3C',
  '>': '%3E',
  '#': '%23',
  '?': '%3F',
  '&': '%26',
};
const FENCE_PATTERN = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;

function normalizeContext(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) {
    throw new KnowledgeWriteError('invalid_context', 'context must be a plain object with a trusted owner');
  }
  try {
    validateMarkdownMetadata({
      format: MARKDOWN_FORMAT,
      id: CONTEXT_PROBE_ID,
      key: 'context',
      owner: context.owner,
      kind: 'note',
      links: [],
      sources: [],
      superseded_by: null,
      verified: null,
    });
  } catch (cause) {
    throw new KnowledgeWriteError('invalid_context', 'context.owner must be a portable owner address or label', cause);
  }
}

function assertRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new KnowledgeWriteError('invalid_request', 'request must be a plain object');
  }
  for (const key of Object.keys(request)) {
    if (!NAVIGATION_REQUEST_KEYS.has(key)) {
      throw new KnowledgeWriteError('invalid_request', `request.${key} is not supported`);
    }
  }
  if (request.path === undefined) {
    throw new KnowledgeWriteError('invalid_request', 'request.path is required');
  }
  buildMarkdownIndex([{ path: request.path, content: '' }]);
  if (request.path.split('/').pop() !== 'index.md') {
    throw new KnowledgeWriteError('invalid_request', 'request.path must end with index.md');
  }
}

function normalizeExpectedRevision(request) {
  const value = request.expectedRevision;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !REVISION_PATTERN.test(value)) {
    throw new KnowledgeWriteError('invalid_request', 'request.expectedRevision must be a lowercase SHA-256 hex digest or null');
  }
  return value;
}

function isClosingFence(text, fenceChar, fenceLength) {
  const pattern = fenceChar === '`'
    ? new RegExp(`^[ \\t]{0,3}\`{${fenceLength},}[ \\t]*$`)
    : new RegExp(`^[ \\t]{0,3}~{${fenceLength},}[ \\t]*$`);
  return pattern.test(text);
}

function scanNavigationLines(content, bomLength) {
  const lines = [];
  let position = 0;
  let fence = null;
  while (position < content.length) {
    const newline = content.indexOf('\n', position);
    const end = newline === -1 ? content.length : newline + 1;
    const ending = newline !== -1 && content[newline - 1] === '\r' ? '\r\n' : newline === -1 ? '' : '\n';
    const text = content.slice(position + (position === 0 ? bomLength : 0), end - ending.length);
    if (fence !== null) {
      if (text === NAVIGATION_START_MARKER || text === NAVIGATION_END_MARKER) {
        throw new KnowledgeWriteError('ambiguous_navigation_markup', 'navigation marker inside a fenced code block');
      }
      if (isClosingFence(text, fence.char, fence.length)) fence = null;
    } else if (text === NAVIGATION_START_MARKER || text === NAVIGATION_END_MARKER) {
      lines.push({ marker: text, start: position, next: end });
    } else {
      const open = FENCE_PATTERN.exec(text);
      if (open !== null && (open[1][0] !== '`' || !open[2].includes('`'))) {
        fence = { char: open[1][0], length: open[1].length };
      }
    }
    position = end;
  }
  if (!content.includes(NAVIGATION_TOKEN)) {
    if (fence !== null) {
      throw new KnowledgeWriteError('ambiguous_navigation_markup', 'cannot append navigation inside an unclosed code fence');
    }
    return null;
  }
  const starts = lines.filter((line) => line.marker === NAVIGATION_START_MARKER);
  const ends = lines.filter((line) => line.marker === NAVIGATION_END_MARKER);
  if (starts.length !== 1 || ends.length !== 1 || starts[0].next > ends[0].start) {
    throw new KnowledgeWriteError('ambiguous_navigation_markup', 'index must contain exactly one start and one end navigation marker in order');
  }
  const before = content.slice(0, starts[0].start);
  const after = content.slice(ends[0].next);
  if (before.includes(NAVIGATION_TOKEN) || after.includes(NAVIGATION_TOKEN)) {
    throw new KnowledgeWriteError('ambiguous_navigation_markup', 'navigation marker text appears outside the managed region');
  }
  return { startLine: starts[0], endLine: ends[0] };
}

function managedRegion(content) {
  const hasBom = content.startsWith('\uFEFF');
  return scanNavigationLines(content, hasBom ? 1 : 0);
}

export function renderDestination(target) {
  if (SAFE_DESTINATION_PATTERN.test(target)) return target;
  const encoded = target.replace(/[%<>#?&]/g, (char) => DESTINATION_ESCAPES[char]);
  return `<${encoded}>`;
}

export function escapeLabel(value) {
  return value.replace(ESCAPE_PATTERN, '\\$1');
}

function renderNavigationLines(index, path) {
  const lines = [];
  for (const record of index.documents) {
    if (record.path === path) continue;
    const target = posix.relative(posix.dirname(path), record.path);
    const destination = renderDestination(target);
    if (record.status === 'metadata') {
      const superseded = record.superseded_by !== null ? ' (superseded)' : '';
      lines.push(`- [${escapeLabel(record.key)}](${destination}) — ${record.kind}${superseded}`);
    } else {
      const suffix = record.status === 'legacy' ? '(legacy)' : '(invalid metadata)';
      lines.push(`- [${escapeLabel(target)}](${destination}) ${suffix}`);
    }
  }
  return lines;
}

function hashContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function nextContent(content, region, lines, eol) {
  const rendered = lines.join(eol) + (lines.length === 0 ? '' : eol);
  if (region !== null) {
    return content.slice(0, region.startLine.next) + rendered + content.slice(region.endLine.start);
  }
  const block = `${NAVIGATION_START_MARKER}${eol}${rendered}${NAVIGATION_END_MARKER}${eol}`;
  const body = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const separator = body !== '' && !body.endsWith('\n') ? eol : '';
  return content + separator + block;
}

function buildNavigationChange(path, existing, expectedRevision, content) {
  if (existing === null) {
    if (expectedRevision !== null) {
      throw new KnowledgeWriteError('revision_conflict', 'expectedRevision must be null when creating an index document');
    }
    return {
      path,
      action: 'create',
      id: null,
      content,
      expectedRevision: null,
      contentHash: hashContent(content),
    };
  }
  if (expectedRevision !== existing.contentHash) {
    throw new KnowledgeWriteError('revision_conflict', `expected revision does not match current content of ${path}`);
  }
  return {
    path,
    action: 'update',
    id: null,
    content,
    expectedRevision: existing.contentHash,
    contentHash: hashContent(content),
  };
}

// The managed region of `content` with one link moved (`from` -> `to`, index-relative), keeping the
// rendered order; null when the region has no such link or cannot be read. Author text is untouched.
export function relinkNavigation(content, from, to) {
  let region;
  try { region = managedRegion(content); } catch { return null; }
  if (region === null) return null;
  const inside = content.slice(region.startLine.next, region.endLine.start);
  const old = `](${renderDestination(from)})`;
  if (!inside.includes(old)) return null;
  const lines = inside.split(/(?<=\n)/)
    .map((line) => (line.includes(old)
      ? line.replace(old, `](${renderDestination(to)})`).replace(`[${escapeLabel(from)}]`, `[${escapeLabel(to)}]`)
      : line));
  return content.slice(0, region.startLine.next) + byTarget(lines) + content.slice(region.endLine.start);
}

function byTarget(lines) {
  const target = (line) => line.match(/\]\(<?([^)>]*)/)?.[1] ?? '';
  return lines.sort((left, right) => (target(left) < target(right) ? -1 : 1)).join('');
}

// `content` with the link to one document (`to`, index-relative) added to the managed region, which is
// created if absent; null when it is already there or the markup cannot be read.
export function linkNavigation(content, to, document) {
  let region;
  try { region = managedRegion(content); } catch { return null; }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const [line] = renderNavigationLines(buildMarkdownIndex([{ path: to, content: document }]), 'index.md');
  if (region === null) return nextContent(content, null, [line], eol);
  const inside = content.slice(region.startLine.next, region.endLine.start);
  if (inside.includes(`](${renderDestination(to)})`)) return null;
  const lines = [...inside.split(/(?<=\n)/).filter(Boolean), `${line}${eol}`];
  return content.slice(0, region.startLine.next) + byTarget(lines) + content.slice(region.endLine.start);
}

export function planKnowledgeNavigation(documents, context, request) {
  normalizeContext(context);
  assertRequest(request);
  const path = request.path;
  const expectedRevision = normalizeExpectedRevision(request);
  const index = buildMarkdownIndex(documents);
  const contents = new Map(documents.map((entry) => [entry.path, entry.content]));
  const existing = index.documents.find((record) => record.path === path) ?? null;
  const content = existing === null ? '' : contents.get(path);
  const region = managedRegion(content);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const next = nextContent(content, region, renderNavigationLines(index, path), eol);
  if (next === content) {
    return { version: KNOWLEDGE_WRITE_PLAN_VERSION, operation: 'navigation', changed: false, changes: [] };
  }
  const change = buildNavigationChange(path, existing, expectedRevision, next);
  return {
    version: KNOWLEDGE_WRITE_PLAN_VERSION,
    operation: 'navigation',
    changed: true,
    changes: [change],
  };
}
