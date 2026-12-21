// portable-memory/index.js — public facade for the portable memory collector,
// complete-area discovery, the snapshot sync/rebuild layer and the owner-only
// `index sync|rebuild` CLI command.
export {
  DEFAULT_AGENTS_PREFIX, PORTABLE_MEMORY_DIRECTORIES, PORTABLE_MEMORY_FILES,
  PortableMemoryError, collectMarkdownDocuments, portableMemoryDeps,
} from './collect.js';
export { rebuildMarkdownMemory, syncMarkdownMemory } from './sync.js';
export { discoverAllowedAreas } from './discover.js';
export { cmdIndex } from './command.js';
