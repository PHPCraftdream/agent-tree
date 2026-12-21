import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  LIMIT_FIELDS, CELL_COMMITS_VALUES, PROMPT_RETENTION_VALUES, PROMPT_JOURNAL_VALUES,
  EngineDie, die, MutexTimeoutError,
  parseNumberArg, parseBudgetArg, parseLimitFieldValue, parseTaskVars, parsePolicyArgv,
  args, sub,
  META_ROOT,
  isSafeShortName, assertValidAddress, assertValidName, caseInsensitiveNameClash, requireFlagValue,
  tasksDir, tasksDoneDir,
  metaDir, dialogPath, lockPath, writeJsonAtomic,
} from '../../foundation/state.js';
import { withConfigMutex, tokenPid, withCellMutex } from '../../coordination/locks-core.js';
import { readTreeFormat, treeHasNodes, ENGINE_FORMAT_VERSION } from '../../coordination/format.js';
import { lockEntries, rootLockGuardEntries, busyLabel, sessionBusyLabel } from '../locks-display.js';
import { readMeta, updateMeta, readConfig, segCount, walkMeta, stamp, runsPath, readRuns, foldFailedBirthCost, assertPolicyFormat } from '../../coordination/meta.js';
import { classifySettingsTree, applyConfigChanges } from '../../../settings/store.js';
import { applySettingsMigration } from '../../../settings/migrate.js';
import { TREE_KTAV_FORMAT } from '../../foundation/state.js';
import {
  journalEntryTaints, withJournalMutex, journalEntries, warnJournalCorruption, journalCorruption,
  nodeOrphanUnknownCount, rootOrphanUnknownCount, failedBirthKnownCost, replayPendingSettlements,
  ensureJournalMigratedLocked, journalEntriesLocked, readCostJournalLocked, journalAppendLocked,
  nodeLedgerFromJournal, journalPath,
} from '../../coordination/journal.js';
import { commitCell, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected } from '../../foundation/git.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from '../../work/tasks.js';
import { sessionNew, sessionClose } from '../../lifecycle/session-lifecycle.js';

// Test seam: the settings/format reads and writes the `config set` path goes
// through. Defaults are the real implementations; production calls use them
// unchanged (tests override properties to drive the layout branches).
export const configViewDeps = {
  classifySettingsTree, readTreeFormat, treeHasNodes, readConfig, assertPolicyFormat,
  applyConfigChanges, applySettingsMigration,
};

export function cmdConfig(subcommand = sub) { // the subcommand: a seam for tests; the dispatcher passes none
  if (subcommand === 'get') {
    console.log(JSON.stringify(readConfig(), null, 2));
    return;
  }
  if (subcommand === 'set') {
    // A bare positional value (`config set fanout_max 1`, forgetting the
    // `--`) matches none of these four flags and used to fall through
    // to a silent rewrite-unchanged-and-print-success —
    // indistinguishable from a config that really did apply. At least
    // one recognized flag is required. !== undefined for the three
    // numeric-ish fields, not a truthy check: `config set --depth-max
    // ""` DID pass a flag (an invalid one) — a truthy check here
    // reported "no flag given" for it instead of letting the per-field
    // check below say "requires a value", the same class of bug fixed
    // for the assignments right after. --hand-worker keeps its old
    // truthy check here on purpose, matching its own (untouched, out of
    // scope) truthy assignment guard below — switching only this one to
    // !== undefined without also fixing that assignment would let
    // `--hand-worker ""` alone pass this guard and then silently no-op.
    if (args['depth-max'] === undefined && args['fanout-max'] === undefined && args.budget === undefined && !args['hand-worker'] && args.policy === undefined && args['cell-commits'] === undefined && args['prompt-retention'] === undefined && args['prompt-journal'] === undefined) {
      die('config set requires at least one of: --depth-max N, --fanout-max N, --budget N|off, --hand-worker <alias>, --policy key=value, --cell-commits current|task|off, --prompt-retention local|off|tracked', 1);
    }
    // Validated before the mutex: a bad key/value dies with nothing written.
    const policyChanges = parsePolicyArgv(process.argv.slice(3));
    const cellCommits = args['cell-commits'] === undefined ? undefined : parseCellCommits(args['cell-commits']);
    const promptRetention = args['prompt-retention'] === undefined ? undefined : parsePromptRetention(args['prompt-retention']);
    const legacyJournal = args['prompt-journal'] === undefined ? undefined : parsePromptJournal(args['prompt-journal']);
    if (promptRetention !== undefined && legacyJournal !== undefined) die('Use only one of --prompt-retention and legacy --prompt-journal.', 1);
    // Refuse before taking a mutex: refusal must not create local lock files or
    // alter config, including for policy updates that need the existing config.
    // Layout-aware: a legacy tree (or an old-format tree with nodes) must be
    // migrated to the Ktav settings layout before `config set` can edit it.
    const layout = configViewDeps.classifySettingsTree();
    const format = configViewDeps.readTreeFormat();
    if (layout === 'legacy' || (format < TREE_KTAV_FORMAT && configViewDeps.treeHasNodes())) {
      die(`Refused: config set requires an existing tree to be migrated to format ${ENGINE_FORMAT_VERSION} first. `
        + 'Run "migrate --check", then "migrate" (after active locks clear).', 1);
    }
    if (args.policy !== undefined) configViewDeps.assertPolicyFormat(configViewDeps.readConfig());
    // Read-modify-write under one mutex: two concurrent `config set`
    // calls both reading the same starting state used to let the
    // second write clobber the first's change (a lost update).
    // Pure argument-shape validation above and cosmetic output below
    // stay outside the lock on purpose.
    const portableChanges = {};
    const localChanges = {};
    if (args['depth-max'] !== undefined) portableChanges.depth_max = parseLimitFieldValue('depth_max', args['depth-max'], '--depth-max');
    if (args['fanout-max'] !== undefined) portableChanges.fanout_max = parseLimitFieldValue('fanout_max', args['fanout-max'], '--fanout-max');
    if (args.budget !== undefined) portableChanges.budget_usd = parseBudgetArg(args.budget);
    if (args['hand-worker']) portableChanges.hand_worker = String(args['hand-worker']);
    if (args['cell-commits'] !== undefined) portableChanges.cell_commits = cellCommits;
    if (promptRetention !== undefined) localChanges.prompt_retention = promptRetention;
    if (args.policy !== undefined) localChanges.policy = { ...policyChanges };
    let legacyMapped = null;
    if (legacyJournal !== undefined && promptRetention === undefined) {
      localChanges.prompt_retention = legacyJournal === 'on' ? 'local' : 'off';
      legacyMapped = localChanges.prompt_retention;
    }
    const cfg = withConfigMutex(() => {
      const layoutNow = configViewDeps.classifySettingsTree();
      if (layoutNow === 'empty') {
        // Bootstrap the Ktav settings layout (fence + config.ktav) first.
        configViewDeps.applySettingsMigration();
      } else if (layoutNow !== 'ktav') {
        die(`Refused: config set requires an existing tree to be migrated to format ${ENGINE_FORMAT_VERSION} first. `
          + 'Run "migrate --check", then "migrate" (after active locks clear).', 1);
      }
      configViewDeps.applyConfigChanges({ portable: portableChanges, local: localChanges });
      return configViewDeps.readConfig();
    });
    if (legacyMapped !== null) {
      console.error(`[agent-tree] --prompt-journal is deprecated; mapped ${legacyJournal} to prompt-retention=${legacyMapped}.`);
    }
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  die('Usage: config get | config set [--depth-max N] [--fanout-max N] [--budget N|off] [--hand-worker <alias>] [--policy key=value] [--cell-commits current|task|off] [--prompt-retention local|off|tracked] (tracked publishes raw prompts to Git)', 1);
}

function parsePromptRetention(raw) {
  if (!PROMPT_RETENTION_VALUES.includes(raw)) die(`--prompt-retention takes local, off or tracked, not ${JSON.stringify(raw)}.`, 1);
  if (raw === 'tracked') console.error('[agent-tree] tracked prompt retention writes raw prompts, including text-revealing file names, into ordinary project Git commits.');
  return raw;
}

function parsePromptJournal(raw) {
  if (!PROMPT_JOURNAL_VALUES.includes(raw)) die(`--prompt-journal takes legacy on or off, not ${JSON.stringify(raw)}.`, 1);
  return raw;
}

// `current`: each cell commits to the checked-out branch of the project repo.
// `task`: per-turn commits are deferred; a task's own brief files commit when
// that task closes, scoped to the task's two paths.
// `off`: the engine never commits there; the files stay for the owner.
function parseCellCommits(raw) {
  if (!CELL_COMMITS_VALUES.includes(raw)) {
    die(`--cell-commits takes current, task or off, not ${JSON.stringify(raw)}.`, 1);
  }
  return raw;
}

// Does NOT change any limit. Only records the ask — a human (via the
// router) decides via `limits approve`. Exit code 5 signals "pending,
// relay upward" to whatever called this (dev/docs/design/plan-agent-tree.md §8.4).

export function cmdRequestLimit() {
  const address = args._[0];
  const field = args.field;
  const value = args.value;
  const reason = args.reason || '(no reason given)';
  if (!address || !field || value === undefined) {
    die('Usage: request-limit <address> --field depth_max|fanout_max|budget_usd --value N --reason "..."', 1);
  }
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const request = { field, value: parseLimitFieldValue(field, value, '--value'), reason, from: address, at: new Date().toISOString() };
  updateMeta(address, (m) => { m.pending_requests.push(request); });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** limit request: ${field}=${value} (${reason})\n`);

  const upTarget = meta.parent || 'the user (this is the tree root)';
  console.log(`Request recorded, limit NOT changed. Relay this to ${upTarget}: "${address} is asking for ${field}=${value}: ${reason}".`);
  throw new EngineDie('', 5);
}

// Agents HAVE Bash, but invoking THIS engine is denied twice over: a
// backend guard rail and system-prompt policy. Router-invoked in
// practice — a human decides every limit bump.

export function cmdLimits(subcommand = sub) {
  if (subcommand !== 'approve') die('Usage: limits approve <address> --field F --value V', 1);
  const address = args._[1]; // args._[0] is the "approve" subcommand token itself
  const field = args.field;
  const value = args.value;
  if (!address || !field || value === undefined) die('Usage: limits approve <address> --field F --value V', 1);
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const approved = parseLimitFieldValue(field, value, '--value');
  updateMeta(address, (m) => {
    m.limits[field] = approved;
    m.pending_requests = m.pending_requests.filter((r) => !(r.field === field));
  });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** user approved ${field}=${value}\n`);
  console.log(`Approved: ${address}.limits.${field} = ${value}`);
}


// `locks` — operator observability over per-session lock files, plus a
// manual override. Live-but-stuck owners are deliberately never
// auto-reclaimed (a slow-but-alive holder is refused as busy instead),
// so a human who has CONFIRMED the holder is really gone — or chooses to
// accept the risk — needs a way to see what is held and force it loose.
