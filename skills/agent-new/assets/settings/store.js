// Read and write the tree settings layer: Ktav config.ktav (tracked portable
// settings), private _meta/local.ktav (ignored overrides), and the tracked
// _meta/config.json format fence. Every read refuses symlinks and disagrees;
// every write is atomic and validated before it lands.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  TREE_KTAV_FORMAT,
} from '../lib/foundation/state/args.js';
import {
  AGENTS_ROOT, META_ROOT, CONFIG_PATH, CONFIG_KTAV_PATH, LOCAL_KTAV_PATH,
} from '../lib/foundation/state/paths.js';
import { die } from '../lib/foundation/state/errors.js';
import { assertPolicyObject } from '../lib/foundation/state/policy.js';
import { parseKtav, setKtavValue, writeKtavFile } from '../ktav/index.js';
import {
  parseConfigKtav, parseLocalKtav, serializeConfigObject, serializeLocalObject,
  effectiveFromLayers, normalizeLegacyConfig, CONFIG_KTAV_SCHEMA, LOCAL_KTAV_SCHEMA,
  LOCAL_TREE_KEYS,
} from './schema.js';
import {
  lstatOrNull, assertPlainDir, assertRegularTarget, readRegularText,
  writeTextAtomicSafe, removeRegularFile,
} from './files.js';
import { fenceText, parseFenceText, assertFenceMatches } from './fence.js';

// Full (or format-only) read of a Ktav settings tree rooted at `root`.
// Returns null when neither config.ktav nor local.ktav exists (not a Ktav
// tree). Never guesses: a local.ktav without config.ktav, a fence/format
// disagreement, or a newer tree is a refusal.
export function readKtavTreeAt(root, { formatOnly = false } = {}) {
  const ck = join(root, 'config.ktav');
  const lk = join(root, '_meta', 'local.ktav');
  const fencePath = join(root, '_meta', 'config.json');
  assertPlainDir(root, 'the agents root');
  assertPlainDir(join(root, '_meta'), 'the metadata directory');
  const configStat = lstatOrNull(ck);
  const localStat = lstatOrNull(lk);
  if (configStat === null && localStat === null) return null;
  if (configStat === null) {
    die('Refused: local.ktav exists without config.ktav; refusing to guess which settings are active.', 1);
  }
  const configSource = readRegularText(ck, 'config.ktav');
  let raw;
  try {
    raw = parseKtav(configSource, { strict: true });
  } catch (error) {
    die(`Invalid Ktav configuration in ${ck}: ${error.message}`, 1);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !Number.isInteger(raw.format_version) || raw.format_version < 0) {
    die(`Invalid Ktav configuration in ${ck}: format_version must be a non-negative integer.`, 1);
  }
  if (raw.format_version < TREE_KTAV_FORMAT) {
    die(`Refused: config.ktav records format ${raw.format_version}, below the required Ktav settings format ${TREE_KTAV_FORMAT}; refusing to read it.`, 1);
  }
  if (formatOnly) {
    const fenceSource = readRegularText(fencePath, 'the format fence');
    if (fenceSource === null) {
      die(`Refused: config.ktav exists without the ${fencePath} format fence.`, 1);
    }
    assertFenceMatches(parseFenceText(fenceSource, fencePath), raw.format_version, fencePath);
    return { format: raw.format_version, configSource, localSource: null };
  }
  if (raw.format_version > TREE_KTAV_FORMAT) {
    die(`Refused: the agent tree is format ${raw.format_version}, newer than this engine (format ${TREE_KTAV_FORMAT}). `
      + 'Upgrade the engine; an older engine must not read or write a newer tree.', 1);
  }
  const portable = parseConfigKtav(configSource, ck);
  const fenceSource = readRegularText(fencePath, 'the format fence');
  if (fenceSource === null) {
    die(`Refused: config.ktav exists without the ${fencePath} format fence.`, 1);
  }
  assertFenceMatches(parseFenceText(fenceSource, fencePath), portable.format_version, fencePath);
  const localSource = readRegularText(lk, 'local.ktav');
  const local = localSource === null ? {} : parseLocalKtav(localSource, lk);
  return { format: portable.format_version, fenceSource, configSource, localSource, portable, local };
}

// True when the tree at AGENTS_ROOT uses the Ktav settings layout (a valid,
// fence-agreeing config.ktav of the engine's format or newer). Any failure
// reads as "not Ktav" — callers fall back to the legacy layout.
export function isKtavTreeLayout() {
  try {
    const tree = readKtavTreeAt(AGENTS_ROOT, { formatOnly: true });
    return !!(tree && tree.format >= TREE_KTAV_FORMAT);
  } catch {
    return false;
  }
}

// 'ktav' | 'legacy' | 'empty' by file presence alone, with the Ktav branch
// fully validated (a corrupt pair refuses here too). Symlinked legacy
// config.json refuses rather than reads.
export function classifySettingsTree() {
  const configKtav = lstatOrNull(CONFIG_KTAV_PATH);
  const localKtav = lstatOrNull(LOCAL_KTAV_PATH);
  if (configKtav !== null || localKtav !== null) {
    readKtavTreeAt(AGENTS_ROOT, { formatOnly: true });
    return 'ktav';
  }
  const legacy = lstatOrNull(CONFIG_PATH);
  if (legacy === null) return 'empty';
  assertRegularTarget(CONFIG_PATH, 'the configuration');
  return 'legacy';
}

// The one settings read: effective layers on a Ktav tree, the legacy config
// normalization otherwise. Warn goes to stderr like the old readConfig.
export function readTreeConfigSettings({ warn = (...parts) => console.error(...parts) } = {}) {
  const ktav = readKtavTreeAt(AGENTS_ROOT);
  if (ktav) return effectiveFromLayers(ktav.portable, ktav.local);
  let stored = {};
  if (lstatOrNull(CONFIG_PATH) === null) {
    return normalizeLegacyConfig({}, { configPath: CONFIG_PATH, warn, sourceExists: false });
  }
  assertRegularTarget(CONFIG_PATH, 'the configuration');
  const text = readRegularText(CONFIG_PATH, 'the configuration');
  let parsed;
  try {
    parsed = JSON.parse(text) || {};
  } catch (e) {
    die(`Config file is corrupt and cannot be parsed: ${CONFIG_PATH}\n  ${e.message}\n`
      + '  Delete it to fall back to session defaults, or restore it from your project history.', 1);
  }
  if (Number.isInteger(parsed.format_version) && parsed.format_version > TREE_KTAV_FORMAT - 1) {
    die(`Refused: ${CONFIG_PATH} is a format ${parsed.format_version} fence but ${CONFIG_KTAV_PATH} is missing; `
      + 'restore config.ktav from your project history or delete the fence to fall back to defaults.', 1);
  }
  return normalizeLegacyConfig(parsed, { configPath: CONFIG_PATH, warn, sourceExists: true });
}

const PORTABLE_INPUT_KEYS = Object.freeze(['depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits']);
const WRITE_INPUT_KEYS = Object.freeze(['format_version', ...PORTABLE_INPUT_KEYS, 'policy', 'prompt_retention']);

// Write a full Ktav tree configuration from a config-shaped object (the new
// `writeConfig`): config.ktav, private local.ktav (when anything is local),
// then the tracked format fence LAST, so a crash never leaves a fence
// promising a tree that does not exist yet.
export function writeNewTreeConfig(cfg, override = {}) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    die('Refused: tree configuration must be a plain object.', 1);
  }
  for (const key of Object.keys(cfg)) {
    if (!WRITE_INPUT_KEYS.includes(key)) {
      die(`Refused: unsupported field ${key} for a Ktav tree configuration.`, 1);
    }
  }
  if (cfg.format_version !== undefined && cfg.format_version !== TREE_KTAV_FORMAT) {
    die(`Refused: a Ktav tree configuration must carry format_version ${TREE_KTAV_FORMAT}, found ${JSON.stringify(cfg.format_version)}.`, 1);
  }
  const portable = { format_version: TREE_KTAV_FORMAT };
  for (const key of PORTABLE_INPUT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(cfg, key)) portable[key] = cfg[key];
  }
  const local = {};
  if (Object.prototype.hasOwnProperty.call(cfg, 'policy')) {
    const policy = assertPolicyObject(cfg.policy, CONFIG_PATH);
    if (Object.keys(policy).length > 0) local.policy = { ...policy };
  }
  if (Object.prototype.hasOwnProperty.call(cfg, 'prompt_retention')) local.prompt_retention = cfg.prompt_retention;
  // Preserve existing, valid local.ktav address sections across a rewrite:
  // a full-tree write must not silently drop private per-address settings.
  const sections = {};
  if (lstatOrNull(LOCAL_KTAV_PATH) !== null && lstatOrNull(CONFIG_KTAV_PATH) !== null
    && lstatOrNull(CONFIG_PATH) !== null) {
    const existingTree = readKtavTreeAt(AGENTS_ROOT);
    if (existingTree) {
      for (const key of Object.keys(existingTree.local)) {
        if (!LOCAL_TREE_KEYS.includes(key)) sections[key] = existingTree.local[key];
      }
    }
  }
  for (const key of Object.keys(sections).sort()) local[key] = sections[key];
  const configText = serializeConfigObject(portable);
  const hasLocal = Object.keys(local).length > 0;
  const localText = hasLocal ? serializeLocalObject(local) : null;
  const ops = { writeKtavFile, writeTextAtomicSafe, removeRegularFile, assertRegularTarget, ...override };
  assertPlainDir(AGENTS_ROOT, 'the agents root');
  assertPlainDir(META_ROOT, 'the metadata directory');
  if (!lstatOrNull(AGENTS_ROOT)) mkdirSync(AGENTS_ROOT, { recursive: true });
  if (!lstatOrNull(META_ROOT)) mkdirSync(META_ROOT, { recursive: true });
  ops.assertRegularTarget(CONFIG_KTAV_PATH, 'config.ktav');
  ops.assertRegularTarget(LOCAL_KTAV_PATH, 'local.ktav');
  ops.assertRegularTarget(CONFIG_PATH, 'the format fence');
  try {
    ops.writeKtavFile(CONFIG_KTAV_PATH, configText, { strict: true, schema: CONFIG_KTAV_SCHEMA });
  } catch (error) {
    die(`Refused: config.ktav could not be written: ${error.message}`, 1);
  }
  if (localText !== null) {
    try {
      ops.writeKtavFile(LOCAL_KTAV_PATH, localText, { strict: true, schema: LOCAL_KTAV_SCHEMA });
    } catch (error) {
      die(`Refused: local.ktav could not be written: ${error.message}`, 1);
    }
  } else {
    ops.removeRegularFile(LOCAL_KTAV_PATH, 'local.ktav');
  }
  ops.writeTextAtomicSafe(CONFIG_PATH, fenceText(TREE_KTAV_FORMAT), { mode: 0o644 });
}

const PORTABLE_EDIT_ORDER = Object.freeze(['depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits']);

// Delta edit of an EXISTING Ktav tree, under the config mutex. Comments in
// both Ktav files are preserved: point edits splice the source, files are
// only rewritten when a change was actually prepared. Both files are
// prepared in memory first; nothing is written unless every edit validates.
export function applyConfigChanges({ portable = {}, local = {} } = {}, override = {}) {
  const ops = { writeKtavFile, writeTextAtomicSafe, removeRegularFile, assertRegularTarget, ...override };
  const tree = readKtavTreeAt(AGENTS_ROOT);
  if (!tree) {
    die('Refused: no Ktav tree configuration exists; run migrate or create the tree first.', 1);
  }
  let newConfigSource = tree.configSource;
  let newLocalSourceForPortable = tree.localSource;
  const orderedPortableKeys = PORTABLE_EDIT_ORDER.filter((key) => Object.prototype.hasOwnProperty.call(portable, key));
  if (orderedPortableKeys.length) {
    try {
      for (const key of orderedPortableKeys) {
        newConfigSource = setKtavValue(newConfigSource, [key], portable[key], { strict: true, schema: CONFIG_KTAV_SCHEMA });
        // An explicit owner choice must not be silently masked by a migrated
        // local override of the same key: update the local layer too.
        if (tree.localSource !== null) {
          const parsedLocal = parseLocalKtav(tree.localSource, LOCAL_KTAV_PATH);
          if (Object.prototype.hasOwnProperty.call(parsedLocal, key)) {
            newLocalSourceForPortable = setKtavValue(newLocalSourceForPortable, [key], portable[key], { strict: true, schema: LOCAL_KTAV_SCHEMA });
          }
        }
      }
      if (newLocalSourceForPortable !== null) {
        parseLocalKtav(newLocalSourceForPortable, LOCAL_KTAV_PATH);
      }
      parseConfigKtav(newConfigSource, CONFIG_KTAV_PATH);
    } catch (error) {
      die(`Refused: config.ktav cannot be edited safely: ${error.message}`, 1);
    }
  }
  const hasLocalChanges = Object.keys(local).length > 0;
  let newLocalSource = newLocalSourceForPortable;
  if (hasLocalChanges) {
    try {
      if (tree.localSource === null) {
        const obj = {};
        if (local.policy !== undefined) {
          const policy = assertPolicyObject(local.policy, 'local tree policy');
          if (Object.keys(policy).length > 0) obj.policy = { ...policy };
        }
        if (local.prompt_retention !== undefined) obj.prompt_retention = local.prompt_retention;
        newLocalSource = serializeLocalObject(obj);
      } else {
        // Start from the portable-updated source so point edits for local
        // keys apply on top of it (portable key updates are preserved).
        let source = newLocalSourceForPortable;
        // comments; policy keys are handled key-by-key as before.
        for (const key of Object.keys(local)) {
          if (key === 'policy' || local[key] === undefined) continue;
          source = setKtavValue(source, [key], local[key], { strict: true, schema: LOCAL_KTAV_SCHEMA });
        }
        if (local.policy !== undefined) {
          const policy = assertPolicyObject(local.policy, 'local tree policy');
          const parsed = parseLocalKtav(newLocalSourceForPortable, LOCAL_KTAV_PATH);
          if (Object.prototype.hasOwnProperty.call(parsed, 'policy')) {
            for (const [key, value] of Object.entries(policy)) {
              source = setKtavValue(source, ['policy', key], value, { strict: true, schema: LOCAL_KTAV_SCHEMA });
            }
          } else {
            source = setKtavValue(source, ['policy'], { ...policy }, { strict: true, schema: LOCAL_KTAV_SCHEMA });
          }
        }
        newLocalSource = source;
        parseLocalKtav(newLocalSource, LOCAL_KTAV_PATH);
      }
    } catch (error) {
      die(`Refused: local.ktav cannot be edited safely: ${error.message}`, 1);
    }
  }
  try {
    if (newConfigSource !== tree.configSource) {
      ops.assertRegularTarget(CONFIG_KTAV_PATH, 'config.ktav');
      ops.writeKtavFile(CONFIG_KTAV_PATH, newConfigSource, { strict: true, schema: CONFIG_KTAV_SCHEMA });
    }
    if (newLocalSource !== tree.localSource) {
      ops.assertRegularTarget(LOCAL_KTAV_PATH, 'local.ktav');
      ops.writeKtavFile(LOCAL_KTAV_PATH, newLocalSource, { strict: true, schema: LOCAL_KTAV_SCHEMA });
    }
  } catch (error) {
    die(`Refused: the Ktav settings files could not be written: ${error.message}`, 1);
  }
  return true;
}
