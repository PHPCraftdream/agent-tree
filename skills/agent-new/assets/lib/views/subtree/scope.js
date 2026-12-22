// Which node `subtree` starts from, and who may ask for it. An agent is confined to
// its own subtree; the owner may ask for any address. The refusal is shared with the
// read commands (state/caller.js refuseOutsideSubtree).
import { assertValidAddress, inSubtree, preWork, refuseOutsideSubtree } from '../../foundation/state.js';

export { inSubtree };

// `requested` is the address argument or null. Returns { start, owner }; start null
// means the whole tree (owner, no address). An agent with no address starts at itself.
export function resolveSubtreeStart(requested, caller) {
  if (requested) assertValidAddress(requested);
  if (!caller || !caller.agent) return { start: requested ?? null, owner: true };
  const start = requested || caller.agent;
  preWork('outside_reach', () => refuseOutsideSubtree(caller, start));
  return { start, owner: false };
}
