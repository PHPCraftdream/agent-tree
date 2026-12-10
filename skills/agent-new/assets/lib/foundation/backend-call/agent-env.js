// The environment an agent gets when agent_engine=allow, so it can call the engine
// without guessing paths: $AGENT_TREE_ENGINE is this running engine entry, and
// node "$AGENT_TREE_ENGINE" <command> --cwd "$AGENT_TREE_PROJECT" is the call form.
// AGENT_TREE_CALLER names the node itself: the engine resolves the caller from it.
import { fileURLToPath } from 'node:url';
import { projectDir } from '../state.js';

// assets/agent-tree.js: the entry file of the installation that runs this code.
const ENGINE_ENTRY = fileURLToPath(new URL('../../../agent-tree.js', import.meta.url));

export function agentEnv(address, { engineEntry = ENGINE_ENTRY, project = projectDir } = {}) {
  return {
    AGENT_TREE_ENGINE: engineEntry,
    AGENT_TREE_PROJECT: project,
    AGENT_TREE_ADDRESS: address,
    AGENT_TREE_CALLER: address,
  };
}
