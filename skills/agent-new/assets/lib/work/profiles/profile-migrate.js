// Reversible migration of legacy portable profiles (<cell>/node.json) and
// legacy local settings held in passports (_meta/<addr>/passport.json) into
// agent.ktav + local.ktav address sections. Runs AFTER the tree settings are
// format 7 and never touches config.ktav or the format fence. Resumable and
// rollback-able from its own record + snapshot under _meta/settings-migration/.
// Callers hold the config mutex; nothing here locks.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENTS_ROOT, META_ROOT, LOCAL_KTAV_PATH, SETTINGS_MIGRATION_DIR,
} from '../../foundation/state/paths.js';
import { die } from '../../foundation/state/errors.js';
import { settingsMigrationDeps } from '../../../settings/migrate.js';
import {
  sha256, assertPlainDir, assertRegularTarget, lstatOrNull, readRegularText,
  writeTextAtomicSafe, removeRegularFile,
} from '../../../settings/files.js';
import { protectPrivateGitPaths } from '../../../settings/privacy.js';
import {
  buildFreshPlan, planFromSnapshot, profilePaths,
} from './profile-migrate-plan.js';

export const PROFILE_MIGRATION_RECORD_PATH = join(SETTINGS_MIGRATION_DIR, 'profiles-record.json');
export const PROFILE_MIGRATION_SNAPSHOT_PATH = join(SETTINGS_MIGRATION_DIR, 'original-profiles.json');
const PROFILE_MIGRATION_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const RECORD_PHASES = ['in_progress', 'complete', 'rolling_back', 'rolled_back'];
const ROLLBACK_BUSY_MSG = 'Refused: profile migration rollback is in progress; run "migrate --rollback" to finish it first.';

// Injectable seams; the git/privacy methods default to the settings
// migration's implementations so no git logic is duplicated and tests can
// override either layer independently.
export const profileMigrationDeps = {
  writeText: (path, text, opts = {}) => writeTextAtomicSafe(path, text, opts),
  removeFile: (path, what) => removeRegularFile(path, what),
  spawnSync: settingsMigrationDeps.spawnSync,
  isProjectGitRepo: settingsMigrationDeps.isProjectGitRepo,
  gitTracked: settingsMigrationDeps.gitTracked,
  gitIgnored: settingsMigrationDeps.gitIgnored,
  ensureProjectGitignore: settingsMigrationDeps.ensureProjectGitignore,
};

function readProfileRecordText() {
  return readRegularText(PROFILE_MIGRATION_RECORD_PATH, 'the profile migration record');
}

// Parses and shape-validates the record; a corrupt or invalid record is a
// fail-closed refusal (never guessed around).
export function readProfileMigrationRecord() {
  const text = readProfileRecordText();
  if (text === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    die(`Refused: profile migration record is corrupt and cannot be parsed (${PROFILE_MIGRATION_RECORD_PATH}): ${error.message}; `
      + 'resolve _meta/settings-migration/profiles-record.json manually — no migration step will run.', 1);
  }
  const ok = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    && parsed.version === PROFILE_MIGRATION_VERSION
    && RECORD_PHASES.includes(parsed.phase)
    && typeof parsed.snapshot_sha256 === 'string' && HEX64.test(parsed.snapshot_sha256)
    && typeof parsed.plan_sha256 === 'string' && HEX64.test(parsed.plan_sha256);
  if (!ok) {
    die(`Refused: profile migration record at ${PROFILE_MIGRATION_RECORD_PATH} has an invalid shape; `
      + 'resolve _meta/settings-migration/profiles-record.json manually — no migration step will run.', 1);
  }
  return parsed;
}

export function hasProfileMigrationRecord() {
  return lstatOrNull(PROFILE_MIGRATION_RECORD_PATH) !== null;
}

// True while a forward migration or rollback is mid-flight. A corrupt record
// refuses here too (readProfileMigrationRecord dies).
export function profileMigrationPending() {
  const record = readProfileMigrationRecord();
  return !!(record && (record.phase === 'in_progress' || record.phase === 'rolling_back'));
}

// Load + verify the snapshot against the record, then recompute the
// deterministic plan and verify its hash. Fail closed on tamper/absence.
function verifySnapshotAndPlan(record) {
  const snapshotText = readRegularText(PROFILE_MIGRATION_SNAPSHOT_PATH, 'the profile migration snapshot');
  if (snapshotText === null) {
    die(`Refused: the profile migration record exists, but the snapshot at ${PROFILE_MIGRATION_SNAPSHOT_PATH} is missing; `
      + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
  }
  if (sha256(snapshotText) !== record.snapshot_sha256) {
    die('Refused: the saved profile migration snapshot no longer matches the record; refusing to continue.', 1);
  }
  const plan = planFromSnapshot(snapshotText);
  if (plan.planSha !== record.plan_sha256) {
    die('Refused: the recorded profile migration plan no longer matches the snapshot; refusing to continue.', 1);
  }
  return plan;
}

function writeRecord(record) {
  profileMigrationDeps.writeText(PROFILE_MIGRATION_RECORD_PATH, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

function writeSnapshot(text) {
  profileMigrationDeps.writeText(PROFILE_MIGRATION_SNAPSHOT_PATH, text, { mode: 0o600 });
}

function protectPrivatePaths() {
  protectPrivateGitPaths(profileMigrationDeps, [PROFILE_MIGRATION_RECORD_PATH, PROFILE_MIGRATION_SNAPSHOT_PATH, LOCAL_KTAV_PATH]);
}

function ensureMigrationDirs() {
  // A format-7 Ktav tree already guarantees AGENTS_ROOT and META_ROOT exist;
  // assertPlainDir refuses symlinks/non-dirs before anything is written.
  assertPlainDir(AGENTS_ROOT, 'the agents root');
  assertPlainDir(META_ROOT, 'the metadata directory');
  if (!lstatOrNull(SETTINGS_MIGRATION_DIR)) mkdirSync(SETTINGS_MIGRATION_DIR, { recursive: true });
  assertPlainDir(SETTINGS_MIGRATION_DIR, 'the settings migration directory');
}

function currentText(path, what) {
  return readRegularText(path, what);
}

// Each touched file must be in {original, planned, missing} state (nothing
// foreign, nothing past the plan); used by resume and mid-rollback.
function assertTouchedStatesAllowed(plan) {
  const local = currentText(LOCAL_KTAV_PATH, 'local.ktav');
  if (local !== plan.originalLocalText && local !== plan.plannedLocalText) {
    die('Refused: local.ktav changed during an interrupted profile migration; refusing to continue.', 1);
  }
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    const agentText = currentText(agent, `agent.ktav at ${address}`);
    if (agentText !== null && agentText !== entry.agent_text) {
      die(`Refused: agent.ktav at ${address} holds foreign content during an interrupted profile migration; refusing to continue.`, 1);
    }
    // A missing passport is only allowed when BOTH original and planned are
    // null (an absent passport never had local settings to move).
    const expectedPlanned = entry.planned_passport_text ?? entry.passport_text;
    const passportCur = currentText(passport, `passport.json at ${address}`);
    if (passportCur !== entry.passport_text && passportCur !== expectedPlanned) {
      die(`Refused: passport.json at ${address} holds foreign content during an interrupted profile migration; refusing to continue.`, 1);
    }
    if (entry.agent_text !== null) {
      const nodeCur = currentText(node, `node.json at ${address}`);
      if (nodeCur !== null && nodeCur !== entry.node_text) {
        die(`Refused: node.json at ${address} holds foreign content during an interrupted profile migration; refusing to continue.`, 1);
      }
    }
  }
}

// Every touched file is EXACTLY in the completed-migration state; any
// fresher edit refuses the rollback (it must never lose newer changes).
function assertCompletedState(plan) {
  const local = currentText(LOCAL_KTAV_PATH, 'local.ktav');
  if (local !== plan.plannedLocalText) {
    die(`Refused: profile files changed after migration; refusing to roll back over newer changes (local.ktav no longer matches the migration plan); `
      + 'reconcile manually — the migration record was left untouched.', 1);
  }
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    if (entry.agent_text !== null && currentText(agent, `agent.ktav at ${address}`) !== entry.agent_text) {
      die(`Refused: profile files changed after migration; refusing to roll back over newer changes (agent.ktav at ${address} no longer matches the migration plan); `
        + 'reconcile manually — the migration record was left untouched.', 1);
    }
    if (entry.node_text !== null && lstatOrNull(node) !== null) {
      die(`Refused: profile files changed after migration; refusing to roll back over newer changes (node.json at ${address} reappeared); `
        + 'reconcile manually — the migration record was left untouched.', 1);
    }
    const passportCur = currentText(passport, `passport.json at ${address}`);
    const expectedPassport = entry.planned_passport_text ?? entry.passport_text;
    if (passportCur !== expectedPassport) {
      die(`Refused: profile files changed after migration; refusing to roll back over newer changes (passport.json at ${address} no longer matches the migration plan); `
        + 'reconcile manually — the migration record was left untouched.', 1);
    }
  }
}

// Final-state verification shared by fresh apply and resume: after writes,
// every planned file holds exactly the planned text and node.json is gone.
function verifyFinalState(plan) {
  const local = currentText(LOCAL_KTAV_PATH, 'local.ktav');
  if (local !== plan.plannedLocalText) {
    die('Refused: local.ktav does not read back as the migrated plan; the profile migration record stays in progress so it can be retried or rolled back.', 1);
  }
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    if (entry.agent_text !== null && currentText(agent, `agent.ktav at ${address}`) !== entry.agent_text) {
      die(`Refused: agent.ktav at ${address} does not read back as the migrated plan; the profile migration record stays in progress so it can be retried or rolled back.`, 1);
    }
    if (entry.node_text !== null && lstatOrNull(node) !== null) {
      die(`Refused: node.json at ${address} still exists after the migration; the profile migration record stays in progress so it can be retried or rolled back.`, 1);
    }
    if (entry.planned_passport_text !== null && currentText(passport, `passport.json at ${address}`) !== entry.planned_passport_text) {
      die(`Refused: passport.json at ${address} does not read back as the migrated plan; the profile migration record stays in progress so it can be retried or rolled back.`, 1);
    }
  }
  for (const address of plan.addresses) {
    assertRegularTarget(profilePaths(address).agent, `agent.ktav at ${address}`);
  }
}

function applyPlannedWrites(plan) {
  if (plan.plannedLocalText !== plan.originalLocalText) {
    profileMigrationDeps.writeText(LOCAL_KTAV_PATH, plan.plannedLocalText, { mode: 0o600 });
  }
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    if (entry.agent_text !== null && currentText(agent, `agent.ktav at ${address}`) !== entry.agent_text) {
      profileMigrationDeps.writeText(agent, entry.agent_text, { mode: 0o644 });
    }
    if (entry.planned_passport_text !== null && currentText(passport, `passport.json at ${address}`) !== entry.planned_passport_text) {
      profileMigrationDeps.writeText(passport, entry.planned_passport_text, { mode: 0o600 });
    }
    // Remove the legacy node only after agent.ktav AND the planned passport
    // are on disk (both verifiable reads above).
    if (entry.node_text !== null && entry.agent_text !== null) {
      const agentOk = currentText(agent, `agent.ktav at ${address}`) === entry.agent_text;
      const passportOk = entry.planned_passport_text === null
        || currentText(passport, `passport.json at ${address}`) === entry.planned_passport_text;
      if (agentOk && passportOk) profileMigrationDeps.removeFile(node, `node.json at ${address}`);
    }
  }
}

// READ-ONLY guard for a completed record: a complete record is never extended,
// so freshly appeared legacy profiles or passport local settings refuse instead
// of reporting a false "already done". Dies before any write.
function assertNoFreshProfileWorkAfterComplete() {
  const fresh = buildFreshPlan(); // dies on a non-format-7 tree
  if (fresh.needed) {
    die(`Refused: a completed profile migration record exists, but new legacy profiles or passport local settings need migration (${fresh.addresses.join(', ')}); `
      + 'a completed record cannot be extended safely — run "migrate --rollback" first (when the completed files are unchanged) or resolve those files manually, then run "migrate" again.', 1);
  }
}

// READ-ONLY preview: never writes; validates the whole plan (conflicts,
// round-trips, hashes) or reports why migration is refused/already done.
export function previewProfileMigration() {
  const record = readProfileMigrationRecord();
  if (record && record.phase === 'rolling_back') die(ROLLBACK_BUSY_MSG, 1);
  if (record && record.phase === 'in_progress') {
    const plan = verifySnapshotAndPlan(record);
    assertTouchedStatesAllowed(plan);
    return { needed: true, resume: true, pending: true, addresses: plan.addresses };
  }
  if (record && record.phase === 'complete') {
    assertNoFreshProfileWorkAfterComplete();
    return { needed: false, complete: true };
  }
  const fresh = buildFreshPlan(); // dies on a non-format-7 tree
  if (!fresh.needed) return { needed: false };
  return { needed: true, resume: false, addresses: fresh.addresses };
}

export function applyProfileMigration() {
  const record = readProfileMigrationRecord();
  if (record && record.phase === 'complete') {
    assertNoFreshProfileWorkAfterComplete();
    return { migrated: false, already: true };
  }
  if (record && record.phase === 'rolling_back') {
    die('Refused: profile migration rollback is in progress; run "migrate --rollback" to finish it; '
      + 'refusing to continue a forward profile migration over an unfinished rollback.', 1);
  }
  if (record && record.phase === 'in_progress') return resumeProfileMigration(record);
  return freshProfileMigration();
}

// RESUME an interrupted migration: snapshot/record are the plan of truth;
// current files may be anywhere between "not started" and "done", never past.
function resumeProfileMigration(record) {
  const plan = verifySnapshotAndPlan(record);
  assertTouchedStatesAllowed(plan);
  protectPrivatePaths();
  ensureMigrationDirs();
  applyPlannedWrites(plan);
  verifyFinalState(plan);
  protectPrivatePaths();
  writeRecord({ version: PROFILE_MIGRATION_VERSION, phase: 'complete', snapshot_sha256: record.snapshot_sha256, plan_sha256: record.plan_sha256 });
  return { migrated: true, resumed: true };
}

// FRESH migration (no record, or a completed rollback discarded).
function freshProfileMigration() {
  const fresh = buildFreshPlan(); // dies on a non-format-7 tree
  if (!fresh.needed) return { migrated: false, needed: false };
  protectPrivatePaths();
  ensureMigrationDirs();
  writeSnapshot(fresh.snapshotText);
  writeRecord({
    version: PROFILE_MIGRATION_VERSION, phase: 'in_progress',
    snapshot_sha256: fresh.snapshotSha, plan_sha256: fresh.planSha,
  });
  const plan = planFromSnapshot(fresh.snapshotText);
  applyPlannedWrites(plan);
  verifyFinalState(plan);
  protectPrivatePaths();
  writeRecord({
    version: PROFILE_MIGRATION_VERSION, phase: 'complete',
    snapshot_sha256: fresh.snapshotSha, plan_sha256: fresh.planSha,
  });
  return { migrated: true, resumed: false };
}

// Roll back to the original node.json/passport/local bytes. The record and
// snapshot are the plan of truth; every revision is hash-checked before
// anything moves. Idempotent: safe to re-run after a crash mid-restore.
export function rollbackProfileMigration() {
  const record = readProfileMigrationRecord();
  if (record === null) die('Refused: no profile migration record exists to roll back.', 1);
  if (record.phase === 'rolled_back') return { already: true, rolled_back: true };
  const plan = verifySnapshotAndPlan(record);
  if (record.phase === 'complete') {
    assertCompletedState(plan); // refuses before ANY write when files changed
  } else {
    assertTouchedStatesAllowed(plan);
  }
  protectPrivatePaths();
  if (record.phase !== 'rolling_back') {
    // Persist the rollback start BEFORE touching files: a crash here resumes.
    writeRecord({
      version: PROFILE_MIGRATION_VERSION, phase: 'rolling_back',
      snapshot_sha256: record.snapshot_sha256, plan_sha256: record.plan_sha256,
    });
  }
  restoreOriginalFiles(plan);
  verifyRestoredState(plan);
  protectPrivatePaths();
  writeRecord({
    version: PROFILE_MIGRATION_VERSION, phase: 'rolled_back',
    snapshot_sha256: record.snapshot_sha256, plan_sha256: record.plan_sha256,
  });
  return { rolled_back: true };
}

function restoreOriginalFiles(plan) {
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    // Restore the original node.json FIRST: a crash mid-restore must never
    // leave a cell with its original profile gone (agent.ktav is removed
    // only after the original profile and passport are back on disk).
    if (entry.node_text !== null && currentText(node, `node.json at ${address}`) !== entry.node_text) {
      profileMigrationDeps.writeText(node, entry.node_text, { mode: 0o644 });
    }
    if (entry.planned_passport_text !== null) {
      profileMigrationDeps.writeText(passport, entry.passport_text, { mode: 0o600 });
    }
    if (entry.agent_text !== null) profileMigrationDeps.removeFile(agent, `agent.ktav at ${address}`);
  }
  if (plan.originalLocalText !== null) {
    if (currentText(LOCAL_KTAV_PATH, 'local.ktav') !== plan.originalLocalText) {
      profileMigrationDeps.writeText(LOCAL_KTAV_PATH, plan.originalLocalText, { mode: 0o600 });
    }
  } else if (lstatOrNull(LOCAL_KTAV_PATH) !== null) {
    profileMigrationDeps.removeFile(LOCAL_KTAV_PATH, 'local.ktav');
  }
}

// Exact original bytes/text for every touched path; fail closed leaving the
// record in rolling_back so a retry can finish the restore.
function verifyRestoredState(plan) {
  const local = currentText(LOCAL_KTAV_PATH, 'local.ktav');
  if (local !== plan.originalLocalText) {
    die('Refused: local.ktav could not be restored byte-for-byte; the profile migration record stays in rollback phase so it can be retried.', 1);
  }
  for (const address of plan.addresses) {
    const { node, agent, passport } = profilePaths(address);
    const entry = plan.snapshot.entries.find((e) => e.address === address);
    if (entry.node_text !== null && currentText(node, `node.json at ${address}`) !== entry.node_text) {
      die(`Refused: node.json at ${address} could not be restored byte-for-byte; the profile migration record stays in rollback phase so it can be retried.`, 1);
    }
    if (entry.passport_text !== null && currentText(passport, `passport.json at ${address}`) !== entry.passport_text) {
      die(`Refused: passport.json at ${address} could not be restored byte-for-byte; the profile migration record stays in rollback phase so it can be retried.`, 1);
    }
    if (entry.agent_text !== null && lstatOrNull(agent) !== null) {
      die(`Refused: agent.ktav at ${address} could not be removed during the restore; the profile migration record stays in rollback phase so it can be retried.`, 1);
    }
  }
}
