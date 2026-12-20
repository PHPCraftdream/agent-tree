
import { readFileSync } from 'node:fs';
import {
  die, EngineDie, MutexTimeoutError, PostCallBookkeepingError, OrphanSuspectWakeError,
  assertValidName, resolveSessionFlag, isSafeShortName, shortName, args,
} from '../../foundation/state.js';
import {
  readMeta, readConfig, resolveLimit, updateMeta, recomputeLedger,
  postCallCellRetry, appendDialog, runStart, runEnd, stamp, walkMeta, foldFailedBirthCost,
} from '../../coordination/meta.js';
import {
  acquireLock, releaseLock, releaseLockOrMarkSuspectedOrphan, markLockSuspectedOrphan,
  dieNoSession, sessionBusyDie, isOrphanSuspectResult,
} from '../../coordination/locks-core.js';
import { sessionLockLive } from '../../views/locks-display.js';
import { printCostFooter } from '../../views/json.js';
import { backendTimeoutMs } from '../../foundation/state.js';
import {
  replayPendingSettlements, journalIntent, reserveBudget, journalSettleFromOut,
  recordPendingSettlement, journalEntries, nodeOrphanUnknownCount, nodeLedgerFromJournal,
  failedBirthKnownCost,
} from '../../coordination/journal.js';
import { cellGitOrphanSuspected, commitCell, refuseIfCellGitOrphanSuspected } from '../../foundation/git.js';
import { callBackend } from '../../foundation/backend-call.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';

// `prompt` (optional): what the prompt journal records for this message; see work/prompts/record.js.
// `options.runId`: the run id a detached child was given (wake/detach.js), so runStart books it.
// A restored profile may only pay once the owner selected backend/model/limits
// locally (profile configure). One shared gate for every paid wake path.
function requireLocalActivation(address, meta, call) {
  if (meta.restored_from_profile !== true) return;
  const activation = meta.local_activation;
  if (!activation || typeof activation.backend !== 'string' || !activation.backend
    || typeof activation.model !== 'string' || !activation.model || meta.model !== activation.model
    || !Number.isInteger(activation.depth_max) || !Number.isInteger(activation.fanout_max)
    || typeof activation.budget_usd !== 'number' || !Number.isFinite(activation.budget_usd) || activation.budget_usd < 0) {
    die(`Restored profile "${address}" has no complete local configuration; owner must run profile configure before ${call}.`, 1);
  }
}

export function cmdSend(addressOverride, messageOverride, callKind = 'send', session = 'main', prompt = null, options = {}) {
  const address = addressOverride || args._[0];
  if (!address) die('Usage: send <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) {
    observeOutcome({ type: 'admission_refusal', reason: 'target_not_found' });
    die(`Agent "${address}" not found.`, 3);
  }

  if (meta.state === 'retired' || (meta.restored_from_profile === true && meta.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6);
  requireLocalActivation(address, meta, 'send');

  assertValidName(session);

  const message = messageOverride !== undefined ? messageOverride : readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  return commandWake(address, meta, message, {
    callKind, session, prompt, presetRunId: options.runId ?? null,
    ...(outcomeSink ? { onBackendOutcome: outcomeSink } : {}),
  });
}

export function preflightSend(address, session) {
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired' || (meta.restored_from_profile === true && meta.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6);
  requireLocalActivation(address, meta, 'send');
  const sess = meta.sessions[session];
  if (!sess) dieNoSession(address, session);
  if (sess.state === 'closed') die(`Session "${session}" of "${address}" is closed — cannot be woken.`, 6);
  if (sessionLockLive(address, session)) sessionBusyDie(address, session, 'send');
}

export function printSendResult(out, address, meta, session = 'main', { journalRead = journalEntries } = {}) {

  replayPendingSettlements();
  console.log(out.result);

  let journal = null; // null = degraded: MutexTimeoutError, fall back to passport mirrors
  try {
    journal = journalRead();
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    console.error("[agent-tree] couldn't refresh the cost journal (the journal mutex is still held by a concurrent section) — showing passport-mirror figures for this footer; the send itself succeeded and the result above is unaffected.");
  }
  const led = journal ? nodeLedgerFromJournal(address, journal)
    : { cost: meta.ledger.cost_usd, calls: meta.ledger.calls, unknown: meta.ledger.unknown_cost_calls || 0 };

  const liveAddresses = journal ? new Set(walkMeta()) : null;
  const fb = journal ? failedBirthKnownCost(address, journal, liveAddresses) : { cost: 0, calls: 0 };
  const folded = foldFailedBirthCost(led, fb);
  printCostFooter(`\n[${address} | session: ${out.sessionId} | cost: $${(out.costUsd || 0).toFixed(4)} | total for this node: $${folded.cost.toFixed(4)}]`);
  if (out.costAvailable === false || led.unknown > 0) {
    console.error(`Warning: this backend did not report a cost for ${led.unknown} call(s) on this node — the totals above are a floor, not the real spend.`);
  }
  if (folded.failedBirthCalls > 0) {
    console.error(`(+${folded.failedBirthCalls} priced failed birth${folded.failedBirthCalls === 1 ? '' : 's'} included above: $${folded.failedBirthCost.toFixed(4)})`);
  }
  const orphanCalls = journal ? nodeOrphanUnknownCount(address, journal) : 0;
  if (orphanCalls > 0) {
    console.error(`Warning: ${orphanCalls} orphan call(s) on this node (failed birth / failed session-new) also reported no cost figure — not counted in "total for this node" above.`);
  }
  if (meta.ledger.last_cache_read_tokens > 60000) {

    const target = session === 'main' ? address : `${address} --session ${session}`;
    console.error(`Hint: cache_read_input_tokens=${meta.ledger.last_cache_read_tokens} — consider compact ${target}.`);
  }
}

export const CONSULT_PARTIAL_ADMIT_CODES = new Set([2, 3, 6, 7, 8]);

export function partialConsultResult(sOut, dieError, { askerAddress, targetAddress, label, session }) {
  return {
    result: sOut.result,
    sessionId: sOut.sessionId,
    costUsd: sOut.costUsd,
    costAvailable: sOut.costAvailable,
    partial: {
      reason: dieError.message,
      code: dieError.code,
      askerAddress,
      targetAddress,
      label,
      session,
      targetCostUsd: sOut.costUsd || 0,
    },
  };
}

export function partialConsultBanner(p) {
  return `[PARTIAL RESULT — the consult answer from ${p.targetAddress} was produced and billed ($${p.targetCostUsd.toFixed(4)}) but could NOT be fed back through ${p.askerAddress} session "${p.session}": ${p.reason}. The full answer is on stdout above and in ${p.targetAddress}'s dialog; nothing was billed for the undelivered follow-up. Re-running the same relay/up does NOT deliver this saved answer — it re-invokes the target and RE-PAYS for a fresh round. To deliver it without new spend, forward the answer above to ${p.askerAddress} yourself (e.g. send ${p.askerAddress} --session "${p.session}" with the answer text).]`;
}

// `record` (prompt-journal description of the question) is null for the answer going back to the asker:
// answers are not journaled, only prompts.
export function consultPeer(askerAddress, targetAddress, label, question, callKind, session = 'main', record = null) {
  const sQuestion = `[from: ${askerAddress} -> to: ${targetAddress}]\n${question}`;

  preflightSend(askerAddress, session);

  const sOut = cmdSend(targetAddress, sQuestion, callKind, 'main', record ? { ...record, slugText: question } : null);
  appendDialog(targetAddress, askerAddress, targetAddress, sQuestion, sOut.result);

  const followup = `Answer from ${label}: ${sOut.result}`;

  try {
    const out = cmdSend(askerAddress, followup, callKind, session);
    appendDialog(askerAddress, targetAddress, askerAddress, followup, out.result);
    return out;
  } catch (e) {

    if (e instanceof PostCallBookkeepingError) throw e;
    if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
    observeOutcome({ type: 'partial_result' });
    return partialConsultResult(sOut, e, { askerAddress, targetAddress, label, session });
  }
}

export function cmdUp(messageOverride) {
  const address = args._[0];
  if (!address) die('Usage: up <address>   (message comes from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (meta.state === 'retired' || (meta.restored_from_profile === true && meta.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6);
  requireLocalActivation(address, meta, 'up');

  const message = messageOverride !== undefined ? messageOverride : readFileSync(0, 'utf8').trim();
  if (!message) die('No message (stdin was empty).', 1);

  if (!meta.parent) {
    console.log(`[addressed to the user — "${address}" has no parent in the tree]\n${message}`);
    return { result: message, partial: false, session: null };
  }

  const session = resolveSessionFlag();
  const parent = meta.parent;
  const senderShort = shortName(address);
  const envelope = `[from: ${address} -> to: ${parent}]\n${message}`;
  // slugText: the file name describes the message, not the routing envelope in front of it.
  let out = cmdSend(parent, envelope, 'up', session, { kind: 'up', from: address, slugText: message });
  appendDialog(parent, address, parent, envelope, out.result);

  const m = out.result.match(/^ASK_SIBLING\(([^)]+)\):\s*(.+)/m);
  if (m && m[1].trim() !== senderShort) {
    const siblingShort = m[1].trim();
    const question = m[2].trim();

    if (!isSafeShortName(siblingShort)) {
      console.log(out.result);
      console.error(`[${parent} asked to consult "${siblingShort}", which isn't a valid child name — returning the reply as-is]`);
      return { ...out, session };
    }
    const siblingAddress = `${parent}/${siblingShort}`;
    if (!readMeta(siblingAddress)) {

      console.log(out.result);
      console.error(`[${parent} asked to consult a nonexistent sibling "${siblingShort}" — no such address; returning the reply as-is]`);
      return { ...out, session };
    }

    try {
      preflightSend(siblingAddress, 'main');
    } catch (e) {
      if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
      console.log(out.result);
      console.error(`[${parent} asked to consult sibling "${siblingShort}" (${siblingAddress}), but the sibling refused admission before any call: ${e.message} — returning the parent's reply as-is. Re-running up would re-pay the parent's leg; forward the reply above to its addressee manually if it is still what you need.]`);
      return { ...out, session };
    }
    try {
      // The chain of an ASK_SIBLING starts at the child that sent `up`: child, parent, sibling.
      out = consultPeer(parent, siblingAddress, siblingShort, question, 'up', session, { kind: 'ask_sibling', from: parent, origin: address });
    } catch (e) {

      if (e instanceof PostCallBookkeepingError) throw e;
      if (!(e instanceof EngineDie) || !CONSULT_PARTIAL_ADMIT_CODES.has(e.code)) throw e;
      console.log(out.result);
      console.error(`[${parent} asked to consult sibling "${siblingShort}" (${siblingAddress}), which passed its preflight but refused admission when the real wake went out (inherent race window): ${e.message} — returning the parent's reply as-is. Re-running up would re-pay the parent's leg; forward the reply above to its addressee manually if it is still what you need.]`);
      return { ...out, session };
    }
  }

  if (out.partial) {
    console.log(out.result);
    console.error(partialConsultBanner(out.partial));
    console.error(`\n[up ${address} -> ${parent} | PARTIAL — the peer's answer above was NOT processed by ${parent}]`);
    return { ...out, session };
  }
  console.log(out.result);
  console.error(`\n[up ${address} -> ${parent} | final answer above]`);
  return { ...out, session };
}

export function cmdRelay(messageOverride) {
  const address = args._[0];
  if (!address || !args.to || args.to === true) die('Usage: relay <address> --to <childShortName|contactAlias>   (question from stdin)', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  if (meta.state === 'retired' || (meta.restored_from_profile === true && meta.restored_portable_state === 'retired')) die(`Agent "${address}" is retired — cannot be woken.`, 6);
  requireLocalActivation(address, meta, 'relay');
  const toName = String(args.to);
  const contacts = meta.contacts || [];

  const childAddress = `${address}/${toName}`;
  const asChild = ((meta.children || []).includes(toName) || readMeta(childAddress)) ? childAddress : null;
  const asContact = (contacts.find((c) => c.name === toName) || {}).address || null;

  if (asChild && asContact) {
    die(`"${toName}" names BOTH a child (${asChild}) and a contact (${asContact}) of "${address}" — rename one of them before relaying. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  if (!asChild && !asContact) {
    die(`"${toName}" is neither a child nor a contact of "${address}" — relay reaches own children and contacts only. Children: ${(meta.children || []).join(', ') || '(none)'}. Contacts: ${contacts.map((c) => c.name).join(', ') || '(none)'}.`, 1);
  }
  const targetAddress = asChild || asContact;
  const question = messageOverride !== undefined ? messageOverride : readFileSync(0, 'utf8').trim();
  if (!question) die('No message (stdin was empty).', 1);

  const session = resolveSessionFlag();
  const out = consultPeer(address, targetAddress, toName, question, 'send', session, { kind: 'relay', from: address });
  if (out.partial) {
    console.log(out.result);
    console.error(partialConsultBanner(out.partial));
    console.error(`\n[relay ${address} -> ${targetAddress} | PARTIAL — the peer's answer above was NOT processed by ${address}]`);
    return { ...out, session };
  }
  console.log(out.result);
  console.error(`\n[relay ${address} -> ${targetAddress} | final answer above]`);
  return { ...out, session };
}

import { wake } from './core.js';

let commandWake = wake;
export function setCommandDeps({ wakeImpl } = {}) {
  commandWake = wakeImpl || wake;
}

// --json runs record every backend outcome here (wake's onBackendOutcome). Returns the restore function.
let outcomeSink = null;
export function setOutcomeSink(sink) {
  const previous = outcomeSink;
  outcomeSink = sink;
  return () => { outcomeSink = previous; };
}
