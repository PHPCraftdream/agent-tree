// events/read.js — the cold page read of the safe-event journal. No daemon, no
// backend call, no node wake. The line snapshot is taken under the same short
// tree-local mutex the appends use (`capture.js`), so a concurrent write is
// either fully visible or fully not; sustained contention is refused (exit 7)
// rather than answered from an inconsistent snapshot. A journal (or `_meta`
// parent) that exists as a symlink or other non-regular file is refused with a
// diagnostic — never followed (issue #41 review).
import { die } from '../foundation/state.js';
import { journalLines, runUnderEventsMutex, EVENTS_MUTEX_ATTEMPTS } from './capture.js';
import { loadEventsKey } from './key.js';
import { hmacHex, encodeEventsCursor, decodeEventsCursor, ANCHOR_HEX, CURSOR_VERSION } from './cursor.js';
import { projectJournalRow } from './schema.js';

export const EVENTS_LIMIT_DEFAULT = 50;
export const EVENTS_LIMIT_MAX = 100;

// Signed digest of the journal prefix through `offset` lines: the cursor's
// tamper-visible anchor. Appends strictly after the offset never change it.
function prefixDigest(key) {
  return (offset) => {
    const lines = journalLines();
    if (lines === null) return ''; // unreachable behind the snapshot check below; kept pure
    const prefix = offset > 0 ? lines.slice(0, offset).join('\n') + '\n' : '';
    return hmacHex(key.key, prefix, ANCHOR_HEX);
  };
}

// Page read. `scope` (null = the owner's unrestricted read), `limit` (1..100)
// and `cursor` come from the caller's own resolution, never from the cursor.
// Rows are the first `limit` in-scope rows at or after the cursor offset; the
// next cursor points just past the last returned row, so concurrent appends
// after the page cutoff surface on a later page and are never skipped.
export function readEventsPage({ scope = null, limit = EVENTS_LIMIT_DEFAULT, cursor = null } = {}) {
  const key = loadEventsKey();
  const lines = runUnderEventsMutex(journalLines, () => die(
    `Refused: the events journal stayed busy for ${EVENTS_MUTEX_ATTEMPTS} lock attempts — refusing to read a possibly inconsistent snapshot. Retry shortly.`, 7));
  // Fail safe on a substituted link: the snapshot helper returns null when the
  // journal path or its parent is a symlink / non-regular file. Diagnose
  // without following, without raw error prose, without an absolute path.
  if (lines === null) {
    die('Refused: the events journal at _meta/events.jsonl is not a regular file (it may be a directory or a substituted link) — refusing to read it. '
      + 'Remove the offending path and retry.', 2);
  }
  const total = lines.length;
  const digestPrefix = prefixDigest(key);
  let offset = 0;
  if (cursor !== null && cursor !== undefined && cursor !== '') {
    offset = decodeEventsCursor(String(cursor), { key, scope, limit, total, digestPrefix });
  }
  const rows = [];
  let i = offset;
  for (; i < total && rows.length < limit; i++) {
    const row = projectJournalRow(lines[i], i, key, scope);
    if (row) rows.push(row);
  }
  const hasMore = lines.slice(i).some((line, k) => projectJournalRow(line, i + k, key, scope) !== null);
  const nextOffset = rows.length ? i : offset;
  const nextCursor = rows.length
    ? encodeEventsCursor(key, {
      v: CURSOR_VERSION, tree: key.tree_id, scope: scope ?? null, limit,
      offset: nextOffset, anchor: digestPrefix(nextOffset),
    })
    : null;
  return { scope: scope ?? null, count: rows.length, has_more: hasMore, next_cursor: nextCursor, events: rows };
}
