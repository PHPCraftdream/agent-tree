// Area requests (`delegate area`). A pending request lives in the REQUESTER's passport, in
// `pending_requests` with kind "area". Its senior is the requester's direct parent; a top-level
// requester has no senior agent, so the owner decides.
import { appendFileSync } from 'node:fs';
import { die, dialogPath, inSubtree } from '../../foundation/state.js';
import { readMeta, updateMeta, parentAddress, readConfig, walkMeta, stamp } from '../../coordination/meta.js';
import { recordPrompt } from '../../work/prompts/record.js';

export const AREA_KIND = 'area';

// The area requests a passport holds, oldest first.
export function areaRequestsOf(requester) {
  const meta = readMeta(requester);
  return meta ? (meta.pending_requests || []).filter((r) => r && r.kind === AREA_KIND) : [];
}

// The pending request for `address`, held by its requester (its parent), or null.
export function pendingAreaFor(address) {
  const requester = parentAddress(address);
  if (!requester) return null;
  return areaRequestsOf(requester).find((r) => r.address === address) ?? null;
}

// Removes the pending request for `address` from its requester's passport.
export function dropAreaRequest(address) {
  const requester = parentAddress(address);
  updateMeta(requester, (m) => {
    m.pending_requests = (m.pending_requests || []).filter((r) => !(r && r.kind === AREA_KIND && r.address === address));
  });
}

// The senior of a requester: its direct parent, or the owner ("the user") for a top-level node.
export function seniorOf(requester) {
  return parentAddress(requester) ?? 'the user';
}

// The caller a hint is written for when the senior reads it: an agent senior runs the engine with its
// variables; a top-level requester's senior is the owner (null = the owner's form).
export function seniorCaller(senior) {
  return senior ? { agent: senior } : null;
}

// Every pending area request in the tree.
export function allAreaRequests() {
  return walkMeta('', 'passport.json').flatMap((requester) => areaRequestsOf(requester));
}

// Nodes whose parent is `address`.
export function directChildrenOf(address) {
  return walkMeta('', 'passport.json').filter((node) => parentAddress(node) === address);
}

// Who may decide the request for `address`: the owner always; an agent only as the requester's
// direct parent (the senior), never for its own request. Returns the requester's address (null
// for a top-level node). `verb` names the action in the refusal.
export function assertMayDecide(caller, address, verb) {
  const requester = parentAddress(address);
  const agent = caller?.agent ?? null;
  if (!agent) return requester;
  const how = caller.via === 'env' ? 'AGENT_TREE_CALLER' : 'its working directory';
  if (!requester) {
    die(`Refused: "${address}" is a top-level node, and only the tree owner may ${verb} a request for it ("${agent}" is an agent, identified by ${how}).`, 1);
  }
  if (agent === requester) {
    die(`Refused: "${agent}" cannot ${verb} its own area request ("${address}"). Its senior decides it.`, 1);
  }
  if (parentAddress(requester) !== agent) {
    die(`Refused: "${agent}" is not the senior of "${requester}" (identified by ${how}). Only the direct parent of the requester, or the tree owner, may ${verb} "${address}".`, 1);
  }
  return requester;
}

// The scope rule for a fork source: an agent may take the charter only from its own subtree.
export function assertForkSourceInReach(caller, source) {
  if (!source || !caller?.agent || inSubtree(caller.agent, source)) return;
  die(`Refused: "${source}" is outside your subtree. A new node may take its charter only from "${caller.agent}" or a node below it.`, 1);
}

// One journal record for an area message (kinds area_request, area_decision). Honors prompt_journal
// and never fails the command: recordPrompt warns on its own.
export function journalArea({ kind, from, to, chain = null, text, slugText, caller }) {
  const enabled = readConfig().prompt_journal !== 'off';
  return recordPrompt({ kind, from, to, text, slugText, caller, enabled, chainOverride: chain });
}

// A system line in a passport's dialog, like request-limit writes.
export function noteDialog(address, line) {
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** ${line}\n`);
}
