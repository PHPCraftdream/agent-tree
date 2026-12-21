// Markdown documents: one fenced Ktav metadata block at the top, author body untouched.
import { randomUUID } from 'node:crypto';
import { KtavValidationError, parseKtav, setKtavValue } from '../ktav/index.js';
import {
  MARKDOWN_FORMAT, MARKDOWN_METADATA_SCHEMA, MarkdownDocumentError,
  serializeMetadataBlock, validateMarkdownMetadata,
} from './metadata.js';

const BOM = '\uFEFF';
const OPEN_FENCE = /^```ktav[ \t]+agent-tree-metadata[ \t]*$/;
const CLOSE_FENCE = /^```[ \t]*$/;

function assertSourceText(source) {
  if (typeof source !== 'string') {
    throw new TypeError('Markdown document source must be a string');
  }
}

function lineAt(text, start) {
  const lf = text.indexOf('\n', start);
  if (lf === -1) {
    return { text: text.slice(start), next: text.length };
  }
  const end = lf > start && text.charCodeAt(lf - 1) === 13 ? lf - 1 : lf;
  return { text: text.slice(start, end), next: lf + 1 };
}

function scanDocument(source) {
  assertSourceText(source);
  const prefix = source.startsWith(BOM) ? BOM : '';
  const text = source.slice(prefix.length);
  const first = lineAt(text, 0);
  if (!OPEN_FENCE.test(first.text)) {
    return { prefix, text, block: null };
  }
  const contentStart = first.next;
  let pos = contentStart;
  while (pos < text.length) {
    const line = lineAt(text, pos);
    if (CLOSE_FENCE.test(line.text)) {
      return {
        prefix,
        text,
        block: {
          content: text.slice(contentStart, pos),
          contentStart,
          contentEnd: pos,
          body: text.slice(line.next),
        },
      };
    }
    pos = line.next;
  }
  throw new MarkdownDocumentError(
    'unterminated_metadata',
    'metadata block opening fence has no closing fence',
  );
}

function parseBlockMetadata(content) {
  let value;
  try {
    value = parseKtav(content, { strict: true });
  } catch (cause) {
    throw new MarkdownDocumentError(
      'invalid_metadata',
      `metadata block is not valid Ktav: ${cause.message}`,
      cause,
    );
  }
  return validateMarkdownMetadata(value);
}

export function parseMarkdownDocument(source) {
  const scanned = scanDocument(source);
  if (scanned.block === null) {
    return { legacy: true, metadata: null, body: source, id: null };
  }
  const metadata = parseBlockMetadata(scanned.block.content);
  return { legacy: false, metadata, body: scanned.block.body, id: metadata.id };
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function createMarkdownDocument(metadata, body, options = {}) {
  if (typeof body !== 'string') {
    throw new TypeError('Markdown document body must be a string');
  }
  const eol = options.eol ?? detectEol(body);
  return serializeMetadataBlock(metadata, { eol }) + body;
}

export function updateMarkdownMetadata(source, updates) {
  const scanned = scanDocument(source);
  if (scanned.block === null) {
    throw new MarkdownDocumentError(
      'legacy_document',
      'legacy document has no metadata block; assign an id explicitly',
    );
  }
  parseBlockMetadata(scanned.block.content);
  if (updates === null || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new TypeError('metadata updates must be an object');
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'id')) {
    throw new MarkdownDocumentError('immutable_id', 'the stable document id cannot be changed');
  }
  let nextContent = scanned.block.content;
  for (const key of Object.keys(updates)) {
    try {
      nextContent = setKtavValue(nextContent, [key], updates[key], {
        schema: MARKDOWN_METADATA_SCHEMA,
      });
    } catch (cause) {
      const code = cause instanceof KtavValidationError ? 'invalid_metadata' : 'unsafe_metadata_edit';
      throw new MarkdownDocumentError(code, `cannot update ${key}: ${cause.message}`, cause);
    }
  }
  parseBlockMetadata(nextContent);
  if (nextContent === scanned.block.content) return source;
  const before = scanned.prefix + scanned.text.slice(0, scanned.block.contentStart);
  const after = scanned.text.slice(scanned.block.contentEnd);
  return before + nextContent + after;
}

export function assignMarkdownId(source, fields, options = {}) {
  const scanned = scanDocument(source);
  if (scanned.block !== null) {
    throw new MarkdownDocumentError(
      'already_has_metadata',
      'document already has a metadata block',
    );
  }
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError('document fields must be an object');
  }
  const metadata = {
    format: MARKDOWN_FORMAT,
    id: options.id ?? `doc-${randomUUID()}`,
    key: fields.key,
    owner: fields.owner,
    kind: fields.kind,
    links: fields.links ?? [],
    sources: fields.sources ?? [],
    superseded_by: fields.superseded_by ?? null,
    verified: fields.verified ?? null,
  };
  const eol = options.eol ?? detectEol(scanned.text);
  return scanned.prefix + serializeMetadataBlock(metadata, { eol }) + scanned.text;
}
