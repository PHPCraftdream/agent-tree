// 20 minutes: a real multi-file review on a strong model ran past 10 (observed,
// not guessed), and since the router backgrounds these calls a higher ceiling
// costs no perceived latency — only runaway-call patience. It is a DEFAULT, not
// a constant: which ceiling fits depends on the model and the size of the task,
// which is why --backend-opt timeout exists.
export const TIMEOUT_DEFAULT_MS = 20 * 60 * 1000;
export const KNOWN_OPTS = ['timeout'];

// `90m`, `45s`, `2h`, `500ms`; a bare number is MINUTES, matching how a human
// says "give it ninety". Rejects anything else rather than falling back to the
// default: a typo'd duration that silently kept the 20-minute ceiling is the
// same silent-no-op class of bug as an ignored flag.
// 24h: generous over any real call (the 20-minute default already covers a
// multi-file review that ran past 10), but still finite and small enough that
// the backend's own kill timer — which this value feeds directly — never sees
// something it might reject or mishandle.
export const TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

function parseDuration(raw) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(raw).trim());
  if (!m) throw new Error(`claude backend: invalid --backend-opt timeout=${JSON.stringify(raw)} — expected e.g. 90m, 45s, 2h, 500ms (a bare number means minutes).`);
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 'm'];
  // A huge numeric string (e.g. "999999999999h") overflows to Infinity via
  // this multiplication and still passes a bare `ms > 0` check — the engine
  // stores it as the session lock's declared timeout (lockStaleMs), and
  // Number.isFinite(Infinity) is false there, so it silently falls back to
  // the SHORT generic default instead of the long ceiling the caller asked
  // for — the exact opposite of what a large --backend-opt timeout is for.
  if (!Number.isFinite(ms) || !(ms > 0)) {
    throw new Error(`claude backend: --backend-opt timeout must be a finite duration greater than zero, got ${JSON.stringify(raw)}.`);
  }
  if (ms > TIMEOUT_MAX_MS) {
    throw new Error(`claude backend: --backend-opt timeout=${JSON.stringify(raw)} exceeds the practical maximum of 24h.`);
  }
  return ms;
}

/// OPTIONAL contract export (see backends/README.md): validate the whole
/// --backend-opt bag. The engine calls it BEFORE the billed call, so a typo dies
/// at the command line instead of after money is spent. An unknown key is an
/// error, not a shrug — silently accepting it is how an operator ends up sure
/// they configured something they didn't.
export function validateOpts(backendOpts = {}) {
  for (const key of Object.keys(backendOpts)) {
    if (!KNOWN_OPTS.includes(key)) {
      throw new Error(`claude backend: unknown --backend-opt "${key}". Known: ${KNOWN_OPTS.join(', ')}.`);
    }
  }
  timeoutMs(backendOpts);
}

/// OPTIONAL contract export: how long a call on these opts may run. The engine
/// stores it on the session lock so lock staleness tracks the REAL ceiling —
/// without it a 90-minute call would be judged dead at 25 minutes and another
/// process could steal its session mid-flight.
export function timeoutMs(backendOpts = {}) {
  return backendOpts.timeout === undefined ? TIMEOUT_DEFAULT_MS : parseDuration(backendOpts.timeout);
}
