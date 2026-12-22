// #111: `--help` prints syntax and never reads the tree or runs the command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeAgent, runCli, withTempProject, writeText } from '../../../helpers/interface/cli.js';
import { dispatch } from '../../../../../skills/agent-new/assets/commands/dispatch.js';
import { resolveHelp } from '../../../../../skills/agent-new/assets/commands/help/help.js';
import { HELP } from '../../../../../skills/agent-new/assets/commands/help/specs.js';
import { parseArgs } from '../../../../../skills/agent-new/assets/lib/foundation/state.js';

// In process: the tree gates must never be reached.
function run(line) {
  const [commandName, ...rest] = line.split(' ');
  const written = [];
  const log = console.log;
  const untouched = () => assert.fail('help reached the tree');
  console.log = (text) => written.push(text);
  let error = null;
  try {
    dispatch({
      commandName, subName: rest[0], parsedArgs: parseArgs(rest),
      deps: { checkTreeFormat: untouched, refuseWakeOnOldTree: untouched },
    });
  } catch (caught) { error = caught; } finally { console.log = log; }
  return { out: written.join('\n'), error };
}

test('every command and subcommand has its own text', () => {
  for (const [name, entry] of Object.entries(HELP)) {
    const own = run(`${name} --help`);
    assert.equal(own.error, null, name);
    assert.ok(own.out.startsWith(`${name}: ${entry.purpose}\n`), own.out);
    for (const [sub, leaf] of Object.entries(entry.subs ?? {})) {
      assert.ok(own.out.includes(sub ? `${name} ${sub}` : name), own.out);
      if (!sub) continue;
      const text = run(`${name} ${sub} --help`).out;
      assert.ok(text.startsWith(`${name} ${sub}: ${leaf.purpose}\nUsage: ${name} ${sub}`), text);
    }
  }
});

test('the syntax shows positionals, required and optional flags, stdin and an example', () => {
  const done = run('task done --help').out;
  assert.match(done, /^Usage: task done <address> <brief> --checkpoint <sha256> --verification <text> --ci <passed\|failed\|absent> \(--knowledge <doc-id>@<sha256> \| --no-knowledge <reason>\) \[--confirm <file>@<sha256>\] \[--claim <token>\]$/m);
  assert.match(done, /^Required: everything outside \[ \]\.\nStdin: the verification report \(required\)\.$/m);
  assert.match(done, /^Example: node "<ENGINE>" task done backend fix-login .* --cwd "<PROJECT>"$/m);
  const save = run('checkpoint save --help').out;
  assert.match(save, /^Usage: checkpoint save \[--area <area>\] \[--goal <text>\]/m);
  assert.match(save, /^Stdin: not read\.$/m);
  assert.match(run('task update --help').out, /\[--status <planned\|in_progress\|blocked\|handoff\|review>\]/);
  assert.match(run('session new --help').out, /\[--from <session>\].*\[--memory\]/);
  assert.match(run('mcp --help').out, /^Usage: mcp \[--owner\]$/m);
  assert.doesNotMatch(run('send --help').out, /run-detached/);
  assert.match(run('migrate --help').out, /\n {6} migrate --rollback\n/);
});

test('the command list, `help <command>` and a --help anywhere on the line', () => {
  const list = run('--help').out;
  assert.equal(run('help').out, list);
  assert.equal(run('help help').out, list);
  for (const name of Object.keys(HELP)) assert.match(list, new RegExp(`^ {2}${name} +\\S`, 'm'));
  const show = run('recovery show --help').out;
  for (const line of ['help recovery show', 'recovery --help show', '--help recovery show', 'recovery show a/b --help']) {
    assert.equal(run(line).out, show, line);
  }
  assert.equal(run('recovery --help').out, run('help recovery').out);
  assert.equal(run('tree some/node --help').out, run('tree --help').out);
});

test('an unknown command is refused; json-v2 wraps the text; another format stays refused', () => {
  const unknown = run('bogus --help');
  assert.equal(unknown.error.code, 1);
  assert.equal(unknown.error.message, 'Unknown command "bogus". Run "help" for the list.');
  assert.equal(unknown.out, '');

  const json = JSON.parse(run('task done --help --output-format json-v2').out);
  assert.deepEqual([json.schema, json.command, json.outcome, json.exit_code, json.work_started, json.reason_code],
    [2, 'task done', 'success', 0, false, 'help_shown']);
  assert.equal(json.result.help, run('task done --help').out);
  const refused = run('bogus --help --output-format json-v2');
  assert.equal(refused.error.outputFormatV2, true);
  const document = JSON.parse(refused.out);
  assert.deepEqual([document.command, document.outcome, document.reason_code, 'result' in document],
    ['help', 'pre_call_refusal', 'unknown_command', false]);

  assert.match(run('tree --help --output-format xml').error.message, /Unsupported output format/);
  assert.equal(resolveHelp('cost', { _: ['a'] }).name, 'cost');
});

test('the CLI writes nothing, needs no tree format and no caller, and runs nothing', () => withTempProject((project) => {
  const empty = runCli(project, 'checkpoint save --help --area a --goal g');
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /^checkpoint save: /);
  assert.deepEqual(readdirSync(project), []);

  makeAgent(project, 'backend');
  writeText(join(project, '.agents', '_meta', 'config.json'), '{"format_version":99}');
  const passport = join(project, '.agents', '_meta', 'backend', 'passport.json');
  const before = readFileSync(passport, 'utf8');
  for (const command of ['retire backend --help', 'send --help backend', 'task open backend --slug x --help', 'mcp --help']) {
    const result = runCli(project, command, 'body');
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.equal(result.stderr, '', command);
  }
  const caller = spawnSync(process.execPath, [join(process.cwd(), 'skills/agent-new/assets/agent-tree.js'), 'help'],
    { cwd: project, encoding: 'utf8', env: { ...process.env, AGENT_TREE_CALLER: '../nobody' } });
  assert.equal(caller.status, 0, caller.stderr);
  assert.equal(readFileSync(passport, 'utf8'), before);
  assert.deepEqual(readdirSync(join(project, '.agents', 'backend', 'tasks')), []);
  assert.ok(!existsSync(join(project, '.agents', '_meta', 'backend', 'runs.jsonl')));
}));

test('a wrong flag or a missing subcommand points at --help', () => withTempProject((project) => {
  assert.match(runCli(project, 'tree --nope').stderr, /Unknown flag --nope for "tree"\..* Syntax: tree --help/);
  assert.match(runCli(project, 'recovery').stderr, /Unknown subcommand "\(missing\)" for "recovery"\..* Syntax: recovery --help/);
  assert.match(runCli(project, 'area handoff status x --json').stderr, /Syntax: area handoff --help/);
  assert.match(runCli(project, 'bogus').stderr, /Commands: .*mcp\. Syntax: --help/);
}));
