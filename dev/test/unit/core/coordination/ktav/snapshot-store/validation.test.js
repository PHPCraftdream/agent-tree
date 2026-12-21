// Regression tests for validateMarkdownSnapshot and §5 metadata compatibility:
// metadata record validation must delegate to the shared §5 validator
// (validateMarkdownMetadata) without diverging on owner addresses, keys,
// sources, verified dates/revisions/by labels, or superseded_by self-reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMarkdownSnapshot } from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import { richSnapshot, ID_A, ID_C, ID_STALE } from './fixtures.js';

const FINDING_CODES = [
  'duplicate_id', 'invalid_document', 'stale_link', 'ambiguous_link',
  'stale_superseded_by', 'ambiguous_superseded_by',
];
const X = 'notes/x.md';
const Y = 'notes/y.md';
const Z = 'notes/z.md';
const LEGACY = 'notes/legacy.md';
const BROKEN = 'notes/broken.md';

const base = () => JSON.parse(JSON.stringify(richSnapshot()));
const rec = (s, path) => s.documents.find((d) => d.path === path);
const mut = (m) => { const s = base(); m(s); return validateMarkdownSnapshot(s); };
const bad = (m, label) => assert.equal(typeof mut(m), 'string', `expected rejection: ${label}`);

test('baseline snapshot validates and carries all six finding codes', () => {
  assert.equal(validateMarkdownSnapshot(base()), null);
  const codes = new Set(base().findings.map((f) => f.code));
  for (const code of FINDING_CODES) assert.ok(codes.has(code), `missing finding ${code}`);
});

test('non-plain snapshot inputs are rejected', () => {
  for (const value of [null, 'x', [], 42]) {
    assert.equal(typeof validateMarkdownSnapshot(value), 'string');
  }
});

test('top-level and record structural mutations are rejected', () => {
  bad((s) => { s.version = 2; }, 'version mismatch breaks syncMarkdownIndex');
  bad((s) => { s.extra = true; }, 'extra top-level key');
  bad((s) => { delete s.ids; }, 'missing top-level key ids');
  bad((s) => { rec(s, X).extra = true; }, 'extra record key');
  bad((s) => { delete rec(s, X).contentHash; }, 'missing record contentHash');
  bad((s) => { rec(s, X).path = ''; }, 'empty record path');
  bad((s) => { s.documents[1].path = s.documents[2].path; }, 'duplicate record path');
});

test('§5 metadata: id and key regressions', () => {
  bad((s) => { rec(s, X).id = null; }, 'metadata id null');
  bad((s) => { rec(s, X).key = ''; }, 'empty key');
  bad((s) => { rec(s, X).key = 'Bad Key'; }, 'invalid key pattern');
});

test('§5 metadata: owner regressions', () => {
  bad((s) => { rec(s, X).owner = ''; }, 'empty owner');
  bad((s) => { rec(s, X).owner = 'team lead'; }, 'owner with whitespace');
  bad((s) => { rec(s, X).owner = '../outside'; }, 'owner with .. segment');
  bad((s) => { rec(s, X).owner = 'CON'; }, 'owner device segment');
  bad((s) => { rec(s, X).owner = 'team/_meta'; }, 'owner reserved _meta segment');
  bad((s) => { rec(s, X).owner = 'trailing.'; }, 'owner trailing dot');
  bad((s) => { rec(s, X).owner = 'a//b'; }, 'owner empty segment');
});

test('§5 metadata: kind and links regressions', () => {
  bad((s) => { rec(s, X).kind = 'nope'; }, 'unknown kind');
  bad((s) => { rec(s, X).links = 'x'; }, 'links non-array');
  bad((s) => { rec(s, X).links = ['nope']; }, 'links bad id');
});

test('§5 metadata: sources regressions', () => {
  bad((s) => { rec(s, X).sources = 'x'; }, 'sources non-array');
  bad((s) => { rec(s, X).sources = ['']; }, 'empty source');
  bad((s) => { rec(s, X).sources = ['skills/../secret']; }, 'source .. segment');
  bad((s) => { rec(s, X).sources = ['skills/./file']; }, 'source . segment');
  bad((s) => { rec(s, X).sources = ['bad path']; }, 'source with space');
  bad((s) => { rec(s, X).sources = ['/abs/path']; }, 'absolute source path');
  bad((s) => { rec(s, X).sources = [['C', '--Users-', 'x/y'].join('')]; }, 'encoded home source path');
});

test('§5 metadata: superseded_by regressions', () => {
  bad((s) => { rec(s, X).superseded_by = 42; }, 'superseded_by non-string');
  bad((s) => { rec(s, X).superseded_by = ID_C; }, 'superseded_by self-reference');
});

test('§5 metadata: verified regressions', () => {
  bad((s) => { rec(s, X).verified = 'x'; }, 'verified non-object');
  bad((s) => { rec(s, X).verified = {}; }, 'verified empty object');
  bad((s) => { delete rec(s, X).verified; }, 'verified missing');
  bad((s) => { rec(s, X).verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination', extra: 1 }; }, 'verified extra field');
  assert.equal(mut((s) => { rec(s, X).verified = null; }), null); // §5 allows verified: null
  for (const at of ['2026-02-31', '2025-02-29', '2026-13-01', '2026/12/21']) {
    bad((s) => { rec(s, X).verified.at = at; }, `invalid verified date ${at}`);
  }
  for (const revision of ['not-git', 'git-zzzzzzz', 'git-abc']) {
    bad((s) => { rec(s, X).verified.revision = revision; }, `invalid verified revision ${revision}`);
  }
  bad((s) => { rec(s, X).verified.by = 'team lead'; }, 'verified.by with whitespace');
  bad((s) => { rec(s, X).verified.by = '../outside'; }, 'verified.by .. segment');
});

test('§5 metadata: ambiguous flag must be boolean', () => {
  bad((s) => { rec(s, X).ambiguous = 1; }, 'metadata ambiguous non-boolean');
});

test('accepted §5 variant (unicode owner, new key, portable sources) validates', () => {
  assert.equal(mut((s) => {
    const x = rec(s, X);
    x.owner = 'координация';
    x.key = 'valid-key_1.2';
    x.sources = ['skills/agent-new/assets/markdown/index.js'];
    x.verified = { at: '2024-02-29', revision: 'git-fb66293', by: 'координация/worker' };
    x.links = [ID_A];
    x.superseded_by = ID_A;
    x.ambiguous = true;
    delete s.owners.coordination;
    s.owners['координация'] = [X];
    delete s.sources['src/x.js'];
    s.sources['skills/agent-new/assets/markdown/index.js'] = [X];
  }), null);
});

test('non-metadata records: status and ambiguous regressions', () => {
  bad((s) => { rec(s, LEGACY).status = 'other'; }, 'unknown status');
  bad((s) => { rec(s, LEGACY).ambiguous = 'no'; }, 'non-boolean ambiguous on legacy record');
});

test('non-metadata records must keep all metadata fields null/empty', () => {
  bad((s) => { rec(s, LEGACY).id = ID_A; }, 'legacy id non-null');
  bad((s) => { rec(s, LEGACY).key = 'k'; }, 'legacy key non-null');
  bad((s) => { rec(s, LEGACY).owner = 'o'; }, 'legacy owner non-null');
  bad((s) => { rec(s, LEGACY).kind = 'note'; }, 'legacy kind non-null');
  bad((s) => { rec(s, LEGACY).superseded_by = ID_A; }, 'legacy superseded_by non-null');
  bad((s) => { rec(s, LEGACY).verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' }; }, 'legacy verified non-null');
  bad((s) => { rec(s, LEGACY).links = [ID_A]; }, 'legacy links non-empty');
  bad((s) => { rec(s, LEGACY).sources = ['x']; }, 'legacy sources non-empty');
  bad((s) => { rec(s, LEGACY).links = 'x'; }, 'legacy links non-array');
  bad((s) => { rec(s, LEGACY).links = 42; }, 'legacy links non-array number');
  bad((s) => { rec(s, LEGACY).sources = 'x'; }, 'legacy sources non-array');
  bad((s) => { rec(s, LEGACY).sources = 42; }, 'legacy sources non-array number');
  bad((s) => { rec(s, BROKEN).id = ID_A; }, 'broken record id set');
});

test('relation maps must be plain objects', () => {
  for (const key of ['ids', 'owners', 'sources', 'backlinks']) {
    for (const value of [[], 'x', 42, null]) {
      bad((s) => { s[key] = value; }, `${key} set to non-plain ${JSON.stringify(value)}`);
    }
  }
});

test('relation map key patterns', () => {
  bad((s) => { s.ids.nope = [X]; }, 'ids key not a document id');
  bad((s) => { s.owners[''] = [X]; }, 'owners empty key');
  bad((s) => { s.sources[''] = [X]; }, 'sources empty key');
  bad((s) => { s.backlinks.nope = [X]; }, 'backlinks key not a document id');
});

test('relation map values: shape', () => {
  bad((s) => { s.owners.coordination = 'x'; }, 'map value non-array');
  bad((s) => { s.owners.coordination = []; }, 'map value empty array');
  bad((s) => { s.owners.coordination = ['notes/missing.md']; }, 'map value unknown path');
  bad((s) => { s.owners.coordination = [42]; }, 'map value non-string item');
});

test('relation map values: ordering and duplicates', () => {
  bad((s) => { s.owners.coordination = [X, X]; }, 'duplicate paths in map value');
  bad((s) => { s.owners.coordination = [Z, X]; }, 'descending paths in map value');
});

test('metadata records must remain listed in relation maps', () => {
  bad((s) => { delete s.ids[ID_A]; }, 'ids entry missing covers y and z');
  bad((s) => { delete s.owners.coordination; }, 'owners entry missing');
  bad((s) => { delete s.sources.__proto__; }, 'sources entry missing for own data property');
  bad((s) => { delete s.ids[ID_C]; }, 'ids entry missing for x');
});

test('findings: array and entry shape', () => {
  bad((s) => { s.findings = 'x'; }, 'findings non-array');
  bad((s) => { s.findings.push(null); }, 'findings null entry');
  bad((s) => { s.findings.push({ code: '' }); }, 'findings empty code');
  bad((s) => { s.findings.push({ code: 'mystery' }); }, 'findings unknown code');
});

test('findings: duplicate_id variants', () => {
  bad((s) => { s.findings.find((f) => f.code === 'duplicate_id').id = 'nope'; }, 'duplicate_id bad id');
  bad((s) => { s.findings.find((f) => f.code === 'duplicate_id').paths = [Y]; }, 'duplicate_id single path');
  bad((s) => { s.findings.find((f) => f.code === 'duplicate_id').paths = [Z, Y]; }, 'duplicate_id unsorted paths');
  bad((s) => { s.findings.find((f) => f.code === 'duplicate_id').paths = ['notes/aaa.md', Y]; }, 'duplicate_id unknown path');
  bad((s) => { s.findings.find((f) => f.code === 'duplicate_id').extra = 1; }, 'duplicate_id extra key');
});

test('findings: invalid_document variants', () => {
  bad((s) => { s.findings.find((f) => f.code === 'invalid_document').path = 'notes/nope.md'; }, 'invalid_document unknown path');
  bad((s) => { s.findings.find((f) => f.code === 'invalid_document').reason = 'wat'; }, 'invalid_document bad reason');
  bad((s) => { s.findings.find((f) => f.code === 'invalid_document').extra = 1; }, 'invalid_document extra key');
});

test('findings: invalid_document accepts unterminated_metadata reason', () => {
  assert.equal(mut((s) => {
    s.findings.find((f) => f.code === 'invalid_document').reason = 'unterminated_metadata';
  }), null);
});

test('findings: path-target variants for the four relation codes', () => {
  for (const code of ['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by']) {
    const codes = new Set(base().findings.map((f) => f.code));
    assert.ok(codes.has(code), `baseline must contain ${code}`);
    bad((s) => { s.findings.find((f) => f.code === code).path = 'notes/nope.md'; }, `${code} bad path`);
    bad((s) => { s.findings.find((f) => f.code === code).target = 'nope'; }, `${code} bad target`);
    bad((s) => { s.findings.find((f) => f.code === code).extra = 1; }, `${code} extra key`);
  }
});
