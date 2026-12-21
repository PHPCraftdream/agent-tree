// portable-memory/command.js — owner-only CLI entry for `index sync` and
// `index rebuild` over the complete discovered area list (§6 integration).
// Refusals are explicit and machine-visible: every refusal emits a
// machine_outcome envelope before the process dies. The stored snapshot is
// read (and an unsafe stored snapshot path refused) BEFORE area discovery, and
// that revision is passed as `expectedRevision` to sync/rebuild, so a
// concurrent change between discovery and publication is refused `stale_write`
// instead of overwriting newer state. Discovery/validation refusals never
// publish; snapshot-stage refusals (including stale_write and
// snapshot_locked) leave the stored snapshot untouched — no publication
// happens on any refusal. The discover/act sequence maps only the known domain
// errors (PortableMemoryError and MarkdownSnapshotError) to refusal envelopes;
// anything else propagates unchanged. Output is deterministic text and never
// contains document or profile contents, private cell paths or absolute
// machine paths; no backend or model call is ever made here.
import { AGENTS_ROOT, args, die } from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { MarkdownSnapshotError, readMarkdownSnapshot } from '../../../../markdown/snapshot-store.js';
import { PortableMemoryError } from './collect.js';
import { discoverAllowedAreas } from './discover.js';
import { rebuildMarkdownMemory, syncMarkdownMemory } from './sync.js';

const USAGE = 'Usage: index sync|rebuild [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';

// safe_next_action per domain error code; anything unlisted means "look at
// the local state, retrying without inspection will not help".
const NEXT_ACTIONS = {
  stale_write: 'retry_from_start',
  snapshot_locked: 'retry_from_start',
  incomplete_scope: 'correct_request',
  invalid_root: 'correct_request',
  invalid_scope: 'correct_request',
  invalid_path: 'correct_request',
  invalid_request: 'correct_request',
};

function observeRefusal(reasonCode, exitCode, nextAction) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: reasonCode, exit_code: exitCode,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: nextAction,
  } });
}

// One change line, deterministic; every kind has its own compact branch so
// tests can exercise them all.
function formatChange(change) {
  if (change.kind === 'renamed') {
    return `renamed ${change.from} -> ${change.to}${change.contentChanged ? ' (content changed)' : ''}`;
  }
  if (change.kind === 'copied') return `copied ${change.from} -> ${change.path}`;
  return `${change.kind} ${change.path}${change.id ? ` (${change.id})` : ''}`;
}

export function cmdIndex({ parsedArgs = args, root = AGENTS_ROOT, output = console.log,
  discover = discoverAllowedAreas, readSnapshot = readMarkdownSnapshot,
  sync = syncMarkdownMemory, rebuild = rebuildMarkdownMemory } = {}) {
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  const action = operands.length === 1 && (operands[0] === 'sync' || operands[0] === 'rebuild')
    ? operands[0] : null;
  if (action === null) {
    observeRefusal('index_invalid_request', 1, 'correct_request');
    die(USAGE, 1);
  }
  let areas;
  let core;
  try {
    const current = readSnapshot(root);
    if (current.status === 'unsafe') {
      throw new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to publish over it');
    }
    const expectedRevision = current.revision;
    areas = discover(root);
    core = action === 'sync'
      ? sync(root, areas, { completeAreas: true, expectedRevision })
      : rebuild(root, areas, { completeAreas: true, expectedRevision });
  } catch (error) {
    if (!(error instanceof PortableMemoryError || error instanceof MarkdownSnapshotError)) throw error;
    const exitCode = error.code === 'snapshot_locked' ? 7 : 1;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`index_${error.code}`, exitCode, nextAction);
    die(`Index ${action} refused (${error.code}): ${error.message}`, exitCode);
  }
  const result = {
    action, status: core.status, areas,
    ...(action === 'sync' ? { changes: core.changes } : {}),
    revision: core.revision, snapshot_revision: core.snapshotRevision, previous: core.previous,
  };
  const changes = action === 'sync' ? core.changes : [];
  output(`Markdown index ${action === 'sync' ? 'synced' : 'rebuilt'}: ${core.status} (${areas.length} area(s), ${changes.length} change(s))`);
  output(`  previous: ${core.previous.status}${core.previous.reason ? ` (${core.previous.reason})` : ''}`);
  output(`  revision: ${core.revision}`);
  output(`  snapshot revision: ${core.snapshotRevision}`);
  for (const change of changes) output(`  ${formatChange(change)}`);
  return result;
}
