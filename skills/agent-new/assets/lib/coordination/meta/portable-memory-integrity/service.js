// portable-memory-integrity/service.js — integration core for §7 task #87:
// read-only integrity verification and fail-closed derived-snapshot repair over
// the COMPLETE discovered area list. Every external dependency resolves through
// the `portableIntegrityDeps` seam AT CALL TIME so tests inject deterministic
// failures. Check/doctor never write; preview writes nothing; apply publishes
// only the derived snapshot through the repair layer and never modifies author
// documents. The snapshot revision is bound before discovery and re-checked
// after discovery and after preview, so a concurrent publication is refused
// `stale_write` instead of being overwritten. Results and messages carry no
// document contents, private cell paths or absolute machine paths.
import { checkMarkdownIntegrity } from '../../../../markdown/integrity.js';
import { readMarkdownSnapshot } from '../../../../markdown/snapshot-store.js';
import { MarkdownSnapshotError } from '../../../../markdown/snapshot-store.js';
import { PortableMemoryError, collectMarkdownDocuments, prepareMarkdownCollection } from '../portable-memory/collect.js';
import { discoverAllowedAreas } from '../portable-memory/discover.js';
import { applyMarkdownRepair, previewMarkdownRepair } from '../portable-memory/repair.js';

export const portableIntegrityDeps = {
  checkMarkdownIntegrity,
  readMarkdownSnapshot,
  discoverAllowedAreas,
  collectMarkdownDocuments,
  prepareMarkdownCollection,
  previewMarkdownRepair,
  applyMarkdownRepair,
};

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
    throw new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to read through it');
  }
}

function bindRevision(root) {
  const current = portableIntegrityDeps.readMarkdownSnapshot(root);
  refuseUnsafeSnapshot(current);
  return current.revision;
}

function assertRevisionUnchanged(bound, root) {
  const current = portableIntegrityDeps.readMarkdownSnapshot(root);
  refuseUnsafeSnapshot(current);
  if (current.revision !== bound) {
    throw new MarkdownSnapshotError('stale_write', 'snapshot revision changed after it was bound; retry from the start');
  }
}

// Read-only verification: root/scope validation, options normalization, area
// discovery, a full content reread of every document and an independent check
// against the stored snapshot. A missing, corrupt or incompatible snapshot
// counts as an empty one, so the pure core reports the resulting
// `index_mismatch` instead of guessing. Nothing is created or written.
export function checkPortableMemoryIntegrity(agentsRoot, options = {}) {
  const { root, pathPrefix } = portableIntegrityDeps.prepareMarkdownCollection(agentsRoot, [], options);
  const known = normalizeKnownFacts(options);
  const areas = portableIntegrityDeps.discoverAllowedAreas(root);
  const documents = portableIntegrityDeps.collectMarkdownDocuments(root, areas, { pathPrefix });
  const current = portableIntegrityDeps.readMarkdownSnapshot(root);
  refuseUnsafeSnapshot(current);
  const snapshot = current.status === 'ok' ? current.snapshot : {};
  const check = portableIntegrityDeps.checkMarkdownIntegrity(documents, {
    owners: known.owners, sources: known.sources, snapshot,
  });
  let errorCount = 0;
  let warningCount = 0;
  for (const finding of check.findings) {
    if (finding.severity === 'error') errorCount++;
    else if (finding.severity === 'warn') warningCount++;
  }
  return {
    ok: check.ok,
    snapshot: { status: current.status, reason: current.reason },
    area_count: areas.length,
    document_count: documents.length,
    error_count: errorCount,
    warning_count: warningCount,
    findings: check.findings,
  };
}

export function summarizePortableMemoryDoctor(agentsRoot, options = {}) {
  const check = checkPortableMemoryIntegrity(agentsRoot, options);
  const findings = check.findings;
  let indexMismatch = false;
  for (const finding of findings) {
    if (finding.code === 'index_mismatch') indexMismatch = true;
  }
  return {
    status: check.ok ? 'ok' : 'issues',
    ok: check.ok,
    snapshot: check.snapshot,
    area_count: check.area_count,
    document_count: check.document_count,
    error_count: check.error_count,
    warning_count: check.warning_count,
    repair_needed: check.snapshot.status !== 'ok' || indexMismatch,
  };
}

// Read-only preview of the derived-snapshot repair over the complete discovered
// area list. The revision is bound before discovery and re-checked after
// discovery AND after the preview itself; the preview writes nothing.
export function previewPortableMemoryRepair(agentsRoot, options = {}) {
  const { root, pathPrefix } = portableIntegrityDeps.prepareMarkdownCollection(agentsRoot, [], options);
  const known = normalizeKnownFacts(options);
  const bound = bindRevision(root);
  const areas = portableIntegrityDeps.discoverAllowedAreas(root);
  assertRevisionUnchanged(bound, root);
  const previewed = portableIntegrityDeps.previewMarkdownRepair(root, areas, {
    completeAreas: true, pathPrefix, owners: known.owners, sources: known.sources,
  });
  assertRevisionUnchanged(bound, root);
  return previewed;
}

export function applyPortableMemoryRepair(agentsRoot, planId, options = {}) {
  if (typeof planId !== 'string' || !/^[0-9a-f]{64}$/.test(planId)) {
    throw new PortableMemoryError('invalid_plan', 'planId must be the 64-character lowercase hex id returned by repair preview');
  }
  const { root, pathPrefix } = portableIntegrityDeps.prepareMarkdownCollection(agentsRoot, [], options);
  const known = normalizeKnownFacts(options);
  const bound = bindRevision(root);
  const areas = portableIntegrityDeps.discoverAllowedAreas(root);
  assertRevisionUnchanged(bound, root);
  return portableIntegrityDeps.applyMarkdownRepair(root, planId, areas, {
    completeAreas: true, pathPrefix, owners: known.owners, sources: known.sources,
  });
}
