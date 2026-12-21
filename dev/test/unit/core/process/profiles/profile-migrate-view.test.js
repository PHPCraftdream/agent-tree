// Integration tests for the profile migration wiring in the `migrate` view:
// applyMigration (format 7 and legacy trees), cmdMigrate --check messages,
// cmdMigrate apply output, --rollback of a profile-only record, and the
// read-only collision diagnostics that share the --check path.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-view-');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let view, args, mig;
let realIsProjectGitRepo; // captured before the sandbox override
before(async () => {
  args = await import('../../../../../../skills/agent-new/assets/lib/foundation/state/args.js');
  view = await import('../../../../../../skills/agent-new/assets/lib/views/cold/migrate.js');
  mig = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-migrate.js');
  realIsProjectGitRepo = mig.profileMigrationDeps.isProjectGitRepo;
  mig.profileMigrationDeps.isProjectGitRepo = () => false;
  RECORD = mig.PROFILE_MIGRATION_RECORD_PATH;
});
const A = join(root, '.agents');
const CK = join(A, 'config.ktav');
const LK = join(A, '_meta', 'local.ktav');
const FENCE = join(A, '_meta', 'config.json');
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const reset = () => { rmSync(A, { recursive: true, force: true }); rmSync(CK, { force: true }); };
const git = (argv) => spawnSync('git', argv, { cwd: root, windowsHide: true });
const seed7 = (local = {}) => { reset(); writeKtavTreeConfig(A, { portable: {}, local }); };
const writeLegacyFence = (cfg) => { reset(); mkdirSync(join(A, '_meta'), { recursive: true }); writeFileSync(FENCE, JSON.stringify(cfg, null, 2) + '\n'); };
const nodePath = (addr) => join(A, ...addr.split('/'), 'node.json');
const agentPath = (addr) => join(A, ...addr.split('/'), 'agent.ktav');
const passportPath = (addr) => join(A, '_meta', ...addr.split('/'), 'passport.json');
const writeNode = (addr, data) => {
  mkdirSync(join(A, ...addr.split('/')), { recursive: true });
  writeFileSync(nodePath(addr), JSON.stringify(data, null, 2) + '\n');
};
const writePassport = (addr, obj) => {
  mkdirSync(join(A, '_meta', ...addr.split('/')), { recursive: true });
  writeFileSync(passportPath(addr), JSON.stringify(obj, null, 2) + '\n');
};
const node1 = () => ({ schema_version: 1, id: UUID, role: 'worker', state: 'active' });
const SETTINGS_PASSPORT = () => ({ address: 'w', children: [], model: 'gpt-x', limits: { depth_max: 1 }, sessions: { main: { id: 's1', state: 'active', backend: 'claude' } } });
let RECORD; // set after the module import (path comes from profile-migrate.js)
const phaseOf = () => (existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, 'utf8')).phase : null);

// capture console output for the cmdMigrate assertions
function capture(fn) {
  const origLog = console.log;
  const logs = [];
  console.log = (...p) => logs.push(p.join(' '));
  try { fn(); } finally { console.log = origLog; }
  return logs;
}

test('applyMigration runs the profile migration on a format-7 tree and reports it', () => {
  seed7();
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  writeNode('plain', node1());
  const result = view.applyMigration();
  assert.deepEqual([result.from, result.to, result.steps.length, result.resumed], [7, 7, 0, false]);
  assert.equal(result.profile.migrated, true);
  assert.equal(result.profile.resumed, false);
  assert.equal(existsSync(nodePath('w')), false);
  assert.equal(existsSync(agentPath('w')), true);
  assert.equal(existsSync(agentPath('plain')), true);
  assert.equal(readFileSync(LK, 'utf8').includes('gpt-x'), true);
  assert.equal(phaseOf(), 'complete');
  // nothing left to do afterwards
  const again = view.applyMigration();
  assert.deepEqual([again.from, again.to, again.steps.length], [7, 7, 0]);
  assert.equal(again.profile, undefined);
});

test('applyMigration migrates a legacy tree and its profiles in the same run', () => {
  writeLegacyFence({ format_version: 6, depth_max: 3, prompt_retention: 'off' });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  const result = view.applyMigration();
  assert.equal(result.to, 7);
  assert.equal(result.steps.length > 0, true);
  assert.equal(result.profile.migrated, true);
  assert.equal(existsSync(CK), true);
  assert.equal(existsSync(nodePath('w')), false);
  assert.equal(readFileSync(LK, 'utf8').includes('gpt-x'), true);
});

test('cmdMigrate --check reports a needed profile migration and resume/rollback states', () => {
  args.args.check = true; args.args.rollback = undefined;
  try {
    seed7();
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    assert.throws(() => view.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 1
      && /migration needed: portable profiles and local activation need migration to Ktav: w; run "migrate"/.test(e.message));
    // in_progress record demands resume
    const realWrite = mig.profileMigrationDeps.writeText;
    mig.profileMigrationDeps.writeText = (p, t, o) => {
      if (p === mig.PROFILE_MIGRATION_SNAPSHOT_PATH) return realWrite(p, t, o);
      if (String(t).includes('"complete"')) throw new Error('injected');
      return realWrite(p, t, o);
    };
    assert.throws(() => mig.applyProfileMigration(), /injected/);
    mig.profileMigrationDeps.writeText = realWrite;
    assert.equal(phaseOf(), 'in_progress');
    assert.throws(() => view.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 1
      && /migration needed: an interrupted profile migration record is still in progress; run "migrate"/.test(e.message));
    // rolling_back record points at --rollback
    const rec = JSON.parse(readFileSync(RECORD, 'utf8'));
    rec.phase = 'rolling_back';
    writeFileSync(RECORD, JSON.stringify(rec, null, 2) + '\n');
    assert.throws(() => view.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 1
      && /a profile migration rollback is still in progress; run "migrate --rollback"/.test(e.message));
    // a clean format-7 tree with no profile work is up to date
    seed7();
    const logs = capture(() => view.cmdMigrate());
    assert.ok(logs.some((l) => /up to date: no migration needed/.test(l)));
  } finally {
    args.args.check = undefined; args.args.rollback = undefined;
  }
});

test('cmdMigrate prints the migrated-profile line and never a misleading "nothing to migrate"', () => {
  args.args.check = undefined; args.args.rollback = undefined;
  try {
    seed7();
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    let logs = capture(() => view.cmdMigrate());
    assert.ok(logs.some((l) => /migrated portable profiles and local activation to Ktav/.test(l)));
    assert.ok(!logs.some((l) => /nothing to migrate/.test(l)));
    // resuming an interrupted profile migration prints its own line
    seed7({ depth_max: 2 });
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    const realWrite = mig.profileMigrationDeps.writeText;
    mig.profileMigrationDeps.writeText = (p, t, o) => {
      if (String(t).includes('"complete"')) throw new Error('injected');
      return realWrite(p, t, o);
    };
    assert.throws(() => mig.applyProfileMigration(), /injected/);
    mig.profileMigrationDeps.writeText = realWrite;
    logs = capture(() => view.cmdMigrate());
    assert.ok(logs.some((l) => /completed interrupted profile migration/.test(l)));
    assert.ok(!logs.some((l) => /completed interrupted settings migration/.test(l)));
    // a clean tree still reports "nothing to migrate"
    seed7();
    logs = capture(() => view.cmdMigrate());
    assert.ok(logs.some((l) => /nothing to migrate/.test(l)));
  } finally {
    args.args.check = undefined; args.args.rollback = undefined;
  }
});

test('cmdMigrate --rollback rolls a profile-only record back without touching settings rollback', () => {
  args.args.check = undefined; args.args.rollback = true;
  const origLog = console.log;
  const logs = [];
  console.log = (...p) => logs.push(p.join(' '));
  try {
    seed7({ depth_max: 2 });
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    const originalNode = readFileSync(nodePath('w'), 'utf8');
    const originalLocal = readFileSync(LK, 'utf8');
    mig.applyProfileMigration();
    view.cmdMigrate();
    assert.ok(logs.some((l) => /rolled back profile migration \(profiles\/local settings restored\)/.test(l)));
    assert.ok(!logs.some((l) => /settings rollback|already complete/.test(l)));
    assert.equal(readFileSync(nodePath('w'), 'utf8'), originalNode);
    assert.equal(readFileSync(LK, 'utf8'), originalLocal);
    assert.equal(phaseOf(), 'rolled_back');
    // second --rollback reports "already complete"
    logs.length = 0;
    view.cmdMigrate();
    assert.ok(logs.some((l) => /profile migration rollback is already complete/.test(l)));
    assert.ok(!logs.some((l) => /rolled back profile migration/.test(l)));
  } finally {
    args.args.rollback = undefined;
    console.log = origLog;
  }
});

test('--check prints collision diagnostics for root-name, service-path, and child-name collisions', () => {
  args.args.check = true; args.args.rollback = undefined;
  const origLog = console.log;
  const logs = [];
  console.log = (...p) => logs.push(p.join(' '));
  try {
    seed7();
    writePassport('cost-journal.jsonl', { address: 'cost-journal.jsonl' }); // root-name collision
    writePassport('svc/_meta', { address: 'svc/_meta' }); // service-path collision
    writePassport('svc/notes', { address: 'svc/notes' }); // child-name collision
    assert.throws(() => view.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 1
      && /path-name collision\(s\) found: 3 existing node address/.test(e.message));
    assert.ok(logs.some((l) => /root-name collision: node "cost-journal\.jsonl" uses reserved root name/.test(l)));
    assert.ok(logs.some((l) => /service-path collision: node "svc\/_meta" uses reserved service path "_meta"/.test(l)));
    assert.ok(logs.some((l) => /child-name collision: node "svc\/notes" uses the parent cell's reserved path "svc\/notes"/.test(l)));
  } finally {
    args.args.check = undefined; args.args.rollback = undefined;
    console.log = origLog;
  }
});

test('migrate refuses format-7 profile migration with exit 7 while a node lock is live', () => {
  seed7();
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  mkdirSync(join(A, '_meta', 'busy', 'locks'), { recursive: true });
  writeFileSync(join(A, '_meta', 'busy', 'passport.json'), JSON.stringify({ address: 'busy', children: [], sessions: {} }) + '\n');
  writeFileSync(join(A, '_meta', 'busy', 'locks', 'main.json'), JSON.stringify({
    started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1`,
  }) + '\n');
  assert.throws(() => view.applyMigration(), (e) => e instanceof EngineDie && e.code === 7 && /node lock\(s\) are live/.test(e.message));
  assert.equal(existsSync(mig.PROFILE_MIGRATION_RECORD_PATH), false);
  assert.equal(existsSync(nodePath('w')), true);
});

test('a completed record refuses new legacy profile work and still reports up to date when clean', () => {
  args.args.check = undefined; args.args.rollback = undefined;
  try {
    seed7();
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    assert.deepEqual(view.applyMigration().profile, { migrated: true, resumed: false });
    assert.deepEqual(mig.previewProfileMigration(), { needed: false, complete: true });
    args.args.check = true;
    let logs = capture(() => view.cmdMigrate());
    assert.ok(logs.some((l) => /up to date: no migration needed/.test(l)));
    args.args.check = undefined;
    // fresh legacy node.json at a new address: fail closed, not "up to date"
    writeNode('extra', node1());
    args.args.check = true;
    assert.throws(() => view.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 1
      && /completed profile migration record exists, but new legacy profiles/.test(e.message));
    args.args.check = undefined;
    assert.throws(() => view.applyMigration(), (e) => e instanceof EngineDie && e.code === 1
      && /completed profile migration record exists, but new legacy profiles/.test(e.message));
    assert.equal(phaseOf(), 'complete');
    assert.equal(existsSync(nodePath('extra')), true);
  } finally {
    args.args.check = undefined; args.args.rollback = undefined;
  }
});

test('real Git privacy: rollback refuses tracked/unignored private profile paths, then restores', () => {
  mig.profileMigrationDeps.isProjectGitRepo = realIsProjectGitRepo;
  try {
    seed7();
    assert.equal(git(['init', '-q']).status, 0);
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    const originalNode = readFileSync(nodePath('w'), 'utf8');
    const originalPassport = readFileSync(passportPath('w'), 'utf8');
    mig.applyProfileMigration();
    assert.equal(phaseOf(), 'complete');
    // engine-maintained .gitignore exists and tracked files exclude private paths
    const ignorePath = join(root, '.gitignore');
    assert.equal(existsSync(ignorePath), true);
    assert.equal(git(['add', '-A', '--', '.agents']).status, 0);
    const tracked = git(['ls-files', '--', '.agents']).stdout.toString();
    // git always prints forward slashes even on Windows
    assert.ok(tracked.includes('.agents/w/agent.ktav'));
    assert.ok(!tracked.includes('local.ktav'));
    assert.ok(!tracked.includes('settings-migration'));
    // tracked record refuses rollback, record untouched
    assert.equal(git(['add', '-f', '--', '.agents/_meta/settings-migration/profiles-record.json']).status, 0);
    assert.throws(() => mig.rollbackProfileMigration(), (e) => e instanceof EngineDie && e.code === 1
      && /profiles-record\.json is tracked in Git/.test(e.message));
    assert.equal(phaseOf(), 'complete');
    assert.equal(git(['rm', '--cached', '-q', '--', '.agents/_meta/settings-migration/profiles-record.json']).status, 0);
    // tracked local.ktav refuses too
    assert.equal(git(['add', '-f', '--', '.agents/_meta/local.ktav']).status, 0);
    assert.throws(() => mig.rollbackProfileMigration(), (e) => e instanceof EngineDie && e.code === 1
      && /local\.ktav is tracked in Git/.test(e.message));
    assert.equal(phaseOf(), 'complete');
    assert.equal(git(['rm', '--cached', '-q', '--', '.agents/_meta/local.ktav']).status, 0);
    // an owner negation unignoring local.ktav refuses the rollback
    writeFileSync(ignorePath, '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)\n'
      + '.agents/_meta/*\n!.agents/_meta/config.json\n!.agents/_meta/local.ktav\n');
    assert.throws(() => mig.rollbackProfileMigration(), (e) => e instanceof EngineDie && e.code === 1
      && /local\.ktav is not ignored by the project git/.test(e.message));
    assert.equal(phaseOf(), 'complete');
    // no .gitignore: the engine rewrites a correct one and rollback succeeds
    rmSync(ignorePath, { force: true });
    assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
    assert.equal(readFileSync(nodePath('w'), 'utf8'), originalNode);
    assert.equal(readFileSync(passportPath('w'), 'utf8'), originalPassport);
    assert.equal(existsSync(agentPath('w')), false);
    assert.equal(phaseOf(), 'rolled_back');
  } finally {
    mig.profileMigrationDeps.isProjectGitRepo = () => false;
    rmSync(join(root, '.git'), { recursive: true, force: true });
    rmSync(join(root, '.gitignore'), { force: true });
  }
});
