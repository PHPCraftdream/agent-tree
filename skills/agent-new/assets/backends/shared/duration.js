// --backend-opt timeout parsing, shared by every backend that takes a duration.
//
// `90m`, `45s`, `2h`, `500ms`; a bare number is MINUTES, matching how a human
// says "give it ninety". Rejects anything else rather than falling back to a
// default: a typo'd duration that silently kept the default ceiling is the same
// silent-no-op class of bug as an ignored flag.
//
// 24h: generous over any real call, but still finite and small enough that the
// backend's own kill timer, which this value feeds directly, never sees something
// it might reject or mishandle.
export const TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

// `label` prefixes the error text, e.g. "claude backend" or "rush backend".
export function parseTimeoutMs(raw, label) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(raw).trim());
  if (!m) throw new Error(`${label}: invalid --backend-opt timeout=${JSON.stringify(raw)} — expected e.g. 90m, 45s, 2h, 500ms (a bare number means minutes).`);
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 'm'];
  // A huge numeric string (e.g. "999999999999h") overflows to Infinity via
  // this multiplication and still passes a bare `ms > 0` check — the engine
  // stores it as the session lock's declared timeout (lockStaleMs), and
  // Number.isFinite(Infinity) is false there, so it silently falls back to
  // the SHORT generic default instead of the long ceiling the caller asked
  // for — the exact opposite of what a large --backend-opt timeout is for.
  if (!Number.isFinite(ms) || !(ms > 0)) {
    throw new Error(`${label}: --backend-opt timeout must be a finite duration greater than zero, got ${JSON.stringify(raw)}.`);
  }
  if (ms > TIMEOUT_MAX_MS) {
    throw new Error(`${label}: --backend-opt timeout=${JSON.stringify(raw)} exceeds the practical maximum of 24h.`);
  }
  return ms;
}

// The two OPTIONAL contract exports (backends/README.md) for a backend whose only
// option is `timeout`. Unknown keys are an error, never silently accepted.
export function timeoutOpts({ label, defaultMs, known = ['timeout'] }) {
  function timeoutMs(backendOpts = {}) {
    return backendOpts.timeout === undefined ? defaultMs : parseTimeoutMs(backendOpts.timeout, label);
  }
  function validateOpts(backendOpts = {}) {
    for (const key of Object.keys(backendOpts)) {
      if (!known.includes(key)) throw new Error(`${label}: unknown --backend-opt "${key}". Known: ${known.join(', ')}.`);
    }
    timeoutMs(backendOpts);
  }
  return { validateOpts, timeoutMs };
}
