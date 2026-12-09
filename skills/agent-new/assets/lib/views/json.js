// Machine-readable output (--json). One JSON document on stdout, schema 1.
// Shapes are documented in skills/agent/references/json-output.md.
import { format } from 'node:util';
import { EngineDie, die } from '../foundation/state.js';

export const SCHEMA = 1;

// `--json` is a bare switch. parseArgs gives it the next token as a value when
// one follows (`tree --json root` -> json: 'root', address lost), so refuse that.
export function jsonRequested(flags) {
  if (flags.json === undefined) return false;
  if (flags.json !== true) die('--json takes no value: put it after the address, e.g. `tree <address> --json`.', 1);
  return true;
}

export function emitJson(doc) {
  console.log(JSON.stringify({ schema: SCHEMA, ...doc }, null, 2));
}

const ASK_LINE = /^(ASK(?:_SIBLING)?)\(([^)]+)\):\s*(.+)$/gm;

// The ASK / ASK_SIBLING labels an agent's reply carries (text form: a hint on stderr).
export function parseAsks(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(ASK_LINE)].map((m) => ({ kind: m[1], name: m[2].trim(), question: m[3].trim() }));
}

const TWO_PARTY = /^\*\*\[([^\]]*)\] (.+?) -> (.+?):\*\*/;
const ONE_PARTY = /^\*\*\[([^\]]*)\] (.+?):\*\*/;

// One dialog.md entry (raw, as split by the readers). The header fields are read
// from its first line when present; `text` is the entry verbatim, trimmed.
export function exchangeRecord(raw, index) {
  const text = raw.trim();
  const two = text.match(TWO_PARTY);
  if (two) return { index, t: two[1], from: two[2], to: two[3], text };
  const one = text.match(ONE_PARTY);
  if (one) return { index, t: one[1], from: one[2], to: null, text };
  return { index, t: null, from: null, to: null, text };
}

// Sum of the backend calls' cost; null as soon as one call's cost is unknown
// (same known-cost rule as wake's bookkeeping).
export function costOf(outcomes) {
  let total = 0;
  for (const out of outcomes) {
    const known = out.costAvailable === true || (out.costAvailable !== false && typeof out.costUsd === 'number');
    if (!known) return null;
    total += typeof out.costUsd === 'number' ? out.costUsd : 0;
  }
  return total;
}

function sendDocument({ address, session, answer, cost, exit, partial, warnings, footer, error, extra }) {
  return {
    address, session, answer, cost_usd: cost, exit, asks: parseAsks(answer),
    partial, warnings, cost_footer: footer ?? null, error, ...extra,
  };
}

// The cost footer of a send-like run: `[<node> | session | cost | total for this node]`, printed on
// stderr as before. Inside a collected run it is recorded apart from `warnings` (it is information).
let footerCollector = null;
export function printCostFooter(line) {
  if (!footerCollector) { console.error(line); return; }
  footerCollector.footerAt = footerCollector.stderr.length;
  footerCollector.stderr.push(line.replace(/^\n+|\n+$/g, ''));
  footerCollector.echo(line);
}

// Runs `run` with console captured (stdout dropped, stderr kept in `warnings`) and every backend
// outcome collected through setOutcomeSink. Emits nothing; the detached child reuses it too.
// `stderr` is every stderr line in order (the footer included); `warnings` is the same minus the footer.
export function collectSendRun({ flags, run, setOutcomeSink }) {
  const session = typeof flags.session === 'string' ? flags.session : 'main';
  const outcomes = [];
  const realLog = console.log;
  const realError = console.error;
  const collector = { stderr: [], footerAt: -1, echo: realError };
  const previousCollector = footerCollector;
  console.log = () => {};
  console.error = (...parts) => {
    collector.stderr.push(format(...parts).replace(/^\n+|\n+$/g, ''));
    realError(...parts);
  };
  footerCollector = collector;
  const restoreSink = setOutcomeSink((out) => { if (out) outcomes.push(out); });
  let result;
  let failure = null;
  try {
    result = run();
  } catch (thrown) {
    failure = thrown;
  } finally {
    console.log = realLog;
    console.error = realError;
    footerCollector = previousCollector;
    restoreSink();
  }
  const { stderr, footerAt } = collector;
  const footer = footerAt >= 0 ? stderr[footerAt] : null;
  const warnings = stderr.filter((_, i) => i !== footerAt);
  return { session, outcomes, stderr, warnings, footer, result, failure };
}

// The --json document of a collected run. null when it failed before any backend call.
// `extra` adds fields to the document (delegate task: delegated_by, chain).
export function sendJsonDocument({ address, collected, extra = null }) {
  const { session, outcomes, warnings, footer, result, failure } = collected;
  if (failure) {
    if (!(failure instanceof EngineDie) || outcomes.length === 0) return null;
    const last = outcomes[outcomes.length - 1];
    const answer = last.isError ? null : last.result;
    return sendDocument({
      address, session, answer, cost: costOf(outcomes), exit: failure.code,
      partial: false, warnings, footer, error: failure.message, extra,
    });
  }
  return sendDocument({
    address,
    session: 'session' in result ? result.session : session,
    answer: result.result,
    cost: costOf(outcomes),
    exit: 0,
    partial: Boolean(result.partial),
    warnings,
    footer,
    error: null,
    extra,
  });
}

// Runs send / up / relay / delegate task. Text mode is untouched by the caller; here stdout text
// is replaced by the document, stderr is kept byte-for-byte and copied into
// `warnings`. A failure that happened after a backend call still emits a
// document (its exit code is the error's code) and then rethrows, so
// handleCliError prints the human message and exits as before. A failure before
// any backend call emits nothing.
export function runSendJson({ address, flags, run, setOutcomeSink, extra = null }) {
  const collected = collectSendRun({ flags, run, setOutcomeSink });
  if (collected.failure) {
    if (!(collected.failure instanceof EngineDie) || collected.outcomes.length === 0) throw collected.failure;
    emitJson(sendJsonDocument({ address, collected, extra }));
    throw collected.failure;
  }
  emitJson(sendJsonDocument({ address, collected, extra }));
  return collected.result;
}
