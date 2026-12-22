import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EngineDie, die, preWork, dieBeforeWork, command as processCommand, sub as processSub, args as processArgs,
  COMMAND_FLAGS, GLOBAL_FLAGS, parseTaskVars, AGENTS_ROOT,
  isSafeShortName, assertValidName, requireFlagValue, resolveSessionFlag,
  tasksDir, tasksDoneDir, resolveCaller, refuseAgentOwnerCommand,
  reachOf, refuseOutOfReach, refuseOnOwnChain, engineHint,
} from '../lib/foundation/state.js';
import { readMeta, appendDialog } from '../lib/coordination/meta.js';
import { appendEvent } from '../lib/events/capture.js';
import { checkTreeFormat, refuseWakeOnOldTree } from '../lib/coordination/format.js';
import { treePath } from '../lib/work/prompts/chain.js';
import { cmdMigrate } from '../lib/views/cold/migrate.js';
import { cmdProfile } from '../lib/work/profile-export.js';
import { cmdProfileRestore } from '../lib/work/profile-restore.js';
import { cmdProfileConfigure } from '../lib/work/profile-configure.js';
import { cmdProfileUpdate } from '../lib/work/profiles/profile-update.js';
import { specialistSearch } from '../lib/views/cold/specialist.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  composeBrief, resolveTaskFile, assertNoOpenSlugClash,
} from '../lib/work/tasks.js';
import { publishTaskBrief, publishTaskFollowup } from '../lib/work/tasks/closure.js';
import { setDispatchedBrief, cmdSend, preflightSend, printSendResult, cmdUp, cmdRelay, setOutcomeSink } from '../lib/lifecycle/wake.js';
import { startDetachedRun, runDetachedChild, detachRequested } from '../lib/lifecycle/wake/detach.js';
import { cmdRunsWait, cmdRunsResult, timeoutFromFlag } from '../lib/lifecycle/wake/runs-wait.js';
import { cmdRunsCancel } from '../lib/lifecycle/wake/runs-cancel.js';
import { jsonRequested, runSendJson, parseAsks } from '../lib/views/json.js';
import { dispatchOutputFormat, helpDocument } from '../lib/foundation/backend-call/json-v2.js';
import { helpRequested, resolveHelp } from './help/help.js';
import { cmdNew } from '../lib/lifecycle/birth.js';
import { cmdDelegateArea } from '../lib/lifecycle/area/request.js';
import { cmdArea } from '../lib/lifecycle/area/decide.js';
import { cmdAreaList } from '../lib/lifecycle/area/list.js';
import { cmdAreaHandoff } from '../lib/lifecycle/area/handoff.js';
import { cmdAreaReturn } from '../lib/area-return/commands.js';
import { cmdHandoffDiagnose } from '../lib/views/cold/diagnose.js';
import { cmdMovePreview } from '../lib/views/cold/move-preview.js';
import { cmdMoveApply, cmdMoveRollback } from '../lib/views/cold/move-apply.js';
import { cmdIndex } from '../lib/coordination/meta/portable-memory/index.js';
import { cmdDoctor, cmdIntegrity } from '../lib/coordination/meta/portable-memory-integrity/index.js';
import { cmdKnowledge } from '../lib/coordination/meta/knowledge-impact/index.js';
import { cmdDecisionRecord, cmdKnowledgeMove, cmdKnowledgeWrite } from '../lib/coordination/meta/knowledge-write/index.js';
import { cmdEvents } from '../lib/events/view.js';
import { cmdRetire, cmdCompact } from '../lib/lifecycle/session-lifecycle.js';
import { cmdTaskUpdate, cmdCheckpointSave } from '../lib/work/tasks/command.js';
import { cmdRecovery } from '../lib/work/tasks/recovery/command.js';
import { cmdMcp } from './mcp/server.js';
import {
  cmdTree, cmdSubtree, cmdStatus, cmdLog, cmdCost, cmdCostAcknowledge, cmdCostUnresolved,
  cmdConfig, cmdRequestLimit, cmdLimits, cmdLocks, cmdSession, cmdContacts, cmdTask, cmdRuns,
} from '../lib/views/display.js';

const readStdin = () => readFileSync(0, 'utf8').trim();

export const defaultDispatchDeps = Object.freeze({
  readStdin, readMeta, appendDialog, setDispatchedBrief, cmdSend, preflightSend,
  printSendResult, cmdNew, cmdDelegateArea, cmdArea, cmdAreaHandoff, cmdAreaList, cmdAreaReturn, cmdUp, cmdRelay, cmdTree, cmdSubtree, cmdStatus, cmdLog, cmdCost,
  cmdCostAcknowledge, cmdCostUnresolved, cmdConfig, cmdRequestLimit, cmdLimits,
  cmdLocks, cmdSession, cmdContacts, cmdTask, cmdTaskUpdate, cmdCheckpointSave, cmdRecovery, cmdRuns, cmdEvents, cmdRetire, cmdCompact, cmdMigrate, cmdProfile, cmdSpecialist: specialistSearch,
  cmdHandoffDiagnose,
  cmdMovePreview,
  cmdIndex,
  cmdIntegrity,
  cmdDoctor,
  cmdKnowledge,
  cmdKnowledgeWrite,
  cmdKnowledgeMove,
  cmdDecisionRecord,
  cmdMcp,
  cmdMoveApply,
  cmdMoveRollback,
  writeError: (...parts) => console.error(...parts),
  eventsAppend: appendEvent,
  assertValidName, requireFlagValue, resolveSessionFlag, parseTaskVars,
  isSafeShortName, tasksDir, tasksDoneDir, withTaskMutex, writeTaskBrief: publishTaskBrief,
  composeBrief, appendTaskFollowup: publishTaskFollowup, resolveTaskFile, assertNoOpenSlugClash,
});

// Safe-event capture (#41): a task assignment (which caller, which node, which brief file)
// is journaled best-effort AFTER the brief was successfully written/read — never for a
// dispatch that died before the brief existed. appendEvent never throws and never reruns
// the operation, so a journaling failure can neither fail the dispatch nor invite a retry.
function noteTaskAssigned(deps, caller, address, brief) {
  try { deps.eventsAppend('task_assigned', { from: caller?.agent ?? null, to: address, brief, status: 'assigned' }); } catch { /* best-effort */ }
}

function taskFlagError(flags, commandName, subName, dieFn) {
  const flagLike = typeof subName === 'string' && subName.startsWith('--');
  const bareFlag = flagLike && Object.prototype.hasOwnProperty.call(flags, '');
  const subject = bareFlag
    ? `Unknown flag "${subName}"`
    : `Unknown subcommand "${flagLike ? '(missing)' : subName ?? '(missing)'}"`;
  preWork(bareFlag ? 'unknown_flag' : 'unknown_subcommand', () => dieFn(`${subject} for "${commandName}".`
    + ` Allowed: ${Object.keys(flags).map((s) => (s ? `${commandName} ${s}` : commandName)).join(', ')}.`
    + ` Syntax: ${commandName} --help`, 1));
}

/** Validate the command-level flags without invoking a command implementation. */
export function validateCommandFlags(commandName, subName, parsedArgs, {
  commandFlags = COMMAND_FLAGS, globalFlags = GLOBAL_FLAGS, readAgent = readMeta, dieFn = die,
} = {}) {
  const flagSpec = commandFlags[commandName];
  if (!flagSpec) return null;
  let scope = commandName;
  let ownFlags;
  if (Array.isArray(flagSpec)) {
    ownFlags = flagSpec;
  } else {
    const hasBare = Object.prototype.hasOwnProperty.call(flagSpec, '');
    const nested = commandName === 'task' ? parsedArgs._[0]
      : (subName === undefined && hasBare) ? ''
        : (subName !== undefined && hasBare
          && (subName.startsWith('--')
            || (!Object.prototype.hasOwnProperty.call(flagSpec, subName) && readAgent(subName)))) ? ''
          : subName;
    if (!Object.prototype.hasOwnProperty.call(flagSpec, nested)) taskFlagError(flagSpec, commandName, nested, dieFn);
    ownFlags = flagSpec[nested];
    scope = nested ? `${commandName} ${nested}` : commandName;
  }
  // #44 phase 4: `--json` selects the schema-1 diagnose document and is accepted ONLY for the
  // `diagnose` action of `area handoff` — COMMAND_FLAGS validates per verb, and `area handoff
  // status X --json` used to be silently tolerated. The action lives in `_[1]`, which the flag
  // table cannot see, so the narrowest correct gate is here at the consumption point.
  if (commandName === 'area' && subName === 'handoff' && parsedArgs.json !== undefined && parsedArgs._[1] !== 'diagnose') {
    preWork('unknown_flag', () => dieFn(`Unknown flag "--json" for "${scope}".`
      + ' Allowed: --reason, --cwd, --agents-root, --output-format. --json is accepted only for "area handoff diagnose".'
      + ' Syntax: area handoff --help', 1));
  }
  // #46: `--resume` is a first-class entry of COMMAND_FLAGS.move.apply (verb-scoped flag
  // table), so the generic unknown-flag check below refuses it on `move preview` and
  // `move rollback` — no consumption-point special case is needed any more.
  const allowed = [...ownFlags, ...globalFlags];
  const unknown = Object.keys(parsedArgs).filter((key) => key !== '_' && !allowed.includes(key));
  if (unknown.length) {
    preWork('unknown_flag', () => dieFn(`Unknown flag${unknown.length > 1 ? 's' : ''} ${unknown.map((f) => `--${f}`).join(', ')} for "${scope}".`
      + ` Allowed: ${allowed.map((f) => `--${f}`).join(', ')}. Syntax: ${scope} --help`, 1));
  }
  return { scope, ownFlags };
}

export function dispatchAskReplies(result, address, meta, deps = defaultDispatchDeps) {
  for (const { name, question } of parseAsks(result)) {
    if (name === 'parent') {
      deps.writeError(`[${address} wants to ask its parent: "${question}" — run: ${engineHint(`up ${address}`)}]`);
    } else if (!deps.isSafeShortName(name)) {
      deps.writeError(`[${address} addressed "${name}" via ASK, which isn't a valid child/contact name — nothing to run]`);
    } else if (meta.children.includes(name) || deps.readMeta(`${address}/${name}`)) {
      deps.writeError(`[${address} wants to ask its child "${name}": "${question}" — run: ${engineHint(`relay ${address} --to ${name}`)}]`);
    } else if ((meta.contacts || []).some((contact) => contact.name === name)) {
      deps.writeError(`[${address} wants to ask its contact "${name}": "${question}" — run: ${engineHint(`relay ${address} --to ${name}`)}]`);
    } else {
      deps.writeError(`[${address} addressed "${name}" via ASK, but "${name}" is neither its child, its contact, nor "parent" — nothing to run]`);
    }
  }
}

// `delegation` ({ by, chain }) is set by `delegate task`: the brief names the delegator and the
// chain, and the prompt record says so. Without it the path is exactly `send --task`.
// `detach`: the same pre-checks and brief writing, but the call runs in a detached child (wake/detach.js).
function taskDispatch(address, parsedArgs, argv, deps, caller = null, delegation = null, detach = false) {
  let message = deps.readStdin();
  const session = deps.resolveSessionFlag();
  deps.assertValidName(session);
  const briefFlags = ['task', 'task-resume', 'task-file'].filter((flag) => parsedArgs[flag] !== undefined);
  if (briefFlags.length > 1) die(`--${briefFlags.join(' / --')} are mutually exclusive: --task opens a new brief, `
    + '--task-file dispatches one `task open` already wrote, --task-resume appends a round to an open one.', 1);
  const taskSlug = deps.requireFlagValue('task', '--task requires a slug: --task <slug>');
  const taskResume = deps.requireFlagValue('task-resume', '--task-resume requires a brief name or slug: --task-resume <name-or-slug>');
  const taskFile = deps.requireFlagValue('task-file', '--task-file requires a brief name or path: --task-file <name-or-path>');
  const reason = deps.requireFlagValue('reason', '--reason requires text: --reason "<text>"');
  if ((taskSlug || taskResume) && !message) die('--task/--task-resume needs a message on stdin — refusing to bill the backend for an empty brief.', 1);

  let dispatch = message;
  let dispatchedMessage = null;
  let briefName = null; // brief file name of this dispatch, read by the prompt journal
  if (taskFile) {
    deps.preflightSend(address, session);
    if (message) die('--task-file sends the brief file itself — do not also pipe a message on stdin.\n'
      + '  another round on that brief:  --task-resume <name-or-slug>', 1);
    if (Object.keys(deps.parseTaskVars(argv)).length) {
      die('--task-var applies when a brief is CREATED (send --task / task open); the brief named by --task-file already has its preamble rendered.', 1);
    }
    const name = deps.resolveTaskFile(address, taskFile);
    const rel = `tasks/${name}`;
    dispatch = () => {
      let briefBody;
      try {
        briefBody = deps.withTaskMutex(address, () => {
          const path = join(deps.tasksDir(address), name);
          if (!existsSync(path)) {
            const donePath = join(deps.tasksDoneDir(address), name);
            if (existsSync(donePath)) throw new TaskBriefCollision(`${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
            throw new TaskBriefCollision(`${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
          }
          return readFileSync(path, 'utf8').trim();
        });
      } catch (error) {
        if (error instanceof TaskBriefCollision) die(error.message, 2);
        if (error instanceof TaskMutexBusy) die(error.message, 7);
        throw error;
      }
      deps.setDispatchedBrief(name);
      briefName = name;
      noteTaskAssigned(deps, caller, address, rel); // after the brief was actually read and confirmed
      dispatchedMessage = `${briefBody}\n\n---\n(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
      return dispatchedMessage;
    };
  } else if (taskSlug) {
    deps.preflightSend(address, session);
    deps.assertNoOpenSlugClash(address, taskSlug);
    const briefMessage = delegation
      ? `Delegated by ${delegation.by} (chain: ${delegation.chain.join(' -> ')}).\n\n${message}`
      : message;
    const body = deps.composeBrief(address, briefMessage, deps.parseTaskVars(argv));
    dispatch = () => {
      let rel;
      try { rel = deps.writeTaskBrief(address, taskSlug, body); }
      catch (error) {
        if (error instanceof TaskBriefCollision) die(error.message, 2);
        if (error instanceof TaskMutexBusy) die(error.message, 7);
        throw error;
      }
      deps.setDispatchedBrief(rel.slice('tasks/'.length));
      briefName = rel.slice('tasks/'.length);
      noteTaskAssigned(deps, caller, address, rel); // after the brief was successfully written
      dispatchedMessage = `${body}\n\n---\n(Durable copy of this brief: ${rel} — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)`;
      return dispatchedMessage;
    };
  } else if (taskResume) {
    deps.preflightSend(address, session);
    if (Object.keys(deps.parseTaskVars(argv)).length) {
      die('--task-var applies when a brief is CREATED (send --task / task open); a follow-up round carries the preamble the brief already has.', 1);
    }
    const name = deps.resolveTaskFile(address, taskResume);
    const roundBody = message;
    dispatch = () => {
      let rel, round;
      try { ({ rel, round } = deps.appendTaskFollowup(address, name, roundBody, reason || '')); }
      catch (error) {
        if (error instanceof TaskBriefCollision) die(error.message, 2);
        if (error instanceof TaskMutexBusy) die(error.message, 7);
        throw error;
      }
      deps.setDispatchedBrief(name);
      briefName = name;
      noteTaskAssigned(deps, caller, address, `tasks/${name}`); // after the follow-up was successfully appended
      dispatchedMessage = `${roundBody}\n\n---\n(Follow-up ${round} on ${rel} — the whole task, including this round, is in that one file in your own working directory.)`;
      return dispatchedMessage;
    };
  }
  const prompt = {
    kind: delegation ? 'delegate' : 'send', from: caller?.agent ?? null, caller, brief: () => briefName,
    ...(delegation ? { delegatedBy: delegation.by } : {}),
  };
  if (detach) {
    return startDetachedRun({
      address, session, dispatch, prompt, parsedArgs, caller, preflight: deps.preflightSend,
      call: delegation ? 'delegate' : 'send',
      extra: delegation ? { delegated_by: delegation.by, chain: delegation.chain } : null,
    });
  }
  const out = deps.cmdSend(address, dispatch, 'send', session, prompt);
  const meta = deps.readMeta(address);
  deps.appendDialog(address, 'router', address, dispatchedMessage !== null ? dispatchedMessage : dispatch, out.result);
  deps.printSendResult(out, address, meta, session);
  dispatchAskReplies(out.result, address, meta, deps);
  return { ...out, session };
}

// send / up / relay / delegate: with --json the command's result becomes one document (views/json.js).
// `address` is the node the document names (delegate's node is not the first operand); `extra` adds fields.
function sendLike(parsedArgs, run, { address = parsedArgs._[0] ?? null, extra = null } = {}) {
  if (!jsonRequested(parsedArgs)) return run();
  return runSendJson({ address, flags: parsedArgs, run, setOutcomeSink, extra });
}

// Who delegates: the caller's node, or the owner ("user"). The chain is the tree path from the
// delegator down to the addressee, both ends included: the nodes that carry the prompt copies.
function delegationOf(caller, address) {
  const by = caller?.agent ?? null;
  return { by: by ?? 'user', chain: address ? treePath(by, address) : [] };
}

// `delegate task <address> --task <slug>`: send --task with provenance. The reach rule is applied
// by dispatchCommand (refuseOutOfReach); the chain guard and the slug requirement are here.
function delegateDispatch(parsedArgs, argv, deps, caller, detach = false) {
  const address = parsedArgs._[1];
  if (!address) die('Usage: delegate task <address> --task <slug>   (brief body comes from stdin)', 1);
  if (!deps.requireFlagValue('task', '--task requires a slug: delegate task <address> --task <slug>')) {
    die('delegate task needs --task <slug>: the brief is written under that slug.', 1);
  }
  preWork('outside_reach', () => refuseOnOwnChain(caller, address));
  return taskDispatch(address, parsedArgs, argv, deps, caller, delegationOf(caller, address), detach);
}

// The detached child of `send --detach` / `delegate task --detach` (internal `--run-detached <run-id>`).
// Only the process that started the run sets its marker in the child's environment, so a bare
// invocation (an agent's shell included) is refused; see wake/detach.js.
function runChildOf(address, parsedArgs, deps) {
  return runDetachedChild(parsedArgs['run-detached'], {
    address,
    onAnswer: (out, meta) => dispatchAskReplies(out.result, address, meta, deps),
    awaitGo: deps.awaitGo, // undefined in production: the default poll applies
  });
}

// relay reaches a child (always below the asking node, so in reach) or a contact, which may sit
// anywhere in the tree: an agent's contact outside its reach is refused here.
function refuseRelayContact(caller, parsedArgs, deps) {
  const address = parsedArgs._[0];
  if (!caller?.agent || !address || typeof parsedArgs.to !== 'string') return;
  const contact = ((deps.readMeta(address) || {}).contacts || []).find((c) => c.name === parsedArgs.to);
  if (contact) preWork('outside_reach', () => refuseOutOfReach(caller, { verb: 'relay', address: contact.address, mode: 'strict' }));
}

// `caller` is resolved once per invocation (state/caller.js): an invalid
// AGENT_TREE_CALLER dies here for every command, and an agent is refused owner-only commands.
export function dispatchCommand(commandName, subName, parsedArgs, {
  argv = process.argv, deps: overrides = {}, validate = validateCommandFlags, caller = preWork('invalid_caller', resolveCaller),
} = {}) {
  const deps = { ...defaultDispatchDeps, ...overrides };
  validate(commandName, subName, parsedArgs, { readAgent: deps.readMeta });
  if (parsedArgs.apply !== undefined && commandName !== 'profile') die('--apply is only valid for profile export or restore.', 1);
  if (parsedArgs['confirm-root'] !== undefined && commandName !== 'profile') die('--confirm-root is only valid for profile export or restore.', 1);
  if (commandName === 'profile' && subName !== 'export' && subName !== 'restore' && parsedArgs.apply !== undefined) die('--apply is only valid for profile export or restore.', 1);
  if (commandName === 'profile' && parsedArgs['confirm-root'] !== undefined && !['export', 'restore'].includes(subName)) die('--confirm-root is only valid for profile export or restore.', 1);
  if (commandName === 'profile' && !['export', 'restore', 'configure', 'update'].includes(subName)) die('Usage: profile export|restore|configure|update ...', 1);
  preWork('owner_only', () => refuseAgentOwnerCommand(commandName, subName, parsedArgs, caller));
  const reach = reachOf(commandName, subName, parsedArgs);
  preWork(reach?.address ? 'outside_reach' : 'address_required', () => refuseOutOfReach(caller, reach));
  if (commandName === 'relay') refuseRelayContact(caller, parsedArgs, deps);
  // An agent's read without a node covers its own subtree: the command gets that scope.
  // The owner's call stays argument-free, as before.
  const scoped = caller?.agent && reach?.mode === 'read' && !reach.address ? [{ scope: caller.agent }] : [];
  switch (commandName) {
    case 'new': return deps.cmdNew();
    case 'specialist': return subName === 'search' ? deps.cmdSpecialist({ caller }) : die('Usage: specialist search <area> [--json].', 1);
    case 'send': {
      if (parsedArgs['run-detached'] !== undefined) return runChildOf(parsedArgs._[0], parsedArgs, deps);
      if (detachRequested(parsedArgs)) {
        if (!parsedArgs._[0]) die('Usage: send <address> --detach   (message comes from stdin)', 1);
        return taskDispatch(parsedArgs._[0], parsedArgs, argv, deps, caller, null, true);
      }
      return sendLike(parsedArgs, () => taskDispatch(parsedArgs._[0], parsedArgs, argv, deps, caller));
    }
    case 'delegate': {
      if (subName === 'area') return deps.cmdDelegateArea({ caller });
      const delegation = delegationOf(caller, parsedArgs._[1]);
      if (parsedArgs['run-detached'] !== undefined) return runChildOf(parsedArgs._[1], parsedArgs, deps);
      if (detachRequested(parsedArgs)) return delegateDispatch(parsedArgs, argv, deps, caller, true);
      return sendLike(parsedArgs, () => delegateDispatch(parsedArgs, argv, deps, caller),
        { address: parsedArgs._[1] ?? null, extra: { delegated_by: delegation.by, chain: delegation.chain } });
    }
    case 'up': return sendLike(parsedArgs, () => deps.cmdUp());
    case 'relay': return sendLike(parsedArgs, () => deps.cmdRelay());
    case 'tree': return deps.cmdTree(...scoped);
    case 'subtree': return deps.cmdSubtree({ caller });
    case 'status': return deps.cmdStatus();
    case 'log': return deps.cmdLog();
    case 'cost': return subName === 'acknowledge' ? deps.cmdCostAcknowledge()
      : subName === 'unresolved' ? deps.cmdCostUnresolved(...scoped) : deps.cmdCost(...scoped);
    case 'config': return deps.cmdConfig();
    case 'contacts': return deps.cmdContacts(...scoped);
    case 'request-limit': return deps.cmdRequestLimit();
    case 'limits': return deps.cmdLimits();
    case 'area': return subName === 'handoff' ? (parsedArgs._[1] === 'diagnose' ? deps.cmdHandoffDiagnose({ caller }) : deps.cmdAreaHandoff({ caller }))
      // #47: the return module enforces caller scoping itself (like handoff), so reachOf returns null for it.
      : subName === 'return' ? deps.cmdAreaReturn({ caller })
      : subName === 'list' ? deps.cmdAreaList({ caller }) : deps.cmdArea({ caller });
    case 'move': return subName === 'preview' ? deps.cmdMovePreview({ caller })
      : subName === 'apply' ? deps.cmdMoveApply({ caller })
      : subName === 'rollback' ? deps.cmdMoveRollback({ caller })
      : die('Usage: move preview <src-address> [new-parent-address] [--json]   (preview changes nothing) | move apply <src-address> [new-parent-address] [--json] [--resume] | move rollback <src-address> [--json]   (apply and rollback DO change the tree and are owner-only)', 1);
    case 'locks': return deps.cmdLocks(...scoped);
    case 'retire': return deps.cmdRetire();
    case 'compact': return deps.cmdCompact();
    case 'session': return deps.cmdSession();
    case 'task': return (Array.isArray(parsedArgs?._) && parsedArgs._[0] === 'update')
      ? deps.cmdTaskUpdate({ parsedArgs, caller })
      : deps.cmdTask();
    case 'checkpoint': return deps.cmdCheckpointSave({ parsedArgs, caller });
    case 'recovery': return deps.cmdRecovery({ parsedArgs, caller });
    case 'runs': {
      if (subName === 'wait') {
        return cmdRunsWait({ runId: parsedArgs._[1], timeoutS: timeoutFromFlag(parsedArgs.timeout), json: jsonRequested(parsedArgs), caller });
      }
      if (subName === 'result') return cmdRunsResult({ runId: parsedArgs._[1], json: jsonRequested(parsedArgs), caller });
      if (subName === 'cancel') return cmdRunsCancel({ runId: parsedArgs._[1], json: jsonRequested(parsedArgs), caller });
      if (parsedArgs.timeout !== undefined) dieBeforeWork('unknown_flag', '--timeout applies to "runs wait" only.', 1);
      return deps.cmdRuns(...scoped);
    }
    case 'events': return deps.cmdEvents(...scoped);
    case 'migrate': return deps.cmdMigrate();
    case 'index': return deps.cmdIndex({ parsedArgs });
    case 'integrity': return deps.cmdIntegrity({ parsedArgs });
    case 'doctor': return deps.cmdDoctor({ parsedArgs });
    case 'knowledge': {
      const verb = Array.isArray(parsedArgs?._) ? parsedArgs._[0] : undefined;
      if (verb === 'impact') return deps.cmdKnowledge({ parsedArgs });
      if (verb === 'move') return deps.cmdKnowledgeMove({ parsedArgs, caller });
      return deps.cmdKnowledgeWrite({ parsedArgs, caller });
    }
    case 'decision': return deps.cmdDecisionRecord({ parsedArgs, caller });
    case 'mcp': return deps.cmdMcp({ parsedArgs, dispatch, caller });
    case 'profile': return subName === 'restore' ? cmdProfileRestore(parsedArgs) : subName === 'configure' ? cmdProfileConfigure()
      : subName === 'update' ? cmdProfileUpdate({ parsedArgs, root: AGENTS_ROOT }) : deps.cmdProfile();
    // Two literals: check:artifacts reads the command list from the first.
    default: return dieBeforeWork('unknown_command', 'Commands: new, send, up, relay, delegate, area, specialist, tree, subtree, status, log, cost, config, contacts, request-limit, limits, locks, retire, compact, session, task, runs, events, migrate, move, index, integrity, doctor, knowledge, decision, profile, checkpoint, recovery, mcp' + '. Syntax: --help', 1);
  }
}

// Runs before the tree format check and caller resolution, and never runs the command.
function showHelp(commandName, parsedArgs, format) {
  const { name, text, unknown } = resolveHelp(commandName, parsedArgs);
  if (format === 'json-v2') console.log(JSON.stringify(helpDocument(name, text), null, 2));
  else if (text !== null) console.log(text);
  if (text !== null) return;
  const error = new EngineDie(`Unknown command "${unknown}". Run "help" for the list.`, 1);
  error.outputFormatV2 = format === 'json-v2';
  throw error;
}

export function dispatch({ commandName = processCommand, subName = processSub, parsedArgs = processArgs, argv = process.argv, deps = {} } = {}) {
  const format = parsedArgs['output-format'];
  // Any other format is left to the dispatcher, which refuses it before touching the tree.
  if (helpRequested(commandName, parsedArgs) && (format === undefined || format === 'json-v2')) {
    return showHelp(commandName, parsedArgs, format);
  }
  if (format === undefined) {
    (deps.checkTreeFormat ?? checkTreeFormat)(commandName);
    (deps.refuseWakeOnOldTree ?? refuseWakeOnOldTree)(commandName, subName);
    return dispatchCommand(commandName, subName, parsedArgs, { argv, deps });
  }
  return dispatchOutputFormat({ format, commandName, subName, parsedArgs, argv, deps, dispatchCommand,
    checkTreeFormat: deps.checkTreeFormat ?? checkTreeFormat,
    refuseWakeOnOldTree: deps.refuseWakeOnOldTree ?? refuseWakeOnOldTree });
}

// The stdout flush before exit matters: a --json document written just before a failure exit must not be cut off on pipes.
export function handleCliError(error, { errorWriter = console.error, exit = (code) => process.stdout.write('', () => process.exit(code)) } = {}) {
  if (!(error instanceof EngineDie)) throw error;
  if (error.message && !error.outputFormatV2) errorWriter(error.message);
  exit(error.code);
}
