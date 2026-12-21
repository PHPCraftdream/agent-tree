// Safe point edits and validated atomic file writes for Ktav documents.
import {
  closeSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { editValueSegments, insertValueSegments, removeValueSegments } from './vendor/ktav-0.9.0/pure.js';
import { parseKtav } from './parse.js';

export class KtavFileError extends Error {
  constructor(code, filePath, message) {
    super(message);
    this.name = 'KtavFileError';
    this.code = code;
    this.path = filePath;
  }
}

const DEFAULT_FILE_OPS = {
  closeSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
};
const TEMP_ATTEMPTS = 5;

function lstatOrNull(filePath, ops) {
  try {
    return ops.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function assertRegularTarget(info, filePath, action) {
  if (info !== null && (!info.isFile() || info.isSymbolicLink())) {
    throw new KtavFileError('unsafe_target', filePath, `refusing to ${action} a symlink or non-regular Ktav file`);
  }
}

export function setKtavValue(source, segments, value, options = {}) {
  const parseOptions = { strict: options.strict === true, schema: options.schema };
  parseKtav(source, parseOptions);
  let next;
  try {
    next = editValueSegments(source, segments, value);
  } catch (error) {
    if (!error || error.error !== 'EditNotFound') throw error;
    next = insertValueSegments(source, segments, value);
  }
  parseKtav(next, parseOptions);
  return next;
}

export function removeKtavValue(source, segments, options = {}) {
  const parseOptions = { strict: options.strict === true, schema: options.schema };
  parseKtav(source, parseOptions);
  const next = removeValueSegments(source, segments);
  parseKtav(next, parseOptions);
  return next;
}

export function writeKtavFile(filePath, source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('Ktav source must be a string');
  }
  parseKtav(source, options);
  const ops = options.deps ?? DEFAULT_FILE_OPS;
  const target = lstatOrNull(filePath, ops);
  assertRegularTarget(target, filePath, 'write');
  const mode = target === null ? 0o600 : target.mode & 0o777;
  let created = false;
  let tempPath = '';
  let fd;
  try {
    for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
      tempPath = `${filePath}.${process.pid}.${attempt}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        fd = ops.openSync(tempPath, 'wx', mode);
        created = true;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (!created) {
      throw new KtavFileError('temp_collision', filePath, 'could not create a unique temporary Ktav file');
    }
    try {
      ops.writeFileSync(fd, source, 'utf8');
    } finally {
      ops.closeSync(fd);
    }
    ops.renameSync(tempPath, filePath);
  } catch (error) {
    if (created) {
      try {
        ops.unlinkSync(tempPath);
      } catch {
        // Cleanup failure must not mask the publish error.
      }
    }
    throw error;
  }
}

export function updateKtavFile(filePath, segments, value, options = {}) {
  const ops = options.deps ?? DEFAULT_FILE_OPS;
  const target = lstatOrNull(filePath, ops);
  if (target === null) {
    throw new KtavFileError('missing_target', filePath, 'Ktav file does not exist');
  }
  assertRegularTarget(target, filePath, 'read');
  const source = ops.readFileSync(filePath, 'utf8');
  const next = setKtavValue(source, segments, value, options);
  if (next === source) return next;
  writeKtavFile(filePath, next, options);
  return next;
}
