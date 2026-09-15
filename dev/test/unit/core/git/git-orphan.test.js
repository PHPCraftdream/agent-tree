import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-orphan-'));
process.argv = ['node', 'git-orphan', 'status', '--agents-root', root];
const git = await import('../../../../../skills/agent-new/assets/lib/foundation/git.js');
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

test('primary orphan marker blocks and clears a cell', () => {
  const address = 'a/b';
  git.clearCellGitOrphanSuspected(address);
  const marked = git.markCellGitOrphanSuspected(address, { step: 'test' });
  assert.equal(marked.ok, true);
  assert.equal(git.cellGitOrphanSuspected(address), true);
  assert.deepEqual(git.cellGitOrphanActiveMarkerPaths(address), [git.cellGitOrphanSuspectedPath(address)]);
  assert.throws(() => git.refuseIfCellGitOrphanSuspected(address), (e) => e instanceof git.GitTreeKillUnconfirmedError && e.code === 4);
  git.clearCellGitOrphanSuspected(address);
  assert.equal(git.cellGitOrphanSuspected(address), false);
});

test('fallback marker ownership is strict and legacy compatible', () => {
  const address = 'fallback';
  const primary = git.cellGitOrphanSuspectedPath(address);
  const fallback = git.cellGitOrphanFallbackPath(address);
  assert.equal(git.fallbackMarkerOwnedByHere(address, { agentsRoot: state.AGENTS_ROOT, address }), true);
  assert.equal(git.fallbackMarkerOwnedByHere(address, { agentsRoot: state.AGENTS_ROOT, address: 'other' }), false);
  assert.equal(git.fallbackMarkerOwnedByHere(address, { primaryWriteFailed: true, primaryPath: primary }), true);
  assert.equal(git.fallbackMarkerOwnedByHere(address, { primaryWriteFailed: true, primaryPath: fallback }), false);
  git.clearCellGitOrphanSuspected(address);
});

test('primary failure uses a project scoped fallback sidecar', () => {
  const address = 'fallback-write';
  const parent = join(state.META_ROOT, address);
  mkdirSync(state.META_ROOT, { recursive: true });
  writeFileSync(parent, 'blocking file');
  try {
    const marked = git.markCellGitOrphanSuspected(address, 'fault injection');
    assert.equal(marked.ok, true);
    assert.equal(marked.fallback, true);
    assert.equal(git.cellGitOrphanSuspected(address), true);
    assert.ok(git.cellGitOrphanActiveMarkerPaths(address).includes(marked.path));
  } finally {
    rmSync(parent, { force: true });
    git.clearCellGitOrphanSuspected(address);
  }
});

test('haltIfKillUnconfirmed ignores confirmed kills and throws after marking', () => {
  const address = 'halt';
  git.clearCellGitOrphanSuspected(address);
  assert.doesNotThrow(() => git.haltIfKillUnconfirmed(address, { killConfirmed: true, stderr: '' }, 'test'));
  assert.throws(() => git.haltIfKillUnconfirmed(address, { killConfirmed: false, stderr: 'cause' }, 'test'), (e) => e instanceof git.GitTreeKillUnconfirmedError);
  assert.equal(existsSync(git.cellGitOrphanSuspectedPath(address)), true);
  git.clearCellGitOrphanSuspected(address);
});

test('double marker failure raises the fail-closed marker error', () => {
  const address = 'double-failure';
  const old = { ...git.orphanDeps };
  git.orphanDeps.mkdirSync = () => { throw new Error('primary unavailable'); };
  git.orphanDeps.writeJsonAtomic = () => { throw new Error('fallback unavailable'); };
  try {
    const result = git.markCellGitOrphanSuspected(address, 'fault');
    assert.equal(result.ok, false);
    assert.throws(() => git.haltIfKillUnconfirmed(address, { killConfirmed: false, stderr: '' }, 'test'), (e) => e instanceof git.GitOrphanMarkerUnrecordedError && e.code === 4);
  } finally {
    Object.assign(git.orphanDeps, old);
    git.clearCellGitOrphanSuspected(address);
  }
});
