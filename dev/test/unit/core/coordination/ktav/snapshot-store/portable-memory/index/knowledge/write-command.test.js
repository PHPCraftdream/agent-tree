// CLI tests for knowledge-command/command.js (§8, #91): operand/usage
// refusals, request building through cmdKnowledgeWrite/cmdDecisionRecord,
// success/partial output and machine outcomes, domain refusal mapping,
// unhandled-error propagation, state defaults, the fd0 stdin reader and the
// dispatch/flag-table integration.
import test from 'node:test';
import { ownerOnlyName } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state/caller.js';
import { spawnSync } from 'node:child_process';
import {
  assert, capture, defaultDispatchDeps, dieOf, dispatchCommand, EngineDie,
  refusal, validateCommandFlags,
} from '../../repair/integrity/fixtures.js';
import {
  cmdDecisionRecord, cmdKnowledgeWrite, DECISION_RECORD_USAGE,
  KNOWLEDGE_WRITE_USAGE, readKnowledgeStdin,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/command.js';
import { KnowledgeWriteError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import { KnowledgePublicationError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js';
import { PortableMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import { MarkdownDocumentError } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';
import { MarkdownIndexError } from '../../../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { projectResult, machineResult } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';

const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
const HASH = 'a'.repeat(64);
const ROOT = 'ROOT';
const CALLER = { agent: null, via: 'owner' };

// A valid service publication result. `overrides` replaces whole stages, so a
// partial-result test swaps navigation/index/git wholesale.
const okResult = (overrides = {}) => ({
  version: 1, operation: 'save', status: 'published', partial: false,
  area: 'coord', id: ID_A,
  document: { path: 'coord/notes/a.md', action: 'update', changed: true, published: true, revision: HASH },
  navigation: { path: 'coord/index.md', action: 'none', changed: false, published: false, revision: null, error: null },
  index: { status: 'synced', revision: HASH, snapshotRevision: HASH,
    changes: [{ kind: 'changed', path: 'coord/notes/a.md', id: ID_A, previousId: ID_A }], error: null },
  git: { status: 'committed', policy: 'current', reason: null, committed: ['coord/notes/a.md'] },
  ...overrides,
});

// Spies that refuse to be touched: used where a refusal must happen before
// output, publication or stdin reading.
const noOutput = () => { throw new Error('output must not run'); };
const noPublish = () => { throw new Error('publish must not run'); };
const noStdin = () => { throw new Error('readStdin must not run'); };

// deps factory for the request-building and refusal suites.
function deps(overrides = {}) {
  return { root: ROOT, caller: CALLER, output: () => {}, publish: () => {}, readStdin: () => '', ...overrides };
}

// --- A. Operands and usage --------------------------------------------------

test('malformed operands refuse with the usage string and a pre-call refusal', () => {
  for (const [run, usage, reason] of [
    [(d) => cmdKnowledgeWrite(d), KNOWLEDGE_WRITE_USAGE, 'knowledge_invalid_request'],
    [(d) => cmdDecisionRecord(d), DECISION_RECORD_USAGE, 'decision_invalid_request'],
  ]) {
    for (const parsedArgs of [{ _: [] }, { _: ['bogus'] }, {}, { _: ['save', 'extra'] }, { _: ['record', 'extra'] }]) {
      const out = dieOf(() => run(deps({ parsedArgs, output: noOutput, publish: noPublish, readStdin: noStdin })));
      assert.equal(out.error.code, 1);
      assert.equal(out.error.message, usage);
      assert.deepEqual(out.machine, refusal(reason, 1, 'correct_request'));
    }
  }
});

// --- B. Request building ----------------------------------------------------

test('save with every flag builds the full request and reads the body from stdin', () => {
  const calls = [];
  const result = cmdKnowledgeWrite(deps({
    parsedArgs: {
      _: ['save'], area: 'coord', id: ID_A, key: 'k', kind: 'note',
      'expected-revision': 'null', links: 'a,b', sources: '',
      'superseded-by': 'null', verified: '{"at":"2026-12-21","revision":"git-abc1234","by":"coord"}',
    },
    readStdin: () => '# Body\r\n',
    publish: (...args) => { calls.push(args); return okResult(); },
  }));
  assert.deepEqual(calls, [['save', ROOT, CALLER, {
    area: 'coord', id: ID_A, key: 'k', kind: 'note', expectedRevision: null,
    links: ['a', 'b'], sources: [], superseded_by: null,
    verified: { at: '2026-12-21', revision: 'git-abc1234', by: 'coord' }, body: '# Body\r\n',
  }]]);
  assert.equal(result.version, 1);
});

test('save with JSON lists, empty flags and no stdin omits the absent fields only', () => {
  const calls = [];
  cmdKnowledgeWrite(deps({
    parsedArgs: {
      _: ['save'], id: ID_B, links: '["x","y"]', sources: '["src/a.js"]',
      verified: 'null', 'superseded-by': '',
    },
    readStdin: () => '',
    publish: (...args) => { calls.push(args); return okResult({ id: ID_B }); },
  }));
  const [, , , request] = calls[0];
  assert.deepEqual(request, { id: ID_B, links: ['x', 'y'], sources: ['src/a.js'], verified: null, superseded_by: null });
  assert.deepEqual(Object.keys(request).sort(), ['id', 'links', 'sources', 'superseded_by', 'verified']);
});

test('whitespace-only stdin keeps its exact bytes as the body', () => {
  const calls = [];
  cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_B },
    readStdin: () => '  \r\n',
    publish: (...args) => { calls.push(args); return okResult({ id: ID_B }); },
  }));
  assert.deepEqual(calls[0][3], { id: ID_B, body: '  \r\n' });
});

test('revision, superseded-by and verified flag spellings map exactly', () => {
  const run = (extra, verified) => {
    const calls = [];
    cmdKnowledgeWrite(deps({
      parsedArgs: { _: ['save'], id: ID_A, ...extra },
      publish: (...args) => { calls.push(args); return okResult(); },
    }));
    return calls[0][3];
  };
  assert.equal(run({ 'expected-revision': 'null' }).expectedRevision, null);
  assert.equal(run({ 'expected-revision': '' }).expectedRevision, '');
  assert.equal(run({}).expectedRevision, undefined);
  assert.equal(run({ 'superseded-by': 'null' }).superseded_by, null);
  assert.equal(run({ 'superseded-by': '' }).superseded_by, null);
  assert.equal(run({ verified: '' }).verified, null);
  assert.deepEqual(run({ verified: '{"k":1}' }).verified, { k: 1 });
});

test('link builds an exact request and never reads stdin', () => {
  const calls = [];
  cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['link'], area: 'coord', source: ID_A, target: ID_B, 'expected-revision': HASH },
    readStdin: noStdin,
    publish: (...args) => { calls.push(args); return okResult({ operation: 'link' }); },
  }));
  assert.deepEqual(calls[0], ['link', ROOT, CALLER,
    { area: 'coord', source: ID_A, target: ID_B, expectedRevision: HASH }]);
});

test('archive builds an exact request and never reads stdin', () => {
  const calls = [];
  cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['archive'], id: ID_A, 'superseded-by': ID_B, 'expected-revision': 'null' },
    readStdin: noStdin,
    publish: (...args) => { calls.push(args); return okResult({ operation: 'archive' }); },
  }));
  assert.deepEqual(calls[0][3], { id: ID_A, superseded_by: ID_B, expectedRevision: null });
});

test('decision record builds the full request', () => {
  const calls = [];
  cmdDecisionRecord(deps({
    parsedArgs: {
      _: ['record'], area: 'coord', id: ID_B, key: 'adopt', links: '', sources: 'src/a.js',
      'superseded-by': 'null', verified: '{"at":"2026-12-21","revision":"git-abc1234","by":"owner"}',
    },
    readStdin: () => '# D\n',
    publish: (...args) => { calls.push(args); return okResult({ operation: 'decision' }); },
  }));
  assert.deepEqual(calls[0], ['decision', ROOT, CALLER, {
    id: ID_B, key: 'adopt', area: 'coord', links: [], sources: ['src/a.js'],
    superseded_by: null, verified: { at: '2026-12-21', revision: 'git-abc1234', by: 'owner' }, body: '# D\n',
  }]);
});

test('request validation refusals', () => {
  const cases = [
    [{ _: ['save'], id: true }, '--id requires a value', 'knowledge'],
    [{ _: ['save'], id: ID_A, links: 5 }, '--links requires a value', 'knowledge'],
    [{ _: ['save'] }, '--id is required for this operation', 'knowledge'],
    [{ _: ['link'], target: ID_B }, '--source is required for this operation', 'knowledge'],
    [{ _: ['link'], source: ID_A }, '--target is required for this operation', 'knowledge'],
    [{ _: ['archive'], id: ID_A }, '--superseded-by is required for knowledge archive', 'knowledge'],
    [{ _: ['record'], id: ID_A }, '--key is required for this operation', 'decision'],
    [{ _: ['record'], key: 'k' }, '--id is required for this operation', 'decision'],
    [{ _: ['save'], id: ID_A, links: '[bad' }, '--links must be a JSON array', 'knowledge'],
    [{ _: ['save'], id: ID_A, links: '[1]' }, '--links must be a JSON array', 'knowledge'],
    [{ _: ['save'], id: ID_A, verified: '{bad' }, '--verified must be a JSON object or null', 'knowledge'],
    [{ _: ['save'], id: ID_A, verified: '123' }, '--verified must be a JSON object or null', 'knowledge'],
    [{ _: ['save'], id: ID_A, verified: '[]' }, '--verified must be a JSON object or null', 'knowledge'],
    [{ _: ['save'], id: ID_A, kind: 'note' }, 'stdin body must be a string', 'knowledge'],
    [{ _: ['record'], id: ID_A, key: 'k' }, 'stdin body must be a string', 'decision'],
  ];
  for (const [parsedArgs, fragment, prefix] of cases) {
    const readStdin = fragment === 'stdin body must be a string' ? () => 5 : noStdin;
    const out = dieOf(() => (prefix === 'knowledge' ? cmdKnowledgeWrite : cmdDecisionRecord)(
      deps({ parsedArgs, output: noOutput, publish: noPublish, readStdin })));
    assert.equal(out.error.code, 1);
    assert.ok(out.error.message.includes(`refused (invalid_request): ${fragment}`), out.error.message);
    assert.deepEqual(out.machine, refusal(`${prefix}_invalid_request`, 1, 'correct_request'));
  }
});

test('an empty --expected-revision string is passed through unchanged to publish', () => {
  const calls = [];
  cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_A, 'expected-revision': '' },
    publish: (...args) => { calls.push(args); return okResult(); },
  }));
  assert.equal(calls[0][3].expectedRevision, '');
});

// --- C. Outputs and outcomes ------------------------------------------------

test('published save emits the exact five output lines and a success outcome', () => {
  const lines = [];
  const result = okResult();
  const out = capture(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_A },
    output: (line) => lines.push(line),
    publish: () => result,
  })));
  assert.deepEqual(lines, [
    `Knowledge save: published (area=coord, id=${ID_A})`,
    `  document: update coord/notes/a.md (changed=true, published=true, revision=${HASH})`,
    '  navigation: none coord/index.md (changed=false, published=false, revision=none, error=none)',
    `  index: synced (revision=${HASH}, snapshot=${HASH}, changes=1, error=none)`,
    `  git: committed (policy=current, reason=none, committed=coord/notes/a.md)`,
  ]);
  assert.equal(out.value, result);
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_save_published', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

test('unchanged link and archive success reasons', () => {
  const lines = [];
  const result = okResult({ operation: 'link', status: 'unchanged',
    document: { path: 'coord/l.md', action: 'none', changed: false, published: false, revision: null } });
  const out = capture(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['link'], source: ID_A, target: ID_B },
    output: (line) => lines.push(line),
    publish: () => result,
  })));
  assert.ok(lines[0].startsWith('Knowledge link: unchanged'));
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_link_unchanged', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });

  const archive = capture(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['archive'], id: ID_A, 'superseded-by': ID_B },
    output: () => {},
    publish: () => okResult({ operation: 'archive', status: 'published', id: ID_A, partial: false }),
  })));
  assert.equal(archive.machine.reason_code, 'knowledge_archive_published');
  assert.equal(archive.machine.exit_code, 0);
});

test('published decision record uses the decision reason and header', () => {
  const lines = [];
  const out = capture(() => cmdDecisionRecord(deps({
    parsedArgs: { _: ['record'], id: ID_B, key: 'adopt' },
    output: (line) => lines.push(line),
    publish: () => okResult({ operation: 'decision', id: ID_B }),
  })));
  assert.ok(lines[0].startsWith('Decision record: published'));
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'decision_record_published', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result: out.machine.result,
  });
});

test('a partial result prints the stage errors and dies with a partial outcome', () => {
  const lines = [];
  const result = okResult({
    status: 'partial', partial: true,
    navigation: { path: 'coord/index.md', action: 'none', changed: false, published: false, revision: null,
      error: { code: 'nav_fail', message: 'boom' } },
    index: { status: 'failed', revision: null, snapshotRevision: null, changes: [],
      error: { code: 'idx_fail', message: 'bad' } },
    git: { status: 'committed', policy: 'current', reason: 'blocked', committed: ['coord/a.md', 'coord/b.md'] },
  });
  const out = dieOf(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_A },
    output: (line) => lines.push(line),
    publish: () => result,
  })));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, '');
  assert.ok(lines.some((line) => line.includes('nav_fail: boom')));
  assert.ok(lines.some((line) => line.includes('idx_fail: bad')));
  assert.ok(lines.some((line) => line.includes('committed=coord/a.md, coord/b.md')));
  assert.deepEqual(out.machine, {
    outcome: 'partial', reason_code: 'knowledge_save_partial', exit_code: 1,
    work_started: false, partial: true, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_partial_result_no_automatic_retry', result,
  });

  // A published result with partial:false takes the success branch instead.
  const clean = capture(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_A },
    output: () => {},
    publish: () => okResult({ status: 'published', partial: false }),
  })));
  assert.equal(clean.machine.outcome, 'success');
});

// --- D. Domain refusals and unhandled errors --------------------------------

test('domain errors map to refusals with their table entries', () => {
  const cases = [
    [KnowledgePublicationError, 'publication_locked', 7, 'retry_from_start'],
    [KnowledgePublicationError, 'stale_write', 1, 'retry_from_start'],
    [KnowledgeWriteError, 'revision_conflict', 1, 'retry_from_start'],
    [MarkdownDocumentError, 'invalid_metadata', 1, 'correct_request'],
    [MarkdownIndexError, 'invalid_path', 1, 'correct_request'],
    [PortableMemoryError, 'conflict', 1, 'inspect_state_no_retry'],
    [KnowledgePublicationError, 'forbidden', 1, 'inspect_state_no_retry'],
  ];
  for (const [kind, code, exit, nextAction] of cases) {
    const lines = [];
    const out = dieOf(() => cmdKnowledgeWrite(deps({
      parsedArgs: { _: ['save'], id: ID_A },
      output: (line) => lines.push(line),
      publish: () => { throw new kind(code, 'detail message'); },
    })));
    assert.equal(out.error.code, exit);
    assert.equal(out.error.message, `Knowledge save refused (${code}): detail message`);
    assert.deepEqual(lines, []);
    assert.deepEqual(out.machine, refusal(`knowledge_${code}`, exit, nextAction));
  }
});

test('decision record refusals use the decision label and reason prefix', () => {
  const lines = [];
  const out = dieOf(() => cmdDecisionRecord(deps({
    parsedArgs: { _: ['record'], id: ID_B, key: 'adopt' },
    output: (line) => lines.push(line),
    publish: () => { throw new PortableMemoryError('target_not_found', 'no target'); },
  })));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, 'Decision record refused (target_not_found): no target');
  assert.deepEqual(lines, []);
  assert.deepEqual(out.machine, refusal('decision_target_not_found', 1, 'correct_request'));
});

test('a non-domain error propagates unchanged with no outcome event', () => {
  const out = capture(() => cmdKnowledgeWrite(deps({
    parsedArgs: { _: ['save'], id: ID_A },
    publish: () => { throw new TypeError('bug'); },
  })));
  assert.ok(out.error instanceof TypeError);
  assert.equal(out.error.message, 'bug');
  assert.deepEqual(out.events, []);
});

// --- E. Defaults and stdin --------------------------------------------------

test('root and caller default to the state-derived values', () => {
  const calls = [];
  cmdKnowledgeWrite({
    parsedArgs: { _: ['save'], id: ID_A }, output: () => {},
    readStdin: () => '', publish: (...args) => { calls.push(args); return okResult(); },
  });
  const [operation, root, caller] = calls[0];
  assert.equal(operation, 'save');
  assert.equal(typeof root, 'string');
  assert.ok(root.length > 0);
  assert.deepEqual(caller, { agent: null, via: 'owner' });

  const decision = [];
  cmdDecisionRecord({
    parsedArgs: { _: ['record'], id: ID_B, key: 'adopt' }, output: () => {},
    readStdin: () => '', publish: (...args) => { decision.push(args); return okResult({ operation: 'decision' }); },
  });
  assert.equal(typeof decision[0][1], 'string');
  assert.deepEqual(decision[0][2], { agent: null, via: 'owner' });
});

test('readKnowledgeStdin reads fd0 untrimmed in a child process', () => {
  assert.equal(typeof readKnowledgeStdin, 'function');
  const url = new URL(
    '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/command.js',
    import.meta.url).href;
  const source = `const { readKnowledgeStdin } = await import(${JSON.stringify(url)}); process.stdout.write(readKnowledgeStdin());`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    input: '  exact\r\n', encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '  exact\r\n');
});

// --- F. Integration ---------------------------------------------------------

test('dispatchCommand routes knowledge and decision with exact dep shapes', () => {
  const agentCaller = { agent: 'coord', via: 'cwd' };
  const calls = [];
  const write = (...args) => { calls.push(['write', ...args]); };
  const impact = (...args) => { calls.push(['impact', ...args]); };
  const decision = (...args) => { calls.push(['decision', ...args]); };
  const parsedSave = { _: ['save'], id: ID_A };
  dispatchCommand('knowledge', undefined, parsedSave, {
    validate: () => {}, caller: agentCaller, deps: { cmdKnowledgeWrite: write },
  });
  dispatchCommand('knowledge', undefined, { _: ['link'] }, {
    validate: () => {}, caller: CALLER, deps: { cmdKnowledgeWrite: write },
  });
  dispatchCommand('knowledge', undefined, { _: ['archive'] }, {
    validate: () => {}, caller: CALLER, deps: { cmdKnowledgeWrite: write },
  });
  dispatchCommand('knowledge', undefined, { _: ['impact'] }, {
    validate: () => {}, caller: CALLER, deps: { cmdKnowledge: impact },
  });
  const parsedRecord = { _: ['record'], id: ID_B, key: 'adopt' };
  dispatchCommand('decision', 'record', parsedRecord, {
    validate: () => {}, caller: agentCaller, deps: { cmdDecisionRecord: decision },
  });
  assert.deepEqual(calls, [
    ['write', { parsedArgs: parsedSave, caller: agentCaller }],
    ['write', { parsedArgs: { _: ['link'] }, caller: CALLER }],
    ['write', { parsedArgs: { _: ['archive'] }, caller: CALLER }],
    ['impact', { parsedArgs: { _: ['impact'] } }],
    ['decision', { parsedArgs: parsedRecord, caller: agentCaller }],
  ]);
  assert.equal(typeof defaultDispatchDeps.cmdKnowledgeWrite, 'function');
  assert.equal(typeof defaultDispatchDeps.cmdDecisionRecord, 'function');
});

test('ownerOnlyName keeps save/link/archive and decision record open to agents', () => {
  assert.equal(ownerOnlyName('knowledge', 'impact', {}), 'knowledge impact');
  assert.equal(ownerOnlyName('knowledge', 'save', {}), null);
  assert.equal(ownerOnlyName('knowledge', undefined, { _: ['impact'] }), 'knowledge impact');
  assert.equal(ownerOnlyName('decision', 'record', {}), null);
});

test('validateCommandFlags knows the knowledge and decision flag tables', () => {
  assert.deepEqual(
    validateCommandFlags('knowledge', 'save', { _: ['save'], area: 'coord', id: ID_A, key: 'k' }),
    { scope: 'knowledge save', ownFlags: ['area', 'id', 'key', 'kind', 'expected-revision', 'links', 'sources', 'superseded-by', 'verified'] });
  assert.deepEqual(
    validateCommandFlags('knowledge', 'link', { _: ['link'], area: 'coord', source: ID_A, target: ID_B }),
    { scope: 'knowledge link', ownFlags: ['area', 'source', 'target', 'expected-revision'] });
  assert.deepEqual(
    validateCommandFlags('knowledge', 'archive', { _: ['archive'], area: 'coord', id: ID_A, 'superseded-by': ID_B }),
    { scope: 'knowledge archive', ownFlags: ['area', 'id', 'superseded-by', 'expected-revision'] });
  assert.deepEqual(
    validateCommandFlags('decision', 'record', { _: ['record'], area: 'coord', id: ID_B, key: 'adopt' }),
    { scope: 'decision record', ownFlags: ['area', 'id', 'key', 'links', 'sources', 'superseded-by', 'verified'] });
  for (const flag of ['path', 'owner']) {
    let thrown = null;
    try { validateCommandFlags('knowledge', 'save', { _: ['save'], area: 'coord', id: ID_A, [flag]: 'x' }); }
    catch (error) { thrown = error; }
    assert.ok(thrown instanceof EngineDie, 'expected EngineDie for an unknown flag');
    assert.ok(thrown.message.includes(`Unknown flag --${flag}`), thrown.message);
  }
});

test('result projections cover the knowledge publication commands', () => {
  const result = okResult();
  assert.deepEqual(projectResult('knowledge save', result), projectKnowledgePublicationShape(result));
  assert.deepEqual(machineResult('knowledge save', { result }), projectKnowledgePublicationShape(result));
  assert.deepEqual(machineResult('decision record', { result: okResult({ operation: 'decision', id: ID_B }) }),
    projectKnowledgePublicationShape(okResult({ operation: 'decision', id: ID_B })));
  assert.equal(projectResult('knowledge save', undefined), undefined);
  assert.equal(machineResult('decision record', {}), undefined);
});

function projectKnowledgePublicationShape(result) {
  return {
    version: 1, operation: result.operation, status: result.status, partial: result.partial,
    area: result.area, id: result.id,
    document: { path: result.document.path, action: result.document.action, changed: result.document.changed,
      published: result.document.published, revision: result.document.revision },
    navigation: { path: result.navigation.path, action: result.navigation.action, changed: result.navigation.changed,
      published: result.navigation.published, revision: result.navigation.revision, error: null },
    index: { status: result.index.status, revision: result.index.revision,
      snapshotRevision: result.index.snapshotRevision,
      changes: result.index.changes.map((row) => ({ kind: row.kind, path: row.path, id: row.id, previousId: row.previousId })),
      error: null },
    git: { policy: result.git.policy, status: result.git.status, reason: result.git.reason, committed: result.git.committed },
  };
}
