// events/cursor.js — opaque, HMAC-authenticated paging cursors for the
// safe-event journal. The cursor is base64url(JSON payload) + '.' + HMAC
// signature, keyed by the tree-local events key (`key.js`), so the same cursor
// replays identically across restarts and a cursor from another tree — or a
// forged one — fails the signature/binding check. Pure cryptography and
// validation: no filesystem, no mutex.
import { createHmac } from 'node:crypto';
import { die } from '../foundation/state.js';

export const CURSOR_VERSION = 2;
export const SIG_HEX = 32;
export const ANCHOR_HEX = 16;

export function hmacHex(key, text, bytes) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex').slice(0, bytes);
}

export function encodeEventsCursor(key, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${hmacHex(key.key, body, SIG_HEX)}`;
}

const CURSOR_PROBLEMS = {
  malformed: 'malformed (expected "<base64url-payload>.<signature>")',
  rejected: 'rejected — the signature does not verify (forged, tampered with, or from another tree whose key differs)',
  unsupported: 'unsupported cursor version (regenerate it from a newer page)',
  tree: 'bound to a different agent tree',
  scope: 'bound to a different authorized scope (cursor substitution is refused, not honored)',
  query: 'bound to a different query (--limit is part of the binding)',
  range: 'stale or ahead of the journal (the rows it points at no longer exist at that position)',
  anchor: 'the journal changed before the cursor position (truncated or rewritten) — the rows it pointed at are gone; re-read from the first page',
};

function refuseCursor(problem) {
  die(`Refused: the --cursor value is ${CURSOR_PROBLEMS[problem]}.`, 2);
}

// Decodes and authenticates `cursor`, dying diagnostically on every failure
// mode. Authorization is NOT taken from the cursor: `scope` and `limit` are
// the caller's own resolved values, and a cursor that disagrees is refused.
// `digestPrefix(offset)` recomputes the signed prefix anchor; a cursor may
// instead pass a fixed `anchor` string (test seam).
export function decodeEventsCursor(cursor, { key, scope, limit, total, digestPrefix = null, anchor = null }) {
  const dot = typeof cursor === 'string' ? cursor.lastIndexOf('.') : -1;
  if (dot <= 0 || dot === cursor.length - 1) refuseCursor('malformed');
  const body = cursor.slice(0, dot);
  const sig = cursor.slice(dot + 1);
  if (!/^[\w-]+$/.test(body) || !/^[0-9a-f]{32}$/.test(sig) || sig !== hmacHex(key.key, body, SIG_HEX)) {
    refuseCursor('rejected');
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { payload = null; }
  if (!payload || typeof payload !== 'object') refuseCursor('malformed');
  if (payload.v !== CURSOR_VERSION) refuseCursor('unsupported');
  if (payload.tree !== key.tree_id) refuseCursor('tree');
  if ((payload.scope ?? null) !== (scope ?? null)) refuseCursor('scope');
  if (payload.limit !== limit) refuseCursor('query');
  if (!Number.isInteger(payload.offset) || payload.offset < 0 || payload.offset > total) {
    refuseCursor('range');
  }
  if (typeof payload.anchor !== 'string' || payload.anchor.length !== ANCHOR_HEX) {
    refuseCursor('malformed');
  }
  // Same-size rewrite/truncation BEFORE the offset changes this digest; appends
  // strictly after the offset do not.
  const expected = digestPrefix ? digestPrefix(payload.offset) : anchor;
  if (payload.anchor !== expected) refuseCursor('anchor');
  return payload.offset;
}
