// portable-memory/index.js — public facade for the portable memory collector
// and snapshot sync/rebuild layer.
export {
  DEFAULT_AGENTS_PREFIX, PORTABLE_MEMORY_DIRECTORIES, PORTABLE_MEMORY_FILES,
  PortableMemoryError, collectMarkdownDocuments, portableMemoryDeps,
} from './collect.js';
export { rebuildMarkdownMemory, syncMarkdownMemory } from './sync.js';
