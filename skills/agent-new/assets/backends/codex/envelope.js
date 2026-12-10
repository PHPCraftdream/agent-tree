// Maps the `codex exec --json` event stream (JSONL on stdout) onto the backend contract
// (backends/README.md). Observed event types (codex-cli 0.163.0, live): thread.started
// (thread_id), turn.started, item.started / item.completed (item.type agent_message with
// text, file_change with changes), turn.completed (usage). Other types are ignored; a failed
// turn is detected from turn.failed or an error event (shape read from the binary, not observed).

// Parses every stdout line that is a JSON object. Lines that are not JSON are skipped and counted.
export function parseEvents(stdout) {
  const events = [];
  let malformed = 0;
  for (const line of String(stdout || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const ev = JSON.parse(t);
      if (ev && typeof ev === 'object' && !Array.isArray(ev) && typeof ev.type === 'string') events.push(ev);
      else malformed++;
    } catch { malformed++; }
  }
  return { events, malformed };
}

// Usage from turn.completed. Codex reports tokens only, no price: costAvailable stays false.
export function usageOf(events) {
  const done = events.filter((e) => e.type === 'turn.completed').pop();
  return done && done.usage && typeof done.usage === 'object' ? done.usage : null;
}

export function cacheReadOf(events) {
  const u = usageOf(events);
  const n = u ? u.cached_input_tokens : undefined;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
}

export function threadIdOf(events) {
  const started = events.find((e) => e.type === 'thread.started' && typeof e.thread_id === 'string' && e.thread_id);
  return started ? started.thread_id : null;
}

// The final answer: the LAST agent_message item that completed.
export function finalTextOf(events) {
  const msgs = events.filter((e) => e.type === 'item.completed' && e.item && e.item.type === 'agent_message' && typeof e.item.text === 'string');
  return msgs.length ? msgs[msgs.length - 1].item.text : null;
}

// Why a turn failed, when the stream says so (turn.failed / error events).
export function failureOf(events) {
  const bad = events.find((e) => e.type === 'turn.failed' || e.type === 'error');
  if (!bad) return null;
  const msg = bad.error && typeof bad.error === 'object' ? bad.error.message : (bad.message || bad.error);
  return typeof msg === 'string' && msg ? msg : JSON.stringify(bad).slice(0, 400);
}

// A completed turn with a final answer and a thread id: the success shape. Anything else
// (no turn.completed, no answer, no thread id) is a malformed or failed stream.
export function mapStream(stdout, fallbackSessionId) {
  const { events, malformed } = parseEvents(stdout);
  const usage = usageOf(events);
  const cacheReadTokens = cacheReadOf(events);
  const failure = failureOf(events);
  const text = finalTextOf(events);
  const id = threadIdOf(events) || fallbackSessionId || null;
  if (failure) {
    return { isError: true, result: `codex turn failed: ${failure}`, costAvailable: false, cacheReadTokens };
  }
  if (!usage || text === null || !id) {
    return { isError: true, result: `codex output not understood (malformed=${malformed}, events=${events.length}):\n${String(stdout || '').slice(0, 2000)}`, costAvailable: false, cacheReadTokens };
  }
  return { isError: false, result: text, sessionId: id, costAvailable: false, cacheReadTokens };
}

// True when the stream shows a model turn began. Without it (probe: unknown resume id, exit 1,
// stderr only) no model call happened, so nothing was billed.
export function turnStarted(stdout) {
  return parseEvents(stdout).events.some((e) => e.type === 'turn.started');
}
