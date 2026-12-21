// portable-memory/sync.js — publication of a COMPLETE, explicitly confirmed
// area list into the local Markdown snapshot. Collection preparation is pure
// validation; the snapshot revision is bound BEFORE traversal starts, so a
// concurrent writer that publishes during the scan makes this publication fail
// with the store's `stale_write` instead of silently overwriting newer state.
// A caller may also pass a revision bound even earlier (before area
// discovery) in `options.expectedRevision`: the snapshot read inside the call
// must match it, or the call refuses `stale_write` before any collection
// starts, and publication CAS uses that bound revision. When it is absent,
// the existing read-before-collection binding is used. Selective reading (no completeness claim, no snapshot writes) is
// `collectMarkdownDocuments` in collect.js. Publication reuses the store's
// validation, compare-and-swap and mutex, and its MarkdownSnapshotError codes
// propagate unchanged. An unsafe stored snapshot path is never replaced.
import { buildMarkdownIndex, syncMarkdownIndex } from '../../../../markdown/derived-index.js';
import { MarkdownSnapshotError, publishMarkdownSnapshot, readMarkdownSnapshot } from '../../../../markdown/snapshot-store.js';
import {
  PortableMemoryError, collectPreparedMarkdownDocuments, prepareMarkdownCollection,
} from './collect.js';

function refuseUnsafeSnapshot(current) {
  if (current.status === 'unsafe') {
    throw new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to publish over it');
  }
}

// Publication claims completeness: without an explicit `completeAreas: true`
// the caller may only be offering a subset, which would silently delete other
// areas' records. A confirmed empty list is legitimate (deleting the last
// node) and clears the snapshot.
function requireCompleteAreaList(options) {
  if (options.completeAreas !== true) {
    throw new PortableMemoryError('incomplete_scope', 'sync/rebuild publish a complete index; pass options.completeAreas === true with the full confirmed area list');
  }
}

function resolveExpectedRevision(options) {
  const expected = options.expectedRevision;
  if (expected === undefined) return undefined;
  if (!(expected === null || (typeof expected === 'string' && /^[0-9a-f]{64}$/.test(expected)))) {
    throw new MarkdownSnapshotError('invalid_request', 'expectedRevision must be null or a lowercase sha256 hex string');
  }
  return expected;
}

// Diff-based sync: bind the current snapshot revision, collect the confirmed
// complete area list, diff against the previous index (missing, corrupt or
// incompatible snapshots yield all additions and do not block), then publish
// with CAS over the revision bound earlier. Never forces: a concurrent
// publication surfaces as `stale_write`; retry from the start.
export function syncMarkdownMemory(agentsRoot, areas, options = {}) {
  const plan = prepareMarkdownCollection(agentsRoot, areas, options);
  requireCompleteAreaList(options);
  const boundRevision = resolveExpectedRevision(options);
  const current = readMarkdownSnapshot(plan.root);
  refuseUnsafeSnapshot(current);
  if (boundRevision !== undefined && current.revision !== boundRevision) {
    throw new MarkdownSnapshotError('stale_write', 'snapshot revision changed after it was bound; retry from the start');
  }
  const expectedRevision = boundRevision === undefined ? current.revision : boundRevision;
  const documents = collectPreparedMarkdownDocuments(plan);
  const previousIndex = current.status === 'ok' ? current.snapshot : buildMarkdownIndex([]);
  const result = syncMarkdownIndex(previousIndex, documents);
  const published = publishMarkdownSnapshot(plan.root, result.index, { expectedRevision, documents });
  return {
    status: published.status,
    changes: result.changes,
    revision: published.revision,
    snapshotRevision: published.snapshotRevision,
    previous: { status: current.status, reason: current.reason },
  };
}

// Full rebuild: publish a fresh index built solely from the collected
// documents of the confirmed complete area list, CAS-replacing the revision
// bound before collection (including after snapshot loss, corruption or an
// incompatible version). Never updates `verified` and never writes the
// documents themselves.
export function rebuildMarkdownMemory(agentsRoot, areas, options = {}) {
  const plan = prepareMarkdownCollection(agentsRoot, areas, options);
  requireCompleteAreaList(options);
  const boundRevision = resolveExpectedRevision(options);
  const current = readMarkdownSnapshot(plan.root);
  refuseUnsafeSnapshot(current);
  if (boundRevision !== undefined && current.revision !== boundRevision) {
    throw new MarkdownSnapshotError('stale_write', 'snapshot revision changed after it was bound; retry from the start');
  }
  const expectedRevision = boundRevision === undefined ? current.revision : boundRevision;
  const documents = collectPreparedMarkdownDocuments(plan);
  const index = buildMarkdownIndex(documents);
  const published = publishMarkdownSnapshot(plan.root, index, { expectedRevision, documents });
  return {
    status: published.status,
    revision: published.revision,
    snapshotRevision: published.snapshotRevision,
    previous: { status: current.status, reason: current.reason },
  };
}
