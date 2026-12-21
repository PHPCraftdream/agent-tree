// Tree settings over Ktav (format 7): schemas, legacy normalization, layer
// merge, and the legacy-config -> portable/local split plan used by migration.
// Pure: no filesystem access here.
import { parseKtav, serializeKtav, validateKtav } from '../ktav/index.js';
import {
  CONFIG_DEFAULTS, CELL_COMMITS_VALUES, PROMPT_RETENTION_VALUES, TREE_KTAV_FORMAT,
} from '../lib/foundation/state/args.js';
import {
  POLICY_KEYS, POLICY_DEFAULTS, POLICY_VALUES, assertPolicyObject,
} from '../lib/foundation/state/policy.js';
import { CONFIG_PATH, assertValidAddress, assertValidName } from '../lib/foundation/state/paths.js';
import { die } from '../lib/foundation/state/errors.js';

// Portable (tracked) tree settings. Unknown fields are refused: a reader must
// never silently ignore a setting a newer engine relies on.
export const CONFIG_KTAV_SCHEMA = {
  type: 'object',
  required: ['format_version'],
  fields: {
    format_version: { type: 'integer', min: 0 },
    depth_max: { type: 'integer', min: 0 },
    fanout_max: { type: 'integer', min: 0 },
    budget_usd: { type: 'number', min: 0, nullable: true },
    hand_worker: { type: 'string' },
    cell_commits: { type: 'string', oneOf: CELL_COMMITS_VALUES },
  },
};

// Private (ignored) local layer: per-key overrides only. No tree-address
// sections, no `agent.ktav`, no prompt_journal, sessions or model — unknown
// fields are refused. `hand_worker` is allowed as a local override as well,
// so a private hand_worker setting can stay out of the tracked layer.
const POLICY_FIELDS = {};
for (const key of POLICY_KEYS) POLICY_FIELDS[key] = { type: 'string', oneOf: POLICY_VALUES[key] };
const SESSION_FIELDS = {
  backend: { type: 'string' },
  backend_opts: { type: 'object', fields: { timeout: { type: 'any' }, 'policy-unenforced': { type: 'string', oneOf: ['ack'] } } },
  backendOpts: { type: 'object', fields: { timeout: { type: 'any' }, 'policy-unenforced': { type: 'string', oneOf: ['ack'] } } },
};
export const LOCAL_SESSION_SCHEMA = { type: 'object', fields: SESSION_FIELDS };
export const LIMITS_SECTION_SCHEMA = {
  type: 'object',
  fields: {
    depth_max: { type: 'integer', min: 0 },
    fanout_max: { type: 'integer', min: 0 },
    budget_usd: { type: 'number', min: 0, nullable: true },
  },
};
export const LOCAL_ACTIVATION_SCHEMA = {
  type: 'object',
  fields: {
    backend: { type: 'string' },
    model: { type: 'string' },
    depth_max: { type: 'integer', min: 0 },
    fanout_max: { type: 'integer', min: 0 },
    budget_usd: { type: 'number', min: 0 },
  },
};
export const LOCAL_SECTION_SCHEMA = {
  type: 'object',
  fields: {
    model: { type: 'string', nullable: true },
    effort: { type: 'string', nullable: true },
    limits: LIMITS_SECTION_SCHEMA,
    policy: { type: 'object', fields: POLICY_FIELDS },
    local_activation: LOCAL_ACTIVATION_SCHEMA,
    restored_from_profile: { type: 'boolean' },
    restored_portable_state: { type: 'string', oneOf: ['active', 'retired'] },
    sessions: { type: 'object', additional: LOCAL_SESSION_SCHEMA },
  },
};
export const LOCAL_KTAV_SCHEMA = {
  type: 'object',
  fields: {
    depth_max: { type: 'integer', min: 0 },
    fanout_max: { type: 'integer', min: 0 },
    budget_usd: { type: 'number', min: 0, nullable: true },
    hand_worker: { type: 'string' },
    cell_commits: { type: 'string', oneOf: CELL_COMMITS_VALUES },
    prompt_retention: { type: 'string', oneOf: PROMPT_RETENTION_VALUES },
    policy: { type: 'object', fields: POLICY_FIELDS },
  },
  additional: LOCAL_SECTION_SCHEMA,
};

// The local.ktav tree-level field names (everything else is an address
// section, validated by LOCAL_SECTION_SCHEMA via `additional`).
export const LOCAL_TREE_KEYS = Object.freeze([
  'depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits', 'prompt_retention', 'policy',
]);

// Post-parse normalization for local.ktav: validate every non-tree key as a
// tree address, canonicalize camelCase session `backendOpts` aliases to
// `backend_opts`, and check backend option values. Clones; never mutates
// the caller's object.
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizeLocalLayer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    die('Refused: local.ktav must be a plain object of tree settings and address sections.', 1);
  }
  const out = { ...value };
  for (const key of Object.keys(out)) {
    if (LOCAL_TREE_KEYS.includes(key)) continue;
    assertValidAddress(key);
    const section = out[key];
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      die(`Refused: local.ktav section ${key} must be a plain object.`, 1);
    }
    const next = { ...section };
    if (section.sessions !== undefined) {
      const sessions = { ...section.sessions };
      for (const name of Object.keys(sessions)) {
        assertValidName(name, 'local session name');
        const session = sessions[name];
        if (!session || typeof session !== 'object' || Array.isArray(session)) {
          die(`Refused: local.ktav session ${name} in ${key} must be a plain object.`, 1);
        }
        const hasSnake = Object.prototype.hasOwnProperty.call(session, 'backend_opts');
        const hasCamel = Object.prototype.hasOwnProperty.call(session, 'backendOpts');
        if (hasSnake && hasCamel) {
          die(`Refused: local.ktav session ${name} for ${key} sets both backend_opts and backendOpts; refusing to choose a winner.`, 1);
        }
        const entry = { ...session };
        const opts = hasCamel ? entry.backendOpts : entry.backend_opts;
        if (hasCamel) delete entry.backendOpts;
        if (opts !== undefined) {
          if (!isPlainObject(opts)) {
            die(`Refused: local.ktav session ${name} for ${key} has a backend_opts that is not a plain object.`, 1);
          }
          const optNext = { ...opts };
          if (Object.prototype.hasOwnProperty.call(opts, 'timeout')
            && typeof opts.timeout !== 'string'
            && !(typeof opts.timeout === 'number' && Number.isFinite(opts.timeout))) {
            die(`Refused: local.ktav session ${name} for ${key} has a backend_opts.timeout that is not a string or finite number.`, 1);
          }
          entry.backend_opts = optNext;
          sessions[name] = entry;
        } else {
          sessions[name] = entry;
        }
      }
      next.sessions = sessions;
    }
    out[key] = next;
  }
  return out;
}


function dieKtav(where, error) {
  die(`Invalid Ktav configuration in ${where}: ${error.message}`, 1);
}

export function parseConfigKtav(source, where) {
  try {
    return parseKtav(source, { strict: true, schema: CONFIG_KTAV_SCHEMA });
  } catch (error) {
    return dieKtav(where, error);
  }
}

export function parseLocalKtav(source, where) {
  try {
    return normalizeLocalLayer(parseKtav(source, { strict: true, schema: LOCAL_KTAV_SCHEMA }));
  } catch (error) {
    return dieKtav(where, error);
  }
}

export function serializeConfigObject(obj) {
  try {
    validateKtav(obj, CONFIG_KTAV_SCHEMA);
    return serializeKtav(obj);
  } catch (error) {
    return dieKtav('config.ktav', error);
  }
}

export function serializeLocalObject(obj) {
  try {
    validateKtav(obj, LOCAL_KTAV_SCHEMA);
    const normalized = normalizeLocalLayer(obj);
    validateKtav(normalized, LOCAL_KTAV_SCHEMA);
    return serializeKtav(normalized);
  } catch (error) {
    return dieKtav('local.ktav', error);
  }
}

// The legacy readConfig normalization (meta/impl.js semantics, verbatim
// messages), extracted so migration can plan against the exact same result.
// Never writes disk.
export function normalizeLegacyConfig(stored, { configPath, warn = () => {}, sourceExists = true } = {}) {
  const where = configPath ?? CONFIG_PATH;
  if (!Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && stored.prompt_journal === undefined && sourceExists) {
    warn('[agent-tree] existing config has no prompt_retention setting; using private local retention. Previously tracked prompt files/history, if any, are untouched.');
  }
  if (!Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && stored.prompt_journal !== undefined) {
    const legacy = stored.prompt_journal;
    if (legacy === 'on') stored.prompt_retention = 'local';
    else if (legacy === 'off') stored.prompt_retention = 'off';
    else return die(`Config has unsupported legacy prompt_journal value ${JSON.stringify(legacy)}; set prompt_retention explicitly after reviewing it.`, 1);
    warn(`[agent-tree] migrated legacy prompt_journal=${legacy} to prompt_retention=${stored.prompt_retention}; existing prompts/ copies and history were left unchanged. Review for previously tracked prompt text.`);
  }
  if (Object.prototype.hasOwnProperty.call(stored, 'prompt_retention') && !['local', 'off', 'tracked'].includes(stored.prompt_retention)) {
    return die(`Config has invalid prompt_retention ${JSON.stringify(stored.prompt_retention)}; allowed values: local, off, tracked.`, 1);
  }
  // An explicit existing prompt_retention wins over the obsolete key.
  const clean = { ...stored };
  delete clean.prompt_journal;
  return { ...CONFIG_DEFAULTS, ...clean, policy: { ...POLICY_DEFAULTS, ...assertPolicyObject(clean.policy, where) } };
}

// Merge the portable (tracked) and private (local) layers into the one
// readConfig()-shaped object every reader consumes. Absence != null != 0:
// only an OWN property is a setting; explicit null/0 survive.
export function effectiveFromLayers(portable, local) {
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
  const layered = (key) => has(local, key) ? local[key] : has(portable, key) ? portable[key] : CONFIG_DEFAULTS[key];
  const effective = { ...CONFIG_DEFAULTS };
  for (const key of [...PORTABLE_FIELDS, 'prompt_retention']) effective[key] = layered(key);
  const localPolicy = local && local.policy && typeof local.policy === 'object' && !Array.isArray(local.policy) ? local.policy : {};
  effective.policy = { ...POLICY_DEFAULTS, ...assertPolicyObject(localPolicy, 'local tree policy') };
  effective.prompt_retention = has(local, 'prompt_retention') ? local.prompt_retention : CONFIG_DEFAULTS.prompt_retention;
  effective.format_version = has(portable, 'format_version') ? portable.format_version : undefined;
  return effective;
}

const COMPARABLE_KEYS = ['depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits', 'prompt_retention'];

function canonicalJson(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = value[key];
    return JSON.stringify(out);
  }
  return JSON.stringify(value ?? null);
}

export function settingsEquivalent(a, b) {
  for (const key of COMPARABLE_KEYS) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return canonicalJson(a.policy ?? {}) === canonicalJson(b.policy ?? {});
}

export function assertSettingsEquivalent(a, b) {
  if (!settingsEquivalent(a, b)) {
    die('Refused: planned Ktav settings are not equivalent to the legacy configuration; migration aborted before changing anything.', 1);
  }
}

const LEGACY_KEYS = Object.freeze([
  'format_version', 'depth_max', 'fanout_max', 'budget_usd', 'hand_worker',
  'cell_commits', 'policy', 'prompt_retention', 'prompt_journal',
]);
// Portable keys copied only when PRESENT, in canonical write order: an
// explicit null/0 or an explicit value equal to a default is preserved.
export const PORTABLE_FIELDS = Object.freeze(['depth_max', 'fanout_max', 'budget_usd', 'hand_worker', 'cell_commits']);
const PORTABLE_KEYS = PORTABLE_FIELDS;

function dieWrap(message, error) {
  die(`${message}: ${error.message}`, 1);
}

// Parse an explicit portable-fields selection (comma-separated string, array
// of strings, or absent). Unknown, duplicate, or non-string fields refuse;
// the result is in PORTABLE_FIELDS canonical order.
export function parsePortableFields(value) {
  if (value === undefined || value === null) return [];
  const parts = typeof value === 'string'
    ? value.split(',')
    : Array.isArray(value) ? value : null;
  if (parts === null || parts.some((part) => typeof part !== 'string')) {
    die('Refused: portable fields must be a comma-separated string or an array of field names.', 1);
  }
  const seen = [];
  for (const raw of parts) {
    const key = raw.trim();
    if (!PORTABLE_FIELDS.includes(key) || seen.includes(key)) {
      die(`Refused: unknown or duplicate portable field(s) ${JSON.stringify(key)}; allowed: ${PORTABLE_FIELDS.join(', ')}.`, 1);
    }
    seen.push(key);
  }
  return PORTABLE_FIELDS.filter((key) => seen.includes(key));
}

// Resolve a caller's portable-owner choice: null when no choice was made,
// otherwise the parsed field list; anything else refuses.
export function resolvePortableChoice(options) {
  if (options === undefined || options === null) return null;
  if (typeof options === 'string' || Array.isArray(options)) return parsePortableFields(options);
  if (typeof options === 'object') {
    for (const key of ['portableFields', 'portable', 'fields']) {
      if (Object.prototype.hasOwnProperty.call(options, key)) return parsePortableFields(options[key]);
    }
    return null;
  }
  die('Refused: invalid portable-fields selection; expected a comma-separated string, an array, or an object with portableFields/portable/fields.', 1);
}

// Split one legacy config.json object into { portable, local } Ktav objects
// for migration, refusing anything that would be silently dropped or would
// not read back as the same effective settings.
export function planLegacySplit(stored, configPath = CONFIG_PATH, options = {}) {
  const unsupported = Object.keys(stored).filter((key) => !LEGACY_KEYS.includes(key));
  if (unsupported.length) {
    die(`Refused: legacy configuration has unsupported field(s) ${unsupported.join(', ')}; migration will not silently drop them (${configPath}).`, 1);
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(stored, key);
  const portableFields = resolvePortableChoice(options) ?? [];
  const portableSet = new Set(portableFields);
  const portable = { format_version: TREE_KTAV_FORMAT };
  const local = {};
  // Without an explicit owner choice, portable config.ktav receives ONLY
  // format_version: old portable keys stay in the private local.ktav and are
  // NOT silently published to the tracked layer.
  for (const key of PORTABLE_FIELDS) {
    if (!has(key)) continue;
    if (portableSet.has(key)) portable[key] = stored[key];
    else local[key] = stored[key];
  }
  try {
    validateKtav(portable, CONFIG_KTAV_SCHEMA);
  } catch (error) {
    dieWrap('Refused: legacy configuration is not valid for Ktav migration', error);
  }
  if (has('policy')) {
    const policy = assertPolicyObject(stored.policy, configPath);
    if (Object.keys(policy).length > 0) local.policy = { ...policy };
  }
  if (has('prompt_retention')) {
    if (!PROMPT_RETENTION_VALUES.includes(stored.prompt_retention)) {
      die(`Config has invalid prompt_retention ${JSON.stringify(stored.prompt_retention)}; allowed values: local, off, tracked.`, 1);
    }
    local.prompt_retention = stored.prompt_retention;
  } else if (stored.prompt_journal !== undefined) {
    const legacy = stored.prompt_journal;
    if (legacy !== 'on' && legacy !== 'off') {
      die(`Config has unsupported legacy prompt_journal value ${JSON.stringify(legacy)}; set prompt_retention explicitly after reviewing it.`, 1);
    }
    local.prompt_retention = legacy === 'on' ? 'local' : 'off';
  }
  try {
    validateKtav(local, LOCAL_KTAV_SCHEMA);
  } catch (error) {
    dieWrap('Refused: legacy configuration is not valid for Ktav migration', error);
  }
  const effective = effectiveFromLayers(portable, local);
  const legacyEffective = normalizeLegacyConfig({ ...stored }, { configPath, warn: () => {}, sourceExists: true });
  if (!settingsEquivalent(effective, legacyEffective)) {
    die('Refused: planned Ktav settings are not equivalent to the legacy configuration; migration aborted before changing anything.', 1);
  }
  return { portable, local, effective, legacyEffective, portableFields };
}
