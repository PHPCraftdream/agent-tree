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
import { EngineDie, unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../state.js';
import { setOutcomeObserver } from './outcome.js';

// Safe identity echoes (non-throwing), exactly aligned with the READ/PATH identity rules in
// state/paths.js: unsafeSegmentReason (built-in Object prototype names, `parent`, ASK(...)
// parentheses, Windows reserved devices, trailing dot/space, Windows-unsafe characters),
// traversal/empty/backslash/control characters, and the exact `_meta` and first-segment
// ROOT_RESERVED_META_NAMES reservations — but NOT the case-folded new-birth validator, so
// POSIX `_META` cells still read and Unicode/uppercase nodes never drop.
function unsafeSegmentEcho(seg) {
  return !seg || seg === '.' || seg === '..' || seg.includes('\\') || /[\0-\x1f]/.test(seg) || unsafeSegmentReason(seg) !== null;
}
export function safeAddress(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.endsWith('/')) return false;
  const segs = value.split('/');
  if (segs.some((s) => s === '')) return false;
  return segs.every((seg, i) => !unsafeSegmentEcho(seg) && seg !== '_meta'
    && !(i === 0 && ROOT_RESERVED_META_NAMES.has(seg)));
}

export function safeName(value) {
  return typeof value === 'string' && !!value && !value.includes('/') && !unsafeSegmentEcho(value);
}

const RUN = /^\d+-\d+$/;
const OP = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_OK = (v) => safeName(v) && v.length <= 64;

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
  area: { verbs: ['list', 'approve', 'refuse', 'handoff'], addressOperand: 1 },
  delegate: { verbs: ['task', 'area'], addressOperand: 1 },
  session: { verbs: ['list', 'new', 'close'], addressOperand: 1 },
  runs: { verbs: ['cancel', 'wait', 'result'], addressOperand: null },
  profile: { verbs: ['export', 'restore', 'configure'], addressOperand: null },
  task: { verbs: ['list', 'open', 'resolve', 'done'], addressOperand: 1 },
  config: { verbs: ['get', 'set'], addressOperand: null },
  contacts: { verbs: ['add', 'remove', 'list'], addressOperand: 1 },
  locks: { verbs: ['list', 'release', 'clear-git-orphan'], addressOperand: 1 },
  limits: { verbs: ['approve'], addressOperand: null },
};

const STANDALONE = ['send', 'up', 'relay', 'new', 'tree', 'subtree', 'status', 'log', 'cost', 'request-limit', 'retire', 'compact', 'migrate'];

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

// The caller-facing answer of a stored/observed outcome: present only when it
// is a usable string. Backend session ids, prompts, and error prose never pass.
function callerAnswer(value) {
  return typeof value === 'string' && value ? { answer: value } : {};
}

// Result projection when only the machine outcome document is available
// (the command died after emitting it): recovery reads the stored answer; a
// pending area request exposes its address and validated operation id.
function machineResult(command, machine) {
  if (command === 'runs wait' || command === 'runs result') {
    if (machine.outcome === 'success') return { status: 'finished', exit: machine.exit_code, ...callerAnswer(machine.answer) };
    // A failed run that did paid work may carry a saved (partial) answer: the projection exposes only status/exit/answer.
    const answer = callerAnswer(machine.answer);
    if (machine.outcome === 'failure_after_work' && answer.answer) {
      return { status: 'failed', exit: machine.exit_code, ...answer };
    }
    return undefined;
  }
  if (command === 'delegate area' && machine.reason_code === 'area_request_pending'
    && safeAddress(machine.ids?.address ?? '')) {
    return {
      address: machine.ids.address,
      status: 'pending',
      ...(OP.test(machine.ids?.operation_id ?? '') ? { operation_id: machine.ids.operation_id } : {}),
    };
  }
  return undefined;
}

// --- result projections (per-command allowlists) ----------------------------

function profileReportResult(report, includeSource) {
  const nodes = Array.isArray(report.nodes)
    ? report.nodes
      .filter((n) => n && safeAddress(n.address ?? '') && /^[a-z-]+$/.test(n.status ?? ''))
      .map(({ address, status }) => ({ address, status }))
    : [];
  const source = Number.isInteger(report.source_format) || report.source_format === null
    ? { source_format: report.source_format }
    : {};
  return { ...(includeSource ? source : {}), dry_run: report.dry_run === true, nodes };
}

function sessionListResult(document) {
  const fields = (s) => Object.fromEntries([
    ['agent', s.agent],
    ['session', s.session],
    ['title', typeof s.title === 'string' ? s.title : undefined],
    ['state', typeof s.state === 'string' ? s.state : undefined],
    ['backend', typeof s.backend === 'string' ? s.backend : undefined],
    ['calls', Number.isInteger(s.calls) ? s.calls : undefined],
    ['cost_usd', typeof s.cost_usd === 'number' && Number.isFinite(s.cost_usd) ? s.cost_usd : undefined],
    ['last_used', typeof s.last_used === 'string' ? s.last_used : undefined],
    ['forked_from', safeName(s.forked_from ?? '') ? s.forked_from : undefined],
    // Lock row carries liveness only — no process or run call handles.
    ['lock', s.lock && typeof s.lock === 'object' ? { live: s.lock.live === true, stale: s.lock.stale === true } : undefined],
  ].filter(([, v]) => v !== undefined));
  const sessions = Array.isArray(document?.sessions)
    ? document.sessions.filter((s) => s && safeAddress(s.agent ?? '') && safeName(s.session ?? '')).map(fields)
    : [];
  return { ...(safeAddress(document?.scope ?? '') ? { scope: document.scope } : { scope: null }), sessions };
}

function statusResult(document) {
  const result = {};
  if (safeAddress(document.address ?? '')) result.address = document.address;
  if (typeof document.state === 'string') result.state = document.state;
  if (document.busy === true || document.busy === false) result.busy = document.busy;
  return result;
}

const HANDOFF_STATUSES = ['awaiting_approval', 'awaiting_receipt', 'accepted', 'rejected', 'complete', 'task_uncertain', 'copy_pending', 'ready_to_task', 'birth_uncertain', 'born'];

function handoffResult(document) {
  const id = OP.test(document.operation_id ?? '') ? document.operation_id : undefined;
  const status = HANDOFF_STATUSES.includes(document.status) ? document.status : undefined;
  const progress = Object.fromEntries(Object.entries(document.progress ?? {})
    .filter(([, v]) => typeof v === 'boolean'));
  return { ...(id ? { operation_id: id } : {}), ...(status ? { status } : {}), progress };
}

const TREE_NODE_FIELDS = ['address', 'parent', 'children', 'role', 'state', 'busy', 'cost_usd', 'calls', 'unknown_cost_calls',
  'orphan_unknown_cost_calls', 'failed_birth_calls', 'failed_birth_cost_usd', 'depth', 'sessions', 'open_briefs',
  'pending_limit_requests', 'pending_area_requests'];

function treeResult(document) {
  if (!Array.isArray(document?.nodes)) return undefined;
  return {
    nodes: document.nodes
      .filter((n) => n && safeAddress(n.address ?? ''))
      .map((n) => Object.fromEntries(TREE_NODE_FIELDS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]]))),
  };
}

// send / up / relay / delegate task: the designated caller-facing answer is
// public to the invoking caller; the backend session id, prompt text, full
// dialog, and internal error prose stay out.
function sendFamilyResult(command, result, parsedArgs) {
  if (typeof result !== 'object' || result === null) return undefined;
  if (parsedArgs.detach === true || result.status === 'started') {
    return {
      ...(RUN.test(result.run_id ?? '') ? { run_id: result.run_id } : {}),
      ...(safeAddress(result.address ?? '') ? { address: result.address } : {}),
      status: 'started',
    };
  }
  const answer = typeof result.result === 'string' && result.result && !result.isError
    ? { answer: result.result } : {};
  const projection = { status: result.isError ? 'failed' : 'completed', ...answer };
  const address = result.address ?? (command === 'delegate task' ? parsedArgs._?.[1] : parsedArgs._?.[0]);
  if (safeAddress(address ?? '')) projection.address = address;
  const session = parsedArgs.session ?? 'main';
  if (typeof session === 'string' && SESSION_OK(session)) projection.session = session;
  const cost = result.costUsd ?? result.cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) projection.cost_usd = cost;
  return projection;
}

// Command return -> result projection (success path).
function projectResult(command, result, parsedArgs) {
  if (typeof result !== 'object' || result === null) return undefined;
  if (command === 'profile restore') return profileReportResult(result, false);
  if (command === 'profile export') return profileReportResult(result, true);
  if (command === 'session list') return sessionListResult(result);
  if (command === 'status') return statusResult(result);
  if (command === 'area handoff') return handoffResult(result);
  if (command === 'send' || command === 'up' || command === 'relay' || command === 'delegate task') {
    return sendFamilyResult(command, result, parsedArgs);
  }
  if (command === 'tree' || command === 'subtree') return treeResult(result);
  return undefined;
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
  if (command === 'area handoff') {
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
  area_decisions: ['area approve', 'area refuse', 'area handoff'],
  knowledge_handoff: ['subtree --knowledge'],
  cancellation: ['runs cancel'],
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

function classify(error, command, events, parsedArgs) {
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
  const safe = !unresolved && (noCall || rejectedBeforeWork) && !complete && !failed && !priorSuccess;
  const after = complete || failed || priorSuccess;
  const lifecycleCommand = ['runs cancel', 'runs wait', 'runs result', 'delegate area'].includes(command);
  return {
    outcome: unresolved ? 'unknown' : partial ? 'partial' : safe ? 'pre_call_refusal'
      : after ? 'failure_after_work' : 'unknown',
    reason_code: unresolved ? 'backend_started_outcome_unknown' : partial ? 'partial_result'
      : safe ? (noCall ? 'target_not_found' : 'backend_rejected_before_work')
        : failed ? 'backend_returned_failure' : after ? 'post_backend_command_failure' : 'command_failure_outcome_unknown',
    exit_code: Number.isInteger(error.outcome?.exit_code) ? error.outcome.exit_code
      : Number.isInteger(error.code) ? error.code : 1,
    work_started: safe ? false : after ? true : null,
    partial,
    paid_stage: unresolved ? 'backend_started_outcome_unknown'
      : lifecycleCommand && !events.some((e) => e.type === 'backend_started') ? 'unknown' : paidStage(events),
    ids: idsFor(command, parsedArgs),
    safe_next_action: unresolved ? 'inspect_state_no_retry' : partial ? 'review_partial_result_no_automatic_retry'
      : safe ? 'correct_request' : 'inspect_state_no_retry',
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
    const data = lifecycleResult(command, parsedArgs, result) ?? projectResult(command, result, parsedArgs);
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
        const result = machineResult(command, machine);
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
