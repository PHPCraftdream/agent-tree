// Planner tests for knowledge-move/plan.js (§9, #92 chunk 5A): target
// resolution guards, full move planning with link rewrites and navigation
// replanning, findings and plan digests. Pure in-memory documents only.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  areaOfPath, assertRequestKeys, canWriteArea, isDocumentId, isPlainObject,
  KnowledgeMoveError, normalizeContext, normalizeOptions, pathInsideArea,
  resolveRequestArea, segmentsForPath, sha256, stageFailure, isValidArea,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import {
  computeMovePlanDigest, planKnowledgeMove, planStatus, resolveMoveTarget,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/plan.js';
import { docContent, expectMoveError, ID_A, ID_B, ID_C, ID_D, OP_ID, sha } from './fixtures.js';

const PREFIX = '.agents';
const X_BODY = '# X\n\n[d](../decisions/d.md)\n\n[self](x.md)\n';
const X_CONTENT = docContent({ id: ID_A, key: 'x', body: X_BODY });
const Y_CONTENT = docContent({ id: ID_B, key: 'y', body: '[x](x.md)\n' });
const G_CONTENT = docContent({ id: ID_C, key: 'g', body: '[x](../../alpha/notes/x.md)\n' });
const X_MOVED = docContent({ id: ID_A, key: 'x', body: '# X\n\n[d](../../alpha/decisions/d.md)\n\n[self](x.md)\n' });
const Y_UPDATED = docContent({ id: ID_B, key: 'y', body: '[x](../../beta/notes/x.md)\n' });
const G_UPDATED = docContent({ id: ID_C, key: 'g', body: '[x](../../beta/notes/x.md)\n' });
const ALPHA_NAV = '# Alpha\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const EMPTY_NAV = '<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const BROKEN = '```ktav agent-tree-metadata\nformat: 1\n```\n';
const SNAPSHOT = sha('snapshot');
const AREAS = ['gamma', 'alpha', 'beta'];

function baseDocuments() {
  return [
    { path: `${PREFIX}/gamma/notes/g.md`, content: G_CONTENT },
    { path: `${PREFIX}/alpha/notes/x.md`, content: X_CONTENT },
    { path: `${PREFIX}/alpha/notes/y.md`, content: Y_CONTENT },
  ];
}

function baseNavFiles() {
  return [
    { area: 'alpha', path: `${PREFIX}/alpha/index.md`, content: ALPHA_NAV, hash: sha(ALPHA_NAV) },
    { area: 'beta', path: `${PREFIX}/beta/index.md`, content: null, hash: null },
  ];
}

function plan(overrides = {}) {
  return planKnowledgeMove({
    documents: baseDocuments(),
    areas: AREAS,
    pathPrefix: PREFIX,
    context: { owner: 'owner', agent: null },
    sourceArea: 'alpha',
    toArea: 'beta',
    id: ID_A,
    snapshotRevision: SNAPSHOT,
    navFiles: baseNavFiles(),
    ...overrides,
  });
}

function assertChangeShape(change) {
  for (const key of ['path', 'area', 'action', 'role', 'expectedRevision', 'content', 'contentHash', 'original']) {
    assert.ok(Object.hasOwn(change, key), `missing ${key}`);
  }
  assert.equal(typeof change.area, 'string');
  assert.ok(change.path.startsWith(`${PREFIX}/${change.area}/`), 'change path must live in its area');
}

test('resolveMoveTarget rejects invalid ids and unknown destination areas', () => {
  const args = { documents: baseDocuments(), areas: AREAS, pathPrefix: PREFIX, id: ID_A, sourceArea: 'alpha', toArea: 'beta' };
  expectMoveError(() => resolveMoveTarget({ ...args, id: 'nope' }), 'invalid_request');
  expectMoveError(() => resolveMoveTarget({ ...args, id: 42 }), 'invalid_request');
  const toNumber = expectMoveError(() => resolveMoveTarget({ ...args, toArea: 42 }), 'area_not_found');
  assert.ok(toNumber.message.includes('request.to'));
  const toUnknown = expectMoveError(() => resolveMoveTarget({ ...args, toArea: 'nope' }), 'area_not_found');
  assert.ok(toUnknown.message.includes('nope'));
});

test('resolveMoveTarget rejects missing, duplicate, non-note and misplaced targets', () => {
  const args = { documents: baseDocuments(), areas: AREAS, pathPrefix: PREFIX, id: ID_A, sourceArea: 'alpha', toArea: 'beta' };
  expectMoveError(() => resolveMoveTarget({ ...args, id: 'doc-99999999-9999-4999-8999-999999999999' }), 'target_not_found');
  const duplicated = [
    ...baseDocuments(),
    { path: `${PREFIX}/gamma/notes/twin.md`, content: X_CONTENT },
  ];
  expectMoveError(() => resolveMoveTarget({ ...args, documents: duplicated }), 'ambiguous_target');
  const inFlight = [...baseDocuments(), { path: `${PREFIX}/beta/notes/x.md`, content: X_CONTENT }];
  expectMoveError(() => resolveMoveTarget({ ...args, documents: inFlight }), 'ambiguous_target');
  const resumed = resolveMoveTarget({ ...args, documents: inFlight, activeOperation: OP_ID });
  assert.equal(resumed.from.path, `${PREFIX}/alpha/notes/x.md`);
  const decision = [
    ...baseDocuments(),
    { path: `${PREFIX}/alpha/decisions/d.md`, content: docContent({ id: ID_D, key: 'd', kind: 'decision', body: '' }) },
  ];
  expectMoveError(() => resolveMoveTarget({ ...args, id: ID_D, documents: decision }), 'invalid_target');
  const misplaced = [
    ...baseDocuments(),
    { path: `${PREFIX}/alpha/decisions/x.md`, content: docContent({ id: ID_D, key: 'x', body: '' }) },
  ];
  expectMoveError(() => resolveMoveTarget({ ...args, id: ID_D, documents: misplaced }), 'invalid_target');
});

test('resolveMoveTarget forbids source and destination paths claimed by nested areas', () => {
  const nested = [
    ...baseDocuments(),
    { path: `${PREFIX}/alpha/sub/notes/n.md`, content: docContent({ id: ID_D, key: 'n', body: '' }) },
  ];
  expectMoveError(() => resolveMoveTarget({
    documents: nested, areas: ['alpha', 'alpha/notes', 'beta'], pathPrefix: PREFIX,
    id: ID_A, sourceArea: 'alpha', toArea: 'beta',
  }), 'forbidden');
  expectMoveError(() => resolveMoveTarget({
    documents: baseDocuments(), areas: ['alpha', 'beta', 'beta/notes'], pathPrefix: PREFIX,
    id: ID_A, sourceArea: 'alpha', toArea: 'beta',
  }), 'forbidden');
});

test('resolveMoveTarget returns the resolved source and destination', () => {
  const resolved = resolveMoveTarget({
    documents: baseDocuments(), areas: AREAS, pathPrefix: PREFIX,
    id: ID_A, sourceArea: 'alpha', toArea: 'beta',
  });
  assert.equal(resolved.from.area, 'alpha');
  assert.equal(resolved.from.path, `${PREFIX}/alpha/notes/x.md`);
  assert.equal(resolved.from.revision, sha(X_CONTENT));
  assert.equal(resolved.to.area, 'beta');
  assert.equal(resolved.toPath, `${PREFIX}/beta/notes/x.md`);
  assert.equal(resolved.relativePath, 'x.md');
  assert.ok(Array.isArray(resolved.index.documents));
});

test('planKnowledgeMove stages create, link updates, navigation and delete in order', () => {
  const result = plan();
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'move');
  assert.equal(result.id, ID_A);
  assert.equal(result.changed, true);
  assert.equal(result.pathPrefix, PREFIX);
  assert.deepEqual(result.areas, AREAS);
  assert.deepEqual(AREAS, ['gamma', 'alpha', 'beta'], 'input areas array is not mutated or sorted');
  assert.equal(result.actor, null);
  assert.equal(result.snapshotRevision, SNAPSHOT);
  assert.deepEqual(result.findings, []);
  assert.equal(result.from.revision, sha(X_CONTENT));
  assert.equal(result.to.path, `${PREFIX}/beta/notes/x.md`);

  const [create, yLink, gLink, alphaNav, betaNav, del] = result.changes;
  assert.equal(create.action, 'create');
  assert.equal(create.path, `${PREFIX}/beta/notes/x.md`);
  assert.equal(create.area, 'beta');
  assert.equal(create.role, 'document');
  assert.equal(create.expectedRevision, null);
  assert.equal(create.original, null);
  assert.equal(create.content, X_MOVED);
  assert.equal(create.contentHash, sha(X_MOVED));

  assert.equal(yLink.action, 'update');
  assert.equal(yLink.path, `${PREFIX}/alpha/notes/y.md`);
  assert.equal(yLink.area, 'alpha');
  assert.equal(yLink.role, 'link');
  assert.equal(yLink.expectedRevision, sha(Y_CONTENT));
  assert.equal(yLink.original, Y_CONTENT);
  assert.equal(yLink.content, Y_UPDATED);
  assert.equal(yLink.contentHash, sha(Y_UPDATED));

  assert.equal(gLink.action, 'update');
  assert.equal(gLink.path, `${PREFIX}/gamma/notes/g.md`);
  assert.equal(gLink.area, 'gamma');
  assert.equal(gLink.role, 'link');
  assert.equal(gLink.expectedRevision, sha(G_CONTENT));
  assert.equal(gLink.content, G_UPDATED);
  assert.equal(gLink.contentHash, sha(G_UPDATED));

  assert.equal(alphaNav.action, 'update');
  assert.equal(alphaNav.path, `${PREFIX}/alpha/index.md`);
  assert.equal(alphaNav.area, 'alpha');
  assert.equal(alphaNav.role, 'navigation');
  assert.equal(alphaNav.expectedRevision, sha(ALPHA_NAV));
  assert.equal(alphaNav.original, ALPHA_NAV);
  assert.equal(alphaNav.contentHash, sha(alphaNav.content));

  assert.equal(betaNav.action, 'create');
  assert.equal(betaNav.path, `${PREFIX}/beta/index.md`);
  assert.equal(betaNav.area, 'beta');
  assert.equal(betaNav.role, 'navigation');
  assert.equal(betaNav.expectedRevision, null);
  assert.equal(betaNav.original, null);
  assert.equal(betaNav.contentHash, sha(betaNav.content));

  assert.equal(del.action, 'delete');
  assert.equal(del.path, `${PREFIX}/alpha/notes/x.md`);
  assert.equal(del.area, 'alpha');
  assert.equal(del.role, 'document');
  assert.equal(del.expectedRevision, sha(X_CONTENT));
  assert.equal(del.content, null);
  assert.equal(del.contentHash, null);
  assert.equal(del.original, X_CONTENT);

  for (const change of result.changes) assertChangeShape(change);
  assert.equal(planStatus(result), 'ready');
  assert.equal(result.planId, computeMovePlanDigest({
    pathPrefix: result.pathPrefix,
    areas: result.areas,
    actor: result.actor,
    id: result.id,
    from: result.from,
    to: result.to,
    snapshotRevision: result.snapshotRevision,
    changes: result.changes,
    findings: result.findings,
  }));
});

test('planKnowledgeMove reports same-area moves as unchanged with no changes', () => {
  const result = plan({ toArea: 'alpha', navFiles: [] });
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.findings, [{
    code: 'same_area',
    severity: 'info',
    area: 'alpha',
    path: `${PREFIX}/alpha/notes/x.md`,
    detail: 'the destination area is the current area; nothing to move',
  }]);
  assert.equal(result.changed, false);
  assert.equal(planStatus(result), 'unchanged');
});

test('planKnowledgeMove flags destination conflicts from the flag and from an existing document', () => {
  const flagged = plan({ destinationPresent: true });
  const flaggedFinding = flagged.findings.find((f) => f.code === 'destination_conflict');
  assert.ok(flaggedFinding);
  assert.equal(flaggedFinding.severity, 'error');
  assert.equal(flaggedFinding.path, `${PREFIX}/beta/notes/x.md`);
  assert.equal(flaggedFinding.area, 'beta');
  assert.equal(planStatus(flagged), 'blocked');

  const occupied = plan({
    documents: [
      ...baseDocuments(),
      { path: `${PREFIX}/beta/notes/x.md`, content: docContent({ id: ID_D, key: 'z', body: '' }) },
    ],
  });
  assert.ok(occupied.findings.some((f) => f.code === 'destination_conflict'));
});

test('planKnowledgeMove flags an active operation', () => {
  const result = plan({ activeOperation: OP_ID });
  const finding = result.findings.find((f) => f.code === 'operation_in_progress');
  assert.ok(finding);
  assert.equal(finding.severity, 'error');
  assert.equal(finding.operation, OP_ID);
  assert.equal(planStatus(result), 'blocked');
});

test('planKnowledgeMove forbids child destinations and foreign incoming links for specialists', () => {
  const result = plan({
    context: { owner: 'alpha', agent: 'alpha' },
    areas: ['alpha', 'alpha/sub', 'gamma'],
    toArea: 'alpha/sub',
    navFiles: [],
  });
  assert.equal(result.actor, 'alpha');
  assert.equal(result.findings.find((f) => f.code === 'destination_forbidden').area, 'alpha/sub');
  const forbidden = result.findings.find((f) => f.code === 'incoming_link_forbidden');
  assert.ok(forbidden);
  assert.equal(forbidden.severity, 'error');
  assert.equal(forbidden.path, `${PREFIX}/gamma/notes/g.md`);
  assert.equal(forbidden.area, 'gamma');
  assert.equal(result.changes.some((change) => change.path === `${PREFIX}/gamma/notes/g.md`), false);
  const yLink = result.changes.find((change) => change.path === `${PREFIX}/alpha/notes/y.md`);
  assert.ok(yLink);
  assert.equal(yLink.role, 'link');
  assert.equal(planStatus(result), 'blocked');

  const outOfSubtree = plan({
    context: { owner: 'alpha', agent: 'alpha' },
    toArea: 'gamma',
    navFiles: [],
  });
  const destination = outOfSubtree.findings.find((f) => f.code === 'destination_forbidden');
  assert.ok(destination);
  assert.equal(destination.severity, 'error');
  assert.equal(destination.area, 'gamma');
});

test('planKnowledgeMove reports unsupported link destinations without rewriting them', () => {
  const body = '[p](a%20b.md)\n';
  const content = docContent({ id: ID_A, key: 'x', body });
  const result = plan({
    documents: [{ path: `${PREFIX}/alpha/notes/x.md`, content }],
    navFiles: [],
  });
  const finding = result.findings.find((f) => f.code === 'link_destination_unsupported');
  assert.ok(finding);
  assert.equal(finding.severity, 'error');
  assert.equal(finding.path, `${PREFIX}/alpha/notes/x.md`);
  assert.equal(finding.area, 'alpha');
  assert.ok(finding.detail.includes('percent_encoded_destination'));
  const create = result.changes[0];
  assert.equal(create.content, content);
});

test('planKnowledgeMove skips invalid, unchanged and out-of-area documents during incoming link scan', () => {
  const stranger = docContent({ id: ID_D, key: 'u', body: '[x](../../alpha/notes/x.md)\n' });
  const result = plan({
    documents: [
      ...baseDocuments(),
      { path: `${PREFIX}/alpha/notes/broken.md`, content: BROKEN },
      { path: `${PREFIX}/alpha/notes/plain.md`, content: docContent({ id: ID_D, key: 'plain', body: 'no links here\n' }) },
      { path: `${PREFIX}/unknown/notes/u.md`, content: stranger },
    ],
    navFiles: [],
  });
  assert.equal(result.changes.some((change) => change.path === `${PREFIX}/alpha/notes/broken.md`), false);
  assert.equal(result.changes.some((change) => change.path === `${PREFIX}/alpha/notes/plain.md`), false);
  assert.equal(result.changes.some((change) => change.path === `${PREFIX}/unknown/notes/u.md`), false);
});

test('planKnowledgeMove rewrites links in legacy documents', () => {
  const legacy = '# Legacy\n[x](../../alpha/notes/x.md)\n';
  const result = plan({
    documents: [
      ...baseDocuments(),
      { path: `${PREFIX}/gamma/notes/legacy.md`, content: legacy },
    ],
    navFiles: [],
  });
  const change = result.changes.find((entry) => entry.path === `${PREFIX}/gamma/notes/legacy.md`);
  assert.ok(change);
  assert.equal(change.role, 'link');
  assert.equal(change.content, '# Legacy\n[x](../../beta/notes/x.md)\n');
  assert.equal(change.expectedRevision, sha(legacy));
});

test('planKnowledgeMove skips empty source indexes and unchanged navigation regions', () => {
  const result = plan({
    documents: [{ path: `${PREFIX}/empty/notes/x.md`, content: X_CONTENT }],
    areas: ['empty', 'beta'],
    sourceArea: 'empty',
    navFiles: [
      { area: 'empty', path: `${PREFIX}/empty/index.md`, content: EMPTY_NAV, hash: sha(EMPTY_NAV) },
      { area: 'beta', path: `${PREFIX}/beta/index.md`, content: null, hash: null },
    ],
  });
  const navChanges = result.changes.filter((change) => change.role === 'navigation');
  assert.equal(navChanges.length, 1);
  assert.equal(navChanges[0].path, `${PREFIX}/beta/index.md`);
});

test('planKnowledgeMove skips navigation for source areas with no documents and no index', () => {
  const result = plan({
    documents: baseDocuments(),
    navFiles: [
      { area: 'solo', path: `${PREFIX}/solo/index.md`, content: null, hash: null },
      ...baseNavFiles(),
    ],
    areas: ['solo', ...AREAS],
  });
  assert.equal(result.changes.some((change) => change.path === `${PREFIX}/solo/index.md`), false);
});

test('planKnowledgeMove works without navigation files', () => {
  const result = plan({ navFiles: [] });
  assert.equal(result.changes.some((change) => change.role === 'navigation'), false);
  assert.equal(result.changed, true);
  assert.equal(planStatus(result), 'ready');
});

test('planStatus reports blocked, ready and unchanged plans', () => {
  assert.equal(planStatus({ findings: [{ code: 'x', severity: 'error', detail: 'd' }], changed: false }), 'blocked');
  assert.equal(planStatus({ findings: [], changed: true }), 'ready');
  assert.equal(planStatus({ findings: [{ code: 'x', severity: 'info', detail: 'd' }], changed: false }), 'unchanged');
});

test('computeMovePlanDigest is deterministic and order-insensitive over areas', () => {
  const input = {
    pathPrefix: PREFIX,
    areas: ['beta', 'alpha'],
    actor: null,
    id: ID_A,
    from: { area: 'alpha', path: `${PREFIX}/alpha/notes/x.md`, revision: sha(X_CONTENT) },
    to: { area: 'beta', path: `${PREFIX}/beta/notes/x.md` },
    snapshotRevision: null,
    changes: [],
    findings: [],
  };
  const first = computeMovePlanDigest(input);
  assert.equal(first, computeMovePlanDigest({ ...input, areas: ['alpha', 'beta'] }));
  assert.equal(first, computeMovePlanDigest({ ...input, actor: null }));
  assert.notEqual(first, computeMovePlanDigest({
    ...input, from: { ...input.from, revision: sha('other') },
  }));
  assert.notEqual(first, computeMovePlanDigest({
    ...input,
    changes: [{ path: `${PREFIX}/beta/notes/x.md`, action: 'create', role: 'document', expectedRevision: null, contentHash: sha('c') }],
  }));
  assert.notEqual(first, computeMovePlanDigest({
    ...input,
    findings: [{ code: 'same_area', severity: 'info', detail: 'd' }],
  }));
  assert.notEqual(first, computeMovePlanDigest({ ...input, id: ID_B }));
  assert.notEqual(first, computeMovePlanDigest({ ...input, snapshotRevision: sha('s') }));
  assert.notEqual(first, computeMovePlanDigest({ ...input, actor: 'alpha' }));
  assert.notEqual(first, computeMovePlanDigest({ ...input, to: { area: 'gamma', path: `${PREFIX}/gamma/notes/x.md` } }));
});

test('model helpers normalize options and requests', () => {
  assert.deepEqual(isPlainObject({}), true);
  assert.deepEqual(isPlainObject([]), false);
  assert.deepEqual(isPlainObject(null), false);
  assert.deepEqual(isPlainObject(42), false);

  expectMoveError(() => normalizeOptions(42), 'invalid_options');
  expectMoveError(() => normalizeOptions({ other: 1 }), 'invalid_options');
  assert.deepEqual(normalizeOptions({ pathPrefix: PREFIX }), { pathPrefix: PREFIX });

  expectMoveError(() => assertRequestKeys(42, new Set(['id'])), 'invalid_request');
  expectMoveError(() => assertRequestKeys({ extra: 1 }, new Set(['id'])), 'invalid_request');
  assertRequestKeys({ id: ID_A }, new Set(['id']));

  assert.deepEqual(isValidArea(42), false);
  assert.equal(isValidArea('alpha'), true);
  assert.equal(isValidArea('bad:area'), false);
  assert.equal(isDocumentId(ID_A), true);
  assert.equal(isDocumentId('nope'), false);
  assert.deepEqual(segmentsForPath(`${PREFIX}/alpha/notes/x.md`, PREFIX), ['alpha', 'notes', 'x.md']);
  assert.equal(areaOfPath(`${PREFIX}/alpha/notes/x.md`, PREFIX, ['alpha', 'alpha/notes']), 'alpha/notes');
  assert.equal(areaOfPath(`${PREFIX}/other/x.md`, PREFIX, ['alpha']), null);
  assert.equal(canWriteArea({ agent: null }, 'gamma'), true);
  assert.equal(canWriteArea({ agent: 'alpha' }, 'alpha'), true);
  assert.equal(canWriteArea({ agent: 'alpha' }, 'alpha/sub'), false);
  assert.equal(canWriteArea({ agent: 'alpha' }, 'gamma'), false);
  assert.equal(pathInsideArea(`${PREFIX}/alpha/notes/x.md`, PREFIX, 'alpha'), true);
  assert.equal(pathInsideArea(42, PREFIX, 'alpha'), false);
  assert.equal(pathInsideArea(`${PREFIX}/alpha/notes/x.md`, PREFIX, 'beta'), false);
  assert.equal(pathInsideArea(`${PREFIX}/alpha`, PREFIX, 'alpha'), false);
  for (const bad of [
    `${PREFIX}/alpha/notes/../x.md`, `${PREFIX}/alpha/notes/./x.md`,
    `${PREFIX}/alpha/_meta/x.md`, `${PREFIX}/alpha/notes//x.md`,
    `${PREFIX}/alpha/notes/a\\b.md`, `${PREFIX}/alpha/notes/a\u0001b.md`,
  ]) {
    assert.equal(pathInsideArea(bad, PREFIX, 'alpha'), false, bad);
  }
  assert.equal(sha256(X_CONTENT), sha(X_CONTENT));
});

test('model context normalization enforces owner and specialist rules', () => {
  expectMoveError(() => normalizeContext(42), 'invalid_context');
  expectMoveError(() => normalizeContext({ owner: 'owner', extra: 1 }), 'invalid_context');
  expectMoveError(() => normalizeContext({ owner: 'bad owner!' }), 'invalid_context');
  expectMoveError(() => normalizeContext({ owner: 'owner', agent: 42 }), 'invalid_context');
  expectMoveError(() => normalizeContext({ owner: 'owner', agent: 'bad:area' }), 'invalid_context');
  expectMoveError(() => normalizeContext({ owner: 'alpha', agent: 'gamma' }), 'invalid_context');
  assert.deepEqual(normalizeContext({ owner: 'owner' }), { owner: 'owner', agent: null });
  assert.deepEqual(normalizeContext({ owner: 'alpha', agent: 'alpha' }), { owner: 'alpha', agent: 'alpha' });
});

test('model request area resolution enforces specialist scoping', () => {
  const owner = { owner: 'owner', agent: null };
  const specialist = { owner: 'alpha', agent: 'alpha' };
  expectMoveError(() => resolveRequestArea(owner, { area: 42 }), 'invalid_request');
  expectMoveError(() => resolveRequestArea(owner, { area: 'bad:area' }), 'invalid_request');
  expectMoveError(() => resolveRequestArea(owner, {}), 'invalid_request');
  assert.equal(resolveRequestArea(owner, { area: 'alpha' }), 'alpha');
  expectMoveError(() => resolveRequestArea(specialist, { area: 'gamma' }), 'forbidden');
  assert.equal(resolveRequestArea(specialist, { area: 'alpha' }), 'alpha');
  assert.equal(resolveRequestArea(specialist, {}), 'alpha');
});

test('stageFailure maps stage errors to codes and messages', () => {
  assert.deepEqual(stageFailure(new KnowledgeMoveError('stale_write', 'x')), {
    code: 'stale_write', message: 'concurrent change detected; refresh and retry',
  });
  assert.deepEqual(stageFailure(new KnowledgeMoveError('publication_locked', 'x')).message, 'knowledge move mutex timed out');
  assert.deepEqual(stageFailure(new KnowledgeMoveError('zzz_code', 'x')), {
    code: 'zzz_code', message: 'knowledge move stage failed',
  });
  assert.deepEqual(stageFailure({ code: 'Bad Code' }), {
    code: 'publication_failed', message: 'knowledge move stage failed',
  });
  assert.deepEqual(stageFailure(null), { code: 'publication_failed', message: 'knowledge move stage failed' });
  assert.deepEqual(stageFailure(42), { code: 'publication_failed', message: 'knowledge move stage failed' });
});
