import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emitJson } from '../json.js';
import {
  LIMIT_FIELDS,
  EngineDie, die, MutexTimeoutError,
  parseNumberArg, parseBudgetArg, parseLimitFieldValue, parseTaskVars,
  args, sub,
  META_ROOT,
  isSafeShortName, assertValidAddress, assertValidName, caseInsensitiveNameClash, requireFlagValue,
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
import { commitCell, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected } from '../../foundation/git.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from '../../work/tasks.js';
import { sessionNew, sessionClose } from '../../lifecycle/session-lifecycle.js';

let taskPathExists = existsSync;

export function setTaskDisplayDepsForTests({ existsSync: exists = existsSync } = {}) {
  const previous = taskPathExists;
  taskPathExists = exists;
  return () => { taskPathExists = previous; };
}

const TASK_USAGE = 'Usage: task list [address] [--json] '
  + '| task open <address> --slug <slug> [--task-var k=v ...]   (brief body comes from stdin) '
  + '| task resolve <address> <brief-name-or-slug> '
  + '| task done <address> <brief-name-or-slug>   (report comes from stdin)';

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
  const body = readFileSync(0, 'utf8').trim();
  if (!body) die('refusing to open an empty brief — pipe the brief body on stdin', 1);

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
      return writeTaskBriefLocked(address, slug, composeBrief(address, body, parseTaskVars(process.argv)));
    });
  } catch (e) {
    if (e instanceof TaskBriefCollision) die(e.message, 2);
    if (e instanceof TaskMutexBusy) die(e.message, 7);
    throw e;
  }
  commitCell(address, `task open: ${rel.slice('tasks/'.length)}`);
  console.log(rel);
  console.error(`[task open: ${address} | ${rel} | 0 backend calls — dispatch with: send ${address} --task-file ${rel}]`);
}

export function cmdTask() {
  const sub = args._[0];
  if (sub === 'list') return taskList();
  if (sub === 'open') return taskOpen();
  if (sub === 'resolve') return taskResolve();
  if (sub !== 'done') die(TASK_USAGE, 1);
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  // An address typo must read as "Agent not found" (exit 3, same as
  // task list) — not as "<address> has no tasks" from resolveTaskFile,
  // which sends the router hunting for briefs that were never the problem.
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);

  const name = resolveTaskFile(address, needle);
  const report = readFileSync(0, 'utf8').trim();
  if (!report) die('refusing to close a task with an empty report — pipe the report on stdin', 1);

  // Same mutex as writeTaskBrief/appendTaskFollowup: a plain
  // existsSync-then-write-then-rename let a concurrent --task-resume
  // see the brief mid-move (ENOENT) or race the report write outright,
  // and a crash between the write and the rename left a half-migrated
  // file with no record of which state it was in. writeJsonAtomic makes
  // the report write itself crash-safe even if the process dies before
  // the rename runs.
  try {
    withTaskMutex(address, () => {
      const src = join(tasksDir(address), name);
      mkdirSync(tasksDoneDir(address), { recursive: true });
      const dstPath = join(tasksDoneDir(address), name);
      // resolveTaskFile() ran BEFORE this mutex — a second concurrent
      // `task done` (or `send --task-resume`) that resolved the same
      // open brief first, and already moved it to done/ while this
      // call waited for the mutex, leaves `src` gone. Without this
      // check, the readFileSync below throws a raw, unhandled ENOENT
      // instead of a clean refusal.
      if (!taskPathExists(src)) {
        if (taskPathExists(dstPath)) {
          throw new TaskBriefCollision(`${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
        }
        throw new TaskBriefCollision(`${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
      }
      if (taskPathExists(dstPath)) {
        throw new TaskBriefCollision(`${address}/tasks/done/${name} already exists — refusing to overwrite a closed brief`);
      }
      const body = readFileSync(src, 'utf8').replace(/\s+$/, '');
      // Crash between the write below and the rename left the report
      // already appended in tasks/: a retry must move the file, not
      // stack a second report on top of the first. Requires the FULL
      // structural trailer this write below actually produces (blank
      // line, "---", blank line, the heading, blank line) — not a bare
      // "\n## Report (" substring test on just the heading fragment.
      // The brief, a follow-up, or the report text itself is
      // user-authored and could plausibly contain that one heading
      // line in prose; reproducing this exact five-part sequence by
      // accident is a far narrower, unrealistic coincidence.
      if (!/\n\n---\n\n## Report \([^)\n]*\)\n\n/.test(body)) {
        writeJsonAtomic(src, `${body}\n\n---\n\n## Report (${stamp()})\n\n${report}\n`);
      }
      renameSync(src, dstPath);
    });
  } catch (e) {
    if (e instanceof TaskBriefCollision) die(e.message, 2);
    if (e instanceof TaskMutexBusy) die(e.message, 7);
    throw e;
  }
  commitCell(address, `task done: ${name}`);
  console.log(`tasks/done/${name}`);
  console.error(`[task done: ${address} | ${name} | committed to the project repository]`);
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
