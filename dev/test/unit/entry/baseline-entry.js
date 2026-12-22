// Frozen behavioral baseline of the original single-file entry point
// (git show bd7721f:skills/agent-new/assets/agent-tree.js). Only the ESM
// import block was replaced by the destructured `b` bindings; every
// statement of the original try/catch dispatch flow is kept verbatim so
// differential tests compare the real shipped logic, not a paraphrase.
export class ExitSignal extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.name = 'ExitSignal';
    this.code = code;
  }
}

export function runBaseline(b) {
  const {
    EngineDie, die, command, sub, args, COMMAND_FLAGS, GLOBAL_FLAGS, parseTaskVars,
    isSafeShortName, assertValidName, requireFlagValue, resolveSessionFlag,
    tasksDir, tasksDoneDir, readMeta, appendDialog,
    TaskBriefCollision, TaskMutexBusy, withTaskMutex,
    writeTaskBrief, composeBrief, appendTaskFollowup, resolveTaskFile, assertNoOpenSlugClash,
    setDispatchedBrief, cmdSend, preflightSend, printSendResult, cmdUp, cmdRelay,
    cmdNew, cmdRetire, cmdCompact,
    cmdTree, cmdStatus, cmdLog, cmdCost, cmdCostAcknowledge, cmdCostUnresolved,
    cmdConfig, cmdRequestLimit, cmdLimits, cmdLocks, cmdSession, cmdContacts, cmdTask, cmdRuns,
    readFileSync, existsSync, join, console, process, engineHint,
  } = b;
  try {
    const flagSpec = COMMAND_FLAGS[command];
    if (flagSpec) {
      let scope = command;
      let ownFlags;
      if (Array.isArray(flagSpec)) {
        ownFlags = flagSpec;
      } else {
        const hasBare = Object.prototype.hasOwnProperty.call(flagSpec, '');
        const subName = command === 'task' ? args._[0]
          : (sub === undefined && hasBare) ? ''
          : (sub !== undefined && hasBare
            && (sub.startsWith('--') || (!Object.prototype.hasOwnProperty.call(flagSpec, sub) && readMeta(sub)))) ? '' : sub;
        if (!Object.prototype.hasOwnProperty.call(flagSpec, subName)) {
          const subject = typeof subName === 'string' && subName.startsWith('--')
            ? `Unknown flag "${subName}"`
            : `Unknown subcommand "${subName ?? '(missing)'}"`;
          die(`${subject} for "${command}".`
            + ` Allowed: ${Object.keys(flagSpec).map((s) => (s ? `${command} ${s}` : command)).join(', ')}.`
            + ` Syntax: ${command} --help`, 1);
        }
        ownFlags = flagSpec[subName];
        scope = subName ? `${command} ${subName}` : command;
      }
      const allowed = [...ownFlags, ...GLOBAL_FLAGS];
      const unknown = Object.keys(args).filter((k) => k !== '_' && !allowed.includes(k));
      if (unknown.length) {
        die(`Unknown flag${unknown.length > 1 ? 's' : ''} ${unknown.map((f) => `--${f}`).join(', ')} for "${scope}".`
          + ` Allowed: ${allowed.map((f) => `--${f}`).join(', ')}. Syntax: ${scope} --help`, 1);
      }
    }
    switch (command) {
      case 'new': cmdNew(); break;
      case 'send': {
        const address = args._[0];
        let message = readFileSync(0, 'utf8').trim();
        const session = resolveSessionFlag();
        assertValidName(session);
        let dispatch = message;
        let dispatchedMessage = null;
        const briefFlags = ['task', 'task-resume', 'task-file'].filter((f) => args[f] !== undefined);
        if (briefFlags.length > 1) {
          die(`--${briefFlags.join(' / --')} are mutually exclusive: --task opens a new brief, `
            + '--task-file dispatches one `task open` already wrote, --task-resume appends a round to an open one.', 1);
        }
        const taskSlug = requireFlagValue('task', '--task requires a slug: --task <slug>');
        const taskResume = requireFlagValue('task-resume', '--task-resume requires a brief name or slug: --task-resume <name-or-slug>');
        const taskFile = requireFlagValue('task-file', '--task-file requires a brief name or path: --task-file <name-or-path>');
        const reason = requireFlagValue('reason', '--reason requires text: --reason "<text>"');
        if ((taskSlug || taskResume) && !message) {
          die('--task/--task-resume needs a message on stdin — refusing to bill the backend for an empty brief.', 1);
        }
        if (taskFile) {
          preflightSend(address, session);
          if (message) {
            die('--task-file sends the brief file itself — do not also pipe a message on stdin.\n'
              + '  another round on that brief:  --task-resume <name-or-slug>', 1);
          }
          if (Object.keys(parseTaskVars(process.argv)).length) {
            die('--task-var applies when a brief is CREATED (send --task / task open); the brief named by --task-file already has its preamble rendered.', 1);
          }
          const name = resolveTaskFile(address, taskFile);
          const rel = `tasks/${name}`;
          dispatch = () => {
            let briefBody;
            try {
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
          assertNoOpenSlugClash(address, taskSlug);
          const body = composeBrief(address, message, parseTaskVars(process.argv));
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
          if (Object.keys(parseTaskVars(process.argv)).length) {
            die('--task-var applies when a brief is CREATED (send --task / task open); a follow-up round carries the preamble the brief already has.', 1);
          }
          const name = resolveTaskFile(address, taskResume);
          const roundBody = message;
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
        appendDialog(address, 'router', address, dispatchedMessage !== null ? dispatchedMessage : dispatch, out.result);
        printSendResult(out, address, meta, session);
        for (const m of out.result.matchAll(/^ASK(?:_SIBLING)?\(([^)]+)\):\s*(.+)$/gm)) {
          const name = m[1].trim();
          const question = m[2].trim();
          if (name === 'parent') {
            console.error(`[${address} wants to ask its parent: "${question}" — run: ${engineHint(`up ${address}`)}]`);
          } else if (!isSafeShortName(name)) {
            console.error(`[${address} addressed "${name}" via ASK, which isn't a valid child/contact name — nothing to run]`);
          } else if (meta.children.includes(name) || readMeta(`${address}/${name}`)) {
            console.error(`[${address} wants to ask its child "${name}": "${question}" — run: ${engineHint(`relay ${address} --to ${name}`)}]`);
          } else if ((meta.contacts || []).some((c) => c.name === name)) {
            console.error(`[${address} wants to ask its contact "${name}": "${question}" — run: ${engineHint(`relay ${address} --to ${name}`)}]`);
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
        die('Commands: new, send, up, relay, delegate, area, specialist, tree, subtree, status, log, cost, config, contacts, request-limit, limits, locks, retire, compact, session, task, runs, events, migrate, move, index, integrity, doctor, knowledge, decision, profile, checkpoint, recovery, mcp. Syntax: --help', 1);
    }
  } catch (e) {
    if (e instanceof EngineDie) {
      if (e.message) console.error(e.message);
      process.exit(e.code);
    }
    throw e;
  }
}
