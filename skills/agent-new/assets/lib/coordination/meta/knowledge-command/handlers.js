// knowledge-command/handlers.js — shared command handlers for the knowledge
// publication CLI, which the MCP server runs too (§8, #91). A handler receives a trusted
// host-provided caller ({ agent }) plus an already-structured request: no argv,
// stdin or raw environment ever reaches this layer. Dispatch goes straight to
// the unchanged #90 publication service.
import {
  KnowledgePublicationError,
  publishDecisionRecord,
  publishKnowledgeArchive,
  publishKnowledgeLink,
  publishKnowledgeSave,
} from '../knowledge-write/service.js';

export function knowledgeContext(caller) {
  if (caller === null || typeof caller !== 'object' || Array.isArray(caller)) {
    throw new KnowledgePublicationError('invalid_context', 'caller must be a plain object with a trusted agent field');
  }
  const agent = Object.hasOwn(caller, 'agent') ? caller.agent : undefined;
  if (agent === null) return { owner: 'owner' };
  if (typeof agent !== 'string' || agent.length === 0) {
    throw new KnowledgePublicationError('invalid_context', 'caller.agent must be a specialist area address or null');
  }
  return { owner: agent, agent };
}

export function handleKnowledgeWrite(operation, agentsRoot, caller, request, options = {}) {
  const context = knowledgeContext(caller);
  if (operation === 'save') return publishKnowledgeSave(agentsRoot, context, request, options);
  if (operation === 'link') return publishKnowledgeLink(agentsRoot, context, request, options);
  if (operation === 'archive') return publishKnowledgeArchive(agentsRoot, context, request, options);
  if (operation === 'decision') return publishDecisionRecord(agentsRoot, context, request, options);
  throw new KnowledgePublicationError('invalid_request', 'unsupported knowledge operation');
}
