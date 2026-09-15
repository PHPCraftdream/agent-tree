#!/usr/bin/env node
// agent-tree.js — persistent, cache-cheap sub-agent tree, backend-agnostic
// (docs/plan-agent-tree.md §19). Prototype: keliya.js in the Neshama project.
//
// Design: docs/plan-agent-tree.md (repo `agents`, not this one) —
// architecture, invariants, and the reasoning behind every boundary below.
//
// Scope: agents DO have Bash — they need it to build, test and record
// their own work. The measured permission model is in backends/claude.js;
// what actually holds is that the subprocess cwd IS the cell and _meta/
// is denied there. Two actions stay the router's: invoking this engine,
// and `git push` (backend guard rails plus system-prompt policy). Every
// command below is router-issued. Recursive self-spawning of nodes (plan
// §7.1) is out of scope.
//
// Layout — two directories under one root, deliberately not merged:
//   <project>/.agents/<address>/charter.md        agent-writable contract + children map
//   <project>/.agents/<address>/notes/            agent-writable working notes
//   <project>/.agents/<address>/preamble.md       standing dispatch rules mixed into every new brief (falls back to _meta/preamble.md)
//   <project>/.agents/<address>/tasks/            open briefs written FOR the agent (send --task, grown by --task-resume), read-only to it
//   <project>/.agents/<address>/tasks/done/       closed briefs plus their reports (task done), same read-only rule
//   <project>/.agents/_meta/<address>/passport.json   sessions map, model, limits, contacts, ledger
//   <project>/.agents/_meta/<address>/dialog.md       append-only log
//   <project>/.agents/_meta/<address>/runs.jsonl      append-only start/end ledger of backend calls (`runs`)
//   <project>/.agents/_meta/cost-journal.jsonl  append-only MONEY ledger: an intent/settlement record pair per billed backend call — what subtreeCost()/subtreeHasUnknownCost() read
//   <project>/.agents/_meta/<address>/locks/<session>.json   transient, per-session — engine-written while a call is in flight
//   <project>/.agents/_meta/config.json                session-wide default limits
//
// The root is per-project — a sibling of the project's .claude/ — not a
// global registry. Global (~/.agents) was tried and reverted: the name
// was already an unrelated skill's asset directory. A per-project root
// can't collide.
//
// The subprocess cwd is ALWAYS the cell (.agents/<address>/), never the
// whole tree: that makes the write boundary a DIRECTORY boundary
// (portable across backends, plan §18-19) rather than a per-file glob
// only claude supports. dialog.md/passport sit under _meta/, outside
// that view whatever the backend. Real project work happens via
// --add-dir, kept separate from cwd so the split stays clean.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  EngineDie, die,
  command, sub, args, COMMAND_FLAGS, GLOBAL_FLAGS,
  parseTaskVars,
  isSafeShortName, assertValidName, requireFlagValue, resolveSessionFlag,
  tasksDir, tasksDoneDir,
} from './lib/state.js';
import { readMeta, appendDialog } from './lib/meta.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBrief, composeBrief, appendTaskFollowup, resolveTaskFile, assertNoOpenSlugClash,
} from './lib/tasks.js';
import { setDispatchedBrief, cmdSend, preflightSend, printSendResult, cmdUp, cmdRelay } from './lib/wake.js';
import { cmdNew } from './lib/birth.js';
import { cmdRetire, cmdCompact } from './lib/session-lifecycle.js';
import {
  cmdTree, cmdStatus, cmdLog, cmdCost, cmdCostAcknowledge, cmdCostUnresolved,
  cmdConfig, cmdRequestLimit, cmdLimits, cmdLocks, cmdSession, cmdContacts, cmdTask, cmdRuns,
} from './lib/display.js';










try {
  const flagSpec = COMMAND_FLAGS[command];
  if (flagSpec) {
    let scope = command;
    let ownFlags;
    if (Array.isArray(flagSpec)) {
      ownFlags = flagSpec;
    } else {
      // `task` reads its subcommand from args._[0]; every other nested
      // command reads process.argv[3] — the same token either way, but
      // each lookup stays paired with how its own handler dispatches.
      // hasOwnProperty (not a bare index) so `config constructor` /
      // `config __proto__` can't slip past via Object.prototype. A
      // command with a '' entry (cost) is valid with NO subcommand,
      // where argv[3] is undefined — map that to '' for the lookup;
      // commands without a '' key keep refusing a missing subcommand
      // exactly as before. DEVIATION (see report): the bare form may
      // still carry a POSITIONAL (bare `cost <address>` — cmdCost's
      // optional root), so an unrecognised argv[3] that names an
      // EXISTING agent falls back to '' too; only a token that's
      // neither a known subcommand nor a live address dies.
      const hasBare = Object.prototype.hasOwnProperty.call(flagSpec, '');
      const subName = command === 'task' ? args._[0]
        : (sub === undefined && hasBare) ? ''
        : (sub !== undefined && hasBare
          && (sub.startsWith('--') || (!Object.prototype.hasOwnProperty.call(flagSpec, sub) && readMeta(sub)))) ? '' : sub;
      if (!Object.prototype.hasOwnProperty.call(flagSpec, subName)) {
        // A misspelled or misplaced FLAG (e.g. `cost --json`, where --json
        // lands in argv[3]) reads as a flag problem, not a subcommand one.
        const subject = typeof subName === 'string' && subName.startsWith('--')
          ? `Unknown flag "${subName}"`
          : `Unknown subcommand "${subName ?? '(missing)'}"`;
        die(`${subject} for "${command}".`
          + ` Allowed: ${Object.keys(flagSpec).map((s) => (s ? `${command} ${s}` : command)).join(', ')}.`, 1);
      }
      ownFlags = flagSpec[subName];
      scope = subName ? `${command} ${subName}` : command;
    }
    const allowed = [...ownFlags, ...GLOBAL_FLAGS];
    const unknown = Object.keys(args).filter((k) => k !== '_' && !allowed.includes(k));
    if (unknown.length) {
      die(`Unknown flag${unknown.length > 1 ? 's' : ''} ${unknown.map((f) => `--${f}`).join(', ')} for "${scope}".`
        + ` Allowed: ${allowed.map((f) => `--${f}`).join(', ')}.`, 1);
    }
  }
  switch (command) {
    case 'new': cmdNew(); break;
    case 'send': {
      const address = args._[0];
      let message = readFileSync(0, 'utf8').trim();
      const session = resolveSessionFlag();
      // Validated up front — before any --task branch below writes a
      // brief to disk — so an unsafe name (e.g. "__proto__") fails fast
      // instead of stranding a phantom brief that cmdSend's own later
      // check would reject.
      assertValidName(session);
      // --task opens a new brief; --task-resume appends a round to an
      // existing one; --task-file dispatches one `task open` wrote
      // earlier. The writing happens BEFORE the backend call — so the
      // record survives a turn that dies mid-flight, exactly when it
      // matters most, and exactly the situation that produced the
      // follow-up in the first place — but AFTER wake()'s admission
      // checks: each branch below hands cmdSend a THUNK, which wake()
      // invokes inside its protected window (lock held, state freshly
      // confirmed, budget gate open). A refused dispatch therefore
      // leaves no brief behind, since nothing below runs until wake()
      // says the dispatch will actually go out. Pure lookups that only
      // decide WHICH file would be touched (resolveTaskFile,
      // assertNoOpenSlugClash, composeBrief) stay eager — they write
      // nothing, and dying early on a typo'd slug is the cheaper failure.
      //
      // What the backend will receive: the stdin text itself for a
      // plain send, or — for the three brief branches below — a THUNK
      // that wake() invokes at the moment of admission. `message` above
      // stays the raw stdin text; the branches never reassign it.
      let dispatch = message;
      let dispatchedMessage = null;

      // A bare `--task`/`--task-resume` parses as `true` (see
      // parseArgs), which would otherwise create a brief literally
      // named "true" or resolve against the string "true" — the same
      // guard resolveSessionFlag applies to --session.
      const briefFlags = ['task', 'task-resume', 'task-file'].filter((f) => args[f] !== undefined);
      if (briefFlags.length > 1) {
        die(`--${briefFlags.join(' / --')} are mutually exclusive: --task opens a new brief, `
          + '--task-file dispatches one `task open` already wrote, --task-resume appends a round to an open one.', 1);
      }
      const taskSlug = requireFlagValue('task', '--task requires a slug: --task <slug>');
      const taskResume = requireFlagValue('task-resume', '--task-resume requires a brief name or slug: --task-resume <name-or-slug>');
      const taskFile = requireFlagValue('task-file', '--task-file requires a brief name or path: --task-file <name-or-path>');
      const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"');
      // Refuse BEFORE any brief is written or the backend is called: an
      // empty stdin with --task used to still create a one-newline
      // brief and bill the call for it (reproduced), and --task-resume
      // the same but worse — it appends an empty "## Follow-up N"
      // section onto a brief meant to stay a durable record.
      // --task-file is exempt: its message comes from the file already
      // on disk, not from this stdin read (stdin must be EMPTY there).
      if ((taskSlug || taskResume) && !message) {
        die('--task/--task-resume needs a message on stdin — refusing to bill the backend for an empty brief.', 1);
      }
      if (taskFile) {
        preflightSend(address, session);
        // The brief IS the message — composed, preamble included, when
        // `task open` wrote it. A second message on stdin is ambiguous:
        // the file, the text, or both, in which order? Refusing names
        // the command that does mean "more to say on this brief".
        if (message) {
          die('--task-file sends the brief file itself — do not also pipe a message on stdin.\n'
            + '  another round on that brief:  --task-resume <name-or-slug>', 1);
        }
        if (Object.keys(parseTaskVars(process.argv)).length) {
          die('--task-var applies when a brief is CREATED (send --task / task open); the brief named by --task-file already has its preamble rendered.', 1);
        }
        // Pure lookup — decides WHICH file the dispatch reads, writes
        // nothing. It may still die (ambiguous slug, nothing open),
        // which is fine eager: a refusal here leaves nothing behind.
        const name = resolveTaskFile(address, taskFile);
        const rel = `tasks/${name}`;
        // The read itself is the dispatch's payload, so it moves into
        // the thunk: the file is read, and dispatchedBrief recorded,
        // only once wake() has admitted the dispatch — at the exact
        // point the backend is about to be called.
        // TaskBriefCollision/TaskMutexBusy are converted to die() (an
        // EngineDie) INSIDE the thunk, so wake() stays generic.
        dispatch = () => {
          let briefBody;
          try {
            // Same mutex as writeTaskBrief/appendTaskFollowup/task-done:
            // resolveTaskFile() ran cold, before this — a concurrent
            // `task done` moving the file in that window used to make
            // this a raw, unhandled ENOENT.
            briefBody = withTaskMutex(address, () => {
              const path = join(tasksDir(address), name);
              if (!existsSync(path)) {
                const donePath = join(tasksDoneDir(address), name);
                if (existsSync(donePath)) {
                  throw new TaskBriefCollision(`${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
                }
                throw new TaskBriefCollision(`${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
              }
              return readFileSync(path, 'utf8').trim();
            });
          } catch (e) {
            if (e instanceof TaskBriefCollision) die(e.message, 2);
            if (e instanceof TaskMutexBusy) die(e.message, 7);
            throw e;
          }
          setDispatchedBrief(name);
          dispatchedMessage = `${briefBody}\n\n---\n`
            + `(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
          return dispatchedMessage;
        };
      } else if (taskSlug) {
        preflightSend(address, session);
        // Pure lookup (an open brief containing this slug is a naming
        // clash), writes nothing — eager is fine; the write itself is
        // what defers.
        assertNoOpenSlugClash(address, taskSlug);
        // composeBrief is pure compute (reads preamble text; may refuse
        // a --task-var mismatch) — eager, so a bad preamble dies before
        // the budget-mutex wait, not inside wake().
        const body = composeBrief(address, message, parseTaskVars(process.argv));
        // THE write (writeTaskBrief) moves into the thunk: before this
        // order change, a dispatch refused by wake()'s own checks — a
        // lock taken in the meantime, a retire that landed after the
        // cold read, budget exhausted behind a slow sibling call — had
        // already written the brief and stranded it open in tasks/ forever.
        dispatch = () => {
          let rel;
          try {
            rel = writeTaskBrief(address, taskSlug, body);
          } catch (e) {
            if (e instanceof TaskBriefCollision) die(e.message, 2);
            if (e instanceof TaskMutexBusy) die(e.message, 7);
            throw e;
          }
          setDispatchedBrief(rel.slice('tasks/'.length));
          dispatchedMessage = `${body}\n\n---\n(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
          return dispatchedMessage;
        };
      } else if (taskResume) {
        preflightSend(address, session);
        // Same refusal as the --task-file branch: the preamble,
        // variables already substituted, belongs to round 1 and isn't
        // repeated. Ignoring the flag would send a follow-up missing
        // rules the router believed it attached — and follow-ups go out
        // in a hurry, right after something went wrong.
        if (Object.keys(parseTaskVars(process.argv)).length) {
          die('--task-var applies when a brief is CREATED (send --task / task open); a follow-up round carries the preamble the brief already has.', 1);
        }
        // Pure lookup — same reasoning as the --task-file branch.
        const name = resolveTaskFile(address, taskResume);
        // Capture the stdin text BEFORE the closure below runs:
        // `message` is the round's body, and the thunk must append
        // THAT, not itself.
        const roundBody = message;
        // The APPEND (appendTaskFollowup) is the mutation: inside the thunk,
        // on the same terms as the other two branches.
        dispatch = () => {
          let rel, round;
          try {
            ({ rel, round } = appendTaskFollowup(address, name, roundBody, reason || ''));
          } catch (e) {
            if (e instanceof TaskBriefCollision) die(e.message, 2);
            if (e instanceof TaskMutexBusy) die(e.message, 7);
            throw e;
          }
          setDispatchedBrief(name);
          dispatchedMessage = `${roundBody}\n\n---\n(Follow-up ${round} on ${rel} — the whole task, including this round, is in that one file in your own working directory.)`;
          return dispatchedMessage;
        };
      }
      const out = cmdSend(address, dispatch, 'send', session);
      const meta = readMeta(address);
      // Log what the backend ACTUALLY received: the thunk's product for
      // the brief branches (the thunk itself must never re-run — its
      // work is not idempotent), the stdin text for a plain send.
      appendDialog(address, 'router', address, dispatchedMessage !== null ? dispatchedMessage : dispatch, out.result);
      printSendResult(out, address, meta, session);
      // Anchored to line starts: unanchored, it fires on a node merely
      // quoting the protocol in prose (the up-side regex had that bug;
      // fixed there too).
      for (const m of out.result.matchAll(/^ASK(?:_SIBLING)?\(([^)]+)\):\s*(.+)$/gm)) {
        const name = m[1].trim();
        const question = m[2].trim();
        if (name === 'parent') {
          console.error(`[${address} wants to ask its parent: "${question}" — run: node agent-tree.js up ${address}]`);
        } else if (!isSafeShortName(name)) {
          // Validated before ever building an address from it:
          // readMeta() below dies (an EngineDie aborting the command)
          // on an unsafe address, which would crash this
          // otherwise-already-successful command instead of just
          // noting the reply addressed an invalid target.
          console.error(`[${address} addressed "${name}" via ASK, which isn't a valid child/contact name — nothing to run]`);
        } else if (meta.children.includes(name) || readMeta(`${address}/${name}`)) {
          console.error(`[${address} wants to ask its child "${name}": "${question}" — run: node agent-tree.js relay ${address} --to ${name}]`);
        } else if ((meta.contacts || []).some((c) => c.name === name)) {
          console.error(`[${address} wants to ask its contact "${name}": "${question}" — run: node agent-tree.js relay ${address} --to ${name}]`);
        } else {
          console.error(`[${address} addressed "${name}" via ASK, but "${name}" is neither its child, its contact, nor "parent" — nothing to run]`);
        }
      }
      break;
    }
    case 'up': cmdUp(); break;
    case 'relay': cmdRelay(); break;
    case 'tree': cmdTree(); break;
    case 'status': cmdStatus(); break;
    case 'log': cmdLog(); break;
    case 'cost': if (sub === 'acknowledge') cmdCostAcknowledge(); else if (sub === 'unresolved') cmdCostUnresolved(); else cmdCost(); break;
    case 'config': cmdConfig(); break;
    case 'contacts': cmdContacts(); break;
    case 'request-limit': cmdRequestLimit(); break;
    case 'limits': cmdLimits(); break;
    case 'locks': cmdLocks(); break;
    case 'retire': cmdRetire(); break;
    case 'compact': cmdCompact(); break;
    case 'session': cmdSession(); break;
    case 'task': cmdTask(); break;
    case 'runs': cmdRuns(); break;
    default:
      die('Commands: new, send, up, relay, tree, status, log, cost, config, contacts, request-limit, limits, locks, retire, compact, session, task, runs', 1);
  }
} catch (e) {
  if (e instanceof EngineDie) {
    if (e.message) console.error(e.message);
    process.exit(e.code);
  }
  throw e; // a genuine bug, not a deliberate die() — let it crash loud with a real stack trace, do not swallow it
}
