// Schema-2 outcome envelope (`--output-format json-v2`).
//
// The envelope wraps the actual command return in a machine-readable outcome
// document. Everything the caller sees passes three gates:
//   1. IDs: only strict validated operand ids (never a verb, never a raw
//      operand echo); backend session ids, answers, prompts and paths are out.
//   2. Result: a per-command allowlisted projection of the command's real
//      return — the designated caller-facing answer included — never the raw
//      schema-1 document, session objects, prompts, or internal error prose.
//   3. Machine outcome: a fixed field allowlist; no extra observer fields leak.
// A backend start without a subsequent terminal event forces `unknown` / `inspect_state_no_retry`, even when an earlier step reported success.
import { EngineDie } from '../state.js';
import { setOutcomeObserver } from './outcome.js';
import {
  safeAddress, SESSION_OK, RUN, OP, projectResult, machineResult, callerAnswer,
} from './result-projections.js';
import { projectTaskMemoryResult } from '../../work/tasks/projection.js';
import { projectRecoveryResult } from '../../work/tasks/recovery/projection.js';

// ---------------------------------------------------------------------------
// One command metadata table. Every behavior below (subcommand normalization,
// public command names, operand->id extraction, coverage families) reads this
// table; there is no second command list.
//
// `addressOperand`:
//   1        — the first operand after the verb is an address (ids.address).
//   null     — no address id at all (profile subcommands, config keys, verb
//              verbs like `limits approve` never become an address).
const SUBCOMMANDS = {
  area: { verbs: ['list', 'approve', 'refuse', 'handoff', 'return'], addressOperand: 1 },
  delegate: { verbs: ['task', 'area'], addressOperand: 1 },
  session: { verbs: ['list', 'new', 'close'], addressOperand: 1 },
  runs: { verbs: ['cancel', 'wait', 'result'], addressOperand: null },
  profile: { verbs: ['export', 'restore', 'configure', 'update'], addressOperand: null },
  specialist: { verbs: ['search'], addressOperand: null },
  task: { verbs: ['list', 'open', 'resolve', 'done', 'update'], addressOperand: 1 },
  checkpoint: { verbs: ['save'], addressOperand: null },
  recovery: { verbs: ['show', 'claim', 'release'], addressOperand: 1 },
  config: { verbs: ['get', 'set'], addressOperand: null },
  contacts: { verbs: ['add', 'remove', 'list'], addressOperand: 1 },
  locks: { verbs: ['list', 'release', 'clear-git-orphan'], addressOperand: 1 },
  limits: { verbs: ['approve'], addressOperand: null },
  move: { verbs: ['preview', 'apply', 'rollback'], addressOperand: 1 },
  index: { verbs: ['sync', 'rebuild'], addressOperand: null },
  integrity: { verbs: ['check', 'repair'], addressOperand: null },
  knowledge: { verbs: ['impact', 'save', 'link', 'archive', 'move'], addressOperand: null },
  decision: { verbs: ['record'], addressOperand: null },
};

const STANDALONE = ['send', 'up', 'relay', 'new', 'tree', 'subtree', 'status', 'log', 'cost', 'request-limit', 'retire', 'compact', 'migrate', 'events'];

function selectedSub(commandName, parsedArgs) {
  const operand = parsedArgs._?.[0];
  return SUBCOMMANDS[commandName]?.verbs.includes(operand) ? operand : null;
}

function normalizeSub(commandName, subName, parsedArgs) {
  return selectedSub(commandName, parsedArgs) ?? subName;
}

// Public command token: `runs wait`, `area handoff`, ... for subcommands, the
// bare name otherwise. Always built from the command token and the recognized
// verb — never from an arbitrary operand such as raw argv[3].
function publicCommand(commandName, parsedArgs) {
  const sub = selectedSub(commandName, parsedArgs);
  return sub ? `${commandName} ${sub}` : commandName;
}

// --- machine outcome --------------------------------------------------------
// The fixed allowlist of envelope-level outcome fields. Anything else an
// observer document carries (cost detail, answers, internal notes) reaches the
// caller only through the per-command result projection.
const MACHINE_FIELDS = ['outcome', 'reason_code', 'exit_code', 'work_started', 'partial', 'paid_stage', 'ids', 'safe_next_action'];

function machineEnvelope(machine) {
  const picked = {};
  for (const key of MACHINE_FIELDS) picked[key] = machine[key];
  return picked;
}

// Command return -> result projection for lifecycle commands whose structured
// outcome is known from the invocation itself (created/closed/decided/stopped).
function lifecycleResult(command, parsedArgs, result) {
  const operands = parsedArgs._ ?? [];
  if ((command === 'session new' || command === 'session close') && safeAddress(operands[1] ?? '')) {
    return {
      address: operands[1],
      status: command === 'session new' ? 'created' : 'closed',
      ...(typeof operands[2] === 'string' && SESSION_OK(operands[2]) ? { session: operands[2] } : {}),
    };
  }
  if ((command === 'area approve' || command === 'area refuse') && safeAddress(operands[1] ?? '')) {
    return { address: operands[1], status: command === 'area approve' ? 'approved' : 'refused' };
  }
  if (command === 'new') {
    const address = result?.address ?? result?.meta?.address ?? operands[0];
    if (safeAddress(address ?? '')) return { address, status: 'created' };
    return undefined;
  }
  if (command === 'runs cancel' && result && typeof result === 'object') {
    const known = ['stopped', 'already_finished', 'not_confirmed', 'lost'];
    return {
      ...(RUN.test(result.run_id ?? '') ? { run_id: result.run_id } : {}),
      status: known.includes(result.outcome) ? result.outcome : 'unknown',
    };
  }
  if ((command === 'runs wait' || command === 'runs result') && result && typeof result === 'object') {
    return {
      status: 'finished',
      ...(Number.isInteger(result.exit) ? { exit: result.exit } : {}),
      ...callerAnswer(result.answer),
    };
  }
  return undefined;
}

// --- ids --------------------------------------------------------------------
// Operand indexes are per command: verb-taking subcommands keep the verb at
// position 0, so an address (or run/operation id) is never read from it.
// profile export/restore/configure, config get/set, and limits approve take
// no address operand at all.
function idsFor(command, parsedArgs) {
  const operands = parsedArgs._ ?? [];
  if (command.startsWith('runs ')) {
    return RUN.test(operands[1] ?? '') ? { run_id: operands[1] } : {};
  }
  if (command.startsWith('profile')) return {};
  if (command === 'specialist search') return {};
  // #47: `area return` scoping — state verbs name an operation id operand; preview/request
  // verbs name an address operand, every other verb names one as its first operand.
  if (command === 'area return') {
    const operands = parsedArgs._ ?? [];
    const verb = operands[1] ?? '';
    if (['status', 'accept', 'approve', 'confirm', 'reject', 'refuse', 'decline', 'resume', 'apply', 'finalize', 'continue', 'rollback'].includes(verb)) {
      return OP.test(operands[2] ?? '') ? { operation_id: operands[2] } : {};
    }
    const address = ['preview', 'request', 'prepare', 'propose'].includes(verb) ? operands[2] : operands[1];
    return {
      ...(safeAddress(address ?? '') ? { address } : {}),
      ...(OP.test(parsedArgs.operation ?? '') ? { operation_id: parsedArgs.operation } : {}),
    };
  }
  if (command === 'area handoff') {
    // `area handoff diagnose [address]` scopes by an address operand, not an operation id.
    if (parsedArgs._?.[1] === 'diagnose') return safeAddress(operands[2] ?? '') ? { address: operands[2] } : {};
    return OP.test(operands[2] ?? '') ? { operation_id: operands[2] } : {};
  }
  const ids = {};
  const standalone = STANDALONE.includes(command);
  const addressIndex = standalone ? 0 : SUBCOMMANDS[command.split(' ')[0]]?.addressOperand;
  if (addressIndex !== null && addressIndex !== undefined) {
    const operand = operands[addressIndex];
    if (safeAddress(operand ?? '')) ids.address = operand;
  }
  const sessionOperand = command === 'session new' || command === 'session close'
    ? operands[2] : parsedArgs.session;
  if (typeof sessionOperand === 'string' && SESSION_OK(sessionOperand)) ids.session = sessionOperand;
  return ids;
}

// --- paid-stage / ordering --------------------------------------------------
const TERMINAL_EVENTS = ['backend_responded', 'backend_failed', 'backend_malformed', 'backend_refused'];

// A backend start that never reached a terminal event leaves the outcome
// unknown — even when an earlier step of the same command reported success.
function unresolvedBackendStart(events) {
  let lastStart = -1;
  let lastTerminal = -1;
  events.forEach((event, index) => {
    if (event.type === 'backend_started') lastStart = index;
    if (TERMINAL_EVENTS.includes(event.type)) lastTerminal = index;
  });
  return lastStart > lastTerminal;
}

function paidStage(events) {
  let start = -1;
  let terminal = -1;
  events.forEach((event, index) => {
    if (event.type === 'backend_started') start = index;
    if (TERMINAL_EVENTS.includes(event.type)) terminal = index;
  });
  if (start > terminal) return 'backend_started_outcome_unknown';
  if (terminal >= 0 && events[terminal].type === 'backend_refused'
    && !events.slice(0, terminal).some((e) => ['backend_responded', 'backend_failed', 'backend_malformed'].includes(e.type))) {
    return 'not_started';
  }
  const last = [...events].reverse()
    .find((e) => ['backend_responded', 'backend_failed', 'backend_malformed'].includes(e.type));
  if (!last) return 'not_started';
  return last.costKnown && last.type !== 'backend_malformed'
    ? 'backend_completed_cost_known' : 'backend_completed_cost_unknown';
}

// --- coverage ---------------------------------------------------------------
const COVERAGE_FAMILIES = {
  creation: ['new', 'delegate area'],
  area_decisions: ['area approve', 'area refuse', 'area handoff', 'area return'],
  knowledge_handoff: ['subtree --knowledge'],
  cancellation: ['runs cancel'],
  events: ['events'],
  recovery: ['runs wait', 'runs result'],
  sessions: ['session new', 'session close', 'session list'],
  backend_calls: ['send', 'up', 'relay', 'delegate task'],
};
const INSTRUMENTED = ['backend_calls', 'cancellation', 'recovery'];

function coverageFor(commandName, _subName, parsedArgs) {
  const key = commandName === 'subtree' && parsedArgs.knowledge === true
    ? 'subtree --knowledge' : publicCommand(commandName, parsedArgs);
  const family = Object.keys(COVERAGE_FAMILIES).find((name) => COVERAGE_FAMILIES[name].includes(key)) ?? 'general';
  const selected = family === 'cancellation' || family === 'recovery';
  const lifecycleGapCommands = Object.entries(COVERAGE_FAMILIES)
    .filter(([name]) => !INSTRUMENTED.includes(name))
    .flatMap(([, commands]) => commands);
  const familyStatus = Object.fromEntries(Object.keys(COVERAGE_FAMILIES).map((name) => [name,
    name === 'backend_calls' ? 'backend_phase_only' : name === 'cancellation' || name === 'recovery' ? 'selected_outcomes' : 'not_instrumented']));
  return {
    family,
    current_command: key,
    evidence: family === 'backend_calls' ? 'backend_observer'
      : selected ? 'lifecycle_observer' : 'command_return_only',
    lifecycle_coverage: family === 'backend_calls' ? 'backend_phase_only'
      : selected ? 'selected_outcomes' : 'not_instrumented',
    command_gaps: family === 'backend_calls' || selected ? [] : COVERAGE_FAMILIES[family],
    lifecycle_gap_commands: lifecycleGapCommands,
    family_status: familyStatus,
  };
}

// --- error classification ---------------------------------------------------
function responded(events) {
  return events.some((e) => ['backend_responded', 'backend_failed', 'backend_malformed'].includes(e.type));
}

const WORK_EVENTS = ['backend_started', ...TERMINAL_EVENTS, 'partial_result'];

function classify(error, command, events, parsedArgs) {
  // The raise site proves no write and no call (state/errors.js preWork); any backend event overrides it.
  const proven = events.some((e) => WORK_EVENTS.includes(e.type)) ? null : error.preWork;
  const admissionIndex = events.findIndex((e) => e.type === 'admission_refusal');
  const refusedIndex = events.findIndex((e) => e.type === 'backend_refused');
  const failed = events.some((e) => ['backend_failed', 'backend_malformed'].includes(e.type));
  const complete = events.some((e) => e.type === 'backend_responded');
  const partial = events.some((e) => e.type === 'partial_result');
  const priorSuccess = events.some((e, i) => e.type === 'backend_refused'
    && events.slice(0, i).some((v) => v.type === 'backend_responded'));
  const noCall = admissionIndex >= 0 && !events.some((e) => e.type === 'backend_started');
  const rejectedBeforeWork = refusedIndex >= 0
    && events.slice(0, refusedIndex).some((e) => e.type === 'backend_started')
    && !events.slice(0, refusedIndex).some((e) => ['backend_responded', 'backend_failed', 'backend_malformed'].includes(e.type));
  const unresolved = unresolvedBackendStart(events);
  const safe = Boolean(proven) || (!unresolved && (noCall || rejectedBeforeWork) && !complete && !failed && !priorSuccess);
  const after = complete || failed || priorSuccess;
  const lifecycleCommand = ['runs cancel', 'runs wait', 'runs result', 'delegate area'].includes(command);
  return {
    outcome: unresolved ? 'unknown' : partial ? 'partial' : safe ? 'pre_call_refusal'
      : after ? 'failure_after_work' : 'unknown',
    reason_code: unresolved ? 'backend_started_outcome_unknown' : partial ? 'partial_result'
      : safe ? proven?.reason ?? (noCall ? 'target_not_found' : 'backend_rejected_before_work')
        : failed ? 'backend_returned_failure' : after ? 'post_backend_command_failure' : 'command_failure_outcome_unknown',
    exit_code: Number.isInteger(error.outcome?.exit_code) ? error.outcome.exit_code
      : Number.isInteger(error.code) ? error.code : 1,
    work_started: safe ? false : after ? true : null,
    partial,
    paid_stage: unresolved ? 'backend_started_outcome_unknown'
      : lifecycleCommand && !events.some((e) => e.type === 'backend_started') ? 'unknown' : paidStage(events),
    ids: idsFor(command, parsedArgs),
    safe_next_action: unresolved ? 'inspect_state_no_retry' : partial ? 'review_partial_result_no_automatic_retry'
      : safe ? proven?.next ?? 'correct_request' : 'inspect_state_no_retry',
    coverage: coverageFor(command, undefined, parsedArgs),
  };
}

function refusalEnvelope(message, reason, coverage) {
  const error = new EngineDie(message, 1);
  error.outputFormatV2 = true;
  error.outcome = {
    outcome: 'pre_call_refusal', reason_code: reason, exit_code: 1, work_started: false,
    partial: false, paid_stage: 'not_started', ids: {}, safe_next_action: 'correct_request', coverage,
  };
  return error;
}

// `--help` under json-v2: the same envelope, the text in `result.help`; `text` null = unknown command.
export function helpDocument(command, text) {
  const known = text !== null;
  return {
    schema: 2, command, outcome: known ? 'success' : 'pre_call_refusal', exit_code: known ? 0 : 1,
    work_started: false, partial: false, paid_stage: 'not_started',
    reason_code: known ? 'help_shown' : 'unknown_command', ids: {},
    safe_next_action: known ? 'none' : 'correct_request',
    ...(known ? { result: { help: text } } : {}),
    coverage: coverageFor('help', undefined, { _: [] }),
  };
}

// --- dispatcher -------------------------------------------------------------
export function dispatchOutputFormat({
  format, commandName, subName, parsedArgs, argv, deps, dispatchCommand, checkTreeFormat, refuseWakeOnOldTree,
}) {
  const realLog = console.log;
  const realError = console.error;
  const events = [];
  const restoreObserver = setOutcomeObserver((event) => events.push(event));
  // Text output is suppressed for the whole dispatch: stdout carries exactly
  // one JSON document (schema 1 `--json` emission included).
  if (format === 'json-v2') { console.log = () => {}; console.error = () => {}; }
  const coverage = () => coverageFor(commandName, subName, parsedArgs);
  try {
    if (format !== 'json-v2') {
      throw refusalEnvelope('Unsupported output format.', 'unsupported_output_format', coverage());
    }
    checkTreeFormat(commandName);
    refuseWakeOnOldTree(commandName, subName);
    if (parsedArgs.json !== undefined) {
      throw refusalEnvelope('--json and --output-format cannot be combined.', 'conflicting_format_selectors', coverage());
    }
    const sub = normalizeSub(commandName, subName, parsedArgs);
    const command = publicCommand(commandName, parsedArgs);
    const result = dispatchCommand(commandName, sub, parsedArgs, { argv, deps });
    const machine = events.find((e) => e.type === 'machine_outcome')?.document;
    const detached = result?.status === 'started';
    const uncertain = detached || unresolvedBackendStart(events);
    const partial = Boolean(result?.partial || events.some((e) => e.type === 'partial_result'));
    const hasResponse = responded(events);
    const started = events.some((e) => e.type === 'backend_started');
    const data = lifecycleResult(command, parsedArgs, result) ?? projectResult(command, result, parsedArgs)
      ?? projectTaskMemoryResult(command, result) ?? projectRecoveryResult(command, result);
    const runId = detached && RUN.test(data?.run_id ?? '') ? { run_id: data.run_id } : {};
    realLog(JSON.stringify({
      schema: 2,
      command,
      outcome: uncertain ? 'unknown' : machine?.outcome ?? (partial ? 'partial' : 'success'),
      exit_code: machine?.exit_code ?? 0,
      work_started: uncertain ? null : machine ? machine.work_started : hasResponse ? true : started ? null : false,
      partial: machine ? machine.partial : partial,
      paid_stage: uncertain ? (detached ? 'unknown' : 'backend_started_outcome_unknown')
        : machine?.paid_stage ?? paidStage(events),
      reason_code: uncertain ? (detached ? 'detached_run_started' : 'backend_started_outcome_unknown')
        : machine?.reason_code ?? (partial ? 'partial_result' : hasResponse ? 'backend_completed' : 'command_succeeded'),
      ids: machine?.ids ?? { ...idsFor(command, parsedArgs), ...runId },
      safe_next_action: uncertain ? 'inspect_state_no_retry'
        : machine?.safe_next_action ?? (partial ? 'review_partial_result_no_automatic_retry' : 'none'),
      ...(data === undefined && machine ? { result: machineResult(command, machine) }
        : data === undefined ? {} : { result: data }),
      coverage: coverage(),
    }, null, 2));
    return result;
  } catch (caught) {
    const command = publicCommand(commandName, parsedArgs);
    const context = { commandName, subName };
    let error = caught;
    let document;
    if (caught instanceof EngineDie) {
      caught.outputFormatV2 = true;
      caught.commandContext = context;
      const machine = [...events].reverse().find((e) => e.type === 'machine_outcome')?.document;
      if (machine) {
        // The envelope's exit_code equals the code the CLI process exits with.
        caught.outcome = machine;
        caught.code = Number.isInteger(machine.exit_code) ? machine.exit_code : caught.code;
        const result = machineResult(command, machine) ?? projectTaskMemoryResult(command, machine.result);
        realLog(JSON.stringify({
          schema: 2, command, ...machineEnvelope(machine),
          ...(result ? { result } : {}), coverage: coverage(),
        }, null, 2));
        throw caught;
      }
      document = caught.outcome ?? classify(caught, command, events, parsedArgs);
      caught.outcome = document;
    } else {
      document = {
        outcome: 'unknown', reason_code: 'command_failure_outcome_unknown', exit_code: 1,
        work_started: responded(events) ? true : null, partial: null, paid_stage: paidStage(events),
        ids: {}, safe_next_action: 'inspect_state_no_retry', coverage: coverage(),
      };
      error = new EngineDie('Command failed.', 1);
      error.outputFormatV2 = true;
      error.commandContext = context;
      error.outcome = document;
    }
    realLog(JSON.stringify({ schema: 2, command, ...document }, null, 2));
    throw error;
  } finally {
    console.log = realLog;
    console.error = realError;
    restoreObserver();
  }
}
