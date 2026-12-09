// Which node `subtree` starts from, and who may ask for it. An agent is confined to
// its own subtree; the owner may ask for any address.
import { die, assertValidAddress } from '../../foundation/state.js';

// `scope` and every address below it. "x/y" covers "x/y" and "x/y/..." but never "x/yz".
export function inSubtree(scope, address) {
  return address === scope || address.startsWith(`${scope}/`);
}

// `requested` is the address argument or null. Returns { start, owner }; start null
// means the whole tree (owner, no address). An agent with no address starts at itself.
export function resolveSubtreeStart(requested, caller) {
  if (requested) assertValidAddress(requested);
  if (!caller || !caller.agent) return { start: requested ?? null, owner: true };
  const own = caller.agent;
  const start = requested || own;
  if (!inSubtree(own, start)) {
    const how = caller.via === 'env' ? 'AGENT_TREE_CALLER' : 'its working directory';
    die(`Refused: "${start}" is outside your subtree. "${own}" is an agent (identified by ${how}) and may read only `
      + `itself and its descendants ("${own}" and "${own}/...").`, 1);
  }
  return { start, owner: false };
}
