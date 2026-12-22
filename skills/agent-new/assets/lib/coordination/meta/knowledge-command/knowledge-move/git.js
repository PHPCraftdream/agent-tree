// Git publication stage for one §9 knowledge move operation: verifies the
// recorded move content on disk, checks repository guards, ignore and staged
// state per cell, then commits the verified entries through
// `commitTaskSnapshot`. All effects go through `knowledgeMoveGitDeps`.
import { Buffer } from 'node:buffer';
import { AGENTS_ROOT } from '../../../../foundation/state.js';
import {
  cellCommitsMode,
  hashBlob,
  repositoryDeps,
  samePath,
  taskCommitGuards,
} from '../../../../foundation/git/repository.js';
import { commitTaskSnapshot } from '../../../../foundation/git/task-pending.js';
import { readTextFile } from '../../knowledge-write/publication.js';
import { KnowledgeMoveError, segmentsForPath } from './model.js';

const OFF_REASON = 'cell_commits=off';
const TASK_REASON = 'cell_commits=task: knowledge move leaves files uncommitted for task close or manual commit';
const PARTIAL_REASON = 'some areas were left uncommitted';
const UNCONFIRMED_REASON = 'cannot confirm whether an earlier git commit landed';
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
const NO_LEDGER = { attempted: [], omitted: [], intent: () => {}, committed: () => {} };

export const knowledgeMoveGitDeps = {
  repositoryDeps,
  cellCommitsMode,
  taskCommitGuards,
  commitSnapshot: commitTaskSnapshot,
  hashBlob,
  boundAgentsRoot: AGENTS_ROOT,
  samePath,
  readTextFile,
};

// Unique per operation and area: it identifies a commit after a lost journal row.
function commitMessage(record, area) {
  return `knowledge move: ${record.id} (operation ${record.operation_id}, area ${area})`;
}

// true/false: the area commit is/is not reachable from a ref; null: unknown.
function probeCommit(record, area) {
  try {
    const res = knowledgeMoveGitDeps.repositoryDeps.gitCell(area, [
      'log', '--all', '-n', '1', '--format=%H', '--fixed-strings', `--grep=${commitMessage(record, area)}`,
    ]);
    return res.status === 0 ? String(res.stdout ?? '').trim() !== '' : null;
  } catch {
    return null;
  }
}

// Areas among `areas` whose commit landed, or null when that cannot be told.
export function probeMoveCommits(agentsRoot, record, areas) {
  if (areas.length === 0) return [];
  if (!knowledgeMoveGitDeps.samePath(agentsRoot, knowledgeMoveGitDeps.boundAgentsRoot)) return null;
  const landed = [];
  for (const area of areas) {
    const found = probeCommit(record, area);
    if (found === null) return null;
    if (found) landed.push(area);
  }
  return landed;
}

// `omitted` paths were left out of their area commit; the area itself stays.
function groupFiles(pathPrefix, record, omitted = []) {
  const skip = new Set(omitted);
  const filesByArea = new Map();
  for (const change of record.changes) {
    const area = change.area;
    const prefix = `${pathPrefix}/${area}/`;
    if (typeof change.path !== 'string' || !change.path.startsWith(prefix)) {
      throw new KnowledgeMoveError('forbidden', 'git publication path is outside the operation area');
    }
    if (!filesByArea.has(area)) filesByArea.set(area, []);
    if (skip.has(change.path)) continue;
    filesByArea.get(area).push({
      repoPath: change.path,
      cellPath: change.path.slice(prefix.length),
      action: change.action,
      contentHash: change.content_hash,
    });
  }
  return filesByArea;
}

function committedPaths(areaList, filesByArea) {
  const paths = [];
  for (const area of areaList) {
    for (const file of filesByArea.get(area)) paths.push(file.repoPath);
  }
  return paths;
}

// Stage result of an operation whose areas are all settled; never touches git.
function settledStage(filesByArea, doneAreas) {
  const areaNames = [...filesByArea.keys()];
  if (areaNames.length === 0) return { policy: null, status: 'not_needed', reason: null, committed: [], areas: [] };
  const committedAreas = areaNames.filter((area) => doneAreas[area] === 'committed');
  const committed = committedPaths(committedAreas, filesByArea);
  // `unchanged` areas had nothing to commit: they are neither published nor left out.
  const open = areaNames.filter((area) => doneAreas[area] !== 'committed' && doneAreas[area] !== 'unchanged');
  if (open.length === 0) {
    const status = committedAreas.length > 0 ? 'committed' : 'not_needed';
    return { policy: 'current', status, reason: null, committed, areas: [] };
  }
  if (committedAreas.length > 0) {
    return { policy: 'current', status: 'partial', reason: PARTIAL_REASON, committed, areas: [] };
  }
  const deferred = open.some((area) => doneAreas[area] === 'deferred');
  return {
    policy: deferred ? 'task' : 'off',
    status: deferred ? 'deferred' : 'skipped',
    reason: deferred ? TASK_REASON : OFF_REASON,
    committed,
    areas: [],
  };
}

export function reconstructMoveGit(pathPrefix, record, doneAreas, omitted) {
  return settledStage(groupFiles(pathPrefix, record, omitted), doneAreas);
}

function failedAll(areas, reason, policy, committed = []) {
  return {
    policy,
    status: 'failed',
    reason,
    committed,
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
    status: committedAreas.length > 0 ? 'partial' : 'skipped',
    reason,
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

// HEAD and the index already hold what publishing `item` would produce.
function alreadyPublished(area, item) {
  const { cellPath } = item.file;
  const { gitCell } = knowledgeMoveGitDeps.repositoryDeps;
  const head = gitCell(area, ['ls-tree', 'HEAD', '--', cellPath]);
  if (head.status !== 0) return false; // commitSnapshot reports repository problems
  const entry = String(head.stdout ?? '').trim();
  if (entry === '') {
    if (!item.remove) return false;
  } else if (item.remove || entry.split(/\s+/)[2] !== knowledgeMoveGitDeps.hashBlob(area, cellPath, cellPath, item.blob)) {
    return false;
  }
  return gitCell(area, ['diff', '--cached', '--quiet', '--', `:(literal)${cellPath}`]).status === 0;
}

// Narrows each area to the files its commit would change and returns the areas
// that still have some. Done up front so that a later guard or ignore skip
// never counts an area with nothing to commit as left out.
function narrowToChanges(agentsRoot, pathPrefix, record, remaining, filesByArea, doneAreas, outcomes) {
  const all = groupFiles(pathPrefix, record);
  const pending = [];
  const omitted = new Map();
  for (const area of remaining) {
    const files = all.get(area);
    const verified = verifyAreaFiles(area, files, agentsRoot, pathPrefix, [], [], all);
    const same = new Set(Array.isArray(verified)
      ? verified.filter((item) => alreadyPublished(area, item)).map((item) => item.file.repoPath)
      : []);
    filesByArea.set(area, files.filter((file) => !same.has(file.repoPath)));
    omitted.set(area, [...same]);
    if (same.size === files.length) {
      doneAreas[area] = 'unchanged';
      outcomes.push({ area, outcome: 'unchanged' });
    } else pending.push(area);
  }
  return { pending, omitted };
}

function commitRemaining(agentsRoot, pathPrefix, record, areas, filesByArea, doneAreas, ledger) {
  const outcomes = [];
  const { pending: remaining, omitted } = narrowToChanges(agentsRoot, pathPrefix, record, areas, filesByArea, doneAreas, outcomes);
  const committedAreas = [...filesByArea.keys()].filter((area) => doneAreas[area] === 'committed');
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
    ledger.intent(area, omitted.get(area));
    let outcome;
    try {
      const value = knowledgeMoveGitDeps.commitSnapshot(area, commitMessage(record, area), entries, { fnName: 'publishMoveGit' });
      outcome = value !== null && typeof value === 'object' ? value : { result: 'failed' };
    } catch {
      outcome = { result: 'failed' };
    }
    if (outcome.result === 'committed') {
      ledger.committed(area);
      doneAreas[area] = 'committed';
      outcomes.push({ area, outcome: 'committed' });
      committedAreas.push(area);
      continue;
    }
    if (outcome.result === 'failed' && outcome.refused) {
      return failAt(area, 'conflict', REFUSED_REASON, outcomes, committedAreas, filesByArea, 'current');
    }
    return failAt(area, 'failed', FAILED_REASON, outcomes, committedAreas, filesByArea, 'current');
  }
  return { ...settledStage(filesByArea, doneAreas), areas: outcomes };
}

// `ledger` journals commit intent and success per area as they happen;
// `ledger.attempted` lists areas whose earlier outcome is unknown and
// `ledger.omitted` the paths their latest commit attempt left out.
export function publishMoveGit(agentsRoot, pathPrefix, record, doneAreas, ledger = NO_LEDGER) {
  const filesByArea = groupFiles(pathPrefix, record, ledger.omitted);
  const done = { ...doneAreas };
  const unsettled = () => [...filesByArea.keys()].filter((area) => !Object.hasOwn(done, area));
  let remaining = unsettled();
  if (remaining.length === 0) return settledStage(filesByArea, done);
  if (!knowledgeMoveGitDeps.samePath(agentsRoot, knowledgeMoveGitDeps.boundAgentsRoot)) {
    return failedAll(remaining, UNBOUND_REASON, null);
  }
  const committedNow = () => committedPaths(
    [...filesByArea.keys()].filter((area) => done[area] === 'committed'), filesByArea,
  );
  const landed = probeMoveCommits(agentsRoot, record, remaining.filter((area) => ledger.attempted.includes(area)));
  if (landed === null) return failedAll(remaining, UNCONFIRMED_REASON, null, committedNow());
  for (const area of landed) {
    ledger.committed(area);
    done[area] = 'committed';
  }
  remaining = unsettled();
  if (remaining.length === 0) return settledStage(filesByArea, done);
  const policy = knowledgeMoveGitDeps.cellCommitsMode();
  if (policy !== 'current') {
    const outcome = policy === 'task' ? 'deferred' : 'skipped';
    const committed = committedNow();
    return {
      policy,
      status: committed.length > 0 ? 'partial' : outcome,
      reason: policy === 'task' ? TASK_REASON : OFF_REASON,
      committed,
      areas: remaining.map((area) => ({ area, outcome })),
    };
  }
  try {
    return knowledgeMoveGitDeps.repositoryDeps.withGitMutex(
      () => commitRemaining(agentsRoot, pathPrefix, record, remaining, filesByArea, done, ledger),
    );
  } catch (error) {
    if (error instanceof KnowledgeMoveError) throw error;
    return failedAll(remaining, SERIALIZE_REASON, 'current', committedNow());
  }
}
