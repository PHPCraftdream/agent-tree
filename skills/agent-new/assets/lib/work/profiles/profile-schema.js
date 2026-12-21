// Portable node profile schema and its bounded, non-authoritative responsibility fields.
import { die } from '../../foundation/state.js';

export const NODE_PROFILE_SCHEMA_VERSION = 2;
export const LEGACY_NODE_PROFILE_SCHEMA_VERSION = 1;
export const PROFILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const PROFILE_LIST_LIMIT = 7;
export const PROFILE_TEXT_LIMIT = 500;

const normalizedText = (value) => value.normalize('NFC').toLowerCase();
const utf8Bytes = (value) => Buffer.byteLength(value, 'utf8');

export function validatePortableList(value, label) {
  if (!Array.isArray(value) || value.length > PROFILE_LIST_LIMIT) {
    die(`Invalid portable ${label}; expected at most ${PROFILE_LIST_LIMIT} short entries.`, 1);
  }
  const seen = new Set();
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() !== item || !item || utf8Bytes(item) > PROFILE_TEXT_LIMIT || /\p{Cc}/u.test(item)) {
      die(`Invalid portable ${label}; each entry must be plain text of 1-${PROFILE_TEXT_LIMIT} characters.`, 1);
    }
    const key = normalizedText(item);
    if (seen.has(key)) die(`Duplicate portable ${label} entry.`, 1);
    seen.add(key);
    return item;
  });
}

export function validatePortableFields(competencies, boundaries) {
  const validCompetencies = validatePortableList(competencies, 'competencies');
  const validBoundaries = validatePortableList(boundaries, 'boundaries');
  const all = new Set(validCompetencies.map((value) => normalizedText(value)));
  for (const value of validBoundaries) {
    const key = normalizedText(value);
    if (all.has(key)) die('A portable competency and boundary must not duplicate one another.', 1);
    all.add(key);
  }
  return { competencies: validCompetencies, boundaries: validBoundaries };
}

export function parsePortableList(value, label) {
  if (typeof value !== 'string') die(`--${label} requires a semicolon-separated string (use an empty string to clear it).`, 1);
  if (utf8Bytes(value) > PROFILE_LIST_LIMIT * (PROFILE_TEXT_LIMIT + 1) - 1) {
    die(`--${label} must fit at most ${PROFILE_LIST_LIMIT} entries of ${PROFILE_TEXT_LIMIT} UTF-8 bytes each.`, 1);
  }
  if (value === '') return [];
  const entries = value.split(';').map((entry) => entry.trim());
  for (const entry of entries) {
    if (utf8Bytes(entry) > PROFILE_TEXT_LIMIT) die(`--${label} entries must be at most ${PROFILE_TEXT_LIMIT} UTF-8 bytes.`, 1);
  }
  return validatePortableList(entries, label);
}

export function readPortableProfile(data, address, label = 'node.json') {
  const legacy = data?.schema_version === LEGACY_NODE_PROFILE_SCHEMA_VERSION
    && Object.keys(data).every((key) => ['schema_version', 'id', 'role', 'state'].includes(key));
  const current = data?.schema_version === NODE_PROFILE_SCHEMA_VERSION
    && Object.keys(data).every((key) => ['schema_version', 'id', 'role', 'state', 'competencies', 'boundaries'].includes(key))
    && Object.prototype.hasOwnProperty.call(data, 'competencies') && Object.prototype.hasOwnProperty.call(data, 'boundaries');
  const id = data?.id;
  if (!data || (!legacy && !current) || typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id)
    || typeof data.role !== 'string' || !data.role.trim() || !['active', 'retired'].includes(data.state)) {
    die(`Unknown ${label} schema at ${address}; no files changed.`, 1);
  }
  if (current) validatePortableFields(data.competencies, data.boundaries);
  return data;
}

export function portableFieldsFor(passport, current, usePassportFields) {
  const source = usePassportFields || !current ? passport : current;
  const fields = validatePortableFields(source?.competencies ?? [], source?.boundaries ?? []);
  const version = usePassportFields || !current ? NODE_PROFILE_SCHEMA_VERSION : current.schema_version;
  return { ...fields, version };
}
