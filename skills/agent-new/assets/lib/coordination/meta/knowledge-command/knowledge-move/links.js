// Pure relative-link recomputation for moved knowledge documents (§9): scans
// Markdown link destinations outside code fences, comments and code spans,
// classifies them as same-tree relative paths and rewrites the ones that
// must change after a document move. No fs, clock or network access.
import { posix } from 'node:path';
import { parseMarkdownDocument } from '../../../../../markdown/index.js';

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const DEFINITION_PATTERN = /^ {0,3}\[([^\]]+)\]:[ \t]*/;
const DEFINITION_TAIL = /^[ \t]*(?:"[^"]*"|'[^']*'|\([^)]*\))?[ \t]*$/;
const LINK_TAIL = /^[ \t]*(?:"[^"]*"|'[^']*'|\([^)]*\))?[ \t]*\)/;
const BARE_DESTINATION_END = /[ \t)]/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const PLAIN_PATH = /^[A-Za-z0-9._~\/-]+$/;
const SAFE_SUFFIX = /^[?#][A-Za-z0-9._~\/=&+%:@!$'*,;?#\[\]-]*$/;
const UNRENDERABLE_PATTERN = /[<>\r\n\u0000-\u001f\u007f]/;

export function splitRelativeDestination(destination) {
  if (
    destination === '' || destination.startsWith('#') || destination.startsWith('?')
    || destination.startsWith('/') || destination.includes('\\') || SCHEME_PATTERN.test(destination)
    || CONTROL_PATTERN.test(destination)
  ) {
    return null;
  }
  const cut = destination.search(/[?#]/);
  if (cut === -1) return { pathPart: destination, suffix: '' };
  const pathPart = destination.slice(0, cut);
  return { pathPart, suffix: destination.slice(cut) };
}

function renderDestination(pathPart, suffix, preferAngle) {
  const text = pathPart + suffix;
  if (preferAngle) return UNRENDERABLE_PATTERN.test(text) ? null : text;
  if (PLAIN_PATH.test(pathPart) && (suffix === '' || SAFE_SUFFIX.test(suffix))) return text;
  return UNRENDERABLE_PATTERN.test(text) ? null : `<${text}>`;
}

function isClosingFence(text, fence) {
  let pos = 0;
  while (pos < 3 && text[pos] === ' ') pos += 1;
  let count = 0;
  while (text[pos + count] === fence.char) count += 1;
  if (count < fence.length) return false;
  let tail = pos + count;
  while (tail < text.length && (text[tail] === ' ' || text[tail] === '\t')) tail += 1;
  return tail === text.length;
}

function findClosingRun(text, from, length) {
  const run = '`'.repeat(length);
  let search = from;
  for (;;) {
    const index = text.indexOf(run, search);
    if (index === -1) return -1;
    if (text[index - 1] === '`') {
      search = index + 1;
    } else if (text[index + length] === '`') {
      search = index + length;
    } else {
      return index;
    }
  }
}

function parseInlineLink(text, index) {
  if (text[index] === '<') {
    const close = text.indexOf('>', index + 1);
    if (close === -1) return null;
    if (!LINK_TAIL.test(text.slice(close + 1))) return null;
    return { start: index + 1, end: close, raw: text.slice(index + 1, close), angle: true };
  }
  let end = index;
  while (end < text.length && text[end] !== ')' && !BARE_DESTINATION_END.test(text[end])) end += 1;
  if (end >= text.length) return null;
  if (!LINK_TAIL.test(text.slice(end))) return null;
  return { start: index, end, raw: text.slice(index, end), angle: false };
}

function parseDefinition(text, lineStart, spans) {
  const match = DEFINITION_PATTERN.exec(text);
  if (match === null) return false;
  const position = match[0].length;
  if (text[position] === '<') {
    const close = text.indexOf('>', position + 1);
    if (close === -1) return false;
    const raw = text.slice(position + 1, close);
    if (!DEFINITION_TAIL.test(text.slice(close + 1))) return false;
    spans.push({ start: lineStart + position + 1, end: lineStart + close, raw, angle: true });
    return true;
  }
  const token = /^[^\s]+/.exec(text.slice(position));
  if (token === null) return false;
  const raw = token[0];
  const end = position + raw.length;
  if (!DEFINITION_TAIL.test(text.slice(end))) return false;
  spans.push({ start: lineStart + position, end: lineStart + end, raw, angle: false });
  return true;
}

function scanLineSpans(text, lineStart, spans, state) {
  let start = 0;
  if (state.inComment) {
    const close = text.indexOf('-->');
    if (close === -1) return;
    state.inComment = false;
    start = close + 3;
  }
  let position = start;
  while (position < text.length) {
    if (text.startsWith('<!--', position)) {
      const close = text.indexOf('-->', position + 4);
      if (close === -1) {
        state.inComment = true;
        return;
      }
      position = close + 3;
      continue;
    }
    if (text[position] === '`') {
      let length = 1;
      while (text[position + length] === '`') length += 1;
      const close = findClosingRun(text, position + length, length);
      if (close === -1) {
        position += length;
        continue;
      }
      position = close + length;
      continue;
    }
    if (text[position] === ']' && text[position + 1] === '(') {
      const link = parseInlineLink(text, position + 2);
      if (link !== null) {
        spans.push({
          start: lineStart + link.start,
          end: lineStart + link.end,
          raw: link.raw,
          angle: link.angle,
        });
        position = link.end;
        continue;
      }
      position += 2;
      continue;
    }
    position += 1;
  }
}

function scanLinkSpans(body) {
  const spans = [];
  const state = { inComment: false };
  let fence = null;
  let position = 0;
  while (position < body.length) {
    const newline = body.indexOf('\n', position);
    const end = newline === -1 ? body.length : newline + 1;
    let text = body.slice(position, newline === -1 ? end : newline);
    if (text.endsWith('\r')) text = text.slice(0, -1);
    if (fence !== null) {
      if (isClosingFence(text, fence)) fence = null;
    } else {
      const open = FENCE_PATTERN.exec(text);
      if (open !== null && (open[1][0] !== '`' || !open[2].includes('`'))) {
        fence = { char: open[1][0], length: open[1].length };
      } else if (!parseDefinition(text, position, spans)) {
        scanLineSpans(text, position, spans, state);
      }
    }
    position = end;
  }
  return spans;
}

function resolveRelativeTarget(baseDir, pathPart) {
  const dirLink = pathPart.endsWith('/');
  const bare = dirLink ? pathPart.replace(/\/+$/, '') : pathPart;
  return { dirLink, target: posix.normalize(posix.join(baseDir, bare)) };
}

function relativeDestination(fromDir, target, dirLink) {
  let rel = posix.relative(fromDir, target);
  if (rel === '') rel = '.';
  if (dirLink) rel = `${rel}/`;
  return rel;
}

function applyReplacements(content, prefixLength, body, replacements, rewrites, unsupported) {
  if (replacements.length === 0) {
    return { content, changed: false, rewrites, unsupported };
  }
  let newBody = body;
  for (const item of replacements.slice().reverse()) {
    newBody = newBody.slice(0, item.start) + item.text + newBody.slice(item.end);
  }
  return { content: content.slice(0, prefixLength) + newBody, changed: true, rewrites, unsupported };
}

export function rewriteMovedDocumentLinks(content, fromPath, toPath) {
  const parsed = parseMarkdownDocument(content);
  const prefixLength = content.length - parsed.body.length;
  const body = parsed.body;
  const dir = posix.dirname(fromPath);
  const replacements = [];
  const rewrites = [];
  const unsupported = [];
  for (const span of scanLinkSpans(body)) {
    const destination = splitRelativeDestination(span.raw);
    if (destination === null) continue;
    if (destination.pathPart.includes('%')) {
      unsupported.push({ destination: span.raw, reason: 'percent_encoded_destination' });
      continue;
    }
    const resolved = resolveRelativeTarget(dir, destination.pathPart);
    let target = resolved.target;
    if (target === fromPath) target = toPath;
    const rel = relativeDestination(posix.dirname(toPath), target, resolved.dirLink);
    const rendered = renderDestination(rel, destination.suffix, span.angle);
    if (rendered === null) {
      unsupported.push({ destination: span.raw, reason: 'unrenderable_destination' });
      continue;
    }
    if (rendered === span.raw) continue;
    replacements.push({ start: span.start, end: span.end, text: rendered });
    rewrites.push({ from: span.raw, to: rendered });
  }
  return applyReplacements(content, prefixLength, body, replacements, rewrites, unsupported);
}

export function rewriteIncomingLinks(content, docPath, fromPath, toPath) {
  const parsed = parseMarkdownDocument(content);
  const prefixLength = content.length - parsed.body.length;
  const body = parsed.body;
  const dir = posix.dirname(docPath);
  const replacements = [];
  const rewrites = [];
  const unsupported = [];
  for (const span of scanLinkSpans(body)) {
    const destination = splitRelativeDestination(span.raw);
    if (destination === null) continue;
    if (destination.pathPart.includes('%')) continue;
    const resolved = resolveRelativeTarget(dir, destination.pathPart);
    if (resolved.target !== fromPath) continue;
    const rel = relativeDestination(dir, toPath, resolved.dirLink);
    const rendered = renderDestination(rel, destination.suffix, span.angle);
    if (rendered === null) {
      unsupported.push({ destination: span.raw, reason: 'unrenderable_destination' });
      continue;
    }
    replacements.push({ start: span.start, end: span.end, text: rendered });
    rewrites.push({ from: span.raw, to: rendered });
  }
  return applyReplacements(content, prefixLength, body, replacements, rewrites, unsupported);
}
