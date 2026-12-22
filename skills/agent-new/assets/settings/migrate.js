// Reversible migration of legacy _meta/config.json to the Ktav settings layer
// (format 7): a read-only preview, an apply that is resumable from an on-disk
// record, and a rollback that restores the original legacy bytes. Callers
// hold the config mutex; nothing here locks.
import { mkdirSync, rmdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { TREE_KTAV_FORMAT } from '../lib/foundation/state/args.js';
import {
  projectDir, AGENTS_ROOT, META_ROOT, CONFIG_PATH, CONFIG_KTAV_PATH, LOCAL_KTAV_PATH,
  SETTINGS_MIGRATION_DIR,
} from '../lib/foundation/state/paths.js';
import { die } from '../lib/foundation/state/errors.js';
import { ensureProjectGitignore } from '../lib/foundation/git/repository.js';
import {
  planLegacySplit, serializeConfigObject, serializeLocalObject, effectiveFromLayers,
  settingsEquivalent, parseConfigKtav, parseLocalKtav, CONFIG_KTAV_SCHEMA, LOCAL_KTAV_SCHEMA,
  PORTABLE_FIELDS, resolvePortableChoice,
} from './schema.js';
import { sha256, assertPlainDir, assertRegularTarget, lstatOrNull, readRegularText, removeRegularFile, writeTextAtomicSafe } from './files.js';
import { fenceText } from './fence.js';
import { readKtavTreeAt } from './store.js';
import { writeKtavFile } from '../ktav/index.js';
import {
  insideProject, projectHasGitRepository, gitTrackedIn, gitIgnoredIn,
  protectPrivateGitPaths, assertRollbackPrivacySafe,
} from './privacy.js';

export const MIGRATION_RECORD_PATH = join(SETTINGS_MIGRATION_DIR, 'record.json');
export const MIGRATION_SNAPSHOT_PATH = join(SETTINGS_MIGRATION_DIR, 'original-config.json');
const MIGRATION_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const RECORD_PHASES = ['in_progress', 'complete', 'rolling_back', 'rolled_back'];

// Injectable seams (tests simulate failures between steps; defaults are the
// real implementations and are exercised by the normal path).
export const settingsMigrationDeps = {
  writeConfigKtav: (source) => writeKtavFile(CONFIG_KTAV_PATH, source, { strict: true, schema: CONFIG_KTAV_SCHEMA }),
  writeLocalKtav: (source) => writeKtavFile(LOCAL_KTAV_PATH, source, { strict: true, schema: LOCAL_KTAV_SCHEMA }),
  writeFence: (text, mode = 0o644) => writeTextAtomicSafe(CONFIG_PATH, text, { mode }),
  writeRecord: (value) => writeTextAtomicSafe(MIGRATION_RECORD_PATH, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }),
  writeSnapshot: (text) => writeTextAtomicSafe(MIGRATION_SNAPSHOT_PATH, text, { mode: 0o600 }),
  removeFile: (path, what) => removeRegularFile(path, what),
  spawnSync,
  ensureProjectGitignore: (options) => ensureProjectGitignore(options),
  isProjectGitRepo: () => insideProject(CONFIG_PATH) && projectHasGitRepository(projectDir),
  gitTracked: (rel) => gitTrackedIn(settingsMigrationDeps.spawnSync, rel),
  gitIgnored: (rel) => gitIgnoredIn(settingsMigrationDeps.spawnSync, rel),
};

function corruptMessage(path, error) {
  return `Config file is corrupt and cannot be parsed: ${path}\n  ${error.message}\n`
    + '  Delete it to fall back to session defaults, or restore it from your project history.';
}

function parseStoredConfig(text, path) {
  let parsed;
  try {
    parsed = JSON.parse(text) || {};
  } catch (e) {
    die(corruptMessage(path, e), 1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    die(`Config file is not a JSON object: ${path}`, 1);
  }
  return parsed;
}

// Read the legacy config from disk for the fresh-migration path.
function readLegacyStored() {
  const stat = lstatOrNull(CONFIG_PATH);
  if (stat === null) return { stored: {}, originalText: null, originalPresent: false };
  assertRegularTarget(CONFIG_PATH, 'the legacy configuration');
  const originalText = readRegularText(CONFIG_PATH, 'the legacy configuration');
  const stored = parseStoredConfig(originalText, CONFIG_PATH);
  return { stored, originalText, originalPresent: true };
}

function refuseMixedLayout() {
  if (lstatOrNull(CONFIG_KTAV_PATH) !== null || lstatOrNull(LOCAL_KTAV_PATH) !== null) {
    die('Refused: both legacy config.json and Ktav settings files exist outside a recorded migration; '
      + 'reconcile them manually (no winner is guessed).', 1);
  }
}

function planSources(plan) {
  const configSource = serializeConfigObject(plan.portable);
  const localSource = Object.keys(plan.local).length ? serializeLocalObject(plan.local) : null;
  const fenceSource = fenceText(TREE_KTAV_FORMAT);
  return {
    configSource, localSource, fenceSource,
    configHash: sha256(configSource),
    localHash: localSource === null ? null : sha256(localSource),
    fenceHash: sha256(fenceSource),
  };
}

// The shared read-only plan from one snapshot text (or absence).
function planFromSnapshot(snapshotText, present, portableFields = []) {
  const path = MIGRATION_SNAPSHOT_PATH;
  const stored = present ? parseStoredConfig(snapshotText, path) : {};
  const plan = planLegacySplit(stored, path, { portableFields });
  return { stored, plan, legacyEffective: plan.legacyEffective, effective: plan.effective, ...planSources(plan) };
}

const HEX_OR_NULL = (value) => value === null || (typeof value === 'string' && HEX64.test(value));

// The record's portable-owner choice, in PORTABLE_FIELDS canonical order.
function recordPortableFields(record) {
  const list = Array.isArray(record.portable_fields) ? record.portable_fields : [];
  return PORTABLE_FIELDS.filter((key) => list.includes(key));
}

function samePortableFields(a, b) {
  const left = PORTABLE_FIELDS.filter((key) => a.includes(key));
  const right = PORTABLE_FIELDS.filter((key) => b.includes(key));
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export function readMigrationRecord() {
  const text = readRegularText(MIGRATION_RECORD_PATH, 'the settings migration record');
  if (text === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    die(`Refused: settings migration record is corrupt and cannot be parsed (${MIGRATION_RECORD_PATH}): ${error.message}; `
      + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
  }
  const recordObject = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  const portableFieldsOk = !recordObject || parsed.portable_fields === undefined || (Array.isArray(parsed.portable_fields)
    && parsed.portable_fields.every((key) => PORTABLE_FIELDS.includes(key))
    && new Set(parsed.portable_fields).size === parsed.portable_fields.length);
  const ok = recordObject
    && parsed.version === MIGRATION_VERSION
    && RECORD_PHASES.includes(parsed.phase)
    && typeof parsed.original_present === 'boolean'
    && Number.isInteger(parsed.from_format) && parsed.from_format >= 0
    && HEX_OR_NULL(parsed.original_sha256)
    && typeof parsed.config_sha256 === 'string' && HEX64.test(parsed.config_sha256)
    && (parsed.local_sha256 === null || (typeof parsed.local_sha256 === 'string' && HEX64.test(parsed.local_sha256)))
    && typeof parsed.fence_sha256 === 'string' && HEX64.test(parsed.fence_sha256)
    && portableFieldsOk
    && (parsed.phase !== 'rolling_back' || typeof parsed.rollback_switched === 'boolean')
    && !!parsed.legacy_effective && typeof parsed.legacy_effective === 'object'
    && !!parsed.effective && typeof parsed.effective === 'object';
  if (!ok) {
    die(`Refused: settings migration record at ${MIGRATION_RECORD_PATH} has an invalid shape; `
      + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
  }
  return parsed;
}

function verifySnapshotMatchesRecord(record) {
  let snapshotText = null;
  if (record.original_present) {
    snapshotText = readRegularText(MIGRATION_SNAPSHOT_PATH, 'the settings migration snapshot');
    if (snapshotText === null) {
      die(`Refused: the migration record says the original configuration was saved, but the settings migration snapshot at ${MIGRATION_SNAPSHOT_PATH} is missing; `
        + 'resolve _meta/settings-migration/ manually — no migration step will run.', 1);
    }
    if (sha256(snapshotText) !== record.original_sha256) {
      die('Refused: the saved settings migration snapshot no longer matches the record; refusing to continue.', 1);
    }
  }
  const computed = planFromSnapshot(snapshotText, record.original_present, recordPortableFields(record));
  if (computed.configHash !== record.config_sha256
    || computed.localHash !== record.local_sha256
    || computed.fenceHash !== record.fence_sha256) {
    die('Refused: recorded migration plan no longer matches the snapshot; refusing to continue.', 1);
  }
  return { snapshotText, computed };
}

// READ-ONLY preview: validates the whole plan (including the equivalence
// check against the legacy settings) without writing anything.
export function previewSettingsMigration(options = {}) {
  const requested = resolvePortableChoice(options);
  const record = readMigrationRecord();
  if (record && record.phase === 'rolling_back') {
    die('Refused: settings rollback is in progress; run "migrate --rollback" to finish it before previewing or migrating.', 1);
  }
  if (record && record.phase === 'in_progress') {
    if (requested !== null && !samePortableFields(requested, recordPortableFields(record))) {
      die('Refused: the requested portable fields conflict with the interrupted migration record; '
        + 'finish or roll back the in-progress migration before choosing a different owner split.', 1);
    }
    const { computed } = verifySnapshotMatchesRecord(record);
    return {
      needed: true, resume: true,
      from_format: record.from_format, to_format: TREE_KTAV_FORMAT,
      originalPresent: record.original_present,
      ...computed,
      legacyEffective: computed.plan.legacyEffective, effective: computed.plan.effective,
    };
  }
  if (record && record.phase === 'complete') {
    const tree = readKtavTreeAt(AGENTS_ROOT, { formatOnly: true });
    if (!tree || tree.format !== TREE_KTAV_FORMAT) {
      die('Refused: the settings migration record says complete but the tree is not a format '
        + `${TREE_KTAV_FORMAT} Ktav tree; resolve _meta/settings-migration/ manually.`, 1);
    }
    return { needed: false, complete: true };
  }
  // Fresh (no record, or a completed rollback): plan from the live legacy file.
  const { stored, originalText, originalPresent } = readLegacyStored();
  refuseMixedLayout();
  const plan = planLegacySplit(stored, CONFIG_PATH, { portableFields: requested ?? [] });
  const sources = planSources(plan);
  return {
    needed: true, resume: false,
    from_format: stored.format_version ?? 0, to_format: TREE_KTAV_FORMAT,
    originalPresent, originalText,
    originalHash: originalPresent ? sha256(originalText) : null,
    ...sources,
    legacyEffective: plan.legacyEffective, effective: plan.effective,
    stored,
  };
}

function assertMigrationDirsSafe() {
  assertPlainDir(AGENTS_ROOT, 'the agents root');
  assertPlainDir(META_ROOT, 'the metadata directory');
  assertPlainDir(SETTINGS_MIGRATION_DIR, 'the settings migration directory');
}

function ensureMigrationDirs() {
  if (!lstatOrNull(AGENTS_ROOT)) mkdirSync(AGENTS_ROOT, { recursive: true });
  if (!lstatOrNull(META_ROOT)) mkdirSync(META_ROOT, { recursive: true });
  if (!lstatOrNull(SETTINGS_MIGRATION_DIR)) mkdirSync(SETTINGS_MIGRATION_DIR, { recursive: true });
}

function assertTargetsSafe() {
  assertRegularTarget(CONFIG_KTAV_PATH, 'config.ktav');
  assertRegularTarget(LOCAL_KTAV_PATH, 'local.ktav');
  assertRegularTarget(CONFIG_PATH, 'the format fence');
}

// Refresh project gitignore rules and fail closed if any private settings
// path is tracked or not ignored ("git add -A" must never publish them).
function protectPrivatePaths(options) {
  protectPrivateGitPaths(settingsMigrationDeps, [MIGRATION_RECORD_PATH, MIGRATION_SNAPSHOT_PATH, LOCAL_KTAV_PATH], options);
}

function refreshProjectGitignoreForSwitch() {
  if (settingsMigrationDeps.isProjectGitRepo() && typeof settingsMigrationDeps.ensureProjectGitignore === 'function') {
    settingsMigrationDeps.ensureProjectGitignore({ layout: 'ktav', trackFence: true });
  }
}

function readRecordLike(record) {
  const out = {
    original_present: record.original_present, original_sha256: record.original_sha256,
    config_sha256: record.config_sha256, local_sha256: record.local_sha256,
    fence_sha256: record.fence_sha256, legacy_effective: record.legacy_effective,
    effective: record.effective,
  };
  if (record.portable_fields !== undefined) out.portable_fields = recordPortableFields(record);
  if (record.rollback_switched !== undefined) out.rollback_switched = record.rollback_switched;
  return out;
}

function verifySwitchedTree(plan, expectedLegacy) {
  const tree = readKtavTreeAt(AGENTS_ROOT);
  if (!tree || tree.format !== TREE_KTAV_FORMAT) {
    die(`Refused: after the settings migration the tree is not a readable format ${TREE_KTAV_FORMAT} Ktav tree; `
      + 'the migration record stays in progress so it can be retried or rolled back.', 1);
  }
  const effective = effectiveFromLayers(tree.portable, tree.local);
  if (!settingsEquivalent(effective, expectedLegacy)) {
    die('Refused: the migrated tree does not read back as the legacy settings; '
      + 'the migration record stays in progress so it can be retried or rolled back.', 1);
  }
}

function currentFenceState(plan, originalPresent, snapshotText) {
  const current = readRegularText(CONFIG_PATH, 'the format fence');
  if (current === plan.fenceSource) return 'switched';
  if (originalPresent ? current === snapshotText : current === null) return 'original';
  die('Refused: format fence changed during an interrupted migration; refusing to continue.', 1);
}

function assertFileHash(path, expectedHash, what, allowMissing) {
  const stat = lstatOrNull(path);
  if (stat === null) {
    if (allowMissing) return;
    die(`Refused: ${what} at ${path} was expected but is missing; refusing to continue.`, 1);
  }
  const text = readRegularText(path, what);
  if (sha256(text) !== expectedHash) {
    die(`Refused: ${what} at ${path} changed since it was written by the migration; refusing to continue.`, 1);
  }
}

export function applySettingsMigration(options = {}) {
  const requested = resolvePortableChoice(options);
  const record = readMigrationRecord();
  if (record && record.phase === 'complete') {
    const tree = readKtavTreeAt(AGENTS_ROOT, { formatOnly: true });
    if (!tree || tree.format !== TREE_KTAV_FORMAT) {
      die('Refused: settings migration record says complete but the current files disagree; refusing to guess.', 1);
    }
    return { resumed: false, already: true };
  }
  if (record && record.phase === 'rolling_back') {
    die('Refused: settings rollback is in progress; run "migrate --rollback" to finish it; '
      + 'refusing to continue a forward migration over an unfinished rollback.', 1);
  }
  if (record && record.phase === 'in_progress') {
    if (requested !== null && !samePortableFields(requested, recordPortableFields(record))) {
      die('Refused: the requested portable fields conflict with the interrupted migration record; '
        + 'finish or roll back the in-progress migration before choosing a different owner split.', 1);
    }
    return resumeSettingsMigration(record);
  }
  return freshSettingsMigration({ portableFields: requested ?? [] });
}

// RESUME an interrupted migration. The record and snapshot on disk are the
// plan of truth; current files may be anywhere between "not started" and
// "fence written", never past it.
function resumeSettingsMigration(record) {
  const { snapshotText, computed: plan } = verifySnapshotMatchesRecord(record);
  const fenceState = currentFenceState(plan, record.original_present, snapshotText);
  assertFileHash(CONFIG_KTAV_PATH, record.config_sha256, 'config.ktav', true);
  if (record.local_sha256 === null) {
    if (lstatOrNull(LOCAL_KTAV_PATH) !== null) {
      die('Refused: an unexpected local.ktav exists but the recorded migration planned none; refusing to continue.', 1);
    }
  } else {
    assertFileHash(LOCAL_KTAV_PATH, record.local_sha256, 'local.ktav', true);
  }
  assertMigrationDirsSafe();
  assertTargetsSafe();
  protectPrivatePaths({ layout: 'ktav', trackFence: fenceState === 'switched' });
  ensureMigrationDirs();
  if (lstatOrNull(CONFIG_KTAV_PATH) === null) {
    settingsMigrationDeps.writeConfigKtav(plan.configSource);
    assertFileHash(CONFIG_KTAV_PATH, record.config_sha256, 'config.ktav', false);
  }
  if (record.local_sha256 !== null && lstatOrNull(LOCAL_KTAV_PATH) === null) {
    settingsMigrationDeps.writeLocalKtav(plan.localSource);
    assertFileHash(LOCAL_KTAV_PATH, record.local_sha256, 'local.ktav', false);
  }
  if (fenceState === 'original') {
    settingsMigrationDeps.writeFence(plan.fenceSource);
    assertFileHash(CONFIG_PATH, record.fence_sha256, 'the format fence', false);
  }
  verifySwitchedTree(plan, record.legacy_effective);
  refreshProjectGitignoreForSwitch();
  protectPrivatePaths({ layout: 'ktav', trackFence: true });
  settingsMigrationDeps.writeRecord({ ...readRecordLike(record), version: MIGRATION_VERSION, phase: 'complete', from_format: record.from_format });
  return { resumed: true, complete: true };
}

// FRESH migration (no record, or a completed rollback discarded).
function freshSettingsMigration(options = {}) {
  const { stored, originalText, originalPresent } = readLegacyStored();
  refuseMixedLayout();
  const plan = planLegacySplit(stored, CONFIG_PATH, options);
  const sources = planSources(plan);
  assertMigrationDirsSafe();
  assertTargetsSafe();
  const settingsDirExisted = lstatOrNull(SETTINGS_MIGRATION_DIR) !== null;
  ensureMigrationDirs();
  try {
    protectPrivatePaths({ layout: 'ktav', trackFence: false });
  } catch (error) {
    if (!settingsDirExisted) { try { rmdirSync(SETTINGS_MIGRATION_DIR); } catch { /* best effort */ } }
    throw error;
  }
  if (originalPresent) {
    settingsMigrationDeps.writeSnapshot(originalText);
  } else if (lstatOrNull(MIGRATION_SNAPSHOT_PATH) !== null) {
    settingsMigrationDeps.removeFile(MIGRATION_SNAPSHOT_PATH, 'the stale settings migration snapshot');
  }
  const record = {
    version: MIGRATION_VERSION,
    phase: 'in_progress',
    from_format: stored.format_version ?? 0,
    original_present: originalPresent,
    original_sha256: originalPresent ? sha256(originalText) : null,
    config_sha256: sources.configHash,
    local_sha256: sources.localHash,
    fence_sha256: sources.fenceHash,
    legacy_effective: plan.legacyEffective,
    effective: plan.effective,
    portable_fields: plan.portableFields,
  };
  settingsMigrationDeps.writeRecord(record);
  settingsMigrationDeps.writeConfigKtav(sources.configSource);
  assertFileHash(CONFIG_KTAV_PATH, record.config_sha256, 'config.ktav', false);
  if (sources.localSource !== null) {
    settingsMigrationDeps.writeLocalKtav(sources.localSource);
    assertFileHash(LOCAL_KTAV_PATH, record.local_sha256, 'local.ktav', false);
  }
  settingsMigrationDeps.writeFence(sources.fenceSource);
  assertFileHash(CONFIG_PATH, record.fence_sha256, 'the format fence', false);
  verifySwitchedTree({ effective: record.effective, legacyEffective: record.legacy_effective }, record.legacy_effective);
  refreshProjectGitignoreForSwitch();
  protectPrivatePaths({ layout: 'ktav', trackFence: true });
  settingsMigrationDeps.writeRecord({ ...record, phase: 'complete' });
  return { resumed: false, complete: true };
}

// Roll back to the original legacy configuration. The record and snapshot are
// the plan of truth; every revision is hash-checked before anything moves.
// The profile stage rolls back first, so this refusal has to come before it.
export function assertSettingsRollbackAllowed() {
  const record = readMigrationRecord();
  if (record !== null && record.phase !== 'rolled_back') assertRollbackPrivacySafe(settingsMigrationDeps, record.original_present);
}

export function rollbackSettingsMigration() {
  const record = readMigrationRecord();
  if (record === null) {
    die('Refused: no settings migration record exists to roll back.', 1);
  }
  if (record.phase === 'rolled_back') return { already: true };
  const { snapshotText, computed: plan } = verifySnapshotMatchesRecord(record);
  if (!settingsEquivalent(plan.plan.effective, record.legacy_effective)) {
    die('Refused: the recorded migration plan does not match the recorded legacy settings; refusing to roll back.', 1);
  }
  let switched;
  if (record.phase === 'rolling_back') {
    switched = record.rollback_switched === true;
    assertRollbackNewFilesState(record, true);
    const current = readRegularText(CONFIG_PATH, 'the format fence');
    const expectedFence = record.original_present ? snapshotText : null;
    if (current !== expectedFence && current !== plan.fenceSource) {
      die('Refused: format fence changed during an interrupted rollback; refusing to continue.', 1);
    }
  } else if (record.phase === 'complete') {
    const fenceState = currentFenceState(plan, record.original_present, snapshotText);
    if (fenceState !== 'switched') {
      die('Refused: the format fence no longer matches the completed migration; refusing to roll back.', 1);
    }
    switched = true;
    assertRollbackNewFilesState(record, false);
  } else {
    const fenceState = currentFenceState(plan, record.original_present, snapshotText);
    switched = fenceState === 'switched';
    assertRollbackNewFilesState(record, !switched);
  }
  assertRollbackPrivacySafe(settingsMigrationDeps, record.original_present);
  if (record.phase !== 'rolling_back') {
    // Persist the rollback start BEFORE touching files: a crash here resumes.
    settingsMigrationDeps.writeRecord({ ...readRecordLike(record), version: MIGRATION_VERSION, phase: 'rolling_back', from_format: record.from_format, rollback_switched: switched });
  }
  if (lstatOrNull(CONFIG_KTAV_PATH) !== null) settingsMigrationDeps.removeFile(CONFIG_KTAV_PATH, 'config.ktav');
  if (lstatOrNull(LOCAL_KTAV_PATH) !== null) settingsMigrationDeps.removeFile(LOCAL_KTAV_PATH, 'local.ktav');
  if (record.original_present) {
    const current = readRegularText(CONFIG_PATH, 'the format fence');
    if (current !== snapshotText) settingsMigrationDeps.writeFence(snapshotText, 0o600);
  } else if (lstatOrNull(CONFIG_PATH) !== null) {
    settingsMigrationDeps.removeFile(CONFIG_PATH, 'the format fence');
  }
  const restored = readRegularText(CONFIG_PATH, 'the restored legacy configuration');
  if (record.original_present ? restored !== snapshotText : restored !== null) {
    die('Refused: the legacy configuration could not be restored byte-for-byte; the record stays in rollback phase so it can be retried.', 1);
  }
  settingsMigrationDeps.writeRecord({ ...readRecordLike(record), version: MIGRATION_VERSION, phase: 'rolled_back', from_format: record.from_format });
  return { rolled_back: true, switched };
}

// Verify the planned new files against the record. `relaxed` allows missing
// files (not yet written) but any file that IS present must match the plan;
// when the plan has no local.ktav, a present one is a foreign file and dies.
function assertRollbackNewFilesState(record, relaxed) {
  assertFileHash(CONFIG_KTAV_PATH, record.config_sha256, 'config.ktav', relaxed);
  if (record.local_sha256 === null) {
    if (lstatOrNull(LOCAL_KTAV_PATH) !== null) {
      die('Refused: an unexpected local.ktav exists but the migration planned none; reconcile revisions manually before rolling back.', 1);
    }
  } else {
    assertFileHash(LOCAL_KTAV_PATH, record.local_sha256, 'local.ktav', relaxed);
  }
}

// True when a migration record is mid-flight (used by `migrate` to finish an
// interrupted run even when the fence already made the tree read as current).
export function settingsMigrationPending() {
  const record = readMigrationRecord();
  return !!(record && (record.phase === 'in_progress' || record.phase === 'rolling_back'));
}
