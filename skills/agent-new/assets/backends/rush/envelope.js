// Maps the `rush run --json` envelope onto the backend contract (backends/README.md).
// Envelope fields used (probes, rush 0.3.0-alpha.1): session_id, exit_reason, final_text,
// error, usage.delta_cost_usd, usage.session.cache_read_tokens.

// Finish reasons that mean the agent completed its turn. Every other exit_reason
// (timeout, error, canceled, cancelled, awaiting_answer, stalled, max_tokens, ...)
// is a turn that did not finish: isError, with its partial output kept for salvage.
export const FINISHED_REASONS = ['end_turn', 'stop'];

// The envelope is one JSON object on stdout; anything else is not an envelope.
export function parseEnvelope(stdout) {
  try {
    const env = JSON.parse(stdout);
    return env && typeof env === 'object' && !Array.isArray(env) ? env : null;
  } catch {
    return null;
  }
}

// costUsd is reported only when it is a positive number. A zero is NOT trusted as a
// real zero: probes priced gpt-6-luna and gpt-6.2-sol at 0 with `priced: false`
// (`rush sessions cost`), so zero means "not priced", never "free". Never invent zero.
export function costFieldsOf(env) {
  const cost = env && env.usage ? env.usage.delta_cost_usd : undefined;
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0
    ? { costUsd: cost, costAvailable: true }
    : { costAvailable: false };
}

// Per-call figure: a fresh session with no history still reported 8064 cache-read tokens
// (probe 3), so this is the provider cache for this call, not a running total.
export function cacheReadOf(env) {
  const n = env && env.usage && env.usage.session ? env.usage.session.cache_read_tokens : undefined;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
}

export function mapEnvelope(env, sessionId) {
  const costs = costFieldsOf(env);
  const cacheReadTokens = cacheReadOf(env);
  if (typeof env.exit_reason !== 'string' || typeof env.final_text !== 'string') {
    return {
      isError: true,
      result: `rush returned an envelope without exit_reason or final_text:\n${JSON.stringify(env)}`,
      ...costs, cacheReadTokens,
    };
  }
  if (FINISHED_REASONS.includes(env.exit_reason)) {
    const id = typeof env.session_id === 'string' && env.session_id ? env.session_id : sessionId;
    return { isError: false, result: env.final_text, sessionId: id, ...costs, cacheReadTokens };
  }
  const detail = typeof env.error === 'string' && env.error ? ` — ${env.error}` : '';
  const partial = env.final_text ? `\npartial answer:\n${env.final_text}` : '';
  return {
    isError: true,
    result: `rush turn did not finish: exit_reason=${env.exit_reason}${detail}${partial}`,
    ...costs, cacheReadTokens,
  };
}
