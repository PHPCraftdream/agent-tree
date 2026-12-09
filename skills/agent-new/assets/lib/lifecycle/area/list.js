// `area list [address] [--json]`: pending area requests. An agent sees its own requests and those of
// its direct children (it is their senior); the owner sees all of them, or, with an address, those of
// that node and its direct children.
import { args, die, engineHint } from '../../foundation/state.js';
import { readMeta, parentAddress } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../../views/json.js';
import { areaRequestsOf, allAreaRequests, directChildrenOf, seniorOf } from './store.js';
import { DEFAULT_BACKEND } from './backend.js';

export function cmdAreaList({ caller } = {}) {
  const agent = caller?.agent ?? null;
  const json = jsonRequested(args);
  const address = args._[1] ?? agent;
  if (agent && address !== agent) die(`Refused: an agent lists its own area requests and its direct children's ("${agent}" only); "${address}" is not "${agent}".`, 1);
  if (address && !readMeta(address)) die(`Agent "${address}" not found.`, 3);
  const found = address
    ? [address, ...directChildrenOf(address)].flatMap((node) => areaRequestsOf(node))
    : allAreaRequests();
  const rows = found.map((r) => {
    const requester = r.requester ?? parentAddress(r.address);
    return {
      address: r.address,
      requester,
      senior: seniorOf(requester),
      role: r.role,
      model: r.model,
      effort: r.effort,
      source: r.source ?? null,
      backend: r.backend ?? DEFAULT_BACKEND,
      backend_opts: r.backend_opts ?? {},
      reason: r.reason,
      time: r.time,
      may_decide: agent ? seniorOf(requester) === agent : true,
    };
  });
  if (json) {
    emitJson({ scope: address ?? null, requests: rows });
    return;
  }
  if (!rows.length) {
    console.log(address ? `No pending area requests for "${address}" or its direct children.` : 'No pending area requests.');
    return;
  }
  for (const r of rows) {
    const decide = r.may_decide
      ? ` — decide: ${engineHint(`area approve ${r.address}`, caller)} | ${engineHint(`area refuse ${r.address} --reason "..."`, caller)}`
      : '';
    console.log(`${r.address}: requested by ${r.requester} (senior: ${r.senior}), role "${r.role}", backend ${r.backend}, model ${r.model}, effort ${r.effort}`
      + `${r.source ? `, charter from ${r.source}` : ''}, reason "${r.reason}", ${r.time}${decide}`);
  }
}
