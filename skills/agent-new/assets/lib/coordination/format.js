// On-disk format of the agent tree: integer `format_version`. Format 6 and
// below keep it in _meta/config.json; format 7 (TREE_KTAV_FORMAT) moves tree
// settings to Ktav (config.ktav + private _meta/local.ktav) and leaves ONLY a
// format fence in _meta/config.json. ENGINE_FORMAT_VERSION is the format this
// engine writes and understands.
import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONFIG_PATH, CONFIG_KTAV_PATH, LOCAL_KTAV_PATH, AGENTS_ROOT, TREE_KTAV_FORMAT, metaDir, die,
} from '../foundation/state.js';
import { walkMeta, writeLegacyConfig } from './meta.js';
import { withConfigMutex } from './locks-core.js';
import { migrateNestedCellRepos } from '../foundation/git/legacy.js';
import { readKtavTreeAt } from '../../settings/store.js';
import { applySettingsMigration } from '../../settings/migrate.js';

// A literal: `promote` reads it from the text of any commit.
export const ENGINE_FORMAT_VERSION = 7;

// The raw file as stored. CONFIG_DEFAULTS is NOT merged here: a missing
// format_version must stay missing, or every old tree would read as current.
export function readRawConfig() {
  const stat = lstatSync(CONFIG_PATH, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    die(`Refused: ${CONFIG_PATH} is a symbolic link or not a regular file; refusing to read it.`, 1);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    return die(`Config file is corrupt and cannot be parsed: ${CONFIG_PATH}\n  ${e.message}\n`
      + '  Delete it to fall back to session defaults, or restore it from your project history.', 1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return die(`Config file is not a JSON object: ${CONFIG_PATH}`, 1);
  }
  return parsed;
}

export function readTreeFormat() {
  // Format 7+ trees announce themselves through the Ktav layout, not the
  // legacy file: read it first so a migrated tree never falls back.
  const ktav = readKtavTreeAt(AGENTS_ROOT, { formatOnly: true });
  if (ktav) return ktav.format;
  const raw = readRawConfig();
  if (!raw || raw.format_version === undefined) return 0;
  if (!Number.isInteger(raw.format_version) || raw.format_version < 0) {
    return die(`format_version in ${CONFIG_PATH} must be a non-negative integer, found ${JSON.stringify(raw.format_version)}.`, 1);
  }
  if (raw.format_version === TREE_KTAV_FORMAT) {
    die(`Refused: ${CONFIG_PATH} is a format ${TREE_KTAV_FORMAT} fence but ${CONFIG_KTAV_PATH} is missing; refusing to fall back to defaults.`, 1);
  }
  return raw.format_version;
}

// Every address that can own node locks or a legacy cell lock. Only passports
// and locks/ directories are walked: `_meta/<a>/lock.json` must never be
// derived from a walk that could report a session's own locks/ directory
// (a session named "lock" writes `_meta/<a>/locks/lock.json`).
export function treeAddresses() {
  return [...new Set([...walkMeta('', 'passport.json'), ...walkMeta('', 'locks')])].sort();
}

function removeLegacyCellLocks(addresses) {
  // Pre-session-lock engines kept one whole-cell lock in _meta/<address>/lock.json.
  // No current code writes it; lockEntries() deletes it only when some listing runs.
  for (const address of addresses) {
    const legacy = join(metaDir(address), 'lock.json');
    if (existsSync(legacy)) unlinkSync(legacy);
  }
}

// Ordered steps. Each one must be idempotent: a crash between steps leaves
// the tree at the last stamped format, and re-running finishes the rest.
export const MIGRATION_STEPS = [
  { from: 0, to: 1, name: 'remove legacy cell lock.json files; stamp format_version 1', run: removeLegacyCellLocks },
  // Format 2 adds the optional tree policy (config "policy", passport "policy").
  // Nothing on disk is rewritten; the step only stamps the version, so an older
  // engine refuses the tree rather than silently ignoring the policy.
  { from: 1, to: 2, name: 'accept the tree policy block; no data rewritten; stamp format_version 2', run: () => {} },
  // Format 3: cells are plain folders of the project repository. Each cell's
  // own .git moves to _meta/<address>/legacy-cell.git (see foundation/git/legacy.js).
  { from: 2, to: 3, name: 'move each cell\'s nested .git aside to _meta/<address>/legacy-cell.git; stamp format_version 3', run: (addresses) => migrateNestedCellRepos(addresses) },
  // Format 4: passports may hold pending area requests (`pending_requests` entries with kind "area",
  // from `delegate area`). An older engine would count them as limit requests and show them as
  // "undefined=undefined", so it must refuse the tree. Nothing on disk is rewritten.
  { from: 3, to: 4, name: 'accept pending area requests in passports; no data rewritten; stamp format_version 4', run: () => {} },
  // Format 5: a pending area request carries its backend and options (`backend`, `backend_opts`). A format 4
  // engine would approve such a request as a claude node, silently dropping the backend, so it refuses
  // this tree (checkTreeFormat: newer than the engine). Requests written before format 5 have no backend
  // field: they stay what they always were, claude. Nothing on disk is rewritten.
  { from: 4, to: 5, name: 'accept backend fields on pending area requests; no data rewritten; stamp format_version 5', run: () => {} },
  // Format 6: prompt retention replaces legacy prompt_journal. A format 5 engine
  // ignores prompt_retention and defaults prompt_journal to on, so it could resume
  // tracked writes; stamping 6 makes that engine refuse the tree. Preserve config,
  // prompt files and history exactly; the step only advances the format stamp.
  { from: 5, to: 6, name: 'use prompt_retention semantics; no data rewritten; stamp format_version 6', run: () => {} },
  // Format 7: tree settings move to Ktav — portable config.ktav, private
  // (ignored) _meta/local.ktav, and a tracked _meta/config.json fence that
  // carries ONLY the format. No private settings are published; the step is
  // resumable and reversible via its own record in _meta/settings-migration/.
  { from: 6, to: 7, name: 'move tree settings to Ktav config.ktav and private _meta/local.ktav with a tracked format fence; no private settings published', run: (_addresses, options) => applySettingsMigration(options), stamp: false },
];

export function migrationPlan(from, to = ENGINE_FORMAT_VERSION) {
  if (from > to) return die(newerTreeMessage(from), 1);
  const steps = [];
  for (let v = from; v < to; v++) {
    const step = MIGRATION_STEPS.find((s) => s.from === v);
    if (!step) return die(`No migration step from format ${v} to ${v + 1} exists in this engine.`, 1);
    steps.push(step);
  }
  return steps;
}

// Runs one step, then stamps its target format. The stamp is the last write of
// the step, so a stamped format always means its step completed.
export function runMigrationStep(step, addresses, options) {
  step.run(addresses, options);
  // stamp:false steps write their own layout (format 7 writes the fence and
  // the Ktav files itself); everything else stamps the target format.
  if (step.stamp === false) return;
  writeLegacyConfig({ ...(readRawConfig() ?? {}), format_version: step.to });
}

export function newerTreeMessage(format, engineVersion = ENGINE_FORMAT_VERSION) {
  return `Refused: the agent tree is format ${format}, newer than this engine (format ${engineVersion}). `
    + 'Upgrade the engine; an older engine must not read or write a newer tree.';
}

// Any passport is a node. A failed birth leaves no passport behind.
export function treeHasNodes() {
  return walkMeta('', 'passport.json').length > 0;
}

// Nothing to migrate yet: no node, no config.json, and no Ktav settings file.
export function treeIsEmpty() {
  return !existsSync(CONFIG_PATH) && !existsSync(CONFIG_KTAV_PATH) && !existsSync(LOCAL_KTAV_PATH) && !treeHasNodes();
}

// Called after a successful birth that found the tree without nodes: this engine
// created the tree, so it starts at the engine's format. Serialized by the config
// mutex and re-reads the format, so two first births stamp the same value in any
// order. A failure must not fail the birth, which already created its node; the
// tree then stays format 0 until `migrate`.
export function stampFirstBirth(address) {
  try {
    withConfigMutex(() => {
      if (readTreeFormat() !== 0) return;
      // Bootstrap the Ktav layout (fence + config.ktav at format 7) directly:
      // this engine created the tree, so it starts at the engine's format.
      applySettingsMigration();
    });
  } catch (error) {
    console.error(`[agent-tree] could not stamp the tree format after the first birth on ${address} `
      + `(${error.message}) — run "migrate" to stamp it.`);
  }
}

// Commands that run a backend call for a node (birth, send, up, relay, delegate, compact,
// session new). Retire, close and the read commands only commit or read.
export function wakesANode(commandName, subName) {
  return ['new', 'send', 'up', 'relay', 'delegate', 'compact'].includes(commandName)
    || (commandName === 'session' && subName === 'new')
    || (commandName === 'area' && subName === 'approve');
}

// Below format 3 a cell is still its own nested repository. Waking a node there
// would let the shared git write into that nested .git, so the wake refuses until
// `migrate` has moved it aside. Formats 4 and 5 (area requests) gate the same way: an
// older-format tree is migrated before any wake, so its passports are not mixed. A tree with no node has no nested cell to corrupt,
// so it is exempt, even when a config was written first (`config set --budget`
// before the first birth): the first birth stamps a format 0 tree.
export function refuseWakeOnOldTree(commandName, subName, {
  readFormat = readTreeFormat, hasNodes = treeHasNodes,
} = {}) {
  if (!wakesANode(commandName, subName)) return;
  const format = readFormat();
  if (format >= ENGINE_FORMAT_VERSION || !hasNodes()) return;
  const what = commandName === 'session' ? 'session new' : commandName;
  die(`Refused: the agent tree is format ${format}; "${what}" wakes a node, which needs format ${ENGINE_FORMAT_VERSION}. `
    + 'Each cell is still its own nested git repository until migrate runs, and the shared git would corrupt it. '
    + 'Run "migrate --check", then "migrate".', 1);
}

// Gate run before every command except `migrate`, which reports the format itself.
// An empty project (no node, no config) has nothing to report yet.
export function checkTreeFormat(commandName, {
  readFormat = readTreeFormat, isEmpty = treeIsEmpty, writeError = console.error,
  engineVersion = ENGINE_FORMAT_VERSION,
} = {}) {
  if (commandName === 'migrate') return;
  const format = readFormat();
  if (format > engineVersion) die(newerTreeMessage(format, engineVersion), 1);
  if (format < engineVersion && !isEmpty()) {
    writeError(`[agent-tree] tree format ${format} is older than this engine (format ${engineVersion}): `
      + 'run "migrate --check", then "migrate" to upgrade it.');
  }
}
