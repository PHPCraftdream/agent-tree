// portable-memory-integrity/index.js — public facade for the portable memory
// integrity layer: the testable integration service, the schema-2 result
// projections and the owner-only `integrity check|repair` / `doctor` commands.
export {
  applyPortableMemoryRepair, checkPortableMemoryIntegrity, portableIntegrityDeps,
  previewPortableMemoryRepair, summarizePortableMemoryDoctor,
} from './service.js';
export { projectIntegrityResult } from './projections.js';
export { cmdDoctor, cmdIntegrity } from './command.js';
