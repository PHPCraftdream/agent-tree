// portable-memory-integrity/command.js — owner-only CLI for `integrity
// check|repair` and `doctor` (§7 integration, #87). No model or backend call is
// ever made here. Every refusal emits a machine_outcome envelope before the
// process dies; only the known domain errors (PortableMemoryError and
// MarkdownSnapshotError) are mapped to refusals — anything else propagates
// unchanged. Text output is deterministic and carries no document contents,
// private cell paths or absolute paths. `--owners`/`--sources` are
// comma-separated lists: an absent flag means "facts unavailable", an empty
// string is an authoritative empty list, and a split list is validated later by
// the service. Schema-2 projection happens in result-projections.js; this
// module has no --json support of its own.
import { AGENTS_ROOT, args, die } from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { MarkdownSnapshotError } from '../../../../markdown/snapshot-store.js';
import { PortableMemoryError } from '../portable-memory/collect.js';
import {
  applyPortableMemoryRepair, checkPortableMemoryIntegrity, previewPortableMemoryRepair,
  summarizePortableMemoryDoctor,
} from './service.js';

const INTEGRITY_USAGE = 'Usage: integrity check|repair [--confirm <plan-id>] [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';
const DOCTOR_USAGE = 'Usage: doctor [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';

// safe_next_action per domain error code; anything unlisted means "look at the
// local state, retrying without inspection will not help".
const NEXT_ACTIONS = {
  stale_write: 'retry_from_start',
  stale_plan: 'retry_from_start',
  snapshot_locked: 'retry_from_start',
  incomplete_scope: 'correct_request',
  invalid_root: 'correct_request',
  invalid_scope: 'correct_request',
  invalid_path: 'correct_request',
  invalid_request: 'correct_request',
  invalid_options: 'correct_request',
  invalid_plan: 'correct_request',
};

function observeRefusal(reasonCode, exitCode, nextAction) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: reasonCode, exit_code: exitCode,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: nextAction,
  } });
}

function scopeOptions(parsedArgs) {
  const options = {};
  for (const name of ['owners', 'sources']) {
    const value = parsedArgs?.[name];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === true) {
      throw new PortableMemoryError('invalid_request', `--${name} requires a comma-separated list; use "" for an authoritative empty list`);
    }
    options[name] = value === '' ? [] : value.split(',');
  }
  return options;
}

function snapshotLine(snapshot) {
  return `  snapshot: ${snapshot.status}${snapshot.reason ? ` (${snapshot.reason})` : ''}`;
}

function severityCounts(findings) {
  let errors = 0;
  let warnings = 0;
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (finding?.severity === 'error') errors++;
    else if (finding?.severity === 'warn') warnings++;
  }
  return { errors, warnings };
}

function formatFinding(finding) {
  const { code, severity } = finding;
  if (code === 'duplicate_id') return `${code} (${severity}): id=${finding.id} paths=${finding.paths.join(',')}`;
  if (code === 'path_case_conflict') return `${code} (${severity}): paths=${finding.paths.join(',')}`;
  if (code === 'invalid_document') return `${code} (${severity}): path=${finding.path} reason=${finding.reason}`;
  if (['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by'].includes(code)) {
    return `${code} (${severity}): path=${finding.path} target=${finding.target}`;
  }
  if (code === 'unknown_owner') return `${code} (${severity}): path=${finding.path} owner=${finding.owner}`;
  if (code === 'missing_source') return `${code} (${severity}): path=${finding.path} source=${finding.source}`;
  return `${code} (${severity})`;
}

function formatChange(change) {
  if (change.kind === 'renamed') {
    return `renamed ${change.from} -> ${change.to}${change.contentChanged ? ' (content changed)' : ''}`;
  }
  if (change.kind === 'copied') return `copied ${change.from} -> ${change.path}`;
  return `${change.kind} ${change.path}${change.id ? ` (${change.id})` : ''}`;
}

function observeCheckOutcome(result) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success',
    reason_code: result.ok ? 'integrity_ok' : 'integrity_findings_present',
    exit_code: result.ok ? 0 : 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: result.ok ? 'none' : 'review_findings_no_automatic_fix',
    result,
  } });
}

export function cmdIntegrity({ parsedArgs = args, root = AGENTS_ROOT, output = console.log,
  check = checkPortableMemoryIntegrity, preview = previewPortableMemoryRepair,
  apply = applyPortableMemoryRepair } = {}) {
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  const action = operands.length === 1 && (operands[0] === 'check' || operands[0] === 'repair')
    ? operands[0] : null;
  if (action === null) {
    observeRefusal('integrity_invalid_request', 1, 'correct_request');
    die(INTEGRITY_USAGE, 1);
  }
  if (action === 'check' && parsedArgs.confirm !== undefined) {
    observeRefusal('integrity_invalid_request', 1, 'correct_request');
    die(INTEGRITY_USAGE, 1);
  }
  if (action === 'repair' && parsedArgs.confirm !== undefined && (parsedArgs.confirm === true || typeof parsedArgs.confirm !== 'string')) {
    observeRefusal('integrity_invalid_request', 1, 'correct_request');
    die('--confirm requires the 64-character lowercase hex plan id returned by `integrity repair`', 1);
  }
  let options;
  let core;
  try {
    options = scopeOptions(parsedArgs);
    if (action === 'check') {
      core = check(root, options);
    } else if (parsedArgs.confirm !== undefined) {
      core = apply(root, parsedArgs.confirm, options);
    } else {
      core = preview(root, options);
    }
  } catch (error) {
    if (!(error instanceof PortableMemoryError || error instanceof MarkdownSnapshotError)) throw error;
    const exitCode = error.code === 'snapshot_locked' ? 7 : 1;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`integrity_${error.code}`, exitCode, nextAction);
    die(`Integrity ${action} refused (${error.code}): ${error.message}`, exitCode);
  }
  let result;
  if (action === 'check') {
    result = core;
    output(`Integrity check: ${result.ok ? 'ok' : 'findings'} (${result.area_count} area(s), ${result.document_count} document(s), ${result.error_count} error(s), ${result.warning_count} warning(s))`);
    output(snapshotLine(result.snapshot));
    for (const finding of result.findings) output(`  ${formatFinding(finding)}`);
    observeCheckOutcome(result);
    if (!result.ok) die('', 1);
    return result;
  }
  if (parsedArgs.confirm !== undefined) {
    result = {
      action: 'apply', status: core.status, revision: core.revision,
      snapshot_revision: core.snapshotRevision, changes: core.changes, findings: core.findings,
    };
    const { errors, warnings } = severityCounts(result.findings);
    output(`Integrity repair: ${result.status} (${result.changes.length} change(s), ${errors} error(s), ${warnings} warning(s))`);
    output(`  revision: ${result.revision}`);
    output(`  snapshot revision: ${result.snapshot_revision}`);
    for (const finding of result.findings) output(`  ${formatFinding(finding)}`);
    return result;
  }
  result = {
    action: 'preview', status: core.status, plan_id: core.planId,
    snapshot: core.snapshot, changes: core.changes, findings: core.findings,
  };
  const { errors, warnings } = severityCounts(result.findings);
  output(`Integrity repair plan: ${result.status} (plan ${result.plan_id})`);
  output(snapshotLine(result.snapshot));
  output(`  changes: ${result.changes.length}`);
  output(`  findings: ${errors} error(s), ${warnings} warning(s)`);
  for (const change of result.changes) output(`  ${formatChange(change)}`);
  for (const finding of result.findings) output(`  ${formatFinding(finding)}`);
  return result;
}

export function cmdDoctor({ parsedArgs = args, root = AGENTS_ROOT, output = console.log,
  doctor = summarizePortableMemoryDoctor } = {}) {
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  if (operands.length > 0) {
    observeRefusal('doctor_invalid_request', 1, 'correct_request');
    die(DOCTOR_USAGE, 1);
  }
  let result;
  try {
    result = doctor(root, scopeOptions(parsedArgs));
  } catch (error) {
    if (!(error instanceof PortableMemoryError || error instanceof MarkdownSnapshotError)) throw error;
    const exitCode = error.code === 'snapshot_locked' ? 7 : 1;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`doctor_${error.code}`, exitCode, nextAction);
    die(`Doctor refused (${error.code}): ${error.message}`, exitCode);
  }
  output(`Portable memory doctor: ${result.status} (${result.area_count} area(s), ${result.document_count} document(s))`);
  output(snapshotLine(result.snapshot));
  output(`  errors: ${result.error_count}`);
  output(`  warnings: ${result.warning_count}`);
  output(`  repair: ${result.repair_needed ? 'needed' : 'none'}`);
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success',
    reason_code: result.ok ? 'doctor_ok' : 'doctor_findings_present',
    exit_code: result.ok ? 0 : 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: result.ok ? 'none' : 'review_findings_no_automatic_fix',
    result,
  } });
  if (!result.ok) die('', 1);
  return result;
}
