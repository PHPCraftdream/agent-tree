// Safe json-v2 projections for task update / checkpoint save (§11, #93), re-validated
// through the unchanged #91 allowlist, and for task done (§12, #70).
import { projectKnowledgePublicationResult } from '../../coordination/meta/knowledge-command/projections.js';

const OPERATIONS = ['task update', 'checkpoint save'];
const BRIEF = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const COMMITS = ['committed', 'empty', 'skipped', 'failed', 'current', 'off'];

function projectNavigation({ status, index, error }) {
  return {
    status: ['updated', 'unchanged', 'failed'].includes(status) ? status : 'failed',
    index: index === 'synced' ? index : 'failed',
    ...(/^[a-z0-9_]{1,64}$/.test(error ?? '') ? { error } : {}),
  };
}

function projectTaskClose(result) {
  if (!BRIEF.test(result.brief ?? '')) return undefined;
  return {
    operation: 'task done',
    brief: result.brief,
    resumed: result.resumed === true,
    ci: result.ci === 'passed' ? 'passed' : 'absent',
    verified_by_ci: result.ci === 'passed',
    ...(/^[0-9a-f]{64}$/.test(result.checkpoint ?? '') ? { checkpoint: result.checkpoint } : {}),
    ...(Number.isInteger(result.knowledge) ? { knowledge_updates: result.knowledge } : {}),
    ...(COMMITS.includes(result.commit) ? { commit: result.commit } : {}),
    ...(result.navigation ? { navigation: projectNavigation(result.navigation) } : {}),
  };
}

export function projectTaskMemoryResult(command, result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return undefined;
  if (result.operation !== command) return undefined;
  if (command === 'task done') return projectTaskClose(result);
  if (!OPERATIONS.includes(command)) return undefined;
  const projected = projectKnowledgePublicationResult({ ...result, operation: 'save' });
  if (projected === undefined) return undefined;
  return { ...projected, operation: command };
}
