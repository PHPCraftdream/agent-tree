// `migrate` — upgrade the on-disk tree format. `--check` only reads.
// Node locks are never taken over: a live one refuses the whole run (exit 7).
import { args, die, existingAddressCollision, TREE_KTAV_FORMAT } from '../../foundation/state.js';
import { walkMeta } from '../../coordination/meta.js';
import { withConfigMutex } from '../../coordination/locks-core.js';
import {
  ENGINE_FORMAT_VERSION, readTreeFormat, migrationPlan, runMigrationStep, treeAddresses, newerTreeMessage,
} from '../../coordination/format.js';
import { lockEntriesReadOnly } from '../locks-display.js';
import {
  previewSettingsMigration, applySettingsMigration, rollbackSettingsMigration, settingsMigrationPending,
  readMigrationRecord, assertSettingsRollbackAllowed,
} from '../../../settings/migrate.js';
import {
  previewProfileMigration, applyProfileMigration, rollbackProfileMigration,
  profileMigrationPending, hasProfileMigrationRecord, readProfileMigrationRecord,
} from '../../work/profiles/profile-migrate.js';
import { parsePortableFields } from '../../../settings/schema.js';
import { refreshProjectGitignore } from '../../foundation/git/repository.js';

// Read-only diagnosis of node addresses that already collide with a reserved
// root/service path name or a parent cell's reserved physical path (a root
// named CONFIG.JSON/_META/.GIT, or a node named notes under its parent, for
// example). Nothing is renamed or changed; the report only names them.
export function childPathCollisions() {
  const found = [];
  for (const address of walkMeta('', 'passport.json')) {
    const collision = existingAddressCollision(address);
    if (collision) found.push({ address, ...collision });
  }
  return found;
}

export function collisionDiagnostic(c) {
  if (c.index === 0) {
    return `root-name collision: node "${c.address}" uses reserved root name "${c.reserved}" (segment "${c.segment}") — read-only diagnosis; nothing was renamed or changed.`;
  }
  if (c.reserved === '_meta') {
    return `service-path collision: node "${c.address}" uses reserved service path "_meta" (segment "${c.segment}") — read-only diagnosis; nothing was renamed or changed.`;
  }
  return `child-name collision: node "${c.address}" uses the parent cell's reserved path "${c.parent}/${c.reserved}" (segment "${c.segment}") — read-only diagnosis; nothing was renamed or changed.`;
}


// (stale is false there too). The cell-level git-suspected-orphan marker is
// stale:true but still means a process may be mutating the cell's files.
export function liveNodeLocks(addresses) {
  const live = [];
  for (const address of addresses) {
    // Read-only: a refused migrate must leave every file where it was.
    for (const row of lockEntriesReadOnly(address)) {
      if (!row.stale || row.gitOrphanSuspected) live.push(`${address} ${row.session} (${row.status})`);
    }
  }
  return live;
}

// Under the tree-wide config mutex: a concurrent `config set` or another
// migrate waits here. Session locks are not taken, so a session that starts
// during the run is not blocked; the steps touch no session state.
export function applyMigration(options = {}) {
  const before = readTreeFormat();
  if (before > ENGINE_FORMAT_VERSION) die(newerTreeMessage(before), 1);
  if (before === ENGINE_FORMAT_VERSION) {
    // Format 7 already, but a settings migration record may be mid-flight
    // (a crash after the fence was written, before the record completed):
    // finish it instead of reporting a no-op. A profile migration record —
    // or a fresh profile plan — triggers the same resume path.
    const profileNeeded = profileMigrationPending() || previewProfileMigration().needed;
    if (!settingsMigrationPending() && !profileNeeded) return { from: before, to: before, steps: [] };
    return withConfigMutex(() => {
      const from = readTreeFormat();
      if (from > ENGINE_FORMAT_VERSION) die(newerTreeMessage(from), 1);
      const checkLocks = () => {
        const addresses = treeAddresses();
        const live = liveNodeLocks(addresses);
        if (live.length) {
          die(`Refused: node lock(s) are live — migrating now could change state under a running session: ${live.join('; ')}. `
            + 'Wait for them to finish (`locks list` shows them), then run migrate again.', 7);
        }
      };
      let settingsResumed = false;
      if (settingsMigrationPending()) {
        checkLocks();
        applySettingsMigration(options);
        settingsResumed = true;
      }
      let profile = null;
      if (profileMigrationPending() || previewProfileMigration().needed) {
        if (!settingsResumed) checkLocks(); // live locks exit 7 before any write
        profile = applyProfileMigration();
      }
      return { from, to: from, steps: [], resumed: settingsResumed || !!profile?.resumed, ...(profile?.migrated ? { profile } : {}) };
    });
  }
  return withConfigMutex(() => {
    const from = readTreeFormat();
    if (from > ENGINE_FORMAT_VERSION) die(newerTreeMessage(from), 1);
    const steps = migrationPlan(from);
    if (!steps.length) return { from, to: from, steps };
    const addresses = treeAddresses();
    const live = liveNodeLocks(addresses);
    if (live.length) {
      die(`Refused: node lock(s) are live — migrating now could change state under a running session: ${live.join('; ')}. `
        + 'Wait for them to finish (`locks list` shows them), then run migrate again.', 7);
    }
    for (const step of steps) runMigrationStep(step, addresses, options);
    // The tree just reached format 7 inside this mutex: legacy portable
    // profiles and passport local settings migrate in the same run.
    let profile = null;
    if (ENGINE_FORMAT_VERSION === TREE_KTAV_FORMAT && (profileMigrationPending() || previewProfileMigration().needed)) {
      profile = applyProfileMigration();
    }
    return { from, to: ENGINE_FORMAT_VERSION, steps, ...(profile?.migrated ? { profile } : {}) };
  });
}

export function cmdMigrate() {
  if ((args.check !== undefined && args.check !== true) || (args.rollback !== undefined && args.rollback !== true)
    || (args.check !== undefined && args.rollback !== undefined)) {
    die('Usage: migrate [--check | --rollback] [--portable <field,...>]', 1);
  }
  if (args.portable === true) {
    die('--portable requires a comma-separated list of: depth_max, fanout_max, budget_usd, hand_worker, cell_commits.', 1);
  }
  if (args.portable !== undefined && args.rollback === true) {
    die('--portable is only valid for migrate and migrate --check.', 1);
  }
  const migrationOptions = args.portable === undefined ? {} : { portableFields: parsePortableFields(args.portable) };
  if (args.rollback === true) {
    return withConfigMutex(() => {
      const addresses = treeAddresses();
      const live = liveNodeLocks(addresses);
      if (live.length) {
        die(`Refused: node lock(s) are live — rolling back now could change state under a running session: ${live.join('; ')}. `
          + 'Wait for them to finish (`locks list` shows them), then run migrate --rollback again.', 7);
      }
      assertSettingsRollbackAllowed();
      let profileRolledBack = false;
      if (hasProfileMigrationRecord()) {
        const profileResult = rollbackProfileMigration();
        profileRolledBack = true;
        if (profileResult.already) console.log('profile migration rollback is already complete');
        else console.log('rolled back profile migration (profiles/local settings restored)');
      }
      if (!profileRolledBack || readMigrationRecord() !== null) {
        const result = rollbackSettingsMigration();
        if (result.already) console.log('settings rollback is already complete');
        else console.log(`rolled back settings migration (tree is no longer format ${ENGINE_FORMAT_VERSION})`);
      }
    });
  }
  if (args.check === true) {
    const tree = readTreeFormat();
    console.log(`tree format: ${tree}`);
    console.log(`engine format: ${ENGINE_FORMAT_VERSION}`);
    if (tree > ENGINE_FORMAT_VERSION) die(newerTreeMessage(tree), 1);
    const collisions = childPathCollisions();
    for (const c of collisions) console.log(collisionDiagnostic(c));
    if (tree === ENGINE_FORMAT_VERSION) {
      if (collisions.length) {
        const onlyChild = collisions.every((c) => c.index > 0 && c.reserved !== '_meta');
        const kind = onlyChild ? 'child-name' : 'path-name';
        die(`${kind} collision(s) found: ${collisions.length} existing node address(es) use a reserved root name, service path, or parent cell's reserved path — nothing was renamed or changed; move or rename them manually before creating more nodes.`, 1);
      }
      if (settingsMigrationPending()) {
        previewSettingsMigration(migrationOptions);
        die('migration needed: an interrupted settings migration record is still in progress; run "migrate"', 1);
      }
      if (hasProfileMigrationRecord() && profileMigrationPending()) {
        const record = readProfileMigrationRecord();
        if (record.phase === 'rolling_back') {
          die('migration needed: a profile migration rollback is still in progress; run "migrate --rollback"', 1);
        }
        die('migration needed: an interrupted profile migration record is still in progress; run "migrate"', 1);
      }
      const profilePreview = previewProfileMigration();
      if (profilePreview.needed) {
        const resumeHint = profilePreview.resume ? ' (an interrupted profile migration will be resumed)' : '';
        die(`migration needed: portable profiles and local activation need migration to Ktav: ${profilePreview.addresses.join(', ')}${resumeHint}; run "migrate"`, 1);
      }
      console.log('up to date: no migration needed');
      return;
    }
    // Read-only validation of the settings move before reporting the plan:
    // an unsupported legacy field or an in-flight record refuses here.
    previewSettingsMigration(migrationOptions);
    const names = migrationPlan(tree).map((step) => step.name).join('; ');
    die(`migration needed: run "migrate" (${names})`, 1);
  }
  const result = applyMigration(migrationOptions);
  if (result.resumed && !result.profile?.resumed) console.log('completed interrupted settings migration');
  if (result.profile?.migrated) {
    console.log(result.profile.resumed ? 'completed interrupted profile migration' : 'migrated portable profiles and local activation to Ktav');
  }
  if (!result.steps.length) {
    if (!result.resumed && !result.profile?.migrated) console.log(`tree format is ${result.to} (engine ${ENGINE_FORMAT_VERSION}): nothing to migrate`);
    return;
  }
  if (result.steps.some((step) => step.from === 5 && step.to === 6)) {
    console.error('Warning: format 5 -> 6 migration changes only _meta/config.json format_version; prompt files, other configuration settings, and Git history remain untouched. Old tracked prompt copies may already exist in Git.');
  }
  console.log(`migrated tree format ${result.from} -> ${result.to}: ${result.steps.map((step) => step.name).join('; ')}`);
  // The format 6 -> 7 step switched the tracked/ignored split: refresh the
  // project .gitignore so the new fence stays committable. No-op when the
  // agents root lies outside the project directory.
  if (result.to >= TREE_KTAV_FORMAT) refreshProjectGitignore();
}
