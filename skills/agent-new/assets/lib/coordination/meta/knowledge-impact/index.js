// knowledge-impact/index.js — facade for the `knowledge impact` module
// (§10 integration, #89): service, projections, CLI command and CI entry.
export { inspectKnowledgeImpact, knowledgeImpactServiceDeps } from './service.js';
export { projectKnowledgeImpactResult } from './projections.js';
export { cmdKnowledge } from './command.js';
export { hasAgentsTree, knowledgeImpactCiDeps, runKnowledgeImpactCheck } from './ci.js';
