import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  EngineDie, die, COMMAND_FLAGS, GLOBAL_FLAGS, parseArgs, parseTaskVars, isSafeShortName, assertValidName, engineHint,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { TaskBriefCollision, TaskMutexBusy } from '../../../../skills/agent-new/assets/lib/work/tasks.js';
import { dispatchCommand } from '../../../../skills/agent-new/assets/commands/dispatch.js';
import { ExitSignal, runBaseline } from './baseline-entry.js';

// Differential harness: the frozen bd7721f entry block (runBaseline) and the
// current dispatchCommand run the SAME scenario against the SAME deterministic
// doubles; any observable divergence in effect trace, stdout, stderr, or exit
// outcome is a parity regression.
function makeWorld(scenario) {
  const trace = [];
  const stdout = [];
  const stderr = [];
  const argv = scenario.argv;
  const parsed = parseArgs(argv.slice(3));
  const root = mkdtempSync(join(tmpdir(), 'dispatch-parity-'));
  for (const [rel, content] of Object.entries(scenario.files || {})) {
    mkdirSync(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  const metaMap = scenario.metaMap || {};
  const defaultMeta = () => ({ children: ['kid'], contacts: [{ name: 'peer' }] });
  const readMeta = (address) => {
    trace.push(['readMeta', address]);
    if (address in metaMap) return metaMap[address];
    return address === 'root' || address === 'root/kid' ? defaultMeta() : null;
  };
  const readStdin = () => {
    trace.push(['stdin']);
    if (scenario.stdinThrows) throw new Error('stdin boom');
    return (scenario.stdin ?? 'msg').trim();
  };
  const resolveSessionFlag = () => {
    trace.push(['sessionResolve']);
    if (parsed.session === undefined) return 'main';
    if (parsed.session === true) die('--session requires a name: --session <name>', 1);
    return String(parsed.session);
  };
  const assertValidSessionName = (name) => {
    trace.push(['sessionValidate', name]);
    assertValidName(name);
  };
  const requireFlagValue = (key, usage) => {
    trace.push(['require', key]);
    const v = parsed[key];
    if (v === undefined) return undefined;
    if (v === true || String(v).trim() === '') die(usage, 1);
    return String(v);
  };
  const cmdSend = (address, payload, kind = 'send', session = 'main') => {
    if (!address) die('Usage: send <address>   (message comes from stdin)', 1);
    const meta = readMeta(address);
    if (!meta) die(`Agent "${address}" not found.`, 3);
    if (meta.state === 'retired') die(`Agent "${address}" is retired — cannot be woken.`, 6);
    assertValidSessionName(session);
    const message = payload !== undefined ? payload : readStdin();
    if (!message) die('No message (stdin was empty).', 1);
    if (scenario.refuseSend) die('refused before admission', 4);
    const messageText = typeof message === 'function' ? message() : message;
    trace.push(['send', address, messageText, kind, session]);
    return { result: scenario.reply ?? 'done', sessionId: 's1', costUsd: 0.01, costAvailable: true };
  };
  const handler = (name) => (...args) => {
    trace.push([name, ...args]);
    if (scenario[`${name}Dies`]) die(scenario[`${name}Dies`][0], scenario[`${name}Dies`][1]);
    if (scenario[`${name}Bug`]) throw new Error(`${name} bug`);
    return undefined;
  };
  const cmd = {};
  for (const name of ['cmdNew', 'cmdUp', 'cmdRelay', 'cmdTree', 'cmdStatus', 'cmdLog', 'cmdCost',
    'cmdCostAcknowledge', 'cmdCostUnresolved', 'cmdConfig', 'cmdRequestLimit', 'cmdLimits',
    'cmdLocks', 'cmdSession', 'cmdContacts', 'cmdTask', 'cmdRuns', 'cmdRetire', 'cmdCompact']) {
    cmd[name] = handler(name);
  }
  const tasksDir = () => join(root, 'tasks');
  const tasksDoneDir = () => join(root, 'tasks', 'done');
  const withTaskMutex = (address, fn) => {
    trace.push(['mutex', address]);
    if (scenario.mutexBusy) throw new TaskMutexBusy('mutex busy');
    if (scenario.mutexBug) throw new Error('mutex bug');
    return fn();
  };
  const writeTaskBrief = (address, slug, body) => {
    trace.push(['write', address, slug, body]);
    if (scenario.writeCollision) throw new TaskBriefCollision('brief collision');
    if (scenario.writeBusy) throw new TaskMutexBusy('brief busy');
    if (scenario.writeBug) throw new Error('write bug');
    return 'tasks/slug.md';
  };
  const appendTaskFollowup = (address, name, body, reason) => {
    trace.push(['append', address, name, body, reason]);
    if (scenario.appendCollision) throw new TaskBriefCollision('append collision');
    if (scenario.appendBusy) throw new TaskMutexBusy('append busy');
    if (scenario.appendBug) throw new Error('append bug');
    return { rel: 'tasks/slug.md', round: 2 };
  };
  const resolveTaskFile = (address, flagValue) => { trace.push(['resolveFile', address, flagValue]); return 'slug.md'; };
  const composeBrief = (address, message, vars) => { trace.push(['compose', address, message, Object.keys(vars)]); return 'brief'; };
  const assertNoOpenSlugClash = (address, slug) => trace.push(['clash', address, slug]);
  const setDispatchedBrief = (name) => trace.push(['brief', name]);
  const appendDialog = (from, to, cell, message, result) => trace.push(['dialog', from, to, cell, message, result]);
  const preflightSend = (address, session) => {
    trace.push(['preflight', address, session]);
    if (scenario.preflightDies) die('preflight refused', 6);
  };
  const printSendResult = (out, address, meta, session) => {
    trace.push(['print', out.result, address, session]);
    stdout.push(out.result);
  };
  const bindings = {
    EngineDie, die, engineHint, command: argv[2], sub: argv[3], args: parsed,
    COMMAND_FLAGS, GLOBAL_FLAGS, parseTaskVars, isSafeShortName,
    assertValidName: assertValidSessionName, requireFlagValue, resolveSessionFlag,
    tasksDir, tasksDoneDir, readMeta, appendDialog, TaskBriefCollision, TaskMutexBusy,
    withTaskMutex, writeTaskBrief, composeBrief, appendTaskFollowup, resolveTaskFile,
    assertNoOpenSlugClash, setDispatchedBrief, cmdSend, preflightSend, printSendResult,
    cmdUp: cmd.cmdUp, cmdRelay: cmd.cmdRelay, cmdNew: cmd.cmdNew, cmdRetire: cmd.cmdRetire,
    cmdCompact: cmd.cmdCompact, cmdTree: cmd.cmdTree, cmdStatus: cmd.cmdStatus,
    cmdLog: cmd.cmdLog, cmdCost: cmd.cmdCost, cmdCostAcknowledge: cmd.cmdCostAcknowledge,
    cmdCostUnresolved: cmd.cmdCostUnresolved, cmdConfig: cmd.cmdConfig,
    cmdRequestLimit: cmd.cmdRequestLimit, cmdLimits: cmd.cmdLimits, cmdLocks: cmd.cmdLocks,
    cmdSession: cmd.cmdSession, cmdContacts: cmd.cmdContacts, cmdTask: cmd.cmdTask,
    cmdRuns: cmd.cmdRuns,
    readFileSync: (fd, encoding) => (fd === 0 ? readStdin() : readFileSync(fd, encoding)),
    existsSync, join,
    console: { error: (...parts) => stderr.push(parts.join(' ')), log: (...parts) => stdout.push(parts.join(' ')) },
    process: { argv, exit: (code) => { throw new ExitSignal(code); } },
  };
  const deps = {
    readStdin, readMeta, appendDialog, setDispatchedBrief, cmdSend, preflightSend, printSendResult,
    ...cmd, writeError: (line) => stderr.push(line),
    assertValidName: assertValidSessionName, requireFlagValue, resolveSessionFlag,
    parseTaskVars, isSafeShortName, tasksDir, tasksDoneDir, withTaskMutex, writeTaskBrief,
    composeBrief, appendTaskFollowup, resolveTaskFile, assertNoOpenSlugClash,
  };
  return { argv, parsed, bindings, deps, trace, stdout, stderr, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function runOne(scenario, side) {
  const world = makeWorld(scenario);
  let outcome;
  try {
    if (side === 'baseline') runBaseline(world.bindings);
    else dispatchCommand(world.argv[2], world.argv[3], world.parsed, { argv: scenario.argv, deps: world.deps });
    outcome = { ok: true };
  } catch (error) {
    if (error instanceof EngineDie) {
      if (error.message) world.stderr.push(error.message);
      outcome = { exit: error.code };
    } else if (error instanceof ExitSignal) {
      outcome = { exit: error.code };
    } else {
      outcome = { crash: error.message };
    }
  }
  world.cleanup();
  return { world, outcome };
}

function runBoth(scenario) {
  const baseline = runOne(scenario, 'baseline');
  const current = runOne(scenario, 'current');
  assert.deepEqual(current.world.trace, baseline.world.trace, `trace: ${scenario.name}`);
  assert.deepEqual(current.world.stdout, baseline.world.stdout, `stdout: ${scenario.name}`);
  assert.deepEqual(current.world.stderr, baseline.world.stderr, `stderr: ${scenario.name}`);
  assert.deepEqual(current.outcome, baseline.outcome, `outcome: ${scenario.name}`);
  return { baseline, current };
}

const A = ['node', 'agent-tree.js'];
const scenarios = [
  { name: 'routes tree', argv: [...A, 'tree'] },
  { name: 'routes status', argv: [...A, 'status'] },
  { name: 'routes log --n', argv: [...A, 'log', '--n', '5'] },
  { name: 'routes runs --json --n', argv: [...A, 'runs', '--json', '--n', '3'] },
  { name: 'routes new with flags', argv: [...A, 'new', 'x', '--budget', '5', '--backend', 'b'] },
  { name: 'routes retire', argv: [...A, 'retire'] },
  { name: 'routes compact --session', argv: [...A, 'compact', 'x', '--session', 's'] },
  { name: 'routes request-limit', argv: [...A, 'request-limit', 'x', '--field', 'depth_max', '--value', '2', '--reason', 'growth'] },
  { name: 'routes config get', argv: [...A, 'config', 'get'] },
  { name: 'routes config set --depth-max', argv: [...A, 'config', 'set', 'x', '--depth-max', '4'] },
  { name: 'routes contacts add', argv: [...A, 'contacts', 'add', '--name', 'ally', '--peer', 'x'] },
  { name: 'routes contacts list --json', argv: [...A, 'contacts', 'list', '--json'] },
  { name: 'routes limits approve', argv: [...A, 'limits', 'approve', 'x', '--field', 'depth_max', '--value', '2'] },
  { name: 'routes locks list --json', argv: [...A, 'locks', 'list', '--json'] },
  { name: 'routes locks release --force', argv: [...A, 'locks', 'release', 'x', '--force'] },
  { name: 'routes locks clear-git-orphan --force', argv: [...A, 'locks', 'clear-git-orphan', 'x', '--force'] },
  { name: 'routes session list --json', argv: [...A, 'session', 'list', '--json'] },
  { name: 'routes session new', argv: [...A, 'session', 'new', '--from', 'root', '--title', 't', '--backend', 'b'] },
  { name: 'routes session close', argv: [...A, 'session', 'close'] },
  { name: 'routes task list --json', argv: [...A, 'task', 'list', '--json'] },
  { name: 'routes task open --slug --task-var', argv: [...A, 'task', 'open', 'x', '--slug', 's', '--task-var', 'k=v'] },
  { name: 'routes task resolve', argv: [...A, 'task', 'resolve'] },
  { name: 'routes task done', argv: [...A, 'task', 'done'] },
  { name: 'routes cost bare', argv: [...A, 'cost'] },
  { name: 'routes cost acknowledge --cost', argv: [...A, 'cost', 'acknowledge', '--cost', '1.5'] },
  { name: 'routes cost unresolved --json', argv: [...A, 'cost', 'unresolved', '--json'] },
  { name: 'routes cost over existing address', argv: [...A, 'cost', 'root'] },
  { name: 'routes up', argv: [...A, 'up', 'root'] },
  { name: 'routes relay --to', argv: [...A, 'relay', 'root', '--to', 'kid'] },
  { name: 'dies on unknown command', argv: [...A, 'bogus'] },
  { name: 'dies on bare limits', argv: [...A, 'limits'] },
  { name: 'dies on unknown config sub', argv: [...A, 'config', 'bogus'] },
  { name: 'dies on config __proto__', argv: [...A, 'config', '__proto__'] },
  { name: 'dies on bare contacts', argv: [...A, 'contacts'] },
  { name: 'dies on bare task', argv: [...A, 'task'] },
  { name: 'dies on unknown task sub', argv: [...A, 'task', 'bogus'] },
  { name: 'dies on unknown session sub', argv: [...A, 'session', 'bogus'] },
  { name: 'dies on unknown locks sub', argv: [...A, 'locks', 'bogus'] },
  { name: 'dies on misplaced cost flag', argv: [...A, 'cost', '--json'] },
  { name: 'dies on unknown cost address', argv: [...A, 'cost', 'ghost'] },
  { name: 'dies on unknown tree flag', argv: [...A, 'tree', '--typo'] },
  { name: 'dies on unknown send flag', argv: [...A, 'send', 'root', '--typo', 'v'] },
  { name: 'global flags accepted on send', argv: [...A, 'send', 'root', '--cwd', 'X'] },
  { name: 'global flags accepted on config get', argv: [...A, 'config', 'get', '--agents-root', 'X'] },
  { name: 'handler EngineDie surfaces', argv: [...A, 'status'], cmdStatusDies: ['nope', 5] },
  { name: 'handler unexpected bug crashes', argv: [...A, 'tree'], cmdTreeBug: true },
  { name: 'plain send full order', argv: [...A, 'send', 'root'] },
  { name: 'plain send trims stdin', argv: [...A, 'send', 'root'], stdin: '  hi  ' },
  { name: 'plain send empty stdin dies', argv: [...A, 'send', 'root'], stdin: '  ' },
  { name: 'dies on missing send address', argv: [...A, 'send'] },
  { name: 'dies on unknown send target', argv: [...A, 'send', 'ghost'] },
  { name: 'dies on retired send target', argv: [...A, 'send', 'root'], metaMap: { root: { state: 'retired', children: [], contacts: [] } } },
  { name: 'task open full order', argv: [...A, 'send', 'root', '--task', 'x'] },
  { name: 'task open passes task vars to compose', argv: [...A, 'send', 'root', '--task', 'x', '--task-var', 'k=v', '--task-var', 'j=2'] },
  { name: 'refused dispatch never writes the brief', argv: [...A, 'send', 'root', '--task', 'x'], refuseSend: true },
  { name: 'task resume with reason', argv: [...A, 'send', 'root', '--task-resume', 'slug', '--reason', 'fix'] },
  { name: 'task resume default empty reason', argv: [...A, 'send', 'root', '--task-resume', 'slug'] },
  { name: 'task file dispatches file body', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/slug.md': 'durable brief\n' } },
  { name: 'task file trims file body', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/slug.md': '  body \n' } },
  { name: 'task file tolerates empty stdin', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/slug.md': 'x' } },
  { name: 'dies task plus task-resume', argv: [...A, 'send', 'root', '--task', 'a', '--task-resume', 'b'] },
  { name: 'dies task plus task-file', argv: [...A, 'send', 'root', '--task', 'a', '--task-file', 'b'] },
  { name: 'dies task-resume plus task-file', argv: [...A, 'send', 'root', '--task-resume', 'a', '--task-file', 'b'] },
  { name: 'dies all three brief flags', argv: [...A, 'send', 'root', '--task', 'a', '--task-resume', 'b', '--task-file', 'c'] },
  { name: 'dies bare --task', argv: [...A, 'send', 'root', '--task'] },
  { name: 'dies bare --task-resume', argv: [...A, 'send', 'root', '--task-resume'] },
  { name: 'dies bare --task-file', argv: [...A, 'send', 'root', '--task-file'], stdin: '' },
  { name: 'dies bare --reason', argv: [...A, 'send', 'root', '--task-file', 'f', '--reason'], stdin: '' },
  { name: 'dies empty stdin with --task', argv: [...A, 'send', 'root', '--task', 'x'], stdin: '' },
  { name: 'dies empty stdin with --task-resume', argv: [...A, 'send', 'root', '--task-resume', 'x'], stdin: '' },
  { name: 'dies task-file with piped stdin', argv: [...A, 'send', 'root', '--task-file', 'f'], stdin: 'extra', files: { 'tasks/f.md': 'x' } },
  { name: 'dies task-file with task-var', argv: [...A, 'send', 'root', '--task-file', 'f', '--task-var', 'k=v'], stdin: '', files: { 'tasks/f.md': 'x' } },
  { name: 'dies task-resume with task-var', argv: [...A, 'send', 'root', '--task-resume', 'f', '--task-var', 'k=v'] },
  { name: 'dies task write collision', argv: [...A, 'send', 'root', '--task', 'x'], writeCollision: true },
  { name: 'dies task write busy', argv: [...A, 'send', 'root', '--task', 'x'], writeBusy: true },
  { name: 'crashes task write bug', argv: [...A, 'send', 'root', '--task', 'x'], writeBug: true },
  { name: 'dies append collision', argv: [...A, 'send', 'root', '--task-resume', 'x'], appendCollision: true },
  { name: 'dies append busy', argv: [...A, 'send', 'root', '--task-resume', 'x'], appendBusy: true },
  { name: 'crashes append bug', argv: [...A, 'send', 'root', '--task-resume', 'x'], appendBug: true },
  { name: 'dies task file vanished', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '' },
  { name: 'dies task file closed meanwhile', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/done/slug.md': 'closed' } },
  { name: 'dies task file mutex busy', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/slug.md': 'x' }, mutexBusy: true },
  { name: 'crashes task file mutex bug', argv: [...A, 'send', 'root', '--task-file', 'slug.md'], stdin: '', files: { 'tasks/slug.md': 'x' }, mutexBug: true },
  { name: 'routes contacts remove --name', argv: [...A, 'contacts', 'remove', '--name', 'ally'] },
  { name: 'dies on contacts constructor', argv: [...A, 'contacts', 'constructor'] },
  { name: 'dies on multiple unknown send flags', argv: [...A, 'send', 'root', '--typo', 'v', '--rolle', 'r'] },
  { name: 'dies on unknown nested config set flag', argv: [...A, 'config', 'set', 'x', '--bogus'] },
  { name: 'crashes stdin throw despite invalid session', argv: [...A, 'send', 'root', '--session', 'bad/name'], stdinThrows: true },
  { name: 'crashes stdin throw despite bare --session', argv: [...A, 'send', 'root', '--session'], stdinThrows: true },
  { name: 'dies invalid session name after stdin read', argv: [...A, 'send', 'root', '--session', 'bad/name'] },
  { name: 'dies bare --session', argv: [...A, 'send', 'root', '--session'] },
  { name: 'crashes when stdin read throws', argv: [...A, 'send', 'root'], stdinThrows: true },
  { name: 'ASK replies routed and prose ignored', argv: [...A, 'send', 'root'], reply: 'ASK(parent): q1\nprose ASK(child): q2\nASK_SIBLING(sib): q3\nASK(bad/name): q4\nASK(ghost): q5' },
];

for (const scenario of scenarios) {
  test(`parity: ${scenario.name}`, () => { runBoth(scenario); });
}

test('regression: send reads stdin before session validation (bd7721f order)', () => {
  const { baseline, current } = runBoth({ name: 'order', argv: [...A, 'send', 'root', '--session', 'bad/name'] });
  for (const world of [baseline.world, current.world]) {
    const stdinAt = world.trace.findIndex((entry) => entry[0] === 'stdin');
    const sessionAt = world.trace.findIndex((entry) => entry[0] === 'sessionValidate');
    assert.ok(stdinAt !== -1, 'stdin must be read');
    assert.ok(sessionAt > stdinAt, 'session must be validated only after stdin');
  }
  assert.deepEqual(current.outcome, { exit: 1 });
});

test('regression: refused dispatch never invokes the brief-writing thunk', () => {
  const { current } = runBoth({ name: 'refused', argv: [...A, 'send', 'root', '--task', 'x'], refuseSend: true });
  assert.equal(current.world.trace.some((entry) => entry[0] === 'write'), false);
  assert.deepEqual(current.outcome, { exit: 4 });
});
