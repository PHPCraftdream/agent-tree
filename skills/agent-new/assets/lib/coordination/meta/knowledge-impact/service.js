// knowledge-impact/service.js — read-only §10 integration service for
// `knowledge impact --base <ref>` (task #89). Combines area discovery,
// document collection and the git-diff-driven knowledge impact over the
// derived Markdown index. Read-only scope: never reads or writes the
// snapshot, never updates `verified`, no model. Test seam: always resolve
// functions through `knowledgeImpactServiceDeps` AT CALL TIME, not the
// import bindings.
import { DEFAULT_AGENTS_PREFIX, PortableMemoryError, collectMarkdownDocuments } from '../portable-memory/collect.js';
import { discoverAllowedAreas } from '../portable-memory/discover.js';
import { KnowledgeImpactError, readKnowledgeImpact } from '../portable-memory/impact.js';
import { buildMarkdownIndex } from '../../../../markdown/derived-index.js';

export const knowledgeImpactServiceDeps = {
  discoverAreas: discoverAllowedAreas,
  collectDocuments: collectMarkdownDocuments,
  readImpact: readKnowledgeImpact,
  buildIndex: buildMarkdownIndex,
};

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeKnownList(name, value) {
  // undefined or null means "facts unavailable"; an explicit list must be a
  // non-empty-string array, deduplicated and sorted for determinism.
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new PortableMemoryError('invalid_options', `options.${name} must be an array of non-empty strings`);
  }
  return [...new Set(value)].sort();
}

function ownerlessAreasOf(areas, records) {
  // An area is ownerless only when no document record attributed to it (by
  // longest `${DEFAULT_AGENTS_PREFIX}/${area}/` prefix match) is a metadata
  // record. Attribute each record to the longest matching area so nested
  // areas win; areas keep the (sorted) discovery order.
  const attributed = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    if (!isPlainObject(record) || typeof record.path !== 'string' || record.status !== 'metadata') continue;
    let best = null;
    let bestLength = -1;
    for (const area of areas) {
      const prefix = `${DEFAULT_AGENTS_PREFIX}/${area}/`;
      if (record.path.startsWith(prefix) && prefix.length > bestLength) {
        best = area;
        bestLength = prefix.length;
      }
    }
    if (best !== null) attributed.add(best);
  }
  return areas.filter((area) => !attributed.has(area));
}

export function inspectKnowledgeImpact(agentsRoot, repoRoot, options = {}) {
  if (!isPlainObject(options)) {
    throw new PortableMemoryError('invalid_options', 'options must be a plain object when provided');
  }
  if (typeof repoRoot !== 'string' || repoRoot.length === 0 || CONTROL_PATTERN.test(repoRoot)) {
    throw new KnowledgeImpactError('invalid_repository', 'repoRoot must be a non-empty string without control characters');
  }
  const base = options.base;
  // Validate base before any discovery/filesystem work.
  if (typeof base !== 'string' || base.length === 0 || base.length > 1024 || /\s/.test(base)
    || CONTROL_PATTERN.test(base) || base.startsWith('-')) {
    throw new KnowledgeImpactError('invalid_base', 'base must be a non-empty string of at most 1024 characters without whitespace, control characters, or a leading dash');
  }
  const owners = normalizeKnownList('owners', options.owners);
  const sources = normalizeKnownList('sources', options.sources);
  const areas = knowledgeImpactServiceDeps.discoverAreas(agentsRoot);
  const documents = knowledgeImpactServiceDeps.collectDocuments(agentsRoot, areas, {});
  const impactOptions = {};
  if (owners !== null) impactOptions.owners = owners;
  if (sources !== null) impactOptions.sources = sources;
  const impact = knowledgeImpactServiceDeps.readImpact(repoRoot, base, documents, impactOptions);
  const index = knowledgeImpactServiceDeps.buildIndex(documents);
  const ownerlessAreas = ownerlessAreasOf(areas, index.documents);
  return { ...impact, areas, ownerlessAreas };
}
