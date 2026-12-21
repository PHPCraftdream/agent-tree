// knowledge-impact/command.js — owner-only CLI for `knowledge impact
// --base <ref>` (§10 integration, #89). Mirrors the
// portable-memory-integrity command lifecycle: every refusal emits a
// machine_outcome envelope before the process dies; only the known domain
// errors (PortableMemoryError, KnowledgeImpactError) are mapped to refusals —
// anything else propagates unchanged. Read-only: no snapshot access, no
// writes, no model. Text output carries no document contents, private cell
// paths or absolute paths.
import { AGENTS_ROOT, args, die, projectDir } from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { KnowledgeImpactError } from '../portable-memory/impact.js';
import { PortableMemoryError } from '../portable-memory/collect.js';
import { inspectKnowledgeImpact } from './service.js';

const USAGE = 'Usage: knowledge impact --base <ref> [--owners <list>] [--sources <list>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';

// safe_next_action per domain error code; anything unlisted means "look at
// the local state, retrying without inspection will not help".
const NEXT_ACTIONS = {
  invalid_request: 'correct_request',
  invalid_options: 'correct_request',
  invalid_scope: 'correct_request',
  invalid_root: 'correct_request',
  invalid_path: 'correct_request',
  incomplete_scope: 'correct_request',
  invalid_base: 'correct_request',
  invalid_repository: 'correct_request',
  unknown_base: 'correct_request',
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

function severityCounts(findings) {
  let errors = 0;
  let warnings = 0;
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (finding?.severity === 'error') errors++;
    else if (finding?.severity === 'warn') warnings++;
  }
  return { errors, warnings };
}

function formatChange(change) {
  const subject = change.kind === 'renamed' || change.kind === 'copied' ? `${change.from} -> ${change.path}` : change.path;
  const documents = change.documents.length ? change.documents.join(', ') : 'none';
  const owners = change.owners.length ? change.owners.join(', ') : 'none';
  return `${change.kind} ${subject}: documents=${documents} owners=${owners}`;
}

function formatFinding(finding) {
  const { code, severity } = finding;
  if (code === 'possibly_stale') return `${code} (${severity}): path=${finding.path} owner=${finding.owner}`;
  if (code === 'duplicate_id') return `${code} (${severity}): id=${finding.id} paths=${finding.paths.join(',')}`;
  if (code === 'path_case_conflict') return `${code} (${severity}): paths=${finding.paths.join(',')}`;
  if (code === 'invalid_document') return `${code} (${severity}): path=${finding.path} reason=${finding.reason}`;
  if (['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by'].includes(code)) {
    return `${code} (${severity}): path=${finding.path} target=${finding.target}`;
  }
  if (code === 'unknown_owner') return `${code} (${severity}): path=${finding.path} owner=${finding.owner}`;
  if (code === 'missing_source') return `${code} (${severity}): path=${finding.path} source=${finding.source}`;
  // Covers index_mismatch and unknown codes.
  return `${code} (${severity})`;
}

export function cmdKnowledge({ parsedArgs = args, root = AGENTS_ROOT, repoRoot = projectDir,
  output = console.log, impact = inspectKnowledgeImpact } = {}) {
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  if (operands.length !== 1 || operands[0] !== 'impact') {
    observeRefusal('knowledge_invalid_request', 1, 'correct_request');
    die(USAGE, 1);
  }
  const base = parsedArgs.base;
  if (typeof base !== 'string' || base.trim() === '') {
    observeRefusal('knowledge_invalid_request', 1, 'correct_request');
    die(USAGE, 1);
  }
  let result;
  try {
    const options = scopeOptions(parsedArgs);
    result = impact(root, repoRoot, { base, ...options });
  } catch (error) {
    if (!(error instanceof PortableMemoryError || error instanceof KnowledgeImpactError)) throw error;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`knowledge_${error.code}`, 1, nextAction);
    die(`Knowledge impact refused (${error.code}): ${error.message}`, 1);
  }
  const { errors, warnings } = severityCounts(result.findings);
  output(`Knowledge impact: ${result.ok ? 'ok' : 'findings'} (${result.areas.length} area(s), ${result.changes.length} change(s), ${result.documents.length} affected document(s), ${errors} error(s), ${warnings} warning(s))`);
  output(`  ownerless areas: ${result.ownerlessAreas.length ? result.ownerlessAreas.join(', ') : 'none'}`);
  output(`  unlinked paths: ${result.unlinkedPaths.length ? result.unlinkedPaths.join(', ') : 'none'}`);
  for (const change of result.changes) output(`  ${formatChange(change)}`);
  for (const finding of result.findings) output(`  ${formatFinding(finding)}`);
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success',
    reason_code: result.ok ? 'knowledge_impact_ok' : 'knowledge_impact_findings_present',
    exit_code: result.ok ? 0 : 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: result.ok ? 'none' : 'review_findings_no_automatic_fix',
    result,
  } });
  if (!result.ok) die('', 1);
  return result;
}
