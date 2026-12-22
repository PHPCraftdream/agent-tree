// Safe json-v2 projection for task update / checkpoint save (§11, #93):
// the wrapped publication result is re-validated through the unchanged #91
// allowlist with the public operation token restored.
import { projectKnowledgePublicationResult } from '../../coordination/meta/knowledge-command/projections.js';

const OPERATIONS = ['task update', 'checkpoint save'];

export function projectTaskMemoryResult(command, result) {
  if (!OPERATIONS.includes(command)) return undefined;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return undefined;
  if (result.operation !== command) return undefined;
  const projected = projectKnowledgePublicationResult({ ...result, operation: 'save' });
  if (projected === undefined) return undefined;
  return { ...projected, operation: command };
}
