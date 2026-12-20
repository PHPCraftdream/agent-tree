import { args, die, requireFlagValue, resolveBackendModule, parseLimitFieldValue, assertValidAddress, EFFORT_DEFAULT } from '../foundation/state.js';
import { readMeta, updateMeta } from '../coordination/meta.js';

export function cmdProfileConfigure() {
  const address = args._[1];
  if (!address || args._[2] !== undefined) die('Usage: profile configure <address> --backend <name> --model <name> --depth-max N --fanout-max N --budget N', 1);
  assertValidAddress(address);
  const backend = requireFlagValue('backend', '--backend requires a name: profile configure <address> --backend <name>');
  const model = requireFlagValue('model', '--model requires a name: profile configure <address> --model <name>');
  if (!model || args['depth-max'] === undefined || args['fanout-max'] === undefined || args.budget === undefined) {
    die('profile configure requires explicit --backend, --model, --depth-max N, --fanout-max N and --budget N.', 1);
  }
  resolveBackendModule(backend);
  const depth = parseLimitFieldValue('depth_max', args['depth-max'], '--depth-max');
  const fanout = parseLimitFieldValue('fanout_max', args['fanout-max'], '--fanout-max');
  const budget = parseLimitFieldValue('budget_usd', args.budget, '--budget');
  if (typeof budget !== 'number') die('--budget must be a finite non-negative amount for profile configure.', 1);
  const current = readMeta(address);
  if (!current || current.restored_from_profile !== true) die(`Agent "${address}" is not a restored profile.`, 1);
  if (current.state === 'retired' || current.restored_portable_state === 'retired') die(`Restored profile "${address}" is retired and cannot be configured or reactivated.`, 6);
  if (current.state !== 'live') die(`Restored profile "${address}" is not locally live (state ${JSON.stringify(current.state)}); local activation requires the local lifecycle state "live".`, 1);
  if (Object.keys(current.sessions || {}).length) die(`Restored profile "${address}" already has sessions; configuration requires an empty session set.`, 1);
  updateMeta(address, (m) => {
    if (m.restored_from_profile !== true || m.state !== 'live' || m.restored_portable_state === 'retired') die(`Restored profile "${address}" is no longer locally live.`, 6);
    if (Object.keys(m.sessions || {}).length) die(`Restored profile "${address}" already has sessions; configuration requires an empty session set.`, 1);
    m.model = model;
    m.effort = EFFORT_DEFAULT;
    m.local_activation = { backend, model, depth_max: depth, fanout_max: fanout, budget_usd: budget };
    m.limits = { ...(m.limits || {}), depth_max: depth, fanout_max: fanout, budget_usd: budget };
  });
  console.log(`Configured restored profile ${address} locally for backend ${backend}.`);
}
