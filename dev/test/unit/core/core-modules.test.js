import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseArgs, parseNumberArg, parseBudgetArg, parseLimitFieldValue,
  parseBackendOpts, parseTaskVars, unsafeSegmentReason, isSafeShortName,
  assertValidAddress, assertValidBirthAddress, normalizeSlug, taskFileName, setBackendMalformed,
  clearBackendMalformed, restoreBackendMalformedFlag,
  CHILD_RESERVED_PATHS, reservedChildPathName, reservedRootPathName, childPathCollision,
  existingAddressCollision,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { collisionDiagnostic } from '../../../../skills/agent-new/assets/lib/views/cold/migrate.js';
import { systemPrompt } from '../../../../skills/agent-new/assets/lib/foundation/backend-call.js';
import {
  subtreeCost, subtreeHasUnknownCost, journalEntryTaints,
  budgetCallEstimateUsd, liveReservationCostUsd, nodeLedgerFromJournal,
  failedBirthKnownCost,
} from '../../../../skills/agent-new/assets/lib/coordination/journal.js';
import {
  lockStaleMs, newLockToken, tokenPid, tokenLiveness, tokenOwnerAlive,
} from '../../../../skills/agent-new/assets/lib/coordination/locks-core.js';
import { fallbackMarkerOwnedByHere, cellGitOrphanFallbackPath } from '../../../../skills/agent-new/assets/lib/foundation/git.js';

function throwsCode(fn, code) {
  assert.throws(fn, (e) => e && e.code === code);
}

test('state argument parsers reject missing and invalid values', () => {
  assert.deepEqual(parseArgs(['alpha', '--x', '1', '--flag']), { _: ['alpha'], x: '1', flag: true });
  assert.equal(parseNumberArg('2.5', '--n'), 2.5);
  throwsCode(() => parseNumberArg(true, '--n'), 1);
  throwsCode(() => parseNumberArg(' ', '--n'), 1);
  throwsCode(() => parseNumberArg('Infinity', '--n'), 1);
  assert.equal(parseBudgetArg('unlimited'), null);
  assert.equal(parseBudgetArg('0.5'), 0.5);
  throwsCode(() => parseBudgetArg('-1'), 1);
  assert.equal(parseLimitFieldValue('depth_max', '3', '--depth-max'), 3);
  throwsCode(() => parseLimitFieldValue('depth_max', '1.5', '--depth-max'), 1);
});

test('repeatable key=value flags preserve values and validate task keys', () => {
  assert.deepEqual(parseBackendOpts(['--backend-opt', 'a=1', '--backend-opt', 'b=two']), { a: '1', b: 'two' });
  assert.deepEqual(Object.assign({}, parseTaskVars(['--task-var', 'a_b=value'])), { a_b: 'value' });
  throwsCode(() => parseBackendOpts(['--backend-opt', 'bad']), 1);
  throwsCode(() => parseBackendOpts(['--backend-opt']), 1);
  throwsCode(() => parseTaskVars(['--task-var']), 1);
  throwsCode(() => parseTaskVars(['--task-var', 'Bad=x']), 1);
});

test('address and filename helpers enforce platform-safe names', () => {
  assert.equal(unsafeSegmentReason('CON.txt'), 'reserved Windows device name');
  assert.equal(isSafeShortName('parent'), false);
  assert.equal(isSafeShortName('child_name'), true);
  throwsCode(() => assertValidAddress('ok/_meta/no'), 1);
  assert.equal(normalizeSlug(' Fix me! '), 'fix-me');
  assert.match(taskFileName('unit test'), /^\d{4}-\d{2}-\d{2}-\d{4}-unit-test\.md$/);
});

test('parent-cell reserved child names are case- and Windows-insensitive while roots stay legal', () => {
  assert.deepEqual([...CHILD_RESERVED_PATHS], ['charter.md', 'notes', 'tasks', 'prompts', 'preamble.md', 'node.json', '.git', '.gitignore', 'prompt-journal', 'agent.ktav']);
  for (const name of CHILD_RESERVED_PATHS) {
    assert.equal(reservedChildPathName(name), name);
    assert.equal(reservedChildPathName(name.toUpperCase()), name);
    assert.equal(reservedChildPathName(`${name}.`), name);
  }
  assert.equal(reservedChildPathName('worker'), null);
  assert.equal(childPathCollision('notes'), null, 'a root named notes is safe');
  assert.equal(childPathCollision('notes/child'), null);
  assert.deepEqual(childPathCollision('backend/notes'), { index: 1, parent: 'backend', segment: 'notes', reserved: 'notes' });
  assert.deepEqual(childPathCollision('a/b/Charter.MD'), { index: 2, parent: 'a/b', segment: 'Charter.MD', reserved: 'charter.md' });
  assert.deepEqual(childPathCollision('backend/worker'), null);
  assert.deepEqual(childPathCollision('backend/agent.ktav'), { index: 1, parent: 'backend', segment: 'agent.ktav', reserved: 'agent.ktav' }, 'the child settings file name is reserved inside cells');
  assert.deepEqual(existingAddressCollision('backend/agent.ktav'), { index: 1, parent: 'backend', segment: 'agent.ktav', reserved: 'agent.ktav' });
  assert.deepEqual(existingAddressCollision('CONFIG.KTAV'), { index: 0, parent: '', segment: 'CONFIG.KTAV', reserved: 'config.ktav' }, 'the Ktav settings names are reserved root service files');
  assert.deepEqual(existingAddressCollision('LOCAL.KTAV'), { index: 0, parent: '', segment: 'LOCAL.KTAV', reserved: 'local.ktav' });
  assert.equal(reservedRootPathName('config.ktav'), 'config.ktav');
  assert.equal(reservedRootPathName('local.ktav'), 'local.ktav');
  assert.equal(reservedRootPathName('x/config.ktav'), null, 'only the first segment is a root name');
  assert.deepEqual(childPathCollision('legacy/notes/worker'), { index: 1, parent: 'legacy', segment: 'notes', reserved: 'notes' }, 'a safe final name cannot bypass a collided ancestor');
  assert.deepEqual(existingAddressCollision('legacy/notes/worker'), { index: 1, parent: 'legacy', segment: 'notes', reserved: 'notes' }, 'diagnosis reports the first collided ancestor');
  assert.deepEqual(existingAddressCollision('CONFIG.JSON'), { index: 0, parent: '', segment: 'CONFIG.JSON', reserved: 'config.json' });
  assert.deepEqual(existingAddressCollision('_META'), { index: 0, parent: '', segment: '_META', reserved: '_meta' });
  assert.deepEqual(existingAddressCollision('.GIT'), { index: 0, parent: '', segment: '.GIT', reserved: '.git' });
  assert.deepEqual(existingAddressCollision('a/_META'), { index: 1, parent: 'a', segment: '_META', reserved: '_meta' });
  assert.equal(existingAddressCollision('notes'), null, 'safe root names are not diagnosed');
  assert.equal(existingAddressCollision('.gitignore'), null);
  assert.equal(collisionDiagnostic({ address: 'CONFIG.JSON', index: 0, reserved: 'config.json', segment: 'CONFIG.JSON' }).startsWith('root-name collision:'), true);
  assert.equal(collisionDiagnostic({ address: 'x/_META', index: 1, reserved: '_meta', segment: '_META' }).startsWith('service-path collision:'), true);
  assert.equal(collisionDiagnostic({ address: 'legacy/notes/worker', index: 1, parent: 'legacy', reserved: 'notes', segment: 'notes' }).includes('legacy/notes'), true);

  assert.equal(reservedRootPathName('.GIT'), '.git');
  assert.equal(reservedRootPathName('CONFIG.JSON'), 'config.json');
  assert.equal(reservedRootPathName('.gitignore'), null);
  // Read/path helpers stay case-sensitive/exact so legacy POSIX root cells remain readable.
  for (const legacy of ['.git', '.GIT', 'CONFIG.JSON', 'Preamble.MD', '_META', 'a/_Meta', 'legacy/notes']) {
    assert.doesNotThrow(() => assertValidAddress(legacy), legacy);
  }
  for (const bad of ['_meta', 'config.json', 'a/_meta', 'config.ktav', 'local.ktav']) {
    throwsCode(() => assertValidAddress(bad), 1);
  }
  // Shared birth admission refuses the case-folded/Windows-aware collisions.
  for (const bad of ['.git', '.GIT', 'CONFIG.JSON', 'Preamble.MD', '_meta', '_META', 'a/_Meta', 'backend/notes', 'legacy/notes', 'parent/prompt-journal', 'parent/Prompt-Journal', 'parent/agent.ktav', 'parent/Agent.Ktav', 'config.ktav', 'CONFIG.KTAV', 'local.ktav']) {
    throwsCode(() => assertValidBirthAddress(bad), 1);
  }
  for (const good of ['notes', 'tasks', 'prompts', 'prompt-journal', '_prompt-journal', 'charter.md', 'node.json', '.gitignore', 'legacy/worker', 'x/config.json', 'x/config.ktav', 'x/local.ktav']) {
    assert.doesNotThrow(() => assertValidBirthAddress(good), good);
  }
});

test('malformed backend state setters round-trip their safety signal', async () => {
  clearBackendMalformed();
  const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
  assert.equal(state.backendReturnedMalformed, false);
  setBackendMalformed({ orphanPossible: true });
  assert.equal(state.backendReturnedMalformed, true);
  assert.deepEqual(state.backendMalformedRaw, { orphanPossible: true });
  restoreBackendMalformedFlag(false);
  assert.equal(state.backendReturnedMalformed, false);
});

test('system prompt is one line and includes routing context', () => {
  const prompt = systemPrompt({ role: 'reviewer', address: 'a/b', parent: 'a', children: ['c'], contacts: [{ name: 'd', address: 'x' }] });
  assert.equal(prompt.includes('\n'), false);
  assert.match(prompt, /reviewer/);
  assert.match(prompt, /ASK_SIBLING/);
  assert.match(prompt, /d \(x\)/);
});

test('journal readers compute scoped cost, taint, reservations, and ledgers', () => {
  const entries = [
    { address: 'a', parent: null, call: 'send', settled: true, unknown: false, cost: 2, est: 2 },
    { address: 'a/b', parent: 'a', call: 'birth', settled: true, unknown: true, cost: 0, est: 1 },
    { address: 'a/c', parent: 'a', call: 'birth', settled: false, pending: true, unknown: false, cost: 0, est: 0.5 },
    { address: 'z', parent: null, call: 'birth', settled: true, unknown: false, cost: 3, est: 3 },
  ];
  assert.equal(subtreeCost('a', entries), 2);
  assert.equal(subtreeHasUnknownCost('a', entries), true);
  assert.equal(journalEntryTaints(entries[1], 'a'), true);
  assert.equal(liveReservationCostUsd('a', entries), 0.5);
  assert.equal(budgetCallEstimateUsd('a', entries), 2);
  assert.deepEqual(nodeLedgerFromJournal('a', entries), { cost: 2, calls: 1, unknown: 0 });
  assert.deepEqual(failedBirthKnownCost('a', [{ address: 'a/d', parent: 'a', call: 'birth', settled: true, unknown: false, cost: 4 }], new Set()), { cost: 4, calls: 1 });
});

test('lock identity and stale timeout helpers are conservative', () => {
  const token = newLockToken();
  assert.equal(tokenPid(token), process.pid);
  assert.equal(tokenLiveness(token), 'alive');
  assert.equal(tokenOwnerAlive(token), true);
  assert.equal(tokenLiveness('bad-token'), 'dead');
  assert.equal(lockStaleMs({ timeout_ms: 1000 }) > 1000, true);
  assert.equal(lockStaleMs({}), 25 * 60 * 1000);
});

test('git fallback markers are project and address scoped', () => {
  const address = 'unit/git';
  const path = cellGitOrphanFallbackPath(address);
  assert.match(path, /agent-tree-git-orphan-fallback-[0-9a-f]{32}\.json$/);
  assert.equal(fallbackMarkerOwnedByHere(address, { agentsRoot: path.split('agent-tree-git-orphan-fallback-')[0], address }), false);
  assert.equal(fallbackMarkerOwnedByHere(address, { primaryWriteFailed: true, primaryPath: path.replace(/agent-tree-git-orphan-fallback-.+$/, '') + 'unused' }), false);
});
