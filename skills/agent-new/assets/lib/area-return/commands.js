// Command layer for `area return` (#47): argument grammar, scoping gates and the
// per-action glue around the pure model, the read-only scan, the locked lifecycle
// and the shared outcome envelope. Everything typed is a ReturnRefusal routed
// through finishReturn/refuseFromError; input/authorization errors die(…, 1).
// This layer never calls jsonRequested itself — finishReturn owns the envelope.
import { args, die, dieBeforeWork, requireFlagValue, resolveCaller, inSubtree } from '../foundation/state.js';
import { safeAddress } from '../foundation/backend-call/result-projections.js';
import { opId, notePath, invalid } from './model.js';
import { scanReturn } from './scan.js';
import { prepareReturn, readReturnStatus, decideReturn, resumeReturn, rollbackReturn } from './apply.js';
import { ReturnRefusal, finishReturn, refuseFromError } from './outcome.js';

const USAGE = 'Usage: area return preview|request <address> --notes <path,...> [--operation <UUID>] [--to <parent>] '
  + '[--topic <text>] [--on-conflict fail|skip] [--resolve <path>=skip|<path>] [--json] '
  + '| area return status|accept|reject|resume|rollback <operation-id> [--reason "<text>"] [--json]';

const ACTION_ALIASES = {
  preview: 'preview', request: 'request', prepare: 'request', propose: 'request',
  status: 'status', accept: 'accept', approve: 'accept', confirm: 'accept',
  reject: 'reject', refuse: 'reject', decline: 'reject',
  resume: 'resume', apply: 'resume', finalize: 'resume', continue: 'resume',
  rollback: 'rollback',
};

// ---- input parsing ----------------------------------------------------------

function parseAddress(value) {
  if (!safeAddress(value)) die('Invalid area return address.', 1);
  return value;
}

// Repeatable `--resolve <path>=skip|<path>`: collect every flag occurrence from
// raw argv (parseArgs keeps only the last one), with a direct-test fallback to
// the single parsed `args.resolve` value.
function parseResolveArgs() {
  const raw = [];
  const argv = process.argv.slice(3);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--resolve') {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) die('--resolve requires <path>=skip|<path>.', 1);
      raw.push(argv[i + 1]); i++;
    }
  }
  if (!raw.length && typeof args.resolve === 'string') raw.push(args.resolve);
  const map = new Map();
  for (const value of raw) {
    const eq = value.indexOf('=');
    if (!(eq > 0) || eq === value.length - 1) die('--resolve requires <path>=skip|<path>.', 1);
    const path = notePath(value.slice(0, eq));
    const target = value.slice(eq + 1);
    if (map.has(path)) invalid(`duplicate conflict resolution for ${path}.`);
    if (target === 'skip') map.set(path, { action: 'skip' });
    else map.set(path, { action: 'path', destination: notePath(target) });
  }
  return map;
}

// Flags shared by preview and request.
function returnOptions() {
  const raw = requireFlagValue('notes', '--notes requires a comma-separated list of note paths.');
  const notes = raw === undefined ? [] : raw.split(',').map((v) => v.trim()).filter(Boolean).map((v) => notePath(v));
  const onConflict = requireFlagValue('on-conflict', '--on-conflict requires fail or skip.') ?? 'fail';
  if (!['fail', 'skip'].includes(onConflict)) die('--on-conflict must be fail or skip.', 1);
  const toRaw = requireFlagValue('to', '--to requires an address.');
  const to = toRaw === undefined ? null : toRaw;
  if (to !== null && !safeAddress(to)) die('Invalid area return target.', 1);
  const topic = requireFlagValue('topic', '--topic requires text.');
  const resolve = parseResolveArgs();
  return { notes, onConflict, to, topic, resolve };
}

// ---- scoping gates ----------------------------------------------------------

function assertPreviewScope(caller, address) {
  if (caller?.agent && !inSubtree(caller.agent, address)) {
    dieBeforeWork('outside_reach', `Refused: "${address}" is outside your subtree. "${caller.agent}" is an agent and may inspect only itself and its descendants.`, 1);
  }
}

function assertRequestScope(caller, address) {
  if (caller?.agent && caller.agent !== address) {
    dieBeforeWork('outside_reach', `Refused: only the specialist "${address}" may request returning its area ("${caller.agent}" cannot).`, 1);
  }
}

// ---- rendering helpers ------------------------------------------------------

// Compact one-line finding: `code (severity) [field=value ...]: detail`, fixed
// field order, only present fields.
function findingText(f) {
  const order = ['address', 'sender', 'recipient', 'ref', 'operation_id', 'run_id', 'path', 'note', 'specialist', 'parent'];
  const tags = order.filter((key) => f[key] !== undefined).map((key) => `${key}=${f[key]}`);
  return `${f.code} (${f.severity})${tags.length ? ` [${tags.join(' ')}]` : ''}: ${f.detail}`;
}

function previewLines(result) {
  const lines = [`Area return preview: ${result.specialist} -> ${result.parent ?? '(no direct parent)'}`];
  if (result.notes.length) {
    lines.push('Notes:');
    for (const note of result.notes) {
      lines.push(`  ${note.path}${note.action === 'skip' ? ' -> (skipped)' : note.destination ? ` -> ${note.destination}` : ''} [${note.action}]`);
    }
  } else {
    lines.push('Notes: (none selected)');
  }
  if (result.findings.length) {
    lines.push('Findings:');
    for (const finding of result.findings) lines.push(`  ${findingText(finding)}`);
  }
  const blockers = result.findings.filter((f) => f.severity === 'error');
  lines.push(`area return preview: ${result.notes.length} note(s), ${blockers.length} blocker(s).`);
  return lines;
}

function publicState(state) {
  return {
    operation_id: state.operation_id, status: state.status, progress: state.progress,
    specialist: state.specialist, parent: state.parent,
    notes: state.selected_notes.map(({ path, destination }) => ({ path, destination })),
  };
}

// ---- actions ----------------------------------------------------------------

function runPreview(actual, addressRaw) {
  if (addressRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const address = parseAddress(addressRaw);
  assertPreviewScope(actual, address);
  const opts = returnOptions();
  const scan = scanReturn({ address, to: opts.to, notes: opts.notes, topic: opts.topic, onConflict: opts.onConflict, resolve: opts.resolve });
  const blockers = scan.findings.filter((f) => f.severity === 'error');
  const result = { scope: address, specialist: scan.specialist, parent: scan.parent, notes: scan.notes, findings: scan.findings };
  const machineExtra = { specialist: scan.specialist, parent: scan.parent, notes: scan.notes, findings: scan.findings };
  return finishReturn({
    reasonCode: blockers.length ? 'area_return_preview_blockers_present' : 'area_return_preview_ok',
    exitCode: blockers.length ? 4 : 0, workStarted: false, partial: false, ids: { address },
    nextAction: blockers.length ? 'resolve_blockers_no_automatic_return' : 'none',
    findings: scan.findings, machineExtra, result, doc: result, refusalDoc: result,
    text: previewLines(result),
  });
}

function runRequest(actual, addressRaw) {
  if (addressRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const address = addressRaw;
  if (!safeAddress(address)) die('Invalid area return address.', 1);
  assertRequestScope(actual, address);
  const opts = returnOptions();
  const operation = requireFlagValue('operation', '--operation is required for area return.');
  if (operation === undefined) die('--operation is required for area return.', 1);
  const id = opId(operation);
  const prepared = prepareReturn({ caller: actual, operation: id, address, notes: opts.notes, to: opts.to, topic: opts.topic, onConflict: opts.onConflict, resolve: opts.resolve });
  const state = prepared.state;
  const findings = prepared.findings ?? [];
  const pending = state.status === 'awaiting_approval';
  const result = { ...publicState(state), created: prepared.created, ...(findings.length ? { findings } : {}) };
  const machineExtra = { specialist: state.specialist, parent: state.parent, status: state.status, progress: state.progress, notes: result.notes, created: prepared.created };
  const text = pending
    ? [`Area return ${state.operation_id} requested for ${state.specialist} -> ${state.parent}; parent decision required; nothing in parent memory changed.`]
    : [`Area return ${state.operation_id}: ${state.status}.`];
  if (findings.length) {
    text.push('Findings (block accept/resume until cleared):');
    for (const finding of findings) text.push(`  ${findingText(finding)}`);
  }
  return finishReturn({
    reasonCode: pending ? 'area_return_requested' : 'area_return_status',
    exitCode: pending ? 5 : 0, workStarted: false, partial: false,
    ids: { address, operation_id: state.operation_id },
    nextAction: pending ? 'wait_for_parent_decision_no_retry' : 'none',
    findings, machineExtra, result, doc: result, text,
  });
}

function runStatus(actual, idRaw) {
  if (idRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const id = opId(idRaw);
  const state = readReturnStatus({ caller: actual, id });
  const result = state ? { operation_id: id, status: state.status, progress: state.progress } : { operation_id: id, status: 'absent', progress: {} };
  const text = state ? [`Area return ${id}: ${state.status}.`] : ['No area return operation found.'];
  return finishReturn({
    reasonCode: 'area_return_status_ok', exitCode: 0, workStarted: false, partial: false,
    ids: { operation_id: id },
    machineExtra: { status: result.status, progress: result.progress },
    result, doc: result, text,
  });
}

function runAccept(actual, idRaw) {
  if (idRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const id = opId(idRaw);
  const res = decideReturn({ caller: actual, id, decision: 'accepted' });
  const state = res.state;
  const result = { ...publicState(state), applied: res.applied !== false };
  const machineExtra = { specialist: state.specialist, parent: state.parent, status: state.status, progress: state.progress, notes: result.notes, applied: result.applied };
  const returned = state.selected_notes.filter((n) => n.destination !== null).length;
  return finishReturn({
    reasonCode: 'area_return_complete', exitCode: 0, workStarted: res.changed === true, partial: false,
    ids: { operation_id: id }, machineExtra, result, doc: result,
    text: [`Area return ${id} complete: ${state.specialist} returned to ${state.parent} and retired; ${returned} note(s) returned.`],
  });
}

function runReject(actual, idRaw) {
  if (idRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const id = opId(idRaw);
  const reasonRaw = requireFlagValue('reason', '--reason requires text: --reason "<text>"');
  const reason = reasonRaw === undefined ? null : reasonRaw;
  const res = decideReturn({ caller: actual, id, decision: 'rejected', reason });
  const state = res.state;
  const result = publicState(state);
  const machineExtra = { specialist: state.specialist, parent: state.parent, status: state.status, progress: state.progress, notes: result.notes };
  return finishReturn({
    reasonCode: 'area_return_rejected', exitCode: 0, workStarted: false, partial: false,
    ids: { operation_id: id }, machineExtra, result, doc: result,
    text: [`Area return ${id} rejected; ${state.specialist} memory is unchanged.`],
  });
}

function runResume(actual, idRaw) {
  if (idRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const id = opId(idRaw);
  const res = resumeReturn({ caller: actual, id });
  const state = res.state;
  const result = { ...publicState(state), applied: res.applied !== false };
  const machineExtra = { specialist: state.specialist, parent: state.parent, status: state.status, progress: state.progress, notes: result.notes, applied: result.applied };
  return finishReturn({
    reasonCode: res.alreadyComplete ? 'area_return_complete' : 'area_return_resumed',
    exitCode: 0, workStarted: res.changed === true, partial: false,
    ids: { operation_id: id }, machineExtra, result, doc: result,
    text: [res.alreadyComplete ? `Area return ${id} is already complete.` : `Area return ${id} resumed and complete.`],
  });
}

function runRollback(actual, idRaw) {
  if (idRaw === undefined || args._[3] !== undefined) die(USAGE, 1);
  const id = opId(idRaw);
  const res = rollbackReturn({ caller: actual, id });
  const state = res.state;
  const result = { ...publicState(state), reversed: res.reversed };
  const machineExtra = { specialist: state.specialist, parent: state.parent, status: state.status, progress: state.progress, notes: result.notes, reversed: res.reversed };
  return finishReturn({
    reasonCode: 'area_return_rolled_back', exitCode: 0, workStarted: res.changed === true, partial: false,
    ids: { operation_id: id }, machineExtra, result, doc: result,
    text: [`Area return ${id} rolled back; ${res.reversed} action(s) reversed.`],
  });
}

// ---- dispatcher -------------------------------------------------------------

export function cmdAreaReturn({ caller } = {}) {
  try {
    const actual = caller ?? resolveCaller();
    // `area return ...`: args._ = ['return', action?, operand?]. A recognized
    // action word is used as-is; an unknown first operand with NO second operand
    // is the shorthand request form (`area return <address>`).
    const action = ACTION_ALIASES[args._[1]];
    const shorthand = action === undefined && args._[2] === undefined;
    const actionName = shorthand ? 'request' : action;
    if (!actionName) die(USAGE, 1);
    switch (actionName) {
      // shorthand `area return <address>`: the operand sits at args._[1]
      case 'preview': return runPreview(actual, shorthand ? args._[1] : args._[2]);
      case 'request': return runRequest(actual, shorthand ? args._[1] : args._[2]);
      case 'status': return runStatus(actual, args._[2]);
      case 'accept': return runAccept(actual, args._[2]);
      case 'reject': return runReject(actual, args._[2]);
      case 'resume': return runResume(actual, args._[2]);
      case 'rollback': return runRollback(actual, args._[2]);
    }
  } catch (error) {
    if (error instanceof ReturnRefusal) return refuseFromError(error);
    throw error;
  }
}
