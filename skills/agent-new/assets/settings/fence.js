// The tracked format fence: the ONLY content _meta/config.json may carry in a
// Ktav tree. It is public (committed) and records the tree format so an older
// engine refuses instead of silently writing an older layout.
import { TREE_KTAV_FORMAT } from '../lib/foundation/state/args.js';
import { die } from '../lib/foundation/state/errors.js';

export const FENCE_KEYS = Object.freeze(['format_version']);

export function fenceText(format = TREE_KTAV_FORMAT) {
  return JSON.stringify({ format_version: format }, null, 2) + '\n';
}

export function parseFenceText(text, where) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    die(`Invalid format fence in ${where}: ${error.message}`, 1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    die(`Invalid format fence in ${where}: expected a JSON object.`, 1);
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'format_version') {
    die(`Invalid format fence in ${where}: must contain exactly one key, format_version.`, 1);
  }
  if (!Number.isInteger(parsed.format_version) || parsed.format_version < 0) {
    die(`Invalid format fence in ${where}: format_version must be a non-negative integer.`, 1);
  }
  return parsed.format_version;
}

export function assertFenceMatches(fenceFormat, ktavFormat, where) {
  if (fenceFormat !== ktavFormat) {
    die(`Refused: format fence ${where} records format ${fenceFormat} but config.ktav records ${ktavFormat}; refusing to choose a winner.`, 1);
  }
  return fenceFormat;
}
