import { timeoutOpts, TIMEOUT_MAX_MS } from '../shared/duration.js';

// Same default as the Claude adapter (backends/claude/opts.js): a rush turn is one
// agent run, and the router backgrounds these calls. Override with --backend-opt timeout=.
export const TIMEOUT_DEFAULT_MS = 20 * 60 * 1000;
export const KNOWN_OPTS = ['timeout'];
export { TIMEOUT_MAX_MS };

const opts = timeoutOpts({ label: 'rush backend', defaultMs: TIMEOUT_DEFAULT_MS, known: KNOWN_OPTS });
export const validateOpts = opts.validateOpts;
export const timeoutMs = opts.timeoutMs;
