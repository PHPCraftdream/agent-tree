// The one rule for every hint that tells someone how to run the engine. An agent runs it through
// the variables its backend gives it (AGENT_TREE_ENGINE, AGENT_TREE_PROJECT: see agent-env.js).
// The owner's terminal has no such variables, so the owner gets placeholders to fill in: a made-up
// program name would not run anywhere. The caller decides; a null or owner caller gets the owner form.
import { resolveCaller } from './state/caller.js';

export function engineHint(command, caller = resolveCaller()) {
  return caller?.agent
    ? `node "$AGENT_TREE_ENGINE" ${command} --cwd "$AGENT_TREE_PROJECT"`
    : `node "<ENGINE>" ${command} --cwd "<PROJECT>"`;
}
