// Git publication of knowledge document files (§8, #90): merges the request
// into a durable pending-publication intent, verifies the exact disk bytes by
// content hash, then publishes those verified blobs through the shared
// root-tree/CAS plumbing (`commitTaskSnapshot`) — never `git add`, so no
// foreign staged content can enter a knowledge commit. All git, policy and
// fs access resolves through the mutable `knowledgeGitDeps` seam at call time
// so tests can fake each one.
import { Buffer } from 'node:buffer';
import { AGENTS_ROOT } from '../../../foundation/state.js';
import { cellCommitsMode, repositoryDeps, samePath, taskCommitGuards } from '../../../foundation/git/repository.js';
import { commitTaskSnapshot } from '../../../foundation/git/task-pending.js';
import { KnowledgePublicationError, ensureSafeDirectories, publishTextFile, readTextFile } from './publication.js';

export const knowledgeGitDeps = {
  repositoryDeps, cellCommitsMode, taskCommitGuards, commitSnapshot: commitTaskSnapshot,
  boundAgentsRoot: AGENTS_ROOT, samePath, readTextFile, publishTextFile, ensureSafeDirectories,
};

const HEX64 = /^[0-9a-f]{64}$/;
const PENDING_SEGMENTS = ['_meta', 'knowledge-publication-pending.json'];
const PENDING_WHAT = 'pending knowledge publication';

function isAreaFilePath(area, pathPrefix, path) {
  const prefix = `${pathPrefix}/${area}/`;
  return typeof path === 'string' && path.startsWith(prefix) && path.length > prefix.length
    && !path.split('/').includes('_meta');
}

function normalizeFile(area, pathPrefix, file) {
  if (file === null || typeof file !== 'object' || Array.isArray(file)
    || typeof file.path !== 'string' || typeof file.contentHash !== 'string' || !HEX64.test(file.contentHash)) {
    throw new KnowledgePublicationError('invalid_request', 'publication entry must carry a path and content hash');
  }
  if (!isAreaFilePath(area, pathPrefix, file.path)) {
    throw new KnowledgePublicationError('forbidden', 'git publication path is outside the specialist area');
  }
  return { repoPath: file.path, cellPath: file.path.slice(`${pathPrefix}/${area}/`.length), contentHash: file.contentHash };
}

function normalizeInputEntries(area, pathPrefix, allowedPaths, entries) {
  if (!Array.isArray(entries)) {
    throw new KnowledgePublicationError('invalid_request', 'entries must be an array');
  }
  return entries.map((entry) => {
    const file = normalizeFile(area, pathPrefix, entry);
    if (!allowedPaths.has(file.repoPath)) {
      throw new KnowledgePublicationError('forbidden', 'git publication path is outside the operation document paths');
    }
    return file;
  });
}

function isPendingEntry(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.area === 'string' && typeof value.operation === 'string' && typeof value.id === 'string'
    && Array.isArray(value.files) && value.files.every((file) => file !== null && typeof file === 'object'
      && !Array.isArray(file) && typeof file.path === 'string' && typeof file.contentHash === 'string'
      && HEX64.test(file.contentHash));
}

function parsePending(stored) {
  if (stored === null) return { revision: null, entries: [] };
  let parsed;
  try {
    parsed = JSON.parse(stored.content);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.version !== 1 || !Array.isArray(parsed.entries)
    || !parsed.entries.every(isPendingEntry)) {
    return null;
  }
  return { revision: stored.hash, entries: parsed.entries };
}

function pendingContent(entries) {
  return `${JSON.stringify({ version: 1, entries })}\n`;
}

function findPendingIndex(entries, area, operation, id) {
  return entries.findIndex((entry) => entry.area === area && entry.operation === operation && entry.id === id);
}

function mergePendingEntries(entries, existingIndex, area, operation, id, pendingFiles, inputFiles) {
  const byPath = new Map(pendingFiles.map((file) => [file.repoPath, file.contentHash]));
  for (const file of inputFiles) byPath.set(file.repoPath, file.contentHash);
  const files = [...byPath.entries()].map(([path, contentHash]) => ({ path, contentHash }));
  const record = { area, operation, id, files };
  const next = entries.map((entry) => ({ ...entry }));
  if (existingIndex === -1) next.push(record);
  else next[existingIndex] = record;
  return next;
}

function removePendingEntry(entries, area, operation, id) {
  return entries.filter((entry) => !(entry.area === area && entry.operation === operation && entry.id === id));
}

function readPendingState(agentsRoot) {
  let stored;
  try {
    stored = knowledgeGitDeps.readTextFile(agentsRoot, PENDING_SEGMENTS, PENDING_WHAT);
  } catch {
    return null;
  }
  const parsed = parsePending(stored);
  return parsed === null ? null : parsed;
}

function writePendingState(agentsRoot, expectedRevision, entries) {
  try {
    knowledgeGitDeps.ensureSafeDirectories(agentsRoot, ['_meta'], 'knowledge publication state');
    const written = knowledgeGitDeps.publishTextFile(agentsRoot, PENDING_SEGMENTS, pendingContent(entries), { expectedRevision, what: PENDING_WHAT });
    return written.contentHash;
  } catch {
    return null;
  }
}

function normalizePendingFiles(area, pathPrefix, allowedPaths, pendingEntry) {
  try {
    const files = pendingEntry.files.map((file) => normalizeFile(area, pathPrefix, file));
    if (!files.every((file) => allowedPaths.has(file.repoPath))) return null;
    return files;
  } catch {
    return null; // a tampered pending path outside the area or the operation document paths
  }
}

function readVerifiedFiles(agentsRoot, pathPrefix, files) {
  const verified = [];
  for (const file of files) {
    const segments = file.repoPath.slice(pathPrefix.length + 1).split('/');
    let stored;
    try {
      stored = knowledgeGitDeps.readTextFile(agentsRoot, segments, 'git publication target');
    } catch {
      return null;
    }
    if (stored === null || stored.hash !== file.contentHash) return null;
    verified.push({ ...file, blob: Buffer.from(stored.content, 'utf8') });
  }
  return verified;
}

function checkIgnored(area, files) {
  for (const file of files) {
    const res = knowledgeGitDeps.repositoryDeps.gitCell(area, ['check-ignore', '-q', '--', file.cellPath]);
    if (res.status === 0) return { status: 'skipped', reason: 'changed paths are hidden by .gitignore' };
    if (res.status !== 1) return { status: 'failed', reason: `git check-ignore failed (status=${res.status})` };
  }
  return null;
}

function checkStaged(area, files) {
  for (const file of files) {
    const res = knowledgeGitDeps.repositoryDeps.gitCell(area, ['diff', '--cached', '--quiet', '--', `:(literal)${file.cellPath}`]);
    if (res.status === 1) return { status: 'conflict', reason: 'the git index already holds staged changes for a publication path' };
    if (res.status !== 0) return { status: 'failed', reason: `git diff --cached failed (status=${res.status})` };
  }
  return null;
}

function runCommitSnapshot(area, message, files) {
  let outcome;
  try {
    outcome = knowledgeGitDeps.commitSnapshot(area, message, files.map((file) => ({ path: file.cellPath, blob: file.blob, mode: null })), { fnName: 'publishGitChanges' });
  } catch {
    return { result: 'failed' };
  }
  return outcome === null || typeof outcome !== 'object' ? { result: 'failed' } : outcome;
}

function stageResult(policy, failure) {
  if (failure === null) return null;
  return { policy, status: failure.status, reason: failure.reason, committed: [] };
}

// Publish the verified disk bytes of `entries` inside the specialist area.
// Statuses: not_needed | skipped | deferred | committed | conflict | failed.
export function publishGitChanges(agentsRoot, area, pathPrefix, operation, id, documentPath, entries, message) {
  const navPath = `${pathPrefix}/${area}/index.md`;
  if (!isAreaFilePath(area, pathPrefix, documentPath)) {
    throw new KnowledgePublicationError('forbidden', 'git publication path is outside the specialist area');
  }
  const allowedPaths = new Set([documentPath, navPath]);
  const inputFiles = normalizeInputEntries(area, pathPrefix, allowedPaths, entries);
  if (!knowledgeGitDeps.samePath(agentsRoot, knowledgeGitDeps.boundAgentsRoot)) {
    return { policy: null, status: 'failed', reason: 'agents root is not the bound project tree; git publication refused', committed: [] };
  }
  const pending = readPendingState(agentsRoot);
  if (pending === null) {
    return { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] };
  }
  const existingIndex = findPendingIndex(pending.entries, area, operation, id);
  const pendingFiles = existingIndex === -1 ? [] : normalizePendingFiles(area, pathPrefix, allowedPaths, pending.entries[existingIndex]);
  if (pendingFiles === null) {
    return { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] };
  }
  const mergedEntries = mergePendingEntries(pending.entries, existingIndex, area, operation, id, pendingFiles, inputFiles);
  const mergedRecord = mergedEntries.find((entry) => entry.area === area && entry.operation === operation && entry.id === id);
  const mergedFiles = mergedRecord.files.map((file) => normalizeFile(area, pathPrefix, file));
  if (mergedFiles.length === 0) {
    return { policy: null, status: 'not_needed', reason: null, committed: [] };
  }
  const policy = knowledgeGitDeps.cellCommitsMode();
  if (policy === 'off') {
    return { policy, status: 'skipped', reason: 'cell_commits=off', committed: [] };
  }
  if (policy === 'task') {
    return { policy, status: 'deferred', reason: 'cell_commits=task: knowledge publication leaves files uncommitted for task close or manual commit', committed: [] };
  }
  let result;
  try {
    result = knowledgeGitDeps.repositoryDeps.withGitMutex(() => {
      const pendingRevision = writePendingState(agentsRoot, pending.revision, mergedEntries);
      if (pendingRevision === null) {
        return { policy, status: 'failed', reason: 'pending publication state could not be updated', committed: [] };
      }
      const verified = readVerifiedFiles(agentsRoot, pathPrefix, mergedFiles);
      if (verified === null) {
        return { policy, status: 'conflict', reason: 'recorded publication content is no longer on disk; refresh and retry', committed: [] };
      }
      const guard = knowledgeGitDeps.taskCommitGuards(area);
      if (guard) {
        return { policy, status: 'skipped', reason: guard.notStarted ? guard.reason : 'git publication is skipped by repository guards', committed: [] };
      }
      const ignored = stageResult(policy, checkIgnored(area, verified));
      if (ignored !== null) return ignored;
      const staged = stageResult(policy, checkStaged(area, verified));
      if (staged !== null) return staged;
      const outcome = runCommitSnapshot(area, message, verified);
      if (outcome.result === 'committed') {
        const remaining = removePendingEntry(mergedEntries, area, operation, id);
        const cleared = writePendingState(agentsRoot, pendingRevision, remaining);
        let reason = outcome.unaligned ? 'git commit was published but the git index was not aligned' : null;
        if (cleared === null) reason = 'git commit was published but the pending publication state could not be cleared';
        return { policy, status: 'committed', reason, committed: verified.map((file) => file.repoPath) };
      }
      if (outcome.result === 'failed' && outcome.refused) {
        return { policy, status: 'conflict', reason: 'git refused the publication', committed: [] };
      }
      return { policy, status: 'failed', reason: 'git publication failed', committed: [] };
    });
  } catch {
    return { policy, status: 'failed', reason: 'git publication could not be serialized', committed: [] };
  }
  return result;
}
