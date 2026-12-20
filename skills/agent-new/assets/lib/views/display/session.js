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

export function cmdSession(subcommand = sub) {
  if (subcommand === 'list') return sessionList();
  if (subcommand === 'new') return sessionNew();
  if (subcommand === 'close') return sessionClose();
  die('Usage: session list [address] | session new <address> <name> [--from <existing-session>] [--memory] [--title "..."] [--backend <name>] [--backend-opt key=value] | session close <address> <name>', 1);
}

// COLD read — zero backend calls; the ONLY mutation allowed here is
// lockEntries()' legacy single-lock disposal.
function sessionList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr); // migration-on-read only; nothing persisted here
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const name of Object.keys(meta.sessions)) {
      const s = meta.sessions[name];
      const le = lockEntries(addr).find((x) => x.session === name);
      rows.push({
        agent: addr,
        session: name,
        title: s.title || '',
        state: s.state || 'open',
        backend: s.backend || 'claude',
        backend_opts: s.backendOpts && Object.keys(s.backendOpts).length ? s.backendOpts : null,
        calls: s.calls || 0,
        cost_usd: s.cost_usd || 0,
        last_used: s.last_used || '',
        forked_from: s.forked_from,
        lock: le ? (le.stale ? { stale: true, call: le.call } : { live: true, call: le.call }) : null,
        _label: sessionBusyLabel(addr, name),
      });
    }
  }
  // Deterministic: agent asc; 'main' first within an agent; then name asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    if ((a.session === 'main') !== (b.session === 'main')) return a.session === 'main' ? -1 : 1;
    return a.session < b.session ? -1 : a.session > b.session ? 1 : 0;
  });
  if (args.json) {
    // Built field-by-field so forked_from stays OMITTED when absent.
    emitJson({
      scope: addressArg ?? null,
      sessions: rows.map((r) => {
        const o = {
          agent: r.agent, session: r.session, title: r.title, state: r.state,
          backend: r.backend,
          calls: r.calls, cost_usd: r.cost_usd, last_used: r.last_used,
        };
        if (r.forked_from) o.forked_from = r.forked_from;
        if (r.backend_opts) o.backend_opts = r.backend_opts;
        o.lock = r.lock;
        return o;
      }),
    });
    return;
  }
  if (rows.length === 0) { console.log('(no agents yet)'); return { scope: addressArg ?? null, sessions: [] }; }
  const fmtLastUsed = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '(never)');
  const head = ['agent', 'session', 'state', 'backend', 'calls', 'cost', 'last used'];
  const cells = rows.map((r) => [
    r.agent, r.session, r.state, r.backend + (r.backend_opts ? ' ' + Object.entries(r.backend_opts).map(([k, v]) => k + '=' + v).join(' ') : ''), String(r.calls), `$${r.cost_usd.toFixed(4)}`, fmtLastUsed(r.last_used),
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  rows.forEach((r, i) => console.log(cells[i].map((v, j) => v.padEnd(w[j])).join('  ') + r._label));
  // Schema-2 safe projection: known fields only; backend_opts (private
  // backend invocation options) and lock process/run handles are excluded.
  return { scope: addressArg ?? null, sessions: rows.map((r) => ({
    agent: r.agent, session: r.session, title: r.title, state: r.state,
    backend: r.backend, calls: r.calls, cost_usd: r.cost_usd, last_used: r.last_used,
    ...(r.forked_from ? { forked_from: r.forked_from } : {}),
    lock: r.lock ? { live: r.lock.live === true, stale: r.lock.stale === true } : null,
  })) };
}


// `contacts` — the router-managed per-agent peer list. The tree is
// strictly parent/child, but real coordination graphs are many-to-many
// (two coordinators needing one specialist), which one parent per node
// can't express. Contacts overlay that: an agent may ASK anyone the
// router named for it, regardless of tree position. Router-only, same
// posture as config set/limits approve — an agent must never grant
// itself reach. Directional on purpose: giving A a contact at B says
// nothing about B; mutual reach is two explicit adds.
