// Backend discovery and contract validation.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as claudeBackend from '../../../backends/claude.js';
import { die } from './errors.js';

const BACKENDS_DIR = join(fileURLToPath(new URL('../../..', import.meta.url)), 'backends');
const BACKENDS = { claude: claudeBackend };
const PERMISSION_MODELS = ['path-scoped', 'sandbox', 'tool-scoped'];
const BACKEND_ERRORS = {};

export const backendRegistry = BACKENDS;
export const registryDeps = { existsSync, readdirSync, importModule: (url) => import(url), pathToFileURL };

function recordContractError(name, file, mod) {
  if (typeof mod.call !== 'function') return `backends/${file} exports no call() function — see backends/README.md for the contract.`;
  if (typeof mod.name !== 'string' || !mod.name) return `backends/${file} exports no (or empty) 'name' string — see backends/README.md for the contract.`;
  if (mod.name !== name) return `backends/${file} exports name '${mod.name}', but is selected as '${name}' (its filename) — rename the file or the export to match.`;
  if (typeof mod.permissionModel !== 'string' || !mod.permissionModel) return `backends/${file} exports no (or empty) 'permissionModel' string — see backends/README.md for the contract.`;
  if (!PERMISSION_MODELS.includes(mod.permissionModel)) return `backends/${file} exports permissionModel '${mod.permissionModel}', not one of ${PERMISSION_MODELS.join(', ')} — see backends/README.md for the contract.`;
  return null;
}

export async function discoverBackends(command, sub, deps = registryDeps) {
  const wakes = ['new', 'send', 'up', 'relay', 'compact'].includes(command) || (command === 'session' && sub === 'new');
  if (!wakes || !deps.existsSync(BACKENDS_DIR)) return;
  for (const file of deps.readdirSync(BACKENDS_DIR)) {
    if (!file.endsWith('.js') || file === 'claude.js') continue;
    const name = file.slice(0, -3);
    try {
      const mod = await deps.importModule(deps.pathToFileURL(join(BACKENDS_DIR, file)).href);
      const error = recordContractError(name, file, mod);
      if (error) { BACKEND_ERRORS[name] = error; continue; }
      BACKENDS[name] = mod;
    } catch (e) {
      BACKEND_ERRORS[name] = `backends/${file} failed to load: ${e.message}`;
    }
  }
}

export function resolveBackendModule(name) {
  const backend = BACKENDS[name];
  if (!backend && BACKEND_ERRORS[name]) die(BACKEND_ERRORS[name], 1);
  if (!backend) die(`Unknown backend "${name}". Available: ${Object.keys(BACKENDS).join(', ')}`, 1);
  return backend;
}

export function backendTimeoutMs(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.timeoutMs !== 'function') return null;
  try {
    const ms = backend.timeoutMs(backendOpts || {});
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch { return null; }
}

export function validateBackendOpts(backendName, backendOpts) {
  const backend = resolveBackendModule(backendName);
  if (typeof backend.validateOpts !== 'function') return;
  try { backend.validateOpts(backendOpts || {}); }
  catch (e) { die(`Backend "${backendName}" rejected --backend-opt: ${e.message}`, 1); }
}
