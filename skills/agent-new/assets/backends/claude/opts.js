import { timeoutOpts, TIMEOUT_MAX_MS } from '../shared/duration.js';

// 20 minutes: a real multi-file review on a strong model ran past 10 (observed,
// not guessed), and since the router backgrounds these calls a higher ceiling
// costs no perceived latency — only runaway-call patience. It is a DEFAULT, not
// a constant: which ceiling fits depends on the model and the size of the task,
// which is why --backend-opt timeout exists.
export const TIMEOUT_DEFAULT_MS = 20 * 60 * 1000;
export const KNOWN_OPTS = ['timeout'];
export { TIMEOUT_MAX_MS };

// Duration grammar and the 24h ceiling live in shared/duration.js.
const opts = timeoutOpts({ label: 'claude backend', defaultMs: TIMEOUT_DEFAULT_MS, known: KNOWN_OPTS });

/// OPTIONAL contract export (see backends/README.md): validate the whole
/// --backend-opt bag. The engine calls it BEFORE the billed call, so a typo dies
/// at the command line instead of after money is spent.
export const validateOpts = opts.validateOpts;

/// OPTIONAL contract export: how long a call on these opts may run. The engine
/// stores it on the session lock so lock staleness tracks the REAL ceiling —
/// without it a 90-minute call would be judged dead at 25 minutes and another
/// process could steal its session mid-flight.
export const timeoutMs = opts.timeoutMs;
