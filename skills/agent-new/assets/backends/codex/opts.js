import { timeoutOpts, TIMEOUT_MAX_MS } from '../shared/duration.js';

// Same default as the Claude and rush adapters: one agent turn, backgrounded by the router.
// Override with --backend-opt timeout=.
export const TIMEOUT_DEFAULT_MS = 20 * 60 * 1000;
export const KNOWN_OPTS = ['timeout'];
export { TIMEOUT_MAX_MS };

const opts = timeoutOpts({ label: 'codex backend', defaultMs: TIMEOUT_DEFAULT_MS, known: KNOWN_OPTS });
export const validateOpts = opts.validateOpts;
export const timeoutMs = opts.timeoutMs;
