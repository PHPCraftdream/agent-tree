// Unit tests for repository.js's format-7 seams: cellCommitsMode over the
// Ktav layers, and the project .gitignore maintenance switching between the
// legacy and Ktav meta rules.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';

const project = sandbox('agent-tree-ktav-repo-');
const A = join(project, '.agents');
process.argv = [process.execPath, 'unit', 'status', '--cwd', project, '--agents-root', A];

let repository, meta;
before(async () => {
  meta = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta.js');
  repository = await import('../../../../../../skills/agent-new/assets/lib/foundation/git/repository.js');
});
const CK = join(A, 'config.ktav');
const LK = join(A, '_meta', 'local.ktav');
const FENCE = join(A, '_meta', 'config.json');
const GITIGNORE = join(project, '.gitignore');
const reset = () => { rmSync(A, { recursive: true, force: true }); rmSync(GITIGNORE, { force: true }); };
const newTree = () => { reset(); meta.writeConfig({}); };
const rules = () => readFileSync(GITIGNORE, 'utf8').split('\n').filter((l) => l === '.agents/_meta/' || l === '.agents/_meta/*' || l === '!.agents/_meta/config.json');

test('cellCommitsMode reads the portable layer, the local override and fails safe', () => {
  reset();
  meta.writeConfig({ cell_commits: 'task' });
  assert.equal(repository.cellCommitsMode(), 'task');
  meta.writeConfig({});
  assert.equal(repository.cellCommitsMode(), 'current'); // default on a new tree
  // private local override wins
  mkdirSync(join(A, '_meta'), { recursive: true });
  writeFileSync(LK, 'cell_commits: off\n');
  assert.equal(repository.cellCommitsMode(), 'off');
  // an unreadable local layer counts as off, reported once per process
  writeFileSync(LK, 'bogus_local: 1\n');
  repository.resetGitNotes();
  const origError = console.error;
  const notes = [];
  console.error = (...parts) => notes.push(parts.join(' '));
  try { assert.equal(repository.cellCommitsMode(), 'off'); } finally { console.error = origError; }
  assert.ok(notes.some((n) => /cannot be read/.test(n)));
});

test('ensureProjectGitignore writes Ktav rules for a format 7 tree, idempotently, preserving owner text', () => {
  newTree();
  writeFileSync(GITIGNORE, '# mine\n');
  repository.ensureProjectGitignore();
  const text = readFileSync(GITIGNORE, 'utf8');
  assert.ok(text.startsWith('# mine\n'));
  assert.deepEqual(rules(), ['.agents/_meta/*', '!.agents/_meta/config.json']);
  const before = readFileSync(GITIGNORE, 'utf8');
  repository.ensureProjectGitignore(); // second call: byte-identical no-op
  assert.equal(readFileSync(GITIGNORE, 'utf8'), before);
  // legacy tree: switching back restores the whole-directory ignore
  rmSync(CK, { force: true });
  rmSync(FENCE, { force: true });
  repository.ensureProjectGitignore();
  assert.deepEqual(rules(), ['.agents/_meta/']);
  assert.ok(readFileSync(GITIGNORE, 'utf8').startsWith('# mine\n'));
});

test('refreshProjectGitignore reports whether the agents root lives inside the project', () => {
  newTree();
  assert.equal(repository.refreshProjectGitignore(), true); // projectDir is the parent of AGENTS_ROOT
  repository.repositoryDeps.projectDir = sandbox('agent-tree-ktav-elsewhere-');
  assert.equal(repository.refreshProjectGitignore(), false);
});
