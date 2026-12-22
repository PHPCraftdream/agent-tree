// Lifecycle executor for the §9 knowledge move: staged, journaled apply,
// resume and rollback of a confirmed move plan. All filesystem and journal
// effects go through `knowledgeMoveDeps` and the store helpers so tests can
// stub them; the plan record is the snake_case form validated by store.js.
import { KnowledgeMoveError, knowledgeMoveDeps, segmentsForPath, stageFailure, canWriteArea } from './model.js';
import { appendJournal, readOperation, removeTextFile, writePlan } from './store.js';
import { publishMoveGit } from './git.js';

function stepFor(change) {
  return change.action === 'delete' ? 'delete' : 'write';
}

function revisionField(change) {
  return change.content_hash === null ? {} : { revision: change.content_hash };
}

function hasDoneRow(rows, step, path) {
  return rows.some((r) => r.step === step && r.status === 'done' && r.path === path);
}

function hasDoneStep(rows, step) {
  return rows.some((r) => r.step === step && r.status === 'done');
}

function doneNote(rows, step) {
  const row = rows.find((r) => r.step === step && r.status === 'done');
  return row ? row.note ?? null : null;
}

function gitDoneMap(rows) {
  const done = {};
  for (const row of rows) {
    if (row.step === 'git' && row.status === 'done' && typeof row.area === 'string' && typeof row.note === 'string') {
      done[row.area] = row.note;
    }
  }
  return done;
}

function changeRows(record) {
  return record.changes.map((c) => ({ path: c.path, action: c.action, role: c.role, revision: c.content_hash }));
}

function mutationResult(record, action, operationId, status, partial, index, git, error) {
  return {
    version: record.version,
    operation: 'move',
    action,
    status,
    partial,
    operationId,
    planId: record.plan_id,
    id: record.id,
    from: { area: record.from.area, path: record.from.path },
    to: { area: record.to.area, path: record.to.path },
    changes: changeRows(record),
    findings: record.findings.map((f) => ({ ...f })),
    index,
    git,
    error,
  };
}

function INDEX_SKIPPED() {
  return { status: 'skipped', revision: null, snapshotRevision: null, error: null };
}

function GIT_NOT_RUN() {
  return { policy: null, status: 'not_needed', reason: null, committed: [] };
}

function gitPublic(stage) {
  return { policy: stage.policy, status: stage.status, reason: stage.reason, committed: [...stage.committed] };
}

function readState(root, pathPrefix, change) {
  const stored = knowledgeMoveDeps.readTextFile(root, segmentsForPath(change.path, pathPrefix), 'knowledge move file');
  return stored === null ? { present: false, hash: null } : { present: true, hash: stored.hash };
}

function matchesFinal(change, state) {
  if (change.action === 'delete') return !state.present;
  return state.present && state.hash === change.content_hash;
}

function matchesInitial(change, state) {
  if (change.action === 'create') return !state.present;
  return state.present && state.hash === change.expected_revision;
}

export function toPlanRecord(plan, operationId) {
  return {
    version: plan.version,
    operation_id: operationId,
    plan_id: plan.planId,
    id: plan.id,
    path_prefix: plan.pathPrefix,
    areas: [...plan.areas],
    actor: plan.actor,
    from: { area: plan.from.area, path: plan.from.path, revision: plan.from.revision },
    to: { area: plan.to.area, path: plan.to.path },
    snapshot_revision: plan.snapshotRevision,
    findings: plan.findings.map((f) => ({ ...f })),
    changes: plan.changes.map((c) => ({
      path: c.path,
      area: c.area,
      action: c.action,
      role: c.role,
      expected_revision: c.expectedRevision,
      content_hash: c.contentHash,
      content: c.content,
      original: c.original,
    })),
  };
}

function unchangedResult(plan) {
  return {
    version: plan.version,
    operation: 'move',
    action: 'apply',
    status: 'unchanged',
    partial: false,
    operationId: null,
    planId: plan.planId,
    id: plan.id,
    from: { area: plan.from.area, path: plan.from.path },
    to: { area: plan.to.area, path: plan.to.path },
    changes: [],
    findings: plan.findings.map((f) => ({ ...f })),
    index: null,
    git: null,
    error: null,
  };
}

function verifyPreconditions(root, pathPrefix, changes) {
  for (const change of changes) {
    const state = readState(root, pathPrefix, change);
    if (!matchesInitial(change, state)) {
      throw new KnowledgeMoveError('state_conflict', 'the knowledge move plan is not applicable: a target path changed before writing');
    }
  }
}

function assertPlanAuthority(caller, record) {
  const areas = new Set([record.from.area, record.to.area, ...record.changes.map((c) => c.area)]);
  for (const area of areas) {
    if (!canWriteArea(caller, area)) throw new KnowledgeMoveError('forbidden', `specialist is not authorized for area ${area}`);
  }
}

function runIndexStage(root, pathPrefix) {
  try {
    const current = knowledgeMoveDeps.readMarkdownSnapshot(root);
    if (current.status === 'unsafe') throw new KnowledgeMoveError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to publish over it');
    const areas = knowledgeMoveDeps.discoverAllowedAreas(root);
    const synced = knowledgeMoveDeps.syncMarkdownMemory(root, areas, { completeAreas: true, pathPrefix, expectedRevision: current.revision });
    return { status: synced.changes.length === 0 ? 'unchanged' : 'synced', revision: synced.revision, snapshotRevision: synced.snapshotRevision, error: null };
  } catch (error) {
    return { status: 'failed', revision: null, snapshotRevision: null, error: stageFailure(error) };
  }
}

function executePlan({ root, pathPrefix, record, operationId, rows, pending, action }) {
  const append = (row) => { appendJournal(root, operationId, row); rows.push(row); };
  let indexStage = null;
  for (const change of record.changes) {
    if (!pending.has(change.path)) continue;
    const step = stepFor(change);
    try {
      append({ step, status: 'intent', path: change.path, role: change.role });
      if (change.action === 'delete') {
        removeTextFile(root, segmentsForPath(change.path, pathPrefix), change.expected_revision, 'knowledge move source');
      } else {
        knowledgeMoveDeps.publishTextFile(root, segmentsForPath(change.path, pathPrefix), change.content, {
          expectedRevision: change.expected_revision,
          createParent: change.action === 'create' && change.role === 'document',
          what: change.role === 'navigation' ? 'navigation index' : 'knowledge document',
        });
      }
      append({ step, status: 'done', path: change.path, role: change.role, ...revisionField(change) });
    } catch (error) {
      const failure = stageFailure(error);
      append({ step, status: 'failed', path: change.path, role: change.role, note: failure.code });
      return mutationResult(record, action, operationId, 'partial', true, INDEX_SKIPPED(), GIT_NOT_RUN(), failure);
    }
  }
  if (hasDoneStep(rows, 'index')) {
    indexStage = { status: doneNote(rows, 'index') === 'unchanged' ? 'unchanged' : 'synced', revision: null, snapshotRevision: null, error: null };
  } else {
    append({ step: 'index', status: 'intent' });
    indexStage = runIndexStage(root, pathPrefix);
    if (indexStage.error !== null) {
      append({ step: 'index', status: 'failed', note: indexStage.error.code });
      return mutationResult(record, action, operationId, 'partial', true, indexStage, GIT_NOT_RUN(), indexStage.error);
    }
    append({ step: 'index', status: 'done', note: indexStage.status });
  }
  const gitStage = publishMoveGit(root, pathPrefix, record, gitDoneMap(rows));
  for (const { area, outcome } of gitStage.areas) {
    const done = outcome === 'committed' || outcome === 'skipped' || outcome === 'deferred';
    append({ step: 'git', status: done ? 'done' : 'failed', area, note: outcome });
  }
  if (gitStage.status === 'failed' || gitStage.status === 'conflict') {
    const failure = { code: gitStage.status, message: gitStage.reason ?? 'git publication failed' };
    return mutationResult(record, action, operationId, 'partial', true, indexStage, gitPublic(gitStage), failure);
  }
  append({ step: 'complete', status: 'done' });
  return mutationResult(record, action, operationId, 'published', false, indexStage, gitPublic(gitStage), null);
}

export function applyMoveLocked({ root, pathPrefix, caller, request, computePlan }) {
  const plan = computePlan(caller, request);
  if (plan.findings.some((f) => f.code === 'operation_in_progress')) {
    throw new KnowledgeMoveError('interrupted_operation', 'an unfinished knowledge move exists; resume or roll it back first');
  }
  if (plan.planId !== request.plan) {
    throw new KnowledgeMoveError('stale_plan', 'the confirmed plan is not current: inputs or state changed since preview; run knowledge move preview again');
  }
  if (plan.findings.some((f) => f.severity === 'error')) {
    throw new KnowledgeMoveError('blockers_present', 'the knowledge move plan has blocking findings; resolve them and preview again');
  }
  if (!plan.changed) return unchangedResult(plan);
  verifyPreconditions(root, pathPrefix, plan.changes);
  const operationId = knowledgeMoveDeps.randomUUID();
  const record = toPlanRecord(plan, operationId);
  writePlan(root, operationId, record);
  const rows = [];
  appendJournal(root, operationId, { step: 'begin', status: 'done' });
  rows.push({ step: 'begin', status: 'done' });
  return executePlan({ root, pathPrefix, record, operationId, rows, pending: new Set(record.changes.map((c) => c.path)), action: 'apply' });
}

export function resumeMoveLocked({ root, pathPrefix, caller, request }) {
  const operationId = request.operation;
  const { record, rows } = readOperation(root, operationId);
  assertPlanAuthority(caller, record);
  if (hasDoneStep(rows, 'complete')) {
    const note = doneNote(rows, 'index');
    const index = { status: note === 'unchanged' ? 'unchanged' : 'synced', revision: null, snapshotRevision: null, error: null };
    const gitStage = publishMoveGit(root, pathPrefix, record, gitDoneMap(rows));
    return mutationResult(record, 'resume', operationId, 'published', false, index, gitPublic(gitStage), null);
  }
  if (hasDoneStep(rows, 'rolled_back')) {
    throw new KnowledgeMoveError('already_resolved', 'the knowledge move operation was rolled back; nothing to resume');
  }
  if (rows.some((row) => row.step === 'rollback' || row.step === 'rollback_file' || row.step === 'rollback_index')) {
    throw new KnowledgeMoveError('rollback_in_progress', 'a rollback is in progress on this operation; run knowledge move rollback to finish it');
  }
  const pending = new Set();
  const confirmations = [];
  for (const change of record.changes) {
    const step = stepFor(change);
    const state = readState(root, pathPrefix, change);
    if (hasDoneRow(rows, step, change.path)) {
      if (!matchesFinal(change, state)) throw new KnowledgeMoveError('state_conflict', 'knowledge move state changed on disk; refusing to continue');
      continue;
    }
    if (matchesFinal(change, state)) {
      confirmations.push({ step, status: 'done', path: change.path, role: change.role, ...revisionField(change) });
      continue;
    }
    if (!matchesInitial(change, state)) throw new KnowledgeMoveError('state_conflict', 'knowledge move state changed on disk; refusing to continue');
    pending.add(change.path);
  }
  for (const row of confirmations) { appendJournal(root, operationId, row); rows.push(row); }
  return executePlan({ root, pathPrefix, record, operationId, rows, pending, action: 'resume' });
}

export function rollbackMoveLocked({ root, pathPrefix, caller, request }) {
  const operationId = request.operation;
  const { record, rows } = readOperation(root, operationId);
  assertPlanAuthority(caller, record);
  if (hasDoneStep(rows, 'rolled_back')) {
    throw new KnowledgeMoveError('already_resolved', 'the knowledge move operation is already rolled back');
  }
  if (hasDoneStep(rows, 'complete')) {
    throw new KnowledgeMoveError('completed_refused', 'a completed knowledge move is not rolled back; the operation is finished');
  }
  if (Object.values(gitDoneMap(rows)).includes('committed')) {
    throw new KnowledgeMoveError('git_committed', 'the move is already committed to git; rollback would not reverse the commit');
  }
  const states = new Map();
  for (const change of record.changes) {
    const state = readState(root, pathPrefix, change);
    if (hasDoneRow(rows, 'rollback_file', change.path)) {
      if (!matchesInitial(change, state)) throw new KnowledgeMoveError('state_conflict', 'knowledge move state changed on disk; refusing to roll back');
      continue;
    }
    if (matchesInitial(change, state)) { states.set(change.path, 'initial'); continue; }
    if (!matchesFinal(change, state)) throw new KnowledgeMoveError('state_conflict', 'knowledge move state changed on disk; refusing to roll back');
    states.set(change.path, 'final');
  }
  if (!rows.some((row) => row.step === 'rollback')) {
    appendJournal(root, operationId, { step: 'rollback', status: 'intent' });
    rows.push({ step: 'rollback', status: 'intent' });
  }
  const append = (row) => { appendJournal(root, operationId, row); rows.push(row); };
  for (const change of [...record.changes].reverse()) {
    if (!states.has(change.path)) continue;
    if (states.get(change.path) === 'initial') {
      append({ step: 'rollback_file', status: 'done', path: change.path, role: change.role, note: 'not_landed' });
      continue;
    }
    try {
      append({ step: 'rollback_file', status: 'intent', path: change.path, role: change.role });
      if (change.action === 'create') {
        removeTextFile(root, segmentsForPath(change.path, pathPrefix), change.content_hash, 'knowledge move created document');
      } else {
        knowledgeMoveDeps.publishTextFile(root, segmentsForPath(change.path, pathPrefix), change.original, {
          expectedRevision: change.action === 'delete' ? null : change.content_hash,
          createParent: false,
          what: 'knowledge move original document',
        });
      }
      append({ step: 'rollback_file', status: 'done', path: change.path, role: change.role });
    } catch (error) {
      const failure = stageFailure(error);
      append({ step: 'rollback_file', status: 'failed', path: change.path, role: change.role, note: failure.code });
      return mutationResult(record, 'rollback', operationId, 'partial', true, INDEX_SKIPPED(), GIT_NOT_RUN(), failure);
    }
  }
  let indexStage;
  if (hasDoneStep(rows, 'rollback_index')) {
    indexStage = { status: doneNote(rows, 'rollback_index') === 'unchanged' ? 'unchanged' : 'synced', revision: null, snapshotRevision: null, error: null };
  } else {
    append({ step: 'rollback_index', status: 'intent' });
    indexStage = runIndexStage(root, pathPrefix);
    if (indexStage.error !== null) {
      append({ step: 'rollback_index', status: 'failed', note: indexStage.error.code });
      return mutationResult(record, 'rollback', operationId, 'partial', true, indexStage, GIT_NOT_RUN(), indexStage.error);
    }
    append({ step: 'rollback_index', status: 'done', note: indexStage.status });
  }
  append({ step: 'rolled_back', status: 'done' });
  return mutationResult(record, 'rollback', operationId, 'rolled_back', false, indexStage, GIT_NOT_RUN(), null);
}
