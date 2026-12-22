// CLI regression tests for knowledge-impact/command.js wiring (§10 #89):
// `knowledge impact --base <ref>` operand/base validation, exact success and
// findings output, every domain-error refusal mapping, scopeOptions
// forwarding, unknown-error propagation, state defaults and the
// dispatch/authority/flag gating.
import test from 'node:test';
import {
  EngineDie, PortableMemoryError, assert, capture, defaultDispatchDeps, dieOf,
  dispatchCommand, refusal, validateCommandFlags,
} from '../../repair/integrity/fixtures.js';
import { cmdKnowledge } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js';
import { KnowledgeImpactError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js';
import { ownerOnlyName } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state/caller.js';

const ID1 = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';

const okResult = () => ({
  version: 1, ok: true,
  findings: [
    { code: 'possibly_stale', severity: 'warn', path: '.agents/backend/notes/a.md', owner: 'backend' },
    { code: 'missing_source', severity: 'warn', path: '.agents/backend/notes/a.md', source: 'src/a.js' },
  ],
  documents: [{ path: '.agents/backend/notes/a.md', id: ID1, owner: 'backend', kind: 'note',
    ambiguous: false, verified: null, matchedSources: ['src/a.js'] }],
  owners: ['backend'],
  changes: [
    { kind: 'modified', path: 'src/a.js', from: null, documents: ['.agents/backend/notes/a.md'], owners: ['backend'] },
    { kind: 'deleted', path: 'src/b.js', from: null, documents: [], owners: [] },
    { kind: 'renamed', path: 'src/new.js', from: 'src/old.js', documents: ['.agents/backend/notes/a.md'], owners: ['backend'] },
    { kind: 'copied', path: 'src/dst.js', from: 'src/src.js', documents: [], owners: [] },
  ],
  unlinkedPaths: ['src/b.js', 'src/dst.js'],
  areas: ['backend', 'backend/helper', 'tests'],
  ownerlessAreas: ['backend/helper'],
  integrity: { ok: true, findings: [] },
});

const allFindings = () => [
  { code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a/x.md', 'a/y.md'] },
  { code: 'path_case_conflict', severity: 'error', paths: ['a/A.md', 'a/a.md'] },
  { code: 'invalid_document', severity: 'error', path: 'a/bad.md', reason: 'invalid_metadata' },
  { code: 'stale_link', severity: 'error', path: 'a/l.md', target: ID2 },
  { code: 'ambiguous_link', severity: 'error', path: 'a/l2.md', target: ID2 },
  { code: 'stale_superseded_by', severity: 'error', path: 'a/s.md', target: ID2 },
  { code: 'ambiguous_superseded_by', severity: 'error', path: 'a/s2.md', target: ID2 },
  { code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'ghost' },
  { code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' },
  { code: 'index_mismatch', severity: 'error' },
  { code: 'totally_unknown', severity: 'warn' },
];

test('malformed operands refuse with the usage message and a pre-call refusal envelope', () => {
  for (const parsedArgs of [{ _: [] }, { _: ['other'] }, { _: ['impact', 'extra'] }, {}]) {
    let outputCalls = 0;
    const out = dieOf(() => cmdKnowledge({
      parsedArgs, output: () => { outputCalls += 1; },
      impact: () => { throw new Error('impact must not run for a malformed request'); },
    }));
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, /Usage: knowledge impact --base <ref>/);
    assert.equal(outputCalls, 0, 'output must never run for a refused request');
    assert.deepEqual(out.machine, refusal('knowledge_invalid_request', 1, 'correct_request'));
  }
});

test('a missing or non-string --base refuses with the usage message', () => {
  for (const base of [undefined, true, '', '   ', 5]) {
    let outputCalls = 0;
    const out = dieOf(() => cmdKnowledge({
      parsedArgs: { _: ['impact'], base }, output: () => { outputCalls += 1; },
      impact: () => { throw new Error('impact must not run'); },
    }));
    assert.equal(out.error.code, 1, String(base));
    assert.match(out.error.message, /Usage: knowledge impact --base <ref>/);
    assert.equal(outputCalls, 0, String(base));
    assert.deepEqual(out.machine, refusal('knowledge_invalid_request', 1, 'correct_request'));
  }
});

test('an injected ok result prints the exact lines, forwards the options and observes knowledge_impact_ok', () => {
  const result = okResult();
  const lines = [];
  let rootSeen; let repoRootSeen; let optionsSeen;
  const returned = capture(() => cmdKnowledge({
    parsedArgs: { _: ['impact'], base: 'main', owners: 'backend' }, root: 'ROOT', repoRoot: 'REPO',
    output: (line) => lines.push(line),
    impact: (root, repoRoot, options) => {
      rootSeen = root; repoRootSeen = repoRoot; optionsSeen = options; return result;
    },
  }));
  assert.equal(rootSeen, 'ROOT');
  assert.equal(repoRootSeen, 'REPO');
  assert.deepEqual(optionsSeen, { base: 'main', owners: ['backend'] });
  assert.equal(returned.value, result);
  assert.deepEqual(lines, [
    'Knowledge impact: ok (3 area(s), 4 change(s), 1 affected document(s), 0 error(s), 2 warning(s))',
    '  ownerless areas: backend/helper',
    '  unlinked paths: src/b.js, src/dst.js',
    '  modified src/a.js: documents=.agents/backend/notes/a.md owners=backend',
    '  deleted src/b.js: documents=none owners=none',
    '  renamed src/old.js -> src/new.js: documents=.agents/backend/notes/a.md owners=backend',
    '  copied src/src.js -> src/dst.js: documents=none owners=none',
    '  possibly_stale (warn): path=.agents/backend/notes/a.md owner=backend',
    '  missing_source (warn): path=.agents/backend/notes/a.md source=src/a.js',
  ]);
  assert.deepEqual(returned.machine, {
    outcome: 'success', reason_code: 'knowledge_impact_ok', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

test('a failing result prints every finding branch, empty lists as none, and dies exit 1', () => {
  const result = {
    version: 1, ok: false, findings: allFindings(), documents: [], owners: [],
    changes: [{ kind: 'added', path: 'a/new.js', from: null, documents: [], owners: [] }],
    unlinkedPaths: [], areas: ['backend'], ownerlessAreas: [],
    integrity: { ok: false, findings: [] },
  };
  const lines = [];
  const out = dieOf(() => cmdKnowledge({
    parsedArgs: { _: ['impact'], base: 'HEAD' }, root: 'ROOT', repoRoot: 'REPO',
    output: (line) => lines.push(line), impact: () => result,
  }));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, '', 'the findings exit must carry an empty message');
  assert.deepEqual(lines, [
    'Knowledge impact: findings (1 area(s), 1 change(s), 0 affected document(s), 9 error(s), 2 warning(s))',
    '  ownerless areas: none',
    '  unlinked paths: none',
    '  added a/new.js: documents=none owners=none',
    `  duplicate_id (error): id=${ID1} paths=a/x.md,a/y.md`,
    '  path_case_conflict (error): paths=a/A.md,a/a.md',
    '  invalid_document (error): path=a/bad.md reason=invalid_metadata',
    `  stale_link (error): path=a/l.md target=${ID2}`,
    `  ambiguous_link (error): path=a/l2.md target=${ID2}`,
    `  stale_superseded_by (error): path=a/s.md target=${ID2}`,
    `  ambiguous_superseded_by (error): path=a/s2.md target=${ID2}`,
    '  unknown_owner (error): path=a/o.md owner=ghost',
    '  missing_source (warn): path=a/m.md source=src/a.js',
    '  index_mismatch (error)',
    '  totally_unknown (warn)',
  ]);
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_impact_findings_present', exit_code: 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_findings_no_automatic_fix', result,
  });
});

test('scopeOptions forwards absent, empty, split and combined lists', () => {
  const seen = [];
  const run = (parsedArgs) => cmdKnowledge({
    parsedArgs: { _: ['impact'], base: 'main', ...parsedArgs }, root: 'ROOT', repoRoot: 'REPO',
    output: () => {},
    impact: (root, repoRoot, options) => { seen.push(options); return okResult(); },
  });
  run({});
  run({ owners: '' });
  run({ sources: 'a,b' });
  run({ owners: 'x', sources: '' });
  assert.deepEqual(seen, [
    { base: 'main' }, { base: 'main', owners: [] },
    { base: 'main', sources: ['a', 'b'] }, { base: 'main', owners: ['x'], sources: [] },
  ]);
});

test('a boolean --owners/--sources value refuses knowledge_invalid_request with no output', () => {
  for (const [flag, pattern] of [
    ['owners', /--owners requires a comma-separated list/],
    ['sources', /--sources requires a comma-separated list/],
  ]) {
    let outputCalls = 0;
    const out = dieOf(() => cmdKnowledge({
      parsedArgs: { _: ['impact'], base: 'main', [flag]: true }, root: 'ROOT', repoRoot: 'REPO',
      output: () => { outputCalls += 1; },
      impact: () => { throw new Error('impact must not run'); },
    }));
    assert.equal(out.error.code, 1, flag);
    assert.match(out.error.message, pattern);
    assert.equal(outputCalls, 0, flag);
    assert.deepEqual(out.machine, refusal('knowledge_invalid_request', 1, 'correct_request'));
  }
});

test('domain errors map to knowledge refusal envelopes with the right safe_next_action', () => {
  const cases = [
    [new PortableMemoryError('incomplete_scan', 'agents root vanished'), 'inspect_state_no_retry'],
    [new PortableMemoryError('unsafe_path', 'unsafe path'), 'inspect_state_no_retry'],
    [new PortableMemoryError('invalid_root', 'bad root'), 'correct_request'],
    [new PortableMemoryError('invalid_scope', 'bad scope'), 'correct_request'],
    [new PortableMemoryError('invalid_path', 'bad path'), 'correct_request'],
    [new PortableMemoryError('invalid_options', 'options.owners must be an array'), 'correct_request'],
    [new PortableMemoryError('invalid_request', '--owners requires a list'), 'correct_request'],
    [new PortableMemoryError('incomplete_scope', 'incomplete scope'), 'correct_request'],
    [new KnowledgeImpactError('invalid_base', 'base must be a non-empty string'), 'correct_request'],
    [new KnowledgeImpactError('invalid_repository', 'repoRoot must be a non-empty string'), 'correct_request'],
    [new KnowledgeImpactError('unknown_base', 'base could not be resolved to a commit'), 'correct_request'],
    [new KnowledgeImpactError('git_failed', 'git diff failed'), 'inspect_state_no_retry'],
    [new KnowledgeImpactError('invalid_git_output', 'output is truncated'), 'inspect_state_no_retry'],
    [new KnowledgeImpactError('invalid_changes', 'changes must be an array'), 'inspect_state_no_retry'],
  ];
  for (const [error, nextAction] of cases) {
    const out = dieOf(() => cmdKnowledge({
      parsedArgs: { _: ['impact'], base: 'main' }, root: 'ROOT', repoRoot: 'REPO',
      output: () => { throw new Error('output must not run'); },
      impact: () => { throw error; },
    }));
    assert.equal(out.error.code, 1, error.code);
    assert.match(out.error.message,
      new RegExp(`Knowledge impact refused \\(${error.code}\\): ${error.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.deepEqual(out.machine, refusal(`knowledge_${error.code}`, 1, nextAction));
  }
});

test('an unknown error from impact propagates unchanged with no observed events', () => {
  const boom = new TypeError('boom');
  const out = capture(() => cmdKnowledge({
    parsedArgs: { _: ['impact'], base: 'main' }, root: 'ROOT', repoRoot: 'REPO', output: () => {},
    impact: () => { throw boom; },
  }));
  assert.equal(out.error, boom);
  assert.ok(!(out.error instanceof EngineDie));
  assert.deepEqual(out.events, []);
});

test('cmdKnowledge falls back to the state defaults for root and repoRoot', () => {
  let rootSeen; let repoRootSeen;
  capture(() => cmdKnowledge({
    parsedArgs: { _: ['impact'], base: 'main' }, output: () => {},
    impact: (root, repoRoot) => {
      rootSeen = root; repoRootSeen = repoRoot;
      return { ...okResult(), areas: [], ownerlessAreas: [], unlinkedPaths: [], changes: [],
        findings: [], documents: [], owners: [] };
    },
  }));
  assert.equal(typeof rootSeen, 'string');
  assert.ok(rootSeen.length > 0, 'root must default to the state AGENTS_ROOT');
  assert.equal(typeof repoRootSeen, 'string');
  assert.ok(repoRootSeen.length > 0, 'repoRoot must default to the state projectDir');
});

test('dispatchCommand routes knowledge impact through deps with the parsed args only', () => {
  assert.equal(typeof defaultDispatchDeps.cmdKnowledge, 'function');
  let called = 0;
  let seen = null;
  const deps = { ...defaultDispatchDeps, cmdKnowledge: (options) => { called += 1; seen = options; return 'routed'; } };
  const routed = dispatchCommand('knowledge', 'impact', { _: ['impact'], base: 'main' },
    { deps, caller: { agent: null, via: 'owner' }, validate: () => {} });
  assert.equal(routed, 'routed');
  assert.equal(called, 1);
  assert.deepEqual(seen, { parsedArgs: { _: ['impact'], base: 'main' } });
});

test('an agent caller is refused the owner-only knowledge impact command', () => {
  let called = 0;
  const deps = { ...defaultDispatchDeps, cmdKnowledge: () => { called += 1; return 'routed'; } };
  const out = dieOf(() => dispatchCommand('knowledge', 'impact', { _: ['impact'], base: 'main' },
    { deps, caller: { agent: 'coord', via: 'env' }, validate: () => {} }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /owner-only/);
  assert.equal(called, 0, 'cmdKnowledge must never run for an agent caller');
});

test('ownerOnlyName and validateCommandFlags gate knowledge impact', () => {
  assert.equal(ownerOnlyName('knowledge', 'impact', {}), 'knowledge impact');
  assert.deepEqual(
    validateCommandFlags('knowledge', 'impact', { _: ['impact'], base: 'main' }),
    { scope: 'knowledge impact', ownFlags: ['base', 'owners', 'sources'] },
  );
  const unknownFlag = dieOf(() => validateCommandFlags('knowledge', 'impact', { _: ['impact'], base: 'main', json: true }));
  assert.equal(unknownFlag.error.code, 1);
  assert.match(unknownFlag.error.message, /Unknown flag --json/);
  assert.match(unknownFlag.error.message, /for "knowledge impact"/);
  const unknownSub = dieOf(() => validateCommandFlags('knowledge', 'bogus', { _: ['bogus'] }));
  assert.equal(unknownSub.error.code, 1);
  assert.match(unknownSub.error.message, /Unknown subcommand "bogus"/);
});
