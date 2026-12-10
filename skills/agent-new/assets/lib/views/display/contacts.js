import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emitJson } from '../json.js';
import {
  LIMIT_FIELDS,
  EngineDie, die, MutexTimeoutError,
  parseNumberArg, parseBudgetArg, parseLimitFieldValue, parseTaskVars,
  args, sub,
  META_ROOT,
  isSafeShortName, assertValidAddress, assertValidName, caseInsensitiveNameClash, requireFlagValue,
  tasksDir, tasksDoneDir,
  metaDir, dialogPath, lockPath, writeJsonAtomic,
} from '../../foundation/state.js';
import { withConfigMutex, tokenPid, withCellMutex } from '../../coordination/locks-core.js';
import { lockEntries, rootLockGuardEntries, busyLabel, sessionBusyLabel } from '../locks-display.js';
import { readMeta, updateMeta, readConfig, writeConfig, segCount, walkMeta, stamp, runsPath, readRuns, foldFailedBirthCost } from '../../coordination/meta.js';
import { inSubtree, engineHint } from '../../foundation/state.js';
import {
  journalEntryTaints, withJournalMutex, journalEntries, warnJournalCorruption, journalCorruption,
  nodeOrphanUnknownCount, rootOrphanUnknownCount, failedBirthKnownCost, replayPendingSettlements,
  ensureJournalMigratedLocked, journalEntriesLocked, readCostJournalLocked, journalAppendLocked,
  nodeLedgerFromJournal, journalPath,
} from '../../coordination/journal.js';
import { commitCell, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected } from '../../foundation/git.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from '../../work/tasks.js';
import { sessionNew, sessionClose } from '../../lifecycle/session-lifecycle.js';

let updateMetaImpl = updateMeta;

export function setContactsDisplayDepsForTests({ updateMeta: update = updateMeta } = {}) {
  const previous = updateMetaImpl;
  updateMetaImpl = update;
  return () => { updateMetaImpl = previous; };
}

// `scope` (an agent's own node): lists only that subtree when no address is given.
export function cmdContacts({ scope = null } = {}) {
  if (sub === 'add') return contactsAdd();
  if (sub === 'remove') return contactsRemove();
  if (sub === 'list') return contactsList(scope);
  die('Usage: contacts add <address> --name <alias> --peer <peerAddress> | contacts remove <address> --name <alias> | contacts list [address] [--json]', 1);
}

// Plain metadata write: no call, no lock, no budget check. The peer must
// already exist — a contact pointing at an unborn address would strand
// every ASK suggestion at relay time.
function contactsAdd() {
  const address = args._[1];
  const name = args.name;
  const peer = args.peer;
  if (!address || typeof name !== 'string' || typeof peer !== 'string') {
    die('Usage: contacts add <address> --name <alias> --peer <peerAddress>', 1);
  }
  // Same segment rule as a session name, same choke point — the alias
  // becomes a systemPrompt line and an ASK(...)/relay --to resolution key.
  assertValidName(name, 'contact alias');
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (peer === address) die(`Cannot add "${address}" as a contact of itself — a contact is another agent.`, 1);
  if (!readMeta(peer)) die(`Cannot add contact — "${peer}" does not exist.`, 3);
  // Unique per agent, same reasoning as session names: a duplicate
  // alias would make ASK(<alias>) resolve to two different peers.
  // Checked here as a cheap preflight AND again inside updateMeta
  // below — this snapshot can be stale by the time the mutex is
  // acquired, and two concurrent `contacts add` of the same alias both
  // passing this check would both push, landing two entries for one name.
  if ((meta.contacts || []).some((c) => c.name === name)) {
    die(`Contact "${name}" already exists on "${address}" — aliases are unique per agent.`, 1);
  }
  // Also unique CASE-INSENSITIVELY (see caseInsensitiveNameClash), same
  // rule as session names: ASK(<alias>): and relay --to resolve by
  // name, and a case-variant pair is indistinguishable to a reader of
  // the systemPrompt.
  const aliasCaseClash = caseInsensitiveNameClash((meta.contacts || []).map((c) => c.name), name);
  if (aliasCaseClash) {
    die(`Contact alias "${name}" collides with existing alias "${aliasCaseClash}" on "${address}" — aliases must differ beyond case: ASK(<alias>): and relay --to resolve by name.`, 1);
  }
  let duplicate = null;
  updateMetaImpl(address, (m) => {
    m.contacts = m.contacts || [];
    if (m.contacts.some((c) => c.name === name)) { duplicate = name; return; }
    const freshCaseClash = caseInsensitiveNameClash(m.contacts.map((c) => c.name), name);
    if (freshCaseClash) { duplicate = freshCaseClash; return; }
    m.contacts.push({ name, address: peer });
  });
  if (duplicate) die(`Contact "${name}" already exists on "${address}" — aliases are unique per agent.`, 1);
  console.log(`Contact added: ${address} knows "${name}" -> ${peer}`);
  console.error(`[directional: ${peer} gets no contact back — add the reverse yourself if reach should be mutual]`);
}

function contactsRemove() {
  const address = args._[1];
  const name = args.name;
  if (!address || typeof name !== 'string') die('Usage: contacts remove <address> --name <alias>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Preflight on the snapshot; the die stays outside the cell mutex on
  // purpose (see updateMeta). The delta itself lands on a fresh passport.
  if (!(meta.contacts || []).some((c) => c.name === name)) {
    die(`Agent "${address}" has no contact "${name}" — see: ${engineHint(`contacts list ${address}`)}`, 3);
  }
  updateMetaImpl(address, (m) => {
    m.contacts = (m.contacts || []).filter((c) => c.name !== name);
  });
  console.log(`Contact removed: "${name}" no longer reachable from ${address}`);
}

// COLD read — zero backend calls, zero writes (readMeta's migration is
// read-only). Same table/column-width computation pattern as sessionList.
function contactsList(scope = null) {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta().filter((a) => !scope || inSubtree(scope, a));
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr);
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const c of meta.contacts || []) rows.push({ agent: addr, alias: c.name, peer: c.address });
  }
  // Deterministic: agent asc, then alias asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
  });
  if (args.json) { emitJson({ scope: addressArg ?? scope ?? null, contacts: rows }); return; }
  if (rows.length === 0) { console.log('(no contacts yet)'); return; }
  const head = ['agent', 'alias', 'peer'];
  const cells = rows.map((r) => [r.agent, r.alias, r.peer]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}



/// Closing half of `send --task`: moves the brief to tasks/done/,
/// appends the report from stdin, commits the cell.
///
/// The router does this, not the agent: tasks/ is read-only from the
/// agent's side, and — the substantive reason — the agent can't know
/// the half that matters most. It reports what it claims; only the
/// router knows what independent verification found and whether the
/// work was merged. Both halves in one file is the artifact worth
/// having a month later.
