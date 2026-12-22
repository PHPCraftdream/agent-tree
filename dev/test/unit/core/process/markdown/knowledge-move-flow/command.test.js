// CLI tests for knowledge-command/move-command.js (§9, #92): operand/usage
// refusals, action flag gates, request building, preview/mutation output and
// machine outcomes, domain refusal mapping, state defaults and the
// dispatch/flag-table integration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setOutcomeObserver } from '../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import {
  EngineDie, COMMAND_FLAGS, GLOBAL_FLAGS,
} from '../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import {
  dispatchCommand, defaultDispatchDeps, validateCommandFlags,
} from '../../../../../../../skills/agent-new/assets/commands/dispatch.js';
import { cmdKnowledgeMove, KNOWLEDGE_MOVE_USAGE } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/move-command.js';
import { KnowledgeMoveError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { KnowledgePublicationError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';
import { KnowledgeWriteError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import { MarkdownDocumentError } from '../../../../../../../skills/agent-new/assets/markdown/index.js';
import { MarkdownIndexError } from '../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { PortableMemoryError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import { ID_A, OP_ID, HEX_A, HEX_B, HEX_C } from '../knowledge-move/fixtures.js';

const ROOT = 'ROOT';
const CALLER = { agent: null, via: 'owner' };
const FROM = { area: 'alpha', path: '.agents/alpha/notes/x.md' };
const TO = { area: 'beta', path: '.agents/beta/notes/x.md' };
const CHANGES = [
  { path: '.agents/beta/notes/x.md', action: 'create', role: 'document', revision: HEX_B },
  { path: '.agents/alpha/notes/x.md', action: 'delete', role: 'document', revision: null },
];

function refusal(reason, exit, next) {
  return {
    outcome: 'pre_call_refusal', reason_code: reason, exit_code: exit,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: next,
  };
}

// Installs an outcome observer, runs fn and restores the previous observer.
function capture(fn) {
  const events = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  let value;
  let error;
  try { value = fn(); } catch (caught) { error = caught; } finally { restore(); }
  return {
    value, error, events,
    machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null,
  };
}

function dieOf(fn) {
  const out = capture(fn);
  assert.ok(out.error instanceof EngineDie, `expected EngineDie, got ${String(out.error)}`);
  return out;
}

const previewResult = (overrides = {}) => ({
  version: 1, operation: 'move', action: 'preview', status: 'ready', partial: false,
  operationId: null, planId: HEX_A, id: ID_A, from: FROM, to: TO,
  changes: CHANGES, findings: [], index: null, git: null, error: null, ...overrides,
});

const mutationResult = (action, overrides = {}) => ({
  version: 1, operation: 'move', action, status: 'published', partial: false,
  operationId: OP_ID, planId: HEX_A, id: ID_A, from: FROM, to: TO,
  changes: CHANGES, findings: [],
  index: { status: 'synced', revision: HEX_B, snapshotRevision: HEX_C, error: null },
  git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] },
  error: null, ...overrides,
});

const run = (parsedArgs, handle, overrides = {}) => cmdKnowledgeMove({
  parsedArgs, root: ROOT, caller: CALLER,
  output: () => { throw new Error('output must not run'); },
  handle: handle ?? (() => { throw new Error('handle must not run'); }),
  ...overrides,
});

// --- A. Operands and usage ---------------------------------------------------

test('malformed operands refuse with the usage string and a pre-call refusal', () => {
  for (const parsedArgs of [{ _: [] }, { _: ['move'] }, { _: ['move', 'bogus'] },
    { _: ['move', 'preview', 'extra'] }, {}, { _: ['save'] }]) {
    const out = dieOf(() => run(parsedArgs));
    assert.equal(out.error.code, 1);
    assert.equal(out.error.message, KNOWLEDGE_MOVE_USAGE);
    assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
    assert.ok(out.value === undefined);
  }
});

// --- B. Action flags ---------------------------------------------------------

test('unsupported and unknown action flags are refused before the handler', () => {
  const cases = [
    [{ _: ['move', 'preview'], id: ID_A, to: 'beta', plan: 'x' },
      '--plan is not supported for knowledge move preview'],
    [{ _: ['move', 'resume'], id: 'x', operation: OP_ID }, '--id is not supported for knowledge move resume'],
    [{ _: ['move', 'rollback'], typo: true, operation: OP_ID }, '--typo is not supported for knowledge move rollback'],
  ];
  for (const [parsedArgs, fragment] of cases) {
    const out = dieOf(() => run(parsedArgs));
    assert.equal(out.error.code, 1);
    assert.equal(out.error.message, `Knowledge move refused (invalid_request): ${fragment}`);
    assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
  }
});

test('global flags are accepted for preview and never reach the handler request', () => {
  const calls = [];
  const out = capture(() => run({
    _: ['move', 'preview'], id: ID_A, to: 'beta',
    cwd: '.', 'agents-root': 'R', 'output-format': 'json-v2',
  }, (...args) => { calls.push(args); return previewResult(); }, { output: () => {} }));
  assert.ok(out.error === undefined);
  assert.deepEqual(calls, [['preview', ROOT, CALLER, { id: ID_A, to: 'beta' }]]);
});

test('preview with only global flags and no id is an invalid request', () => {
  const out = dieOf(() => run({ _: ['move', 'preview'], cwd: '.', 'output-format': 'json-v2' }));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, 'Knowledge move refused (invalid_request): --id is required for this operation');
  assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
});

// --- C. Request building -----------------------------------------------------

test('every action builds its exact handler request', () => {
  const cases = [
    [{ _: ['move', 'preview'], id: ID_A, to: 'beta', area: 'alpha' }, { area: 'alpha', id: ID_A, to: 'beta' }],
    [{ _: ['move', 'preview'], id: ID_A, to: 'beta' }, { id: ID_A, to: 'beta' }],
    [{ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, { id: ID_A, to: 'beta', plan: HEX_A }],
    [{ _: ['move', 'resume'], operation: OP_ID }, { operation: OP_ID }],
    [{ _: ['move', 'rollback'], operation: OP_ID }, { operation: OP_ID }],
  ];
  for (const [parsedArgs, request] of cases) {
    const calls = [];
    const result = previewResult({ action: parsedArgs._[1] });
    const out = capture(() => run(parsedArgs, (...args) => { calls.push(args); return result; }, { output: () => {} }));
    assert.ok(out.error === undefined, String(out.error));
    assert.deepEqual(calls, [[parsedArgs._[1], ROOT, CALLER, request]]);
  }
});

test('missing required flags refuse per flag name', () => {
  const cases = [
    [{ _: ['move', 'preview'], id: ID_A }, '--to is required for this operation'],
    [{ _: ['move', 'apply'], id: ID_A, to: 'beta' }, '--plan is required for this operation'],
    [{ _: ['move', 'resume'] }, '--operation is required for this operation'],
    [{ _: ['move', 'rollback'] }, '--operation is required for this operation'],
  ];
  for (const [parsedArgs, fragment] of cases) {
    const out = dieOf(() => run(parsedArgs));
    assert.equal(out.error.code, 1);
    assert.ok(out.error.message.includes(`refused (invalid_request): ${fragment}`), out.error.message);
    assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
  }
});

test('non-string flag values refuse through flagValue', () => {
  for (const name of ['id', 'to', 'plan', 'area']) {
    const out = dieOf(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A, [name]: true }));
    assert.equal(out.error.code, 1);
    assert.ok(out.error.message.includes(`--${name} requires a value`), out.error.message);
    assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
  }
  const resume = dieOf(() => run({ _: ['move', 'resume'], operation: true }));
  assert.ok(resume.error.message.includes('--operation requires a value'), resume.error.message);
  assert.deepEqual(resume.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
});

// --- D. Preview outputs and outcomes -----------------------------------------

test('ready preview emits exact lines with every findingText branch and a success outcome', () => {
  const lines = [];
  const findings = [
    { code: 'link_destination_unsupported', severity: 'error', path: '.agents/alpha/notes/x.md', area: 'alpha',
      detail: 'link destination cannot be recomputed: unrenderable_destination' },
    { code: 'operation_in_progress', severity: 'error', operation: OP_ID,
      detail: 'an unfinished knowledge move exists; resume or roll it back first' },
    { code: 'same_area', severity: 'info', area: 'alpha', detail: 'the destination area is the current area; nothing to move' },
  ];
  const result = previewResult({ findings });
  const out = capture(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => result,
    { output: (line) => lines.push(line) }));
  assert.ok(out.error === undefined, String(out.error));
  assert.deepEqual(lines, [
    `Knowledge move preview: ready (id=${ID_A}, from=alpha, to=beta, plan=${HEX_A})`,
    '  path: .agents/alpha/notes/x.md -> .agents/beta/notes/x.md',
    `  change: create document .agents/beta/notes/x.md (revision=${HEX_B})`,
    '  change: delete document .agents/alpha/notes/x.md (revision=none)',
    '  finding: link_destination_unsupported (error) path=.agents/alpha/notes/x.md area=alpha'
      + ': link destination cannot be recomputed: unrenderable_destination',
    `  finding: operation_in_progress (error) operation=${OP_ID}`
      + ': an unfinished knowledge move exists; resume or roll it back first',
    '  finding: same_area (info) area=alpha: the destination area is the current area; nothing to move',
    '  changes: 2, findings: 3',
  ]);
  assert.equal(out.value, result);
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_move_preview_ready', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

test('blocked preview emits the preview, then dies with a blocked outcome', () => {
  const cases = [
    previewResult({ status: 'blocked', findings: [
      { code: 'destination_conflict', severity: 'error', path: '.agents/beta/notes/x.md', area: 'beta',
        detail: 'the destination path is already occupied' },
    ] }),
    previewResult({ status: 'blocked' }),
  ];
  for (const result of cases) {
    const lines = [];
    const out = dieOf(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => result,
      { output: (line) => lines.push(line) }));
    assert.equal(out.error.code, 1);
    assert.equal(out.error.message, '');
    assert.ok(lines[0].startsWith('Knowledge move preview: blocked'));
    assert.deepEqual(out.machine, {
      outcome: 'success', reason_code: 'knowledge_move_preview_blocked', exit_code: 1,
      work_started: false, partial: false, paid_stage: 'not_started', ids: {},
      safe_next_action: 'resolve_blockers_no_automatic_move', result,
    });
  }
});

test('unchanged preview succeeds with the unchanged reason', () => {
  const result = previewResult({ status: 'unchanged', changes: [] });
  const lines = [];
  const out = capture(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => result,
    { output: (line) => lines.push(line) }));
  assert.ok(out.error === undefined, String(out.error));
  assert.ok(lines[0].startsWith('Knowledge move preview: unchanged'));
  assert.ok(lines.some((line) => line.startsWith('  changes: 0, findings: 0')));
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_move_preview_unchanged', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

// --- E. Mutation outputs and outcomes ----------------------------------------

test('published apply emits stage lines and a success outcome', () => {
  const lines = [];
  const result = mutationResult('apply', {
    git: { policy: 'current', status: 'committed', reason: null, committed: ['.agents/beta/notes/x.md'] },
  });
  const out = capture(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, () => result,
    { output: (line) => lines.push(line) }));
  assert.ok(out.error === undefined, String(out.error));
  assert.deepEqual(lines, [
    `Knowledge move: published (operation=${OP_ID}, id=${ID_A}, from=alpha, to=beta)`,
    `  change: create document .agents/beta/notes/x.md (revision=${HEX_B})`,
    '  change: delete document .agents/alpha/notes/x.md (revision=none)',
    `  index: synced (revision=${HEX_B}, snapshot=${HEX_C}, error=none)`,
    '  git: committed (policy=current, reason=none, committed=.agents/beta/notes/x.md)',
  ]);
  assert.equal(out.value, result);
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_move_apply_published', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

test('partial apply reports the stage errors, dies with exit 1 and a partial outcome', () => {
  const lines = [];
  const result = mutationResult('apply', {
    status: 'partial', partial: true,
    error: { code: 'failed', message: 'git publication failed' },
    index: { status: 'failed', revision: null, snapshotRevision: null, error: { code: 'conflict', message: 'x' } },
    git: { policy: 'current', status: 'failed', reason: 'git publication failed', committed: [] },
  });
  const out = dieOf(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, () => result,
    { output: (line) => lines.push(line) }));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, '');
  assert.ok(lines.some((line) => line === '  error: failed: git publication failed'), lines.join('\n'));
  assert.ok(lines.some((line) => line === '  index: failed (revision=none, snapshot=none, error=conflict: x)'));
  assert.ok(lines.some((line) => line === '  git: failed (policy=current, reason=git publication failed, committed=none)'));
  assert.deepEqual(out.machine, {
    outcome: 'partial', reason_code: 'knowledge_move_apply_partial', exit_code: 1,
    work_started: false, partial: true, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_partial_result_no_automatic_retry', result,
  });
});

test('a status partial result is partial even with partial false', () => {
  const result = mutationResult('apply', { status: 'partial', partial: false });
  const out = dieOf(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, () => result,
    { output: () => {} }));
  assert.deepEqual(out.machine, {
    outcome: 'partial', reason_code: 'knowledge_move_apply_partial', exit_code: 1,
    work_started: false, partial: true, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_partial_result_no_automatic_retry', result,
  });
});

test('unchanged apply prints header and changes only, with a success outcome', () => {
  const lines = [];
  const result = mutationResult('apply', { status: 'unchanged', operationId: null, index: null, git: null, error: null });
  const out = capture(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, () => result,
    { output: (line) => lines.push(line) }));
  assert.ok(out.error === undefined, String(out.error));
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('Knowledge move: unchanged (operation=null,'));
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'knowledge_move_apply_unchanged', exit_code: 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'none', result,
  });
});

test('resume and rollback use their own labels and reasons', () => {
  const resumeLines = [];
  const resume = capture(() => run({ _: ['move', 'resume'], operation: OP_ID }, () => mutationResult('resume'),
    { output: (line) => resumeLines.push(line) }));
  assert.ok(resumeLines[0].startsWith(`Knowledge move resume: published (operation=${OP_ID}`));
  assert.equal(resume.machine.reason_code, 'knowledge_move_resume_published');
  assert.equal(resume.machine.exit_code, 0);
  const rollbackLines = [];
  const rollback = capture(() => run({ _: ['move', 'rollback'], operation: OP_ID },
    () => mutationResult('rollback', { status: 'rolled_back' }),
    { output: (line) => rollbackLines.push(line) }));
  assert.ok(rollbackLines[0].startsWith(`Knowledge move rollback: rolled_back (operation=${OP_ID}`));
  assert.equal(rollback.machine.reason_code, 'knowledge_move_rollback_rolled_back');
});

test('formatError renders undefined and null stage errors as none', () => {
  const lines = [];
  const result = mutationResult('apply', {
    index: { status: 'synced', revision: null, snapshotRevision: null },
    git: { policy: 'off', status: 'skipped', reason: null, committed: [] },
  });
  const out = capture(() => run({ _: ['move', 'apply'], id: ID_A, to: 'beta', plan: HEX_A }, () => result,
    { output: (line) => lines.push(line) }));
  assert.ok(out.error === undefined, String(out.error));
  assert.ok(lines.some((line) => line.endsWith('error=none)')), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('  git: skipped (policy=off, reason=none')));
});

// --- F. Domain refusals ------------------------------------------------------

test('KnowledgeMoveError codes map through the next-action table', () => {
  const cases = [
    ['stale_plan', 1, 'retry_from_start'],
    ['publication_locked', 7, 'retry_from_start'],
    ['blockers_present', 1, 'resolve_blockers_no_automatic_move'],
    ['invalid_target', 1, 'correct_request'],
    ['ambiguous_navigation_markup', 1, 'correct_request'],
    ['unknown_operation', 1, 'inspect_state_no_retry'],
  ];
  for (const [code, exit, next] of cases) {
    const out = dieOf(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' },
      () => { throw new KnowledgeMoveError(code, 'stale'); }));
    assert.equal(out.error.code, exit);
    assert.equal(out.error.message, `Knowledge move refused (${code}): stale`);
    assert.deepEqual(out.machine, refusal(`knowledge_move_${code}`, exit, next));
  }
});

test('every other domain error class maps to a knowledge_move refusal', () => {
  const cases = [
    [new KnowledgePublicationError('unsafe_path', 'a'), 'knowledge_move_unsafe_path'],
    [new KnowledgeWriteError('invalid_request', 'b'), 'knowledge_move_invalid_request'],
    [new MarkdownDocumentError('invalid_metadata', 'c'), 'knowledge_move_invalid_metadata'],
    [new MarkdownIndexError('invalid_path', 'd'), 'knowledge_move_invalid_path'],
    [new PortableMemoryError('incomplete_scan', 'e'), 'knowledge_move_incomplete_scan'],
  ];
  for (const [error, reason] of cases) {
    const out = dieOf(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => { throw error; }));
    assert.ok(out.error instanceof EngineDie);
    assert.ok(out.machine !== null, `no machine outcome for ${reason}`);
    assert.equal(out.machine.reason_code, reason);
    assert.equal(out.machine.outcome, 'pre_call_refusal');
  }
});

test('a non-domain error propagates unchanged with no outcome event', () => {
  assert.throws(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => { throw new Error('bug'); }), /bug/);
  const out = capture(() => run({ _: ['move', 'preview'], id: ID_A, to: 'beta' }, () => { throw new TypeError('bug'); }));
  assert.ok(!(out.error instanceof EngineDie));
  assert.equal(out.error.message, 'bug');
  assert.deepEqual(out.events, []);
});

// --- G. Defaults -------------------------------------------------------------

test('root, caller and handler default to the state-derived values and the real service', () => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-move-cli-'));
  try {
    const lines = [];
    const out = dieOf(() => cmdKnowledgeMove({
      parsedArgs: { _: ['move', 'preview'], id: 'nope', to: 'beta', area: 'alpha' },
      root, output: (line) => lines.push(line),
    }));
    assert.equal(out.error.code, 1);
    assert.equal(out.error.message,
      'Knowledge move refused (invalid_request): request.id must be a document id (doc-<uuid>)');
    assert.deepEqual(lines, []);
    assert.deepEqual(out.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
    const bare = dieOf(() => cmdKnowledgeMove());
    assert.equal(bare.error.code, 1);
    assert.equal(bare.error.message, KNOWLEDGE_MOVE_USAGE);
    assert.deepEqual(bare.machine, refusal('knowledge_move_invalid_request', 1, 'correct_request'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- H. Dispatch and flag-table integration ----------------------------------

test('dispatchCommand routes knowledge move with exact dep shapes', () => {
  const calls = [];
  const result = dispatchCommand('knowledge', 'move', { _: ['move', 'preview'] }, {
    deps: { ...defaultDispatchDeps, cmdKnowledgeMove: (args) => { calls.push(args); return 'routed'; } },
    caller: CALLER,
  });
  assert.equal(result, 'routed');
  assert.deepEqual(calls, [{ parsedArgs: { _: ['move', 'preview'] }, caller: CALLER }]);
  assert.equal(typeof defaultDispatchDeps.cmdKnowledgeMove, 'function');
});

test('the knowledge move flag table matches the CLI action flags', () => {
  assert.deepEqual(COMMAND_FLAGS.knowledge.move, ['area', 'id', 'to', 'plan', 'operation']);
  assert.deepEqual(
    validateCommandFlags('knowledge', 'move', {
      _: ['move', 'preview'], area: 'a', id: ID_A, to: 'b', plan: HEX_A, operation: OP_ID,
    }),
    { scope: 'knowledge move', ownFlags: COMMAND_FLAGS.knowledge.move });
});

test('the dispatcher refuses unknown move flags before cmdKnowledgeMove runs', () => {
  assert.throws(() => dispatchCommand('knowledge', 'move', { _: ['move', 'preview'], typo: true }, {
    deps: { ...defaultDispatchDeps }, caller: { agent: null },
  }), (error) => error instanceof EngineDie && error.message.includes('Unknown flag --typo for "knowledge move"'));
});

test('knowledge move is routed to cmdKnowledgeMove, never to cmdKnowledgeWrite', () => {
  const result = dispatchCommand('knowledge', 'move', { _: ['move', 'preview'] }, {
    deps: {
      ...defaultDispatchDeps,
      cmdKnowledgeWrite: () => { throw new Error('must not route to write'); },
      cmdKnowledgeMove: () => 'm',
    },
    caller: { agent: null },
  });
  assert.equal(result, 'm');
});
