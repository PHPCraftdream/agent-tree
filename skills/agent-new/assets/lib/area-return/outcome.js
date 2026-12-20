// Shared outcome/exit envelope for `area return` (#47): one machine_outcome
// observation per invocation, one JSON document under --json, one refusal line
// in text mode, then die. Exit codes: 0/5 success, 1 input/authorization, 4
// typed refusal (pre-call or after partial work).
import { args, die, EngineDie } from '../foundation/state.js';
import { safeAddress } from '../foundation/backend-call/result-projections.js';
import { jsonRequested, emitJson } from '../views/json.js';
import { observeOutcome } from '../foundation/backend-call/outcome.js';

export class ReturnRefusal extends Error {
  constructor(reasonCode, options = {}) {
    super(reasonCode);
    this.name = 'ReturnRefusal';
    this.reasonCode = reasonCode;
    this.exitCode = options.exitCode ?? 4;
    this.workStarted = options.workStarted === true;
    this.partial = options.partial === true;
    this.ids = options.ids ?? {};
    this.nextAction = options.nextAction ?? 'none';
    this.findings = options.findings ?? [];
    this.machineExtra = options.machineExtra ?? {};
    this.refusalExtra = options.refusalExtra ?? {};
    this.text = options.text ?? [];
    this.refusalDoc = options.refusalDoc ?? null;
  }
}

// Refusal/assert helpers shared with the lifecycle layer (apply.js).

export function unknownOperation(id) {
  return new ReturnRefusal('area_return_unknown_operation', { exitCode: 4, workStarted: false,
    ids: { operation_id: id }, nextAction: 'inspect_state_no_retry',
    findings: [{ code: 'operation_conflict', severity: 'error', operation_id: id, detail: 'no area return operation exists for this ID.' }] });
}

export function decisionConflict(id) {
  return new ReturnRefusal('area_return_decision_conflict', { exitCode: 4, workStarted: false,
    ids: { operation_id: id }, nextAction: 'inspect_state_no_retry',
    findings: [{ code: 'operation_conflict', severity: 'error', operation_id: id, detail: 'a conflicting parent decision already exists.' }] });
}

export function blockersRefusal(findings, stored, started) {
  return new ReturnRefusal('area_return_blockers_present', { exitCode: 4, workStarted: started, partial: started,
    ids: stored ? { operation_id: stored.operation_id } : {}, nextAction: 'resolve_blockers_no_automatic_return',
    findings, machineExtra: { ...(stored ? { specialist: stored.specialist, parent: stored.parent } : {}), findings } });
}

export function conflictRefusal(findings, stored, started, detail) {
  return new ReturnRefusal('area_return_conflict', { exitCode: 4, workStarted: started, partial: started,
    ids: stored ? { operation_id: stored.operation_id } : {}, nextAction: 'inspect_state_no_retry',
    findings, refusalExtra: detail ? { detail } : {},
    machineExtra: { ...(stored ? { specialist: stored.specialist, parent: stored.parent } : {}), findings } });
}

export function assertParty(caller, stored) {
  const agent = caller?.agent ?? null;
  if (agent && agent !== stored.specialist && agent !== stored.parent) {
    die(`Refused: "${agent}" is not a party to area return ${stored.operation_id}.`, 1);
  }
}

export function assertDecider(caller, stored) {
  const agent = caller?.agent ?? null;
  if (agent && agent !== stored.parent) {
    die(`Refused: only the direct parent "${stored.parent}" or the tree owner may decide area return ${stored.operation_id}.`, 1);
  }
}

// Compact one-line finding tags: ` [address=a operation_id=b]` or ''.
function findingTags(finding) {
  const keys = ['address', 'sender', 'recipient', 'ref', 'operation_id', 'run_id', 'path', 'note', 'specialist', 'parent'];
  const tags = keys.filter((key) => finding[key] !== undefined).map((key) => `${key}=${finding[key]}`);
  return tags.length ? ` [${tags.join(' ')}]` : '';
}

export function finishReturn({ reasonCode, exitCode = 0, workStarted = false, partial = false, ids = {}, nextAction = 'none',
  findings = [], machineExtra = {}, refusalExtra = {}, result = null, doc = null, refusalDoc = null, text = [] }) {
  const outcome = (exitCode === 0 || exitCode === 5) ? 'success' : (workStarted ? 'failure_after_work' : 'pre_call_refusal');
  observeOutcome({ type: 'machine_outcome', document: {
    outcome, reason_code: reasonCode, exit_code: exitCode, work_started: workStarted, partial,
    paid_stage: 'not_started', ids, safe_next_action: nextAction,
    ...(findings.length ? { findings } : {}), ...machineExtra } });
  if (jsonRequested(args)) {
    if (exitCode && exitCode !== 5) {
      if (refusalDoc) emitJson(refusalDoc);
      else emitJson({ scope: safeAddress(ids.address ?? '') ? ids.address : null, ...refusalExtra, refusal: reasonCode, ...(findings.length ? { findings } : {}) });
    } else if (doc !== null) emitJson(doc);
  } else {
    for (const line of text) console.log(line);
    if (exitCode && exitCode !== 5) {
      const top = findings.filter((f) => f.severity === 'error').slice(0, 3)
        .map((f) => `${f.code}${findingTags(f)}`).join(', ');
      console.log(`Refused: ${reasonCode}${top ? ` (${top})` : ''} — work_started: ${!!workStarted}. Next: ${nextAction}.`);
    }
  }
  if (exitCode) throw Object.assign(new EngineDie('', exitCode), { result });
  return result;
}

// The area-return mutex or a cell commit mutex held past its wait: typed lock
// refusal. `workStarted`/`partial` are true only when durable work exists.
export function lockedRefusal(ids = {}, workStarted = false) {
  return new ReturnRefusal('area_return_locked', { exitCode: 4, workStarted, partial: workStarted, ids, findings: [], nextAction: 'inspect_state_no_retry' });
}

// Another unfinished operation exists for this specialist: typed refusal that
// names the existing operation and never names its private paths.
export function activeOperationConflict(id, active) {
  return new ReturnRefusal('area_return_operation_conflict', { exitCode: 4, workStarted: false, partial: false,
    ids: { address: active.specialist, operation_id: id }, nextAction: 'inspect_state_no_retry',
    refusalExtra: { operation_id: id },
    findings: [{ code: 'operation_conflict', severity: 'error', address: active.specialist, operation_id: active.operation_id,
      detail: `another unfinished area return (${active.operation_id}) exists for this specialist.` }] });
}

// Only ever called with a ReturnRefusal thrown by the lifecycle layer; the
// command layer catches and routes here for the shared envelope.
export function refuseFromError(error) {
  return finishReturn({ reasonCode: error.reasonCode, exitCode: error.exitCode, workStarted: error.workStarted,
    partial: error.partial, ids: error.ids, nextAction: error.nextAction, findings: error.findings,
    machineExtra: error.machineExtra, refusalExtra: error.refusalExtra, refusalDoc: error.refusalDoc, text: error.text });
}
