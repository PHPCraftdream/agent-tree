// Round 15 Finding 2: replayPendingSettlements checks "has journal id X already
// been settled" under ONE journal-mutex acquisition, then journalSettleFromOut
// → journalSettle acquires the journal mutex AGAIN for the append. Two
// concurrent replayers can both observe alreadySettled === false and BOTH
// append an identical settle record: the dedup Map in journalEntriesLocked hid
// the double cost, but the append-only FILE got two identical settle lines.
// The fix makes journalSettle itself idempotent: re-check settledness as the
// first thing under the append's own mutex — a duplicate is a no-op, so the
// journal FILE holds exactly ONE settle record per journal id at any
// interleaving.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeSandbox, runEngine, runEngineAsync } from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
// replayPendingSettlements (the fault-injection target below) now lives in
// lib/coordination/journal/outbox.js, not agent-tree.js itself (module split).
const ENGINE_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'skills', 'agent-new', 'assets', 'lib', 'coordination', 'journal', 'outbox.js');
const RACE_ID = 'race-dedupe-1';

// Variant engine = the REAL journal/outbox.js with one rendezvous hook injected into
// replayPendingSettlements between the alreadySettled pre-check and the
// append. All settlement logic exercised is the real engine's.
function makeVariantEngine(dir) {
  // Normalize CRLF: the source ships with Windows line endings, which would
  // break the literal anchor match below.
  const src = readFileSync(ENGINE_SRC, 'utf8').replace(/\r\n/g, '\n');
  const anchor = [
    '      if (!alreadySettled) {',
    '        outboxDeps.journalSettleFromOut(rec.j, rec.outPresent === false ? undefined : rec.out, rec.scope);',
  ].join('\n');
  const replacement = [
    '      if (!alreadySettled) {',
    '        __raceHook();',
    '        outboxDeps.journalSettleFromOut(rec.j, rec.outPresent === false ? undefined : rec.out, rec.scope);',
  ].join('\n');
  if (!src.includes(anchor)) throw new Error('race anchor not found in journal/outbox.js — the engine shape changed');
  const hook = [
    '// TEST-ONLY rendezvous (this file exists only under test sandboxes): each',
    '// replayer signals it passed the pre-check, then blocks on the gate file so',
    '// both replayers are parked between the check and the append at the same time.',
    '// outbox.js imports neither existsSync, writeFileSync nor a sleep helper —',
    '// both are self-contained here rather than adding a real import the shipped',
    '// module has no other use for.',
    'import { existsSync, writeFileSync as __raceWriteFileSync } from "node:fs";',
    'function __raceSleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }',
    'const __RACE_DIR = process.env.AT_RACE_DIR || null;',
    'const __RACE_TAG = process.env.AT_RACE_TAG || \'x\';',
    'function __raceHook() {',
    '  if (!__RACE_DIR) return;',
    '  try {',
    '    __raceWriteFileSync(join(__RACE_DIR, `checked-${__RACE_TAG}`), String(process.pid));',
    '    const gate = join(__RACE_DIR, \'gate\');',
    '    for (let i = 0; i < 900 && !existsSync(gate); i++) __raceSleepMs(100);',
    '    __raceWriteFileSync(join(__RACE_DIR, `passed-${__RACE_TAG}`), String(process.pid));',
    '  } catch { /* never let a test hook break the engine */ }',
    '}',
    '',
    '',
  ].join('\n');
  let out = src.replace(anchor, replacement); // park each replayer between the pre-check and the append
  // 'export function replayPendingSettlements() {', not the bare 'function ...'
  // form: replayPendingSettlements is itself exported from journal/outbox.js since
  // the module split, and matching only the bare form spliced the hook
  // in BETWEEN 'export' and 'function' (an invalid 'export import ...').
  if (!out.includes('export function replayPendingSettlements() {')) throw new Error('replayPendingSettlements export anchor not found in journal/outbox.js — the engine shape changed');
  out = out.replace('export function replayPendingSettlements() {', hook + 'export function replayPendingSettlements() {');
  if (out === src || !out.includes('__raceHook();')) throw new Error('hook injection failed');
  const p = join(dir, 'journal-race-variant.js');
  writeFileSync(p, out);
  return p;
}

async function waitFor(fn, { interval = 25, cap = 30000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

describe('agent-tree runtime: two concurrent outbox replayers of the same settlement append exactly ONE settle record', { timeout: 180000 }, () => {
  it('the journal FILE holds exactly one settle line even when two replayers pass the pre-check together', async () => {
    const sbParentDir = mkdtempSync(join(tmpdir(), 'agent-tree-race-'));
    const variantPath = makeVariantEngine(sbParentDir);
    const sb = makeSandbox();
    const tracker = createChildTracker();
    // Overwrite the sandbox's own copy of journal/outbox.js with the fault-injected
    // variant — NOT via AT_HARNESS_ENGINE_SRC, which only swaps the top-level
    // agent-tree.js (the hook target lives in lib/coordination/journal/outbox.js since the module
    // split).
    writeFileSync(join(sb.dir, 'assets', 'lib', 'coordination', 'journal', 'outbox.js'), readFileSync(variantPath, 'utf8'));
    try {
      // Setup while the outbox is empty — the injected hook is inert without a
      // stranded sidecar to replay.
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);

      // Plant a synthetic stranded settlement for a journal id NO real call
      // owns, exactly matching recordPendingSettlement's sidecar shape.
      mkdirSync(join(sb.agentsRoot, '_meta', 'pending-settlements'), { recursive: true });
      writeFileSync(join(sb.agentsRoot, '_meta', 'pending-settlements', RACE_ID + '.json'), JSON.stringify({
        j: RACE_ID, t: new Date().toISOString(), pid: process.pid,
        scope: { call: 'send', address: 'a', session: 'main', parent: null },
        out: { isError: false, result: 'replayed settlement', costUsd: 0.01, costAvailable: true },
        outPresent: true,
      }, null, 2) + '\n');

      // Two concurrent replayers, each a budgeted engine command (replay runs
      // before its own admission) on DIFFERENT session locks so they cannot
      // busy-clash: 'send a' and 'new b'. Both must park between the pre-check
      // and the append at the same time, then race to the append.
      const raceDir = join(sb.dir, 'race');
      mkdirSync(raceDir, { recursive: true });
      const p1 = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'p1', env: { AT_RACE_DIR: raceDir, AT_RACE_TAG: 'p1' } });
      tracker.track(p1.child);
      const p2 = runEngineAsync(sb.dir, ['new', 'b', '--role', 'r'], { stdin: 'brief-b', env: { AT_RACE_DIR: raceDir, AT_RACE_TAG: 'p2' } });
      tracker.track(p2.child);
      await waitFor(() => existsSync(join(raceDir, 'checked-p1')) && existsSync(join(raceDir, 'checked-p2')),
        { desc: 'both replayers to pass the alreadySettled pre-check' });
      writeFileSync(join(raceDir, 'gate'), '1');

      const [r1, r2] = await Promise.all([p1.done, p2.done]);
      assert.equal(r1.status, 0, 'replayer p1 must succeed: ' + plain(r1.stderr));
      assert.equal(r2.status, 0, 'replayer p2 must succeed: ' + plain(r2.stderr));

      // THE ASSERTION — read the RAW journal file, not any derived view: the
      // dedup Map would hide a double settle, the FILE cannot.
      const raw = readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '');
      const settleLines = raw.map((l) => JSON.parse(l)).filter((e) => e.ev === 'settle' && e.j === RACE_ID);
      assert.equal(settleLines.length, 1, `the journal FILE must hold exactly ONE settle record for ${RACE_ID}: ` + JSON.stringify(settleLines));

      // And the settle that landed is the real replay, not a stub.
      assert.equal(settleLines[0].cost, 0.01);
      assert.equal(settleLines[0].unknown, false);
      assert.equal(settleLines[0].address, 'a');
    } finally {
      await tracker.cleanup();
      sb.cleanup();
      try { rmSync(sbParentDir, { recursive: true, force: true }); } catch {}
    }
  });
});
