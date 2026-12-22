import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emitJson } from '../json.js';
import {
  LIMIT_FIELDS,
  EngineDie, die, dieBeforeWork, preWork, MutexTimeoutError,
  parseNumberArg, parseBudgetArg, parseLimitFieldValue, parseTaskVars,
  args, sub,
  META_ROOT,
  isSafeShortName, assertValidAddress, assertValidName, caseInsensitiveNameClash, requireFlagValue,
  resolveCaller, CALLER_ENV,
  tasksDir, tasksDoneDir,
  metaDir, dialogPath, lockPath, writeJsonAtomic,
} from '../../foundation/state.js';
import { withConfigMutex, tokenPid, withCellMutex } from '../../coordination/locks-core.js';
import { lockEntries, rootLockGuardEntries, busyLabel, sessionBusyLabel } from '../locks-display.js';
import { readMeta, updateMeta, readConfig, writeConfig, segCount, walkMeta, stamp, runsPath, readRuns, foldFailedBirthCost } from '../../coordination/meta.js';
import {
  journalEntryTaints, withJournalMutex, journalEntries, warnJournalCorruption, journalCorruption,
  nodeOrphanUnknownCount, rootOrphanUnknownCount, failedBirthKnownCost, replayPendingSettlements,
  ensureJournalMigratedLocked, journalEntriesLocked, readCostJournalLocked, journalAppendLocked,
  nodeLedgerFromJournal, journalPath,
} from '../../coordination/journal.js';
import { commitCell, commitTaskCell, cellCommitsMode, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected, bindTaskFiles, taskTrackProblem, splitTrackRef, readTrackingStore, repositoryDeps, TASK_TRACK_LIMITS } from '../../foundation/git.js';
import {
  CLOSE_USAGE, assertCloseOwnership, assertCloseReport, closeDigest, closeDocuments, composeClosedBody, findClosed, inspectMemory, parseCloseFlags, refreshBriefNavigation, refreshNavigation,
} from '../../work/tasks/closure.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from '../../work/tasks.js';
import { sessionNew, sessionClose } from '../../lifecycle/session-lifecycle.js';

let taskPathExists = existsSync;
let taskReadStdin = () => readFileSync(0, 'utf8');

export function setTaskDisplayDepsForTests({ existsSync: exists = existsSync, readStdin = null } = {}) {
  const previous = taskPathExists;
  const previousStdin = taskReadStdin;
  taskPathExists = exists;
  if (readStdin) taskReadStdin = readStdin;
  return () => { taskPathExists = previous; taskReadStdin = previousStdin; };
}

// --track names cell-relative files bound to the opened task (cell_commits=task):
// their changes, if unambiguous AND confirmed at close (--confirm <path>@<sha256>),
// commit with this task at "task done".
const TASK_USAGE = 'Usage: task list [address] [--json] '
  + '| task open <address> --slug <slug> [--task-var k=v ...] [--track <cell-relative-file>]...   (brief body comes from stdin) '
  + '| task resolve <address> <brief-name-or-slug> '
  + `| task done <address> <brief-name-or-slug> ${CLOSE_USAGE} [--confirm <cell-relative-file>@<sha256>]...   (report comes from stdin)`;

/// Repeatable --track <path> for `task open`, parsed the same way
/// parseTaskVars is (scan argv, bypassing parseArgs — a repeatable flag whose
/// values are free-form paths would collide with parseArgs' known-key set).
function parseTaskTracks(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--track') continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) die('--track requires a value: --track <cell-relative path>', 1);
    out.push(next);
    i++;
  }
  return out;
}

/// Repeatable `--confirm <path>@<sha256>` for `task done` (task mode), parsed
/// the same way parseTaskTracks is. H7: a tracked file commits at close only
/// when the close CONFIRMS its exact final bytes — the open-time hash proves
/// only the baseline, so a manual owner edit after a clean-at-open bind is
/// never committed without this explicit consent (and a deletion can never
/// be confirmed at all). Duplicate paths are deduped when the hashes agree
/// and refused when they differ.
function parseTaskConfirms(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--confirm') continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) die('--confirm requires a value: --confirm <cell-relative path>@<sha256>', 1);
    const { path, hash, problem } = splitTrackRef(next);
    if (problem) die(`--confirm "${next}" refused: ${problem}`, 1);
    if (out[path] !== undefined && out[path] !== hash) die(`--confirm "${next}" refused: the path is confirmed twice with different hashes`, 1);
    out[path] = hash;
    i++;
  }
  return out;
}

/// COLD: print the one open brief a name-or-fragment refers to, and
/// nothing else.
///
/// Resolution used to be reachable only by USING a brief (--task-file,
/// --task-resume, task done), so anything that merely needed the path —
/// an external tool feeding the brief to something that isn't a
/// backend, a human checking which file a slug means — had to
/// reimplement the rule: substring match, ambiguity is an error, and a
/// hit under tasks/done/ reports differently from a miss.
/// Reimplementing it elsewhere means two rules that drift; exposing it
/// costs nothing, since every refusal is already written.
function taskResolve() {
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);
  console.log(`tasks/${resolveTaskFile(address, needle)}`);
}


/// Opening half of a two-phase dispatch: write the brief, commit it,
/// print its path — and make NO backend call.
///
/// `send --task` fuses the two — right for a one-shot, wrong for real
/// work. Preparing a brief is fast and worth reading before it goes
/// out; the dispatch runs in the background for minutes to hours.
/// Fused, the router can't see the path or the rendered preamble until
/// the call it already committed to finishes. So callers split it
/// outside the engine, and once they own a brief-writing step they stop
/// using tasks/ as the engine defines it. Splitting it here keeps one
/// writer, one naming rule, one collision check.
function taskOpen() {
  const address = args._[1];
  if (!address) die(TASK_USAGE, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Same guard and exit code as cmdSend: a brief for a retired agent
  // can never be dispatched, hence never closed, and would sit in
  // `task list` open forever — a phantom work item created by a
  // command that reported success.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — it cannot be woken, so a brief for it could never be dispatched or closed.`, 6);
  const slug = requireFlagValue('slug', '--slug requires a value: --slug <slug>');
  if (slug === undefined) die('task open requires --slug <slug>', 1);
  const body = taskReadStdin().trim();
  if (!body) die('refusing to open an empty brief — pipe the brief body on stdin', 1);
  // Explicit binding for the close commit (cell_commits=task): each --track
  // names a note/charter file the task may commit at close, IF its content
  // changed since this open. Validated BEFORE the brief write, so a bad path
  // dies with nothing written at all.
  const trackedPaths = parseTaskTracks(process.argv);
  // Binding is a task-mode feature only: under current/off the close is a
  // whole-cell commit that needs no binding, and a recorded one would go
  // stale. Refused BEFORE any write (brief, store, note).
  if (trackedPaths.length && cellCommitsMode() !== 'task') die('--track applies only under cell_commits=task', 1);
  // Counted AFTER dedupe: bindTaskFiles dedupes before its cap check, so 9
  // repeats of one path are one bound file and must not die here.
  if ([...new Set(trackedPaths)].length > TASK_TRACK_LIMITS.files) die(`at most ${TASK_TRACK_LIMITS.files} files can be tracked per task (--track is repeatable)`, 1);
  for (const p of trackedPaths) {
    const problem = taskTrackProblem(address, p);
    if (problem) die(`--track "${p}" refused: ${problem}`, 1);
  }

  let rel;
  try {
    // The slug-clash check runs UNDER the same task mutex that
    // serializes brief writes — it used to run cold, outside, so two
    // concurrent `task open` calls of one slug whose filename
    // computations landed in different clock minutes both passed
    // (neither saw the other's not-yet-written file) and both created
    // an OPEN brief with the same slug, after which --task-resume
    // <slug> was ambiguous. Check-then-write under one hold of the
    // mutex makes the second opener see the first's file (the clash
    // check is substring-based, so ANY earlier brief with the slug is
    // seen, not just the identical HHMM name).
    rel = withTaskMutex(address, () => {
      assertNoOpenSlugClash(address, slug);
      const written = writeTaskBriefLocked(address, slug, composeBrief(address, body, parseTaskVars(process.argv)));
      // Before the commit and the binding; cell → publication lock order, as in task done.
      refreshBriefNavigation('task open', address, written);
      // Bind AFTER the brief write, under the same mutex: the recorded sha256
      // must be taken once, atomically with the brief's birth, or a concurrent
      // edit could slip between hash and open. If the binding itself fails on
      // an fs error (the path checks above already ran), the brief EXISTS but
      // tracking was NOT recorded — say so, loudly, before dying: the task
      // will close brief-only (no tracked files) unless re-opened.
      if (trackedPaths.length) {
        try { bindTaskFiles(address, written.slice('tasks/'.length), trackedPaths); }
        catch (e) { die(`task open: the brief ${written} was written, but file tracking was NOT recorded (${e.message}) — this task will close without committing tracked files.`, 1); }
      }
      return written;
    });
  } catch (e) {
    if (e instanceof TaskBriefCollision) die(e.message, 2);
    if (e instanceof TaskMutexBusy) die(e.message, 7);
    throw e;
  }
  // R1: in task mode `task open` commits NOTHING — the binding recorded above
  // is the only effect; the commit happens once, at close, where provenance
  // can actually be proven. current/off keep the whole-cell commitCell.
  if (cellCommitsMode() === 'task' && trackedPaths.length) {
    console.error(`[task open: ${address} | ${rel} | tracking ${trackedPaths.join(', ')} — their changes, if unambiguous, commit with this task at "task done" once the close confirms their final bytes (--confirm <path>@<sha256>)]`);
  } else if (cellCommitsMode() === 'task') {
    console.error(`[task open: ${address} | ${rel} | cell_commits=task: nothing commits now — changes land at task done (tracked files need --confirm at the close)]`);
  }
  if (cellCommitsMode() !== 'task') {
    commitCell(address, `task open: ${rel.slice('tasks/'.length)}`);
  }
  console.log(rel);
  console.error(`[task open: ${address} | ${rel} | 0 backend calls — dispatch with: send ${address} --task-file ${rel}]`);
}

/// Current mode only: whether a closed brief still waits for its commit.
function uncommitted(address, rel) {
  const res = repositoryDeps.gitCell(address, ['status', '--porcelain', '--untracked-files=all', '--', `:(literal)${rel}`]);
  return res.status !== 0 || !!(res.stdout || '').trim();
}

/// Current mode only: whether the committed index.md still links the brief where it was opened.
function staleLink(address, name) {
  const res = repositoryDeps.gitCell(address, ['cat-file', 'blob', 'HEAD:./index.md']);
  return res.status === 0 && (res.stdout || '').includes(`](tasks/${name})`);
}

/// `done` reads only what it is given (the CLI's own parse by default): an in-process
/// host passes its own. The other verbs read the CLI parse.
export function cmdTask({ parsedArgs = args, argv = process.argv, readStdin = taskReadStdin } = {}) {
  const sub = parsedArgs._[0];
  if (sub === 'list') return taskList();
  if (sub === 'open') return taskOpen();
  if (sub === 'resolve') return taskResolve();
  if (sub !== 'done') die(TASK_USAGE, 1);
  return taskDone(parsedArgs._, argv, readStdin);
}

// `task done` refusals raised before the first write of this invocation.
const DONE_NEXT = { already_closed: 'inspect_state_no_retry', brief_conflict: 'inspect_state_no_retry', mutex_busy: 'retry_from_start' };
function refuseDone(code, message, exitCode = 1) {
  dieBeforeWork(`task_done_${code}`, message, exitCode, DONE_NEXT[code]);
}
const collision = (miss, message) => Object.assign(new TaskBriefCollision(message), { miss });

/// Acceptance of a task (§12): the report, the pinned checkpoint, what was verified
/// and which knowledge changed. The executor's claim is the checkpoint it saved.
function taskDone([, address, needle], argv, readStdin) {
  if (!address || !needle) refuseDone('invalid_request', TASK_USAGE);
  // An address typo must read as "Agent not found" (exit 3, same as
  // task list) — not as "<address> has no tasks" from resolveTaskFile,
  // which sends the router hunting for briefs that were never the problem.
  if (!readMeta(address)) refuseDone('agent_not_found', `Agent "${address}" not found.`, 3);

  // H7: --confirm is a task-mode flag (mirroring the --track rule), refused
  // BEFORE any write; under task mode each named path must be tracked by the
  // CLOSING brief's own open binding (core() matches the hash against the
  // CURRENT content), checked after resolveTaskFile names the brief — a
  // hand-edited store entry cannot throw here, and another brief's tracked
  // file cannot be confirmed by a close that is not its own.
  const confirms = preWork('task_done_invalid_request', () => parseTaskConfirms(argv));
  // Confirming file contents claims the tree owner's consent (H7): an agent
  // caller (a parent confirming a child's task) may close plain — the close
  // then reports every changed tracked file as unconfirmed — but never passes
  // --confirm. Refused BEFORE the tracking-store pre-check and before any
  // mutex or write, mirroring the dispatcher's owner-only refusals.
  // Identity comes from the trusted context only, never from a flag.
  const caller = resolveCaller();
  if (Object.keys(confirms).length && caller.agent) {
    const how = caller.via === 'env' ? CALLER_ENV : 'its working directory';
    refuseDone('confirm_forbidden', `Refused: --confirm is owner-only — "${caller.agent}" is an agent (identified by ${how}) and cannot confirm file contents for a task commit. Close without --confirm; the tree owner confirms the final bytes.`);
  }
  const mode = cellCommitsMode();
  if (Object.keys(confirms).length && mode !== 'task') refuseDone('confirm_mode', '--confirm applies only under cell_commits=task');

  const flags = parseCloseFlags(argv);
  const by = caller.agent ?? 'owner';
  let report = null;
  let name;
  let resumed = false;
  try {
    name = resolveTaskFile(address, needle);
  } catch (error) {
    // Not open: only the very request that closed it may finish an interrupted commit.
    if (!(error instanceof EngineDie)) throw error;
    report = readStdin().trim();
    name = findClosed(address, needle, closeDigest(by, report, flags));
    const miss = error.miss ?? 'task_not_found';
    if (!name) preWork(`task_done_${miss}`, () => { throw error; }, DONE_NEXT[miss]);
    resumed = true;
  }
  if (!resumed && Object.keys(confirms).length) {
    const bound = readTrackingStore(address)[name];
    const tracked = new Set(Array.isArray(bound)
      ? bound.filter((e) => e && typeof e.path === 'string').map((e) => e.path) : []);
    for (const p of Object.keys(confirms)) {
      // index.md: the navigation index a knowledge write refreshed (never tracked).
      if (p !== 'index.md' && !tracked.has(p)) refuseDone('confirm_untracked', `--confirm "${p}" refused: no open task of this cell tracks "${p}"`);
    }
  }

  report ??= readStdin().trim();
  assertCloseReport(report);

  // Same mutex as writeTaskBrief/appendTaskFollowup: a plain
  // existsSync-then-write-then-rename let a concurrent --task-resume
  // see the brief mid-move (ENOENT) or race the report write outright,
  // and a crash between the write and the rename left a half-migrated
  // file with no record of which state it was in. writeJsonAtomic makes
  // the report write itself crash-safe even if the process dies before
  // the rename runs.
  // LOCK ORDER: withCellMutex's second argument is only a lock-FILE LABEL
  // ('task', 'git') — there is ONE _cell.mutex and withMutexAt is not
  // re-entrant. This close holds the cell mutex via withTaskMutex (label
  // 'task'), so the commit joins that hold via cellMutexHeld: true instead of
  // acquiring the same mutex again under the 'git' label — that inner
  // acquisition would deadlock every close (MutexTimeoutError, exit 7). The
  // commit still takes the git mutex inside the cell mutex, so the chain stays
  // cell → git — the same order every commit uses, and nothing takes the task
  // label inside the cell or git mutex, so it cannot invert.
  // Holding the task mutex through the commit is what makes the binding
  // read/remove and the spec build atomic with the move: a concurrent open of
  // the same cell cannot bind a path this close is about to commit.
  let outcome = null;
  let entered = false;
  let notRun = null; // current mode: why the commit was not even attempted
  let navigation = null;
  try {
    withTaskMutex(address, () => {
      entered = true;
      assertCloseOwnership(address, name, caller.agent, flags); // a retry needs it too
      // Read before the first write: a refusal here leaves the task untouched.
      // An agent close cannot confirm file contents (H7): its documents stay for the owner.
      const declare = () => (mode !== 'task' || caller.agent ? {}
        : { ...closeDocuments(address, flags), ...(confirms['index.md'] && { 'index.md': confirms['index.md'] }) });
      let declared;
      if (!resumed) {
        const src = join(tasksDir(address), name);
        const dstPath = join(tasksDoneDir(address), name);
        // resolveTaskFile() ran BEFORE this mutex — a second concurrent
        // `task done` (or `send --task-resume`) that resolved the same
        // open brief first, and already moved it to done/ while this
        // call waited for the mutex, leaves `src` gone. Without this
        // check, the readFileSync below throws a raw, unhandled ENOENT
        // instead of a clean refusal.
        if (!taskPathExists(src)) {
          if (taskPathExists(dstPath)) {
            throw collision('already_closed', `${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
          }
          throw collision('task_not_found', `${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
        }
        if (taskPathExists(dstPath)) {
          throw collision('brief_conflict', `${address}/tasks/done/${name} already exists — refusing to overwrite a closed brief`);
        }
        // Under the mutex `checkpoint save` shares; refuses before any write.
        const memory = inspectMemory(address, flags);
        declared = declare();
        const body = readFileSync(src, 'utf8').replace(/\s+$/, '');
        mkdirSync(tasksDoneDir(address), { recursive: true });
        writeJsonAtomic(src, composeClosedBody(body, {
          report, when: stamp(), digest: closeDigest(by, report, flags), by, flags, memory,
        }));
        renameSync(src, dstPath);
      }
      // index.md follows the move, before the commit so that one commit takes both.
      navigation = refreshNavigation(address);
      // The owner confirmed the bytes before this update: the engine's own change stays confirmed.
      if (navigation.before && confirms['index.md'] === navigation.before) {
        confirms['index.md'] = navigation.after;
        if (declared?.['index.md']) declared['index.md'] = navigation.after;
      }
      // R5: the commit layer reports the truth — committed / empty / skipped /
      // failed — instead of the caller assuming success. current/off keep the
      // whole-cell commitCell.
      if (mode === 'task') {
        outcome = commitTaskCell(address, `task done: ${name}`, { brief: name, cellMutexHeld: true, confirms, declared: declared ?? declare() });
      } else if (!resumed || (mode === 'current'
        && (uncommitted(address, `tasks/done/${name}`) || staleLink(address, name)))) {
        const skipped = commitCell(address, `task done: ${name}`, { cellMutexHeld: true });
        if (skipped?.notStarted) notRun = skipped.reason;
      }
    });
  } catch (e) {
    // Both are thrown before any write; every other failure stays unclassified.
    if (e instanceof TaskBriefCollision) refuseDone(e.miss, e.message, 2);
    if (e instanceof TaskMutexBusy) refuseDone('mutex_busy', e.message, 7);
    if (e.closedDirectory && !entered) preWork('directory_not_writable', () => { throw e; });
    throw e;
  }
  console.log(`tasks/done/${name}`);
  if (resumed) console.error(`[task done: ${address} | ${name} | already closed by this same request; only the index update and the commit were retried]`);
  if (navigation.error) {
    console.error(`[task done: ${address} | ${name} | index.md or the local index NOT updated (${navigation.error}) — the close stands; repeat the same request to finish]`);
  }
  console.error(`[task done: ${address} | ${name} | accepted by ${by}; ${flags.ci === 'passed' ? 'ci=passed' : 'ci=absent: not verified by CI'}]`);
  if (outcome) {
    // Diagnostics shared by the committed and failed/skipped branches: what
    // the close did NOT take, and why. These stay on disk either way.
    const extras = [];
    if (outcome.unboundDirty && outcome.unboundDirty.length) extras.push(`uncommitted, not bound to this task: ${outcome.unboundDirty.join(', ')}`);
    for (const a of outcome.ambiguous || []) extras.push(`ambiguous, left for the owner: ${a.path} (${a.reason})`);
    // H4: the contested bindings that stayed in the store — named so the owner
    // knows the shared files are still uncommitted and why.
    if (outcome.contested && outcome.contested.length) {
      extras.push(`contested, kept uncommitted (close another task or commit by hand): ${outcome.contested.join(', ')}`);
    }
    // H7: changed tracked files the close could not confirm (no --confirm, a
    // hash mismatch, or a deletion) are never committed; their retained
    // bindings stay in the store unconfirmed.
    for (const d of outcome.unconfirmedDetail || []) {
      extras.push(`unconfirmed, left for the owner: ${d.path} (${d.reason})`);
    }
    if (outcome.unconfirmed && outcome.unconfirmed.length) {
      extras.push(`unconfirmed by the close, kept uncommitted (commit by hand or re-bind in a new task): ${outcome.unconfirmed.join(', ')}`);
    }
    for (const u of outcome.unpublished || []) extras.push(`unpublishable, left for the owner: ${u.path} (${u.reason})`);
    if (outcome.unchanged && outcome.unchanged.length) extras.push(`bound but unchanged since open: ${outcome.unchanged.join(', ')}`);
    if (outcome.retried) extras.push(`retried pending commits: ${outcome.retried}`);
    if (outcome.unaligned && outcome.unaligned.length) extras.push(`index not aligned for: ${outcome.unaligned.join(', ')} — see the diagnostics above`);
    if (outcome.result === 'committed') {
      // The wording derives from what the commit actually took: tracked files
      // only ride along when the binding had changed ones (trackedCommitted).
      const took = outcome.trackedCommitted ? 'brief, report and tracked files' : 'brief and report';
      console.error(`[task done: ${address} | ${name} | committed (cell_commits=task: ${took})]`);
    } else if (outcome.result === 'empty') {
      console.error(`[task done: ${address} | ${name} | closed; nothing to commit]`);
    } else if (outcome.undetermined) {
      console.error(`[task done: ${address} | ${name} | publication unknown (${outcome.reason}) — not recorded for retry; inspect HEAD and the index before taking action]`);
    } else if (outcome.pendingRecorded === true) {
      console.error(`[task done: ${address} | ${name} | NOT committed (${outcome.reason}) — the change stays uncommitted on disk; the next task close of this cell retries it]`);
    } else if (outcome.refused === true && /no commits yet/.test(outcome.reason)) {
      console.error(`[task done: ${address} | ${name} | NOT committed (${outcome.reason}) — no retry intent could be recorded; the data stays uncommitted until the owner makes the repository's first commit]`);
    } else {
      console.error(`[task done: ${address} | ${name} | NOT committed (${outcome.reason}) — not recorded for retry; the data stays uncommitted — commit by hand]`);
    }
    extras.forEach((line) => console.error(`[task done: ${address} | ${line}]`));
  } else {
    const done = mode === 'off' ? 'closed; cell_commits=off: nothing committed'
      : notRun ? `closed; NOT committed (${notRun}) — commit by hand` : 'committed to the project repository';
    console.error(`[task done: ${address} | ${name} | ${done}]`);
  }
  return {
    operation: 'task done', brief: name, resumed, ci: flags.ci, checkpoint: flags.checkpoint,
    knowledge: flags.knowledge.length, commit: outcome?.result ?? (notRun ? 'skipped' : mode),
    navigation: { status: navigation.status, index: navigation.index, ...(navigation.error ? { error: navigation.error } : {}) },
  };
}

/// COLD read of the call ledger — "did that dispatch finish?", answered
/// from the engine's own records instead of by cross-referencing a
/// background job's exit status, a commit that may be an intermediate
/// one, and a `git status` that says nothing about whether anything is
/// still thinking.
///
/// `unknown` is the row that matters: the wrapper died without writing
/// an end line, so this process cannot say whether the executor did
/// anything. Kept as a distinct state, never folded into "error", which
/// would assert something the engine doesn't know.

function taskList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    if (!readMeta(addr)) die(`Agent "${addr}" not found.`, 3);
    rows.push(...listTaskBriefs(addr));
  }
  if (args.json) { emitJson({ scope: addressArg ?? null, briefs: rows }); return; }
  if (rows.length === 0) { console.log('(no task briefs yet)'); return; }
  const head = ['agent', 'brief', 'state', 'follow-ups'];
  const cells = rows.map((r) => [r.agent, r.brief, r.state, String(r.followups)]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}
