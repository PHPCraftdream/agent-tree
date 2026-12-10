// Node facts for `subtree`. Reads only: no lock listing that deletes files, no outbox
// replay, no journal migration. Figures follow the same rules as `tree`.
import { readMeta, segCount, walkMeta, foldFailedBirthCost } from '../../coordination/meta.js';
import {
  journalEntriesReadOnly, nodeLedgerFromJournal, failedBirthKnownCost, journalCorruption, warnJournalCorruption,
} from '../../coordination/journal.js';
import { MutexTimeoutError } from '../../foundation/state.js';
import { busyLabel, lockEntriesReadOnly } from '../locks-display.js';
import { openTaskFiles } from '../../work/tasks.js';
import { inSubtree } from './scope.js';

// Journal entries, or null when they cannot be read without writing or the mutex is busy.
export function journalFigures() {
  try {
    const journal = journalEntriesReadOnly();
    if (journal && journalCorruption) warnJournalCorruption();
    return { journal, degraded: journal === null };
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    console.error("[agent-tree] couldn't read the cost journal (the journal mutex is held by a concurrent section) — cost and call figures fall back to passport mirrors.");
    return { journal: null, degraded: true };
  }
}

const segments = (address) => address.split('/');

// Depth-first order: a parent before its children, siblings by name.
function compareAddresses(a, b) {
  const x = segments(a);
  const y = segments(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

// Every node in scope within `depthMax` levels below the start (null = all). Depth 0 is the
// start node; for the whole tree (start null) the top-level nodes are depth 0.
export function collectNodes(start, depthMax) {
  const base = start ? segCount(start) : 1;
  return walkMeta()
    .filter((address) => !start || inSubtree(start, address))
    .map((address) => ({ address, depth: segCount(address) - base }))
    .filter(({ depth }) => depthMax === null || depth <= depthMax)
    .sort((a, b) => compareAddresses(a.address, b.address));
}

// One node's status. `figures` comes from journalFigures(); `liveAddresses` is every node address.
export function nodeFacts(address, depth, figures, liveAddresses) {
  const meta = readMeta(address);
  const busy = busyLabel(address, lockEntriesReadOnly(address));
  const sessions = Object.values(meta.sessions || {});
  const lastUsed = sessions.map((s) => s.last_used).filter(Boolean).sort().at(-1) ?? null;
  const journal = figures.journal;
  const led = journal ? nodeLedgerFromJournal(address, journal)
    : { cost: meta.ledger.cost_usd, calls: meta.ledger.calls, unknown: meta.ledger.unknown_cost_calls || 0 };
  const fb = journal ? failedBirthKnownCost(address, journal, liveAddresses) : { cost: 0, calls: 0 };
  const folded = foldFailedBirthCost(led, fb);
  return {
    address,
    parent: meta.parent ?? null,
    children: (meta.children || []).map((child) => `${address}/${child}`),
    role: meta.role ?? null,
    state: meta.state === 'retired' ? 'retired' : 'active',
    depth,
    busy: busy !== '',
    busy_label: busy.trim() || null,
    sessions: sessions.length,
    last_used: lastUsed,
    calls: folded.calls,
    cost_usd: folded.cost,
    unknown_cost_calls: folded.unknown,
    open_briefs: openTaskFiles(address).length,
    pending_limit_requests: (meta.pending_requests || []).filter((r) => r.kind !== 'area').length,
    pending_area_requests: (meta.pending_requests || []).filter((r) => r.kind === 'area').length,
  };
}

export function allAddresses() { return new Set(walkMeta()); }
