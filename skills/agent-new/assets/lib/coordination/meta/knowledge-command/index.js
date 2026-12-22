// knowledge-command index (§8, #91): shared CLI/command layer for knowledge
// publication, built on the unchanged #90 publication service.
export { knowledgeContext, handleKnowledgeWrite } from './handlers.js';
export { projectKnowledgeMoveResult, projectKnowledgePublicationResult } from './projections.js';
export { KNOWLEDGE_MOVE_USAGE, cmdKnowledgeMove } from './move-command.js';
export {
  KNOWLEDGE_WRITE_USAGE, DECISION_RECORD_USAGE,
  readKnowledgeStdin, cmdKnowledgeWrite, cmdDecisionRecord,
} from './command.js';
