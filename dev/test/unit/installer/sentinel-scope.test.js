import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  LegacyAgentTree, Ownership, SentinelAgentTree, SetForAgentTree,
  allForClass, classifyContent, isOurs,
} from '../../../../installer/lib/sentinel.js';
import { Scope, SKILL_MANIFEST_LEAF, StrictMissingRootError } from '../../../../installer/lib/scope.js';
import { tempRoot } from '../../helpers/installer/fixtures.js';

test('classifies missing, current, legacy, and foreign content', () => {
  assert.equal(classifyContent(false, null, SetForAgentTree), Ownership.missing);
  assert.equal(classifyContent(true, '', SetForAgentTree), Ownership.foreign);
  assert.equal(classifyContent(true, `body ${SentinelAgentTree}`, SetForAgentTree), Ownership.mine);
  assert.equal(classifyContent(true, `body ${LegacyAgentTree}`, SetForAgentTree), Ownership.legacy);
  assert.equal(classifyContent(true, `${SentinelAgentTree} ${LegacyAgentTree}`, SetForAgentTree), Ownership.legacy);
  assert.equal(classifyContent(true, Buffer.from(LegacyAgentTree), SetForAgentTree), Ownership.legacy);
  assert.equal(classifyContent(true, 'unrelated content', SetForAgentTree), Ownership.foreign);
});

test('checks marker helpers and frozen ownership values', () => {
  assert.equal(isOurs(SentinelAgentTree, SetForAgentTree), true);
  assert.equal(isOurs('foreign', SetForAgentTree), false);
  assert.equal(isOurs(Buffer.from(LegacyAgentTree), SetForAgentTree), true);
  assert.equal(isOurs(Buffer.from('foreign'), SetForAgentTree), false);
  assert.deepEqual(allForClass({ current: '', legacy: ['L'] }), ['L']);
  assert.deepEqual(allForClass({ current: 'C', legacy: [] }), ['C']);
  assert.equal(Object.isFrozen(Ownership), true);
});

test('resolves global and local scope paths and descriptions', (t) => {
  assert.equal(SKILL_MANIFEST_LEAF, 'SKILL.md');
  const global = new Scope({ global: true });
  assert.equal(global.claudeRoot(), join(homedir(), '.claude'));
  assert.equal(global.resolveSkillsDir(), join(homedir(), '.claude', 'skills'));
  assert.equal(global.describe(), 'global (~/.claude/)');

  const local = new Scope();
  assert.equal(local.claudeRoot(), join(process.cwd(), '.claude'));
  assert.match(local.describe(), /local \(/);
  const cwd = join(tempRoot(t), 'project');
  assert.equal(new Scope({ cwd }).claudeRoot(), join(resolve(cwd), '.claude'));
  assert.match(new Scope({ cwd, strict: true }).describe(), /local-strict/);
});

test('strict local scope requires an existing .claude directory', (t) => {
  const root = tempRoot(t);
  const missing = new Scope({ cwd: join(root, 'missing'), strict: true });
  assert.throws(() => missing.claudeRoot(), (error) => {
    assert.ok(error instanceof StrictMissingRootError);
    assert.match(error.message, /refusing to create/);
    return true;
  });

  writeFileSync(join(root, '.claude'), 'not a directory');
  assert.throws(() => new Scope({ cwd: root, strict: true }).claudeRoot(), StrictMissingRootError);
  const existing = join(root, 'existing');
  mkdirSync(join(existing, '.claude'), { recursive: true });
  assert.equal(new Scope({ cwd: existing, strict: true }).claudeRoot(), join(existing, '.claude'));
});
