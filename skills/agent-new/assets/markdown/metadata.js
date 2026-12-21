// Portable metadata contract for Markdown knowledge documents.
import { serializeKtav, validateKtav } from '../ktav/index.js';

export const MARKDOWN_FORMAT = 1;
export const MARKDOWN_KINDS = ['charter', 'note', 'decision', 'task', 'checkpoint'];
export const DOCUMENT_ID_PATTERN =
  /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const REVISION_PATTERN = /^git-[0-9a-f]{7,40}$/;
const SOURCE_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const ADDRESS_FORBIDDEN_PATTERN = /[\s\u0000-\u001f\u007f\\:*?"'<>|()~{}\[\],]/;
const ADDRESS_DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const DRIVE_PATH_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/;
const HOME_PATH_PATTERN = /(?<![A-Za-z0-9._~])[\\/]+(?:home|Users)[\\/]+[A-Za-z0-9]/;
const ENCODED_HOME_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]--Users-[A-Za-z]/;

const VERIFIED_SCHEMA = {
  type: 'object',
  nullable: true,
  required: ['at', 'revision', 'by'],
  additional: false,
  fields: {
    at: { type: 'string', minLength: 10, maxLength: 10 },
    revision: { type: 'string', minLength: 11, maxLength: 44 },
    by: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

export const MARKDOWN_METADATA_SCHEMA = {
  type: 'object',
  required: [
    'format', 'id', 'key', 'owner', 'kind', 'links', 'sources', 'superseded_by', 'verified',
  ],
  additional: false,
  fields: {
    format: { type: 'integer', min: MARKDOWN_FORMAT, max: MARKDOWN_FORMAT },
    id: { type: 'string', minLength: 40, maxLength: 40 },
    key: { type: 'string', minLength: 1, maxLength: 128 },
    owner: { type: 'string', minLength: 1, maxLength: 128 },
    kind: { type: 'string', oneOf: MARKDOWN_KINDS },
    links: {
      type: 'array',
      maxItems: 64,
      items: { type: 'string', minLength: 40, maxLength: 40 },
    },
    sources: {
      type: 'array',
      maxItems: 64,
      items: { type: 'string', minLength: 1, maxLength: 256 },
    },
    superseded_by: { type: 'string', nullable: true, minLength: 40, maxLength: 40 },
    verified: VERIFIED_SCHEMA,
  },
};

export class MarkdownDocumentError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'MarkdownDocumentError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function invalid(path, message, cause) {
  const where = path.length > 0 ? `${path.join('.')}: ` : '';
  return new MarkdownDocumentError('invalid_metadata', `${where}${message}`, cause);
}

function assertNoMachinePath(value, path) {
  if (
    DRIVE_PATH_PATTERN.test(value)
    || HOME_PATH_PATTERN.test(value)
    || ENCODED_HOME_PATTERN.test(value)
  ) {
    throw invalid(path, 'must not contain a machine-specific path');
  }
}

function assertPortableLabel(value, path) {
  if (CONTROL_PATTERN.test(value)) {
    throw invalid(path, 'must not contain control characters');
  }
  assertNoMachinePath(value, path);
  if (ADDRESS_FORBIDDEN_PATTERN.test(value)) {
    throw invalid(path, 'must be a portable address or label without whitespace or path characters');
  }
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..' || segment.endsWith('.')) {
      throw invalid(path, 'must be a relative address with non-empty, non-dot segments');
    }
    if (ADDRESS_DEVICE_PATTERN.test(segment)) {
      throw invalid(path, 'must not contain a reserved Windows device segment');
    }
    if (segment === '_meta') {
      throw invalid(path, 'must not contain the reserved _meta segment');
    }
  }
}

function assertDocumentId(value, path) {
  if (!DOCUMENT_ID_PATTERN.test(value)) {
    throw invalid(path, 'must be a stable document id (doc-<uuid>)');
  }
}

function assertSource(value, path) {
  if (!SOURCE_PATTERN.test(value)) {
    throw invalid(path, 'must be a portable relative POSIX source path');
  }
  assertNoMachinePath(value, path);
  for (const segment of value.split('/')) {
    if (segment === '..' || segment === '.') {
      throw invalid(path, 'must not contain . or .. path segments');
    }
  }
}

function isValidDate(value) {
  const match = DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : monthDays[month - 1];
  return day <= maxDay;
}

export function validateMarkdownMetadata(value) {
  try {
    validateKtav(value, MARKDOWN_METADATA_SCHEMA);
  } catch (error) {
    throw invalid(error.path ?? [], error.message, error);
  }
  if (!KEY_PATTERN.test(value.key)) {
    throw invalid(['key'], 'must be a lowercase key');
  }
  assertPortableLabel(value.owner, ['owner']);
  assertDocumentId(value.id, ['id']);
  for (const [index, link] of value.links.entries()) {
    assertDocumentId(link, ['links', index]);
  }
  for (const [index, source] of value.sources.entries()) {
    assertSource(source, ['sources', index]);
  }
  if (value.superseded_by !== null) {
    assertDocumentId(value.superseded_by, ['superseded_by']);
    if (value.superseded_by === value.id) {
      throw invalid(['superseded_by'], 'must not point to the document itself');
    }
  }
  if (value.verified !== null) {
    if (!isValidDate(value.verified.at)) {
      throw invalid(['verified', 'at'], 'must be a valid YYYY-MM-DD calendar date');
    }
    if (!REVISION_PATTERN.test(value.verified.revision)) {
      throw invalid(['verified', 'revision'], 'must be git-<7-40 lowercase hex>');
    }
    assertPortableLabel(value.verified.by, ['verified', 'by']);
  }
  return value;
}

function normalizeEol(eol) {
  if (eol === '\n' || eol === '\r\n') return eol;
  throw new MarkdownDocumentError('invalid_eol', 'line ending must be LF or CRLF');
}

export function serializeMetadataBlock(metadata, options = {}) {
  const eol = normalizeEol(options.eol ?? '\n');
  validateMarkdownMetadata(metadata);
  const content = serializeKtav(metadata).replaceAll('\n', eol);
  return ['```ktav agent-tree-metadata', content + '```', ''].join(eol);
}
