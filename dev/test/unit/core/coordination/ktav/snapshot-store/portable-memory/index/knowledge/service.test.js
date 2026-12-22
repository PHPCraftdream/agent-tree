// Unit regression tests for the knowledge-impact service (§10 #89):
// `inspectKnowledgeImpact` through the public facade index.js. Covers
// validation-before-any-dependency refusals, known-facts normalization, the
// full seam-recorded composition, absent/empty known-facts forwarding, the
// ownerless-area attribution matrix and domain/unknown error propagation.
import test from 'node:test';
import {
  assert, expectMemoryError, PortableMemoryError,
} from '../../repair/integrity/fixtures.js';
import {
  inspectKnowledgeImpact, knowledgeImpactServiceDeps,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js';
import { KnowledgeImpactError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js';

// Run fn with the given service seam overrides, restoring the previous
// bindings in finally so no override leaks across tests.
function withServiceDeps(overrides, fn) {
  const saved = { ...knowledgeImpactServiceDeps };
  Object.assign(knowledgeImpactServiceDeps, overrides);
  try { return fn(); } finally { Object.assign(knowledgeImpactServiceDeps, saved); }
}

// Dependency throwers that also count calls, so a validation test can prove
// no dependency ever ran.
function countingThrowers() {
  const calls = { discoverAreas: 0, collectDocuments: 0, readImpact: 0, buildIndex: 0 };
  const deps = {
    discoverAreas: () => { calls.discoverAreas += 1; throw new Error('discoverAreas must not run'); },
    collectDocuments: () => { calls.collectDocuments += 1; throw new Error('collectDocuments must not run'); },
    readImpact: () => { calls.readImpact += 1; throw new Error('readImpact must not run'); },
    buildIndex: () => { calls.buildIndex += 1; throw new Error('buildIndex must not run'); },
  };
  return { calls, deps };
}

const minimalImpact = () => ({
  version: 1, ok: true, findings: [], integrity: { ok: true, findings: [] },
  documents: [], owners: [], changes: [], unlinkedPaths: [],
});

test('options, repoRoot and base are validated before any dependency call', () => {
  const { calls, deps } = countingThrowers();
  withServiceDeps(deps, () => {
    for (const options of [null, ['x'], 'options', 42]) {
      expectMemoryError(() => inspectKnowledgeImpact('ROOT', 'REPO', options),
        'invalid_options', 'options must be a plain object when provided');
    }
    for (const repoRoot of [undefined, null, '', 42, 'a\u0000b', 'a\nb']) {
      let thrown;
      try { inspectKnowledgeImpact('ROOT', repoRoot, { base: 'main' }); } catch (error) { thrown = error; }
      assert.ok(thrown instanceof KnowledgeImpactError, `wrong error for ${String(repoRoot)}`);
      assert.equal(thrown.code, 'invalid_repository');
    }
    for (const base of [undefined, null, '', 42, 'a b', 'a\tb', '-p', 'x'.repeat(1025), 'base\u0000x']) {
      let thrown;
      try { inspectKnowledgeImpact('ROOT', 'REPO', { base }); } catch (error) { thrown = error; }
      assert.ok(thrown instanceof KnowledgeImpactError, `wrong error for base ${String(base)}`);
      assert.equal(thrown.code, 'invalid_base');
    }
    // The default third argument (options omitted) is validated the same way.
    let thrown;
    try { inspectKnowledgeImpact('ROOT', 'REPO'); } catch (error) { thrown = error; }
    assert.ok(thrown instanceof KnowledgeImpactError);
    assert.equal(thrown.code, 'invalid_base');
  });
  assert.deepEqual(calls, { discoverAreas: 0, collectDocuments: 0, readImpact: 0, buildIndex: 0 },
    'a refused request must never reach a dependency');
});

test('known-fact lists are normalized before discovery; malformed lists refuse invalid_options', () => {
  for (const [name, value] of [
    ['owners', 'coord'], ['owners', [5]], ['owners', ['']], ['owners', 'not-an-array'],
    ['sources', 42], ['sources', [null]], ['sources', {}],
  ]) {
    const { calls, deps } = countingThrowers();
    withServiceDeps(deps, () => {
      expectMemoryError(() => inspectKnowledgeImpact('ROOT', 'REPO', { base: 'main', [name]: value }),
        'invalid_options', `options.${name} must be an array of non-empty strings`);
    });
    assert.equal(calls.discoverAreas, 0, `${name} must be normalized before discovery`);
  }
});

test('full composition: discovery, collection, impact and index run with the exact arguments', () => {
  const documents = [{ path: '.agents/coord/notes/a.md', content: '# A\n' }];
  const seen = {};
  const impact = minimalImpact();
  const result = withServiceDeps({
    discoverAreas: (root) => { seen.discoverRoot = root; return ['coord', 'worker']; },
    collectDocuments: (root, areas, options) => {
      seen.collectRoot = root; seen.collectAreas = areas; seen.collectOptions = options;
      return documents;
    },
    readImpact: (repoRoot, base, docs, options) => {
      seen.repoRoot = repoRoot; seen.base = base; seen.docs = docs; seen.impactOptions = options;
      return impact;
    },
    buildIndex: (docs) => {
      seen.indexDocs = docs;
      return { documents: [
        { path: '.agents/coord/notes/a.md', status: 'metadata' },
        { path: '.agents/coord/notes/legacy.md', status: 'legacy' },
        { path: '.agents/worker/notes/x.md', status: 'legacy' },
      ] };
    },
  }, () => inspectKnowledgeImpact('ROOT', 'REPO', {
    base: 'main', owners: ['b', 'a', 'a'], sources: ['src/b.js', 'src/a.js'],
  }));
  assert.deepEqual(seen, {
    discoverRoot: 'ROOT',
    collectRoot: 'ROOT', collectAreas: ['coord', 'worker'], collectOptions: {},
    repoRoot: 'REPO', base: 'main', docs: documents,
    impactOptions: { owners: ['a', 'b'], sources: ['src/a.js', 'src/b.js'] },
    indexDocs: documents,
  }, 'every dependency must receive its exact arguments');
  assert.deepEqual(result, { ...impact, areas: ['coord', 'worker'], ownerlessAreas: ['worker'] });
});

test('absent and empty known-fact lists are forwarded exactly', () => {
  const run = (options) => {
    const seen = [];
    return withServiceDeps({
      discoverAreas: () => [],
      collectDocuments: () => [],
      readImpact: (repoRoot, base, docs, impactOptions) => { seen.push(impactOptions); return minimalImpact(); },
      buildIndex: () => ({ documents: null }),
    }, () => inspectKnowledgeImpact('ROOT', 'REPO', options)) && seen[0];
  };
  assert.deepEqual(run({ base: 'main' }), {});
  assert.deepEqual(run({ base: 'main', owners: [] }), { owners: [] });
  assert.deepEqual(run({ base: 'main', sources: [] }), { sources: [] });
  assert.deepEqual(run({ base: 'main', owners: null, sources: null }), {});
});

test('ownerless areas use longest-prefix attribution over metadata records only', () => {
  const run = (indexDocuments) => withServiceDeps({
    discoverAreas: () => ['a', 'a/b', 'c', 'd'],
    collectDocuments: () => [],
    readImpact: () => minimalImpact(),
    buildIndex: () => ({ documents: indexDocuments }),
  }, () => inspectKnowledgeImpact('ROOT', 'REPO', { base: 'main' })).ownerlessAreas;
  // Metadata under the nested area owns a/b (longest prefix), never a alone.
  assert.deepEqual(run([{ path: '.agents/a/b/notes/n.md', status: 'metadata' }]), ['a', 'c', 'd']);
  assert.deepEqual(run([{ path: '.agents/a/notes/n.md', status: 'metadata' }]), ['a/b', 'c', 'd']);
  // Non-metadata records, malformed records and out-of-tree paths attribute nothing.
  assert.deepEqual(run([
    { path: '.agents/a/b/notes/n.md', status: 'metadata' },
    { path: '.agents/a/notes/n.md', status: 'metadata' },
    { path: '.agents/c/notes/x.md', status: 'legacy' },
    null,
    'bad',
    { path: 5, status: 'metadata' },
    { path: '.agents/elsewhere/n.md', status: 'metadata' },
    { path: '.agents/d/notes/n.md', status: 'unknown-status' },
  ]), ['c', 'd']);
  // A missing document list leaves every area ownerless.
  assert.deepEqual(run(null), ['a', 'a/b', 'c', 'd']);
  assert.deepEqual(run(undefined), ['a', 'a/b', 'c', 'd']);
});

test('domain and unknown errors from the dependencies propagate unchanged', () => {
  const memory = new PortableMemoryError('incomplete_scan', 'agents root vanished');
  const impactError = new KnowledgeImpactError('git_failed', 'git diff failed');
  const boom = new TypeError('boom');
  for (const [error, dep] of [
    [memory, 'discoverAreas'], [impactError, 'collectDocuments'], [boom, 'readImpact'],
    [memory, 'buildIndex'],
  ]) {
    let thrown;
    withServiceDeps({
      discoverAreas: () => [], collectDocuments: () => [],
      readImpact: () => minimalImpact(), buildIndex: () => ({ documents: [] }),
      [dep]: () => { throw error; },
    }, () => {
      try { inspectKnowledgeImpact('ROOT', 'REPO', { base: 'main' }); } catch (caught) { thrown = caught; }
    });
    assert.equal(thrown, error, `${dep} must propagate its error unchanged`);
  }
});
