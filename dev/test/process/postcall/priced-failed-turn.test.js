// Round 16a made the journal trust a PRICED failed turn (claude.js carries
// total_cost_usd out of the is_error JSON branch; journalSettleFromOut no
// longer forces error turns to unknown). Round 16b extends that trust to the
// OTHER bookkeeping layers, which still assumed every failed turn had no
// price: wake()'s failure-path passport mirror, cmdNew's / sessionNew's
// orphan-unknown mirror, and cmdCost — whose walkMeta()-keyed loop never saw a
// KNOWN-cost failed BIRTH at all (the address never got a passport). These
// engine-level tests drive all four sites and assert the real figure reaches
// `cost`'s total and per-node lines.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  passportFromStatus,
  runEngine,
} from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const STUB = `// <sandbox>/assets/backends/claude.js — STUB. Never calls the real claude CLI, never networks.
import { appendFileSync } from 'node:fs';
export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];
export function call({ message }) {
  message = String(message ?? '');
  const log = process.env.AT_STUB_LOG;
  const rec = (ev) => { if (log) try { appendFileSync(log, JSON.stringify({ ev, t: new Date().toISOString(), preview: message.slice(0, 100) }) + '\\n'); } catch {} };
  rec('start');
  const mode = process.env.AT_STUB_PRICED_MODE || '';
  const fail =
    (mode === 'send' && message.includes('FAIL_PRICED'))
    || (mode === 'session-new' && message.includes('brand-new session'))
    || (mode === 'child-birth' && /under address a\\/kid\\b/.test(message))
    || (mode === 'root-birth' && message.includes('You have just been born'));
  rec('end');
  if (fail) {
    // A turn that RAN, died, and was PRICED by the backend — the exact shape
    // round 16a taught the journal to trust.
    return { isError: true, result: 'priced failure (test stub)', costUsd: 0.25, costAvailable: true };
  }
  return { isError: false, result: 'STUB-OK: ' + message.slice(0, 200), sessionId: 'stub-' + process.pid, costUsd: 0.01, costAvailable: true, cacheReadTokens: 100 };
}
`;

function readJournal(sb) {
  return readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
    .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}

async function cleanup(sb) {
  for (let i = 0; i < 5; i++) {
    try {
      sb.cleanup();
      return;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

describe('agent-tree runtime: a PRICED failed turn books its real figure everywhere', { timeout: 900000 }, () => {
  it('send: real figure reaches cost total + session mirrors; no unknown taint', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '1']).status, 0);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      const failed = runEngine(sb.dir, ['send', 'a'], { stdin: 'FAIL_PRICED', env: { AT_STUB_PRICED_MODE: 'send' } });
      assert.equal(failed.status, 4, plain(failed.stdout + failed.stderr));
      assert.match(plain(failed.stderr), /returned an error/);

      const settle = readJournal(sb).find((e) => e.ev === 'settle' && e.call === 'send');
      assert.ok(settle, 'the send must have settled');
      assert.equal(settle.unknown, false);
      assert.equal(settle.cost, 0.25);

      // cost: birth 0.01 + priced failure 0.25 = 0.26 across 2 calls — on the
      // node line and the total, with NO unknown/orphan flags.
      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stdout + cost.stderr));
      assert.match(plain(cost.stdout), /a {2}\$0\.2600 {2}\(2 calls\)/);
      assert.match(plain(cost.stdout), /total: \$0\.2600 {2}\(2 calls\)/);
      assert.doesNotMatch(plain(cost.stdout), /unreported/);

      // The session mirror books the real figure, not an unknown call.
      const passport = passportFromStatus(runEngine(sb.dir, ['status', 'a']));
      assert.equal(passport.sessions.main.calls, 2);
      assert.ok(Math.abs(passport.sessions.main.cost_usd - 0.26) < 1e-9);
      assert.equal(passport.sessions.main.unknown_cost_calls, 0);
      assert.equal(passport.sessions.main.failed_calls, 1);

      // Trusted: the next budgeted call in this scope is NOT refused.
      const next = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(next.status, 0, plain(next.stdout + next.stderr));
    } finally {
      await cleanup(sb);
    }
  });

  it('session new: figure lands on the node line; the orphan-UNKNOWN mirror is NOT written', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      const failed = runEngine(sb.dir, ['session', 'new', 'a', 'two'], { env: { AT_STUB_PRICED_MODE: 'session-new' } });
      assert.equal(failed.status, 4, plain(failed.stdout + failed.stderr));

      const settle = readJournal(sb).find((e) => e.ev === 'settle' && e.call === 'session-new');
      assert.ok(settle, 'the session-new must have settled');
      assert.equal(settle.unknown, false);
      assert.equal(settle.cost, 0.25);

      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stdout + cost.stderr));
      assert.match(plain(cost.stdout), /a {2}\$0\.2600 {2}\(2 calls\)/);
      assert.match(plain(cost.stdout), /total: \$0\.2600 {2}\(2 calls\)/);
      assert.doesNotMatch(plain(cost.stdout), /unreported/);

      const passport = passportFromStatus(runEngine(sb.dir, ['status', 'a']));
      assert.equal(passport.sessions.main.calls, 1); // the failed session wrote nothing (no session entry exists)
      assert.equal(passport.orphan_unknown_cost_calls, undefined); // round 16b: no blind unknown tax on a priced turn
    } finally {
      await cleanup(sb);
    }
  });

  it('priced failed CHILD birth: journal-derived bucket folds into the parent line + total', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      const failed = runEngine(sb.dir, ['new', 'a/kid', '--role', 'r'], { env: { AT_STUB_PRICED_MODE: 'child-birth' } });
      assert.equal(failed.status, 4, plain(failed.stdout + failed.stderr));
      assert.equal(runEngine(sb.dir, ['status', 'a/kid']).status, 3); // no passport ever existed

      const settle = readJournal(sb).find((e) => e.ev === 'settle' && e.call === 'birth' && e.address === 'a/kid');
      assert.ok(settle, 'the failed birth must have settled');
      assert.equal(settle.parent, 'a');
      assert.equal(settle.unknown, false);
      assert.equal(settle.cost, 0.25);

      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stdout + cost.stderr));
      // Attributed to the parent, marker names the priced failed birth.
      assert.match(plain(cost.stdout), /a {2}\$0\.2600 \(\+1 priced failed birth: \$0\.2500\) {2}\(2 calls\)/);
      assert.match(plain(cost.stdout), /total: \$0\.2600 {2}\(2 calls\)/);
      assert.doesNotMatch(plain(cost.stdout), /unreported/);

      const passport = passportFromStatus(runEngine(sb.dir, ['status', 'a']));
      assert.equal(passport.sessions.main.calls, 1); // the failed child birth wrote nothing to the parent
      assert.equal(passport.orphan_unknown_cost_calls, undefined);
    } finally {
      await cleanup(sb);
    }
  });

  // Round 18 (Finding 3): failedBirthKnownCost() used to be folded in by
  // cmdCost ONLY — cmdTree and printSendResult (the send footer) stayed at
  // the raw node ledger, so `cost` reported $0.2600/2 calls for the exact
  // same scope `tree` and the footer still showed at $0.0100/1 call. All
  // three must now agree, both right after the failed birth and again
  // after a later ordinary call changes the node's own figures.
  it('priced failed CHILD birth: cost, tree, and the send footer all report the SAME parent figure', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      const failed = runEngine(sb.dir, ['new', 'a/kid', '--role', 'r'], { env: { AT_STUB_PRICED_MODE: 'child-birth' } });
      assert.equal(failed.status, 4, plain(failed.stdout + failed.stderr));

      // cost: the known $0.25 failed birth is already folded into the
      // parent's line (round 16b).
      const cost1 = runEngine(sb.dir, ['cost']);
      assert.equal(cost1.status, 0, plain(cost1.stdout + cost1.stderr));
      assert.match(plain(cost1.stdout), /a {2}\$0\.2600 \(\+1 priced failed birth: \$0\.2500\) {2}\(2 calls\)/);

      // tree: round-18 fix — must show the SAME folded figure, not the raw
      // $0.0100/1-call node ledger `tree` used to stop at.
      const tree1 = runEngine(sb.dir, ['tree']);
      assert.equal(tree1.status, 0, plain(tree1.stdout + tree1.stderr));
      assert.match(plain(tree1.stdout), /^a {2}\[[^\]]*\$0\.2600[^\]]*2 calls\]/m, plain(tree1.stdout));

      // send: an ordinary follow-up call's footer must fold in the SAME
      // known failed-birth figure — round-18 fix. This call itself adds
      // $0.01/1 call to the node's OWN ledger, so the total moves to
      // $0.2700/3 calls (birth 0.01 + failed child birth 0.25 + this send
      // 0.01) — the point is that `cost`/`tree`/the footer stay IN SYNC
      // with each other at every step, not that the number stays fixed.
      const sent = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(sent.status, 0, plain(sent.stdout + sent.stderr));
      const footer = plain(sent.stderr);
      assert.match(footer, /total for this node: \$0\.2700/, footer);
      assert.match(footer, /\(\+1 priced failed birth included above: \$0\.2500\)/, footer);

      const cost2 = runEngine(sb.dir, ['cost']);
      assert.equal(cost2.status, 0, plain(cost2.stdout + cost2.stderr));
      assert.match(plain(cost2.stdout), /a {2}\$0\.2700 \(\+1 priced failed birth: \$0\.2500\) {2}\(3 calls\)/);

      const tree2 = runEngine(sb.dir, ['tree']);
      assert.equal(tree2.status, 0, plain(tree2.stdout + tree2.stderr));
      assert.match(plain(tree2.stdout), /^a {2}\[[^\]]*\$0\.2700[^\]]*3 calls\]/m, plain(tree2.stdout));
    } finally {
      await cleanup(sb);
    }
  });

  it('priced failed ROOT birth: folded into the total, called out on its own line', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      // The journal only exists once the tree does, so the failed root birth
      // needs a prior successful birth to be recorded against at all.
      assert.equal(runEngine(sb.dir, ['new', 'base', '--role', 'r']).status, 0);

      const failed = runEngine(sb.dir, ['new', 'lonely', '--role', 'r'], { env: { AT_STUB_PRICED_MODE: 'root-birth' } });
      assert.equal(failed.status, 4, plain(failed.stdout + failed.stderr));

      const settle = readJournal(sb).find((e) => e.ev === 'settle' && e.call === 'birth' && e.address === 'lonely');
      assert.ok(settle, 'the failed root birth must have settled');
      assert.equal(settle.parent, null);
      assert.equal(settle.unknown, false);
      assert.equal(settle.cost, 0.25);

      const cost = runEngine(sb.dir, ['cost']);
      assert.equal(cost.status, 0, plain(cost.stdout + cost.stderr));
      assert.match(plain(cost.stdout), /base {2}\$0\.0100 {2}\(1 calls\)/);
      assert.match(plain(cost.stdout), /total: \$0\.2600 {2}\(2 calls\)/);
      assert.match(plain(cost.stdout), /root-level failed birth priced in the journal at \$0\.2500/);
      assert.doesNotMatch(plain(cost.stdout), /no parent to attach the orphan cost to/); // that one is the UNKNOWN-root warning
    } finally {
      await cleanup(sb);
    }
  });
});
