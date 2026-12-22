// Git publication stage for one §9 knowledge move operation: verifies the
// recorded move content on disk, checks repository guards, ignore and staged
// state per cell, then commits the verified entries through
// `commitTaskSnapshot`. All effects go through `knowledgeMoveGitDeps`.
import { Buffer } from 'node:buffer';
import { AGENTS_ROOT } from '../../../../foundation/state.js';
import {
  cellCommitsMode,
  repositoryDeps,
  samePath,
  taskCommitGuards,
} from '../../../../foundation/git/repository.js';
import { commitTaskSnapshot } from '../../../../foundation/git/task-pending.js';
import { readTextFile } from '../../knowledge-write/publication.js';
import { KnowledgeMoveError, segmentsForPath } from './model.js';

const OFF_REASON = 'cell_commits=off';
const TASK_REASON = 'cell_commits=task: knowledge move leaves files uncommitted for task close or manual commit';
const UNBOUND_REASON = 'agents root is not the bound project tree; git publication refused';
const GUARD_REASON = 'git publication is skipped by repository guards';
const IGNORED_REASON = 'changed paths are hidden by .gitignore';
const STAGED_REASON = 'the git index already holds staged changes for a publication path';
const REWRITE_REASON = 'recorded move content is no longer on disk; refresh and retry';
const REMOVE_REASON = 'recorded move target is no longer absent on disk; refresh and retry';
const READ_REASON = 'git publication target could not be read';
const SERIALIZE_REASON = 'git publication could not be serialized';
const REFUSED_REASON = 'git refused the publication';
const FAILED_REASON = 'git publication failed';

export const knowledgeMoveGitDeps = {
  repositoryDeps,
  cellCommitsMode,
  taskCommitGuards,
  commitSnapshot: commitTaskSnapshot,
  boundAgentsRoot: AGENTS_ROOT,
  samePath,
  readTextFile,
};

function committedPaths(areaList, filesByArea) {
  const paths = [];
  for (const area of areaList) {
    for (const file of filesByArea.get(area)) paths.push(file.repoPath);
  }
  return paths;
}

function failedAll(areas, reason, policy) {
  return {
    policy,
    status: 'failed',
    reason,
    committed: [],
    areas: areas.map((area) => ({ area, outcome: 'failed' })),
  };
}

function failAt(area, outcome, reason, outcomes, committedAreas, filesByArea, policy) {
  return {
    policy,
    status: outcome,
    reason,
    committed: committedPaths(committedAreas, filesByArea),
    areas: [...outcomes, { area, outcome }],
  };
}

function skipRest(areas, reason, outcomes, committedAreas, filesByArea, policy) {
  const all = [...outcomes, ...areas.map((area) => ({ area, outcome: 'skipped' }))];
  return {
    policy,
    status: committedAreas.length > 0 ? 'committed' : 'skipped',
    reason: committedAreas.length > 0 ? null : reason,
    committed: committedPaths(committedAreas, filesByArea),
    areas: all,
  };
}

function verifyAreaFiles(area, files, agentsRoot, pathPrefix, outcomes, committedAreas, filesByArea) {
  const verified = [];
  for (const file of files) {
    let stored;
    try {
      stored = knowledgeMoveGitDeps.readTextFile(agentsRoot, segmentsForPath(file.repoPath, pathPrefix), 'git publication target');
    } catch {
      return failAt(area, 'failed', READ_REASON, outcomes, committedAreas, filesByArea, 'current');
    }
    if (file.action === 'delete') {
      if (stored !== null) return failAt(area, 'conflict', REMOVE_REASON, outcomes, committedAreas, filesByArea, 'current');
      verified.push({ file, remove: true });
      continue;
    }
    if (stored === null || stored.hash !== file.contentHash) {
      return failAt(area, 'conflict', REWRITE_REASON, outcomes, committedAreas, filesByArea, 'current');
    }
    verified.push({ file, blob: Buffer.from(stored.content, 'utf8') });
  }
  return verified;
}

function commitRemaining(agentsRoot, pathPrefix, record, areaNames, remaining, filesByArea, doneAreas) {
  const outcomes = [];
  const committedAreas = areaNames.filter((area) => doneAreas[area] === 'committed');
  const message = `knowledge move: ${record.id}`;
  for (let i = 0; i < remaining.length; i += 1) {
    const area = remaining[i];
    const tail = remaining.slice(i);
    const verified = verifyAreaFiles(area, filesByArea.get(area), agentsRoot, pathPrefix, outcomes, committedAreas, filesByArea);
    if (!Array.isArray(verified)) return verified;
    if (knowledgeMoveGitDeps.taskCommitGuards(area)) {
      return skipRest(tail, GUARD_REASON, outcomes, committedAreas, filesByArea, 'current');
    }
    for (const item of verified) {
      const res = knowledgeMoveGitDeps.repositoryDeps.gitCell(area, ['check-ignore', '-q', '--', item.file.cellPath]);
      if (res.status === 0) return skipRest(tail, IGNORED_REASON, outcomes, committedAreas, filesByArea, 'current');
      if (res.status !== 1) {
        return failAt(area, 'failed', `git check-ignore failed (status=${res.status})`, outcomes, committedAreas, filesByArea, 'current');
      }
    }
    for (const item of verified) {
      const res = knowledgeMoveGitDeps.repositoryDeps.gitCell(area, ['diff', '--cached', '--quiet', '--', `:(literal)${item.file.cellPath}`]);
      if (res.status === 1) return failAt(area, 'conflict', STAGED_REASON, outcomes, committedAreas, filesByArea, 'current');
      if (res.status !== 0) {
        return failAt(area, 'failed', `git diff --cached failed (status=${res.status})`, outcomes, committedAreas, filesByArea, 'current');
      }
    }
    const entries = verified.map((item) => (item.remove
      ? { path: item.file.cellPath, remove: true }
      : { path: item.file.cellPath, blob: item.blob, mode: null }));
    let outcome;
    try {
      const value = knowledgeMoveGitDeps.commitSnapshot(area, message, entries, { fnName: 'publishMoveGit' });
      outcome = value !== null && typeof value === 'object' ? value : { result: 'failed' };
    } catch {
      outcome = { result: 'failed' };
    }
    if (outcome.result === 'committed') {
      outcomes.push({ area, outcome: 'committed' });
      committedAreas.push(area);
      continue;
    }
    if (outcome.result === 'failed' && outcome.refused) {
      return failAt(area, 'conflict', REFUSED_REASON, outcomes, committedAreas, filesByArea, 'current');
    }
    return failAt(area, 'failed', FAILED_REASON, outcomes, committedAreas, filesByArea, 'current');
  }
  return { policy: 'current', status: 'committed', reason: null, committed: committedPaths(committedAreas, filesByArea), areas: outcomes };
}

export function publishMoveGit(agentsRoot, pathPrefix, record, doneAreas) {
  const filesByArea = new Map();
  const areaNames = [];
  for (const change of record.changes) {
    const area = change.area;
    const prefix = `${pathPrefix}/${area}/`;
    if (typeof change.path !== 'string' || !change.path.startsWith(prefix)) {
      throw new KnowledgeMoveError('forbidden', 'git publication path is outside the operation area');
    }
    if (!filesByArea.has(area)) {
      filesByArea.set(area, []);
      areaNames.push(area);
    }
    filesByArea.get(area).push({
      repoPath: change.path,
      cellPath: change.path.slice(prefix.length),
      action: change.action,
      contentHash: change.content_hash,
    });
  }
  if (areaNames.length === 0) return { policy: null, status: 'not_needed', reason: null, committed: [], areas: [] };
  const remaining = areaNames.filter((area) => !Object.prototype.hasOwnProperty.call(doneAreas, area));
  if (remaining.length === 0) {
    const committedAreas = areaNames.filter((area) => doneAreas[area] === 'committed');
    const status = committedAreas.length > 0
      ? 'committed'
      : areaNames.some((area) => doneAreas[area] === 'deferred') ? 'deferred' : 'skipped';
    const policy = status === 'committed' ? 'current' : status === 'deferred' ? 'task' : 'off';
    const reason = status === 'committed' ? null : status === 'deferred' ? TASK_REASON : OFF_REASON;
    return { policy, status, reason, committed: committedPaths(committedAreas, filesByArea), areas: [] };
  }
  if (!knowledgeMoveGitDeps.samePath(agentsRoot, knowledgeMoveGitDeps.boundAgentsRoot)) {
    return failedAll(remaining, UNBOUND_REASON, null);
  }
  const policy = knowledgeMoveGitDeps.cellCommitsMode();
  if (policy !== 'current') {
    const outcome = policy === 'task' ? 'deferred' : 'skipped';
    const outcomeReason = policy === 'task' ? TASK_REASON : OFF_REASON;
    const committedAreas = areaNames.filter((area) => doneAreas[area] === 'committed');
    return {
      policy,
      status: committedAreas.length > 0 ? 'committed' : outcome,
      reason: committedAreas.length > 0 ? null : outcomeReason,
      committed: committedPaths(committedAreas, filesByArea),
      areas: remaining.map((area) => ({ area, outcome })),
    };
  }
  try {
    return knowledgeMoveGitDeps.repositoryDeps.withGitMutex(
      () => commitRemaining(agentsRoot, pathPrefix, record, areaNames, remaining, filesByArea, doneAreas),
    );
  } catch {
    return failedAll(remaining, SERIALIZE_REASON, 'current');
  }
}
