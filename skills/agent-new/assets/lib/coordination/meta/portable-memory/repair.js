// portable-memory/repair.js — previewed, fail-closed repair of the derived
// Markdown snapshot (§7, #84). Only the derived snapshot is ever rewritten:
// author documents are read through the fail-closed collector and never
// modified. Structural document problems (duplicate/ambiguous ids, invalid
// metadata, case conflicts, unknown owners, missing sources) remain in
// `findings` and are never reported as repaired. A preview writes nothing;
// apply publishes only the plan whose confirmed id still matches the
// recomputed scope, known inputs, base snapshot revision and document set,
// and CAS-publishes over the revision bound before collection so a newer
// snapshot is never overwritten. Results carry no document contents, private
// fields or absolute paths.
import { createHash } from 'node:crypto';
import { buildMarkdownIndex, syncMarkdownIndex } from '../../../../markdown/derived-index.js';
import { checkMarkdownIntegrity } from '../../../../markdown/integrity.js';
import { publishMarkdownSnapshot, readMarkdownSnapshot } from '../../../../markdown/snapshot-store.js';
import {
  PortableMemoryError, collectPreparedMarkdownDocuments, prepareMarkdownCollection,
} from './collect.js';

export const MARKDOWN_REPAIR_PLAN_VERSION = 1;

const PLAN_ID_PATTERN = /^[0-9a-f]{64}$/;

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function requireCompleteAreaList(options) {
  if (options.completeAreas !== true) {
    throw new PortableMemoryError(
      'incomplete_scope',
      'repair requires options.completeAreas === true with the full confirmed area list',
    );
  }
}

function normalizeKnownSet(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new PortableMemoryError('invalid_options', `options.${name} must be an array of non-empty strings`);
  }
  const unique = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new PortableMemoryError('invalid_options', `options.${name} must be an array of non-empty strings`);
    }
    unique.add(entry);
  }
  return [...unique].sort();
}

function normalizeKnownFacts(options) {
  return {
    owners: normalizeKnownSet(options.owners, 'owners'),
    sources: normalizeKnownSet(options.sources, 'sources'),
  };
}

function refuseUnsafeSnapshot(current) {
  if (current.status === 'unsafe') {
    throw new PortableMemoryError(
      'unsafe_path',
      'stored markdown snapshot path is unsafe; repair refuses to publish over it',
    );
  }
}

function computePlan(agentsRoot, areas, options) {
  const collectionPlan = prepareMarkdownCollection(agentsRoot, areas, options);
  requireCompleteAreaList(options);
  const known = normalizeKnownFacts(options);
  const current = readMarkdownSnapshot(collectionPlan.root);
  refuseUnsafeSnapshot(current);
  const documents = collectPreparedMarkdownDocuments(collectionPlan);
  const previous = current.status === 'ok' ? current.snapshot : buildMarkdownIndex([]);
  const synced = syncMarkdownIndex(previous, documents);
  const targetIndex = synced.index;
  const integrity = checkMarkdownIntegrity(documents, {
    owners: known.owners,
    sources: known.sources,
    snapshot: current.status === 'ok' ? current.snapshot : null,
  });
  const indexMismatch = integrity.findings.some((finding) => finding.code === 'index_mismatch');
  const findings = integrity.findings.filter((finding) => finding.code !== 'index_mismatch');
  const needsRepair = current.status !== 'ok' || indexMismatch;
  const planId = sha256Text(JSON.stringify({
    version: MARKDOWN_REPAIR_PLAN_VERSION,
    rootDigest: sha256Text(collectionPlan.root),
    scope: {
      pathPrefix: collectionPlan.pathPrefix,
      areas: [...collectionPlan.addresses].sort(),
    },
    known,
    base: { status: current.status, reason: current.reason, revision: current.revision },
    target: { snapshotRevision: sha256Text(JSON.stringify(targetIndex)) },
    action: needsRepair ? 'publish' : 'none',
  }));
  return {
    root: collectionPlan.root,
    planId,
    needsRepair,
    current,
    targetIndex,
    documents,
    changes: synced.changes,
    findings,
  };
}

// Read-only preview: returns the opaque confirmed-plan id, whether the
// derived snapshot needs repair, the base snapshot classification, the
// derived-index changes and the structural findings the repair cannot fix.
export function previewMarkdownRepair(agentsRoot, areas, options = {}) {
  const plan = computePlan(agentsRoot, areas, options);
  return {
    planId: plan.planId,
    status: plan.needsRepair ? 'repair' : 'none',
    snapshot: { status: plan.current.status, reason: plan.current.reason },
    changes: plan.changes,
    findings: plan.findings,
  };
}

// Apply only the confirmed current plan. A malformed id is refused before any
// filesystem access; any changed scope/known input/base revision/document set
// changes the recomputed id and is refused as stale without writing.
export function applyMarkdownRepair(agentsRoot, planId, areas, options = {}) {
  if (typeof planId !== 'string' || !PLAN_ID_PATTERN.test(planId)) {
    throw new PortableMemoryError(
      'invalid_plan',
      'planId must be the 64-character lowercase hex id returned by previewMarkdownRepair',
    );
  }
  const plan = computePlan(agentsRoot, areas, options);
  if (plan.planId !== planId) {
    throw new PortableMemoryError(
      'stale_plan',
      'the confirmed plan is not current: inputs or state changed since preview; run previewMarkdownRepair again',
    );
  }
  if (!plan.needsRepair) {
    return {
      status: 'unchanged',
      revision: plan.current.revision,
      snapshotRevision: sha256Text(JSON.stringify(plan.current.snapshot)),
      changes: [],
      findings: plan.findings,
    };
  }
  const published = publishMarkdownSnapshot(plan.root, plan.targetIndex, {
    expectedRevision: plan.current.revision,
    documents: plan.documents,
  });
  return {
    status: 'repaired',
    revision: published.revision,
    snapshotRevision: published.snapshotRevision,
    changes: plan.changes,
    findings: plan.findings,
  };
}
