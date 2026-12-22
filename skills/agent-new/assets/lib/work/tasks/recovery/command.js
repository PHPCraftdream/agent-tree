// CLI entry for `recovery show|claim|release` (§13, #94). `show` only reads; `claim` and
// `release` move control. Nothing here launches an executor or repeats an action.
import { join } from 'node:path';
import {
  AGENTS_ROOT, EngineDie, args, die, projectDir, resolveCaller,
} from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { statEntry } from '../../../../markdown/snapshot-fs.js';
import { readMeta as defaultReadMeta } from '../../../coordination/meta.js';
import { knowledgeContext } from '../../../coordination/meta/knowledge-command/handlers.js';
import { KnowledgePublicationError } from '../../../coordination/meta/knowledge-write/service.js';
import { TaskMutexBusy } from '../../tasks.js';
import { assertSafeDirectoryChain, resolveBriefSafely } from '../command.js';
import { TaskMemoryError, normalizeAttempt, normalizeTaskAddress } from '../record.js';
import { taskMemoryDeps } from '../service.js';
import { holderName, releaseClaim, takeClaim } from './claim.js';
import { observeExecutors } from './observe.js';
import { buildRecoveryReport, renderReport } from './report.js';

export const RECOVERY_USAGE = 'Usage: recovery show <address> | recovery claim <address> [<brief>] [--attempt <id>] [--take-over <epoch>] | recovery release <address> [<brief>] --claim <token>';

const CORRECT_CODES = new Set([
  'invalid_context', 'invalid_request', 'task_not_found', 'agent_not_found', 'unsafe_path', 'claim_required', 'text_only', 'forbidden',
]);

function exitCodeFor(code) {
  if (['claim_held', 'claim_conflict', 'mutex_busy', 'publication_locked'].includes(code)) return 7;
  if (code === 'agent_not_found') return 3;
  if (code === 'task_not_found') return 2;
  return 1;
}
function nextActionFor(code) {
  if (['mutex_busy', 'stale_write', 'publication_locked'].includes(code)) return 'retry_from_start';
  return CORRECT_CODES.has(code) ? 'correct_request' : 'inspect_state_no_retry';
}
function outcome(document) {
  observeOutcome({ type: 'machine_outcome', document: {
    work_started: false, partial: false, paid_stage: 'not_started', ...document,
  } });
}
function refuse(verb, error) {
  const code = error instanceof TaskMutexBusy ? 'mutex_busy' : error.code;
  const exitCode = exitCodeFor(code);
  outcome({
    outcome: 'pre_call_refusal', reason_code: `recovery_${verb}_${code}`, exit_code: exitCode,
    ids: {}, safe_next_action: nextActionFor(code),
  });
  die(`Recovery ${verb} refused (${code}): ${error.message}`, exitCode);
}
function succeed(verb, status, address, next, result) {
  outcome({
    outcome: 'success', reason_code: `recovery_${verb}_${status}`, exit_code: 0,
    ids: { address }, safe_next_action: next, ...(result ? { result } : {}),
  });
  return result;
}
function flagText(parsedArgs, name) {
  const value = parsedArgs[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TaskMemoryError('invalid_request', `--${name} requires a value`);
  return value;
}
function takeOverEpoch(parsedArgs) {
  const value = flagText(parsedArgs, 'take-over');
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(value)) throw new TaskMemoryError('invalid_request', '--take-over takes the observed claim epoch (a positive integer)');
  return Number(value);
}

function assertTarget(root, address, readMeta) {
  const segments = address.split('/');
  assertSafeDirectoryChain(root, ['_meta', ...segments], 'passport directory');
  assertSafeDirectoryChain(root, segments, 'agent directory');
  if (!readMeta(address) && statEntry(join(root, ...segments)) === null) {
    throw new TaskMemoryError('agent_not_found', `Agent "${address}" not found.`);
  }
}

// A claim outlives its brief: release also accepts the full filename of a closed one.
function briefFor(verb, address, reference, root, resolveBrief) {
  if (reference === undefined) return null;
  try { return resolveBrief(address, reference, root); }
  catch (error) {
    if (!(error instanceof EngineDie) || error.code !== 2) throw error;
    const name = String(reference).split(/[/\\]/).pop();
    if (verb === 'release' && name.endsWith('.md')) return name;
    throw new TaskMemoryError('task_not_found', error.message);
  }
}

export function cmdRecovery(deps = {}) {
  const parsedArgs = deps.parsedArgs ?? args;
  const root = deps.root ?? AGENTS_ROOT;
  const worktree = deps.worktree ?? projectDir;
  const output = deps.output ?? console.log;
  const readMeta = deps.readMeta ?? defaultReadMeta;
  const resolveBrief = deps.resolveBrief ?? resolveBriefSafely;
  const operands = Array.isArray(parsedArgs._) ? parsedArgs._ : [];
  const [verb, address, reference] = operands;
  const sizes = { show: [2], claim: [2, 3], release: [2, 3] };
  if (!Object.hasOwn(sizes, String(verb)) || !sizes[verb].includes(operands.length)) {
    outcome({
      outcome: 'pre_call_refusal', reason_code: 'recovery_invalid_request', exit_code: 1,
      ids: {}, safe_next_action: 'correct_request',
    });
    die(RECOVERY_USAGE, 1);
  }
  try {
    // `claimOutput`: an in-process host (MCP) takes the claim text itself, so the token
    // never enters the document. The CLI passes none and keeps text only.
    if (verb === 'claim' && parsedArgs['output-format'] !== undefined && !deps.claimOutput) {
      throw new TaskMemoryError('text_only', 'claim prints a one-time token and has text output only: drop --output-format');
    }
    normalizeTaskAddress(address);
    assertTarget(root, address, readMeta);
    if (verb === 'show') {
      const report = buildRecoveryReport(root, address, { projectDir: worktree });
      for (const line of renderReport(report)) output(line);
      return succeed('show', 'reported', address, report.safe_next_action, report);
    }
    const agent = knowledgeContext(deps.caller ?? resolveCaller({ agentsRoot: root })).agent ?? null;
    const brief = briefFor(verb, address, reference, root, resolveBrief);
    const target = brief ?? 'checkpoint';
    if (verb === 'release') {
      const claim = flagText(parsedArgs, 'claim');
      const { epoch } = taskMemoryDeps.withTaskMutex(root, address,
        () => releaseClaim(root, { address, brief, agent, claim }));
      output(`Recovery release: released (address=${address}, target=${target}, epoch=${epoch})`);
      output('  The target stays fenced: whoever writes it next runs "recovery claim" first.');
      return succeed('release', 'released', address, 'none',
        { version: 1, operation: 'recovery release', address, target, epoch });
    }
    const attempt = parsedArgs.attempt === undefined ? undefined : normalizeAttempt(parsedArgs.attempt);
    const takeOver = takeOverEpoch(parsedArgs);
    const executors = observeExecutors(address); // before the write: a failure must not strand the token
    const claimed = taskMemoryDeps.withTaskMutex(root, address,
      () => takeClaim(root, { address, brief, agent, attempt, takeOver, worktree }));
    const say = deps.claimOutput ?? output;
    say(`Recovery claim: claimed (address=${address}, target=${target}, epoch=${claimed.epoch}, attempt=${claimed.attempt})`);
    say(`  previous: ${claimed.previous ? `held by ${holderName(claimed.previous.agent)} at epoch ${claimed.previous.epoch}` : 'none'}`);
    say(`  claim: ${claimed.token}`);
    say('  Shown once: keep it with you, never write it into a document. Pass it as --claim to task update, task done, checkpoint save and recovery release.');
    say(`  executors: ${executors.status}`);
    if (executors.status !== 'idle') say('  Do NOT repeat a launch or external action whose outcome is unknown; inspect it first.');
    return succeed('claim', 'claimed', address, executors.status === 'idle' ? 'none' : 'inspect_state_no_retry');
  } catch (error) {
    if (![TaskMemoryError, TaskMutexBusy, KnowledgePublicationError].some((kind) => error instanceof kind)) throw error;
    refuse(verb, error);
  }
}
