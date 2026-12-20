// `events [address] [--limit N] [--cursor C]`: cold, local-only page reads of
// the safe-event journal (see ../read.js and ../capture.js). No backend, no
// daemon, no node wake — and unlike the raw read commands, the text form is
// BOUNDED by the same page limit as the machine form, so neither mode can
// become an accidental whole-journal dump. Machine output goes through the
// schema-2 envelope (`--output-format json-v2`), whose result projection
// allowlists every field again.
//
// This view lives beside the journal modules it reads (lib/events/), keeping
// lib/views/display/ within the structure checker's entry budget.
import { args, die, inSubtree } from '../foundation/state.js';
import { readEventsPage, EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MAX } from './read.js';

function parseLimit() {
  const raw = args.limit;
  if (raw === undefined) return EVENTS_LIMIT_DEFAULT;
  // A bare --limit parses as `true` and an empty value as '': both are MISSING,
  // never a legal page size (same rule as parseNumberArg elsewhere).
  if ((typeof raw !== 'string' && typeof raw !== 'number')
    || (typeof raw === 'string' && raw.trim() === '')) {
    die(`--limit requires a value: --limit <N>, an integer between 1 and ${EVENTS_LIMIT_MAX} (default ${EVENTS_LIMIT_DEFAULT}).`, 1);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > EVENTS_LIMIT_MAX) {
    die(`--limit must be an integer between 1 and ${EVENTS_LIMIT_MAX} (default ${EVENTS_LIMIT_DEFAULT}).`, 1);
  }
  return n;
}

export function cmdEvents({ scope = null } = {}) {
  const addressArg = args._[0];
  // Defense in depth: the dispatcher already refused an out-of-reach address
  // for an agent; an agent must never narrow below its own scope either.
  const effective = addressArg ?? scope ?? null;
  if (scope && effective && !inSubtree(scope, effective)) {
    die(`Refused: "${effective}" is outside your subtree ("${scope}").`, 1);
  }
  const cursor = typeof args.cursor === 'string' ? args.cursor : null;
  if (args.cursor !== undefined && cursor === null) die('--cursor requires the opaque cursor string a previous page returned.', 1);
  const page = readEventsPage({ scope: effective, limit: parseLimit(), cursor });
  if (!page.next_cursor && page.has_more) die('Internal: a page with more rows must carry a next cursor.', 1);
  for (const row of page.events) {
    const where = row.address ?? row.agent ?? row.sender ?? row.to ?? '';
    console.log(`${row.t ?? '(no time)'}  ${row.kind}  ${row.id}${where ? `  ${where}` : ''}`);
  }
  console.error(`[events: scope=${page.scope ?? '(whole tree)'} count=${page.count} has_more=${page.has_more}`
    + `${page.next_cursor ? ' — next page: events '
      + (addressArg ? `${addressArg} ` : '')
      + `--cursor ${page.next_cursor}` : ''}]`);
  return page;
}
