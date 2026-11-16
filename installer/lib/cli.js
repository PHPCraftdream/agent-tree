import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Scope } from './scope.js';
import { ALL_SKILLS, bundledSource } from './source.js';
import { install, uninstall, inspectInstall, doctorStatus } from './installer.js';

const USAGE = `subagent-tree - install the persistent sub-agent-tree skills (${ALL_SKILLS.join(', ')}) into Claude Code.

Usage:
  subagent-tree install   [--global|--local] [--cwd PATH]
  subagent-tree uninstall [--global|--local] [--cwd PATH]
  subagent-tree list      [--global|--local] [--cwd PATH] [--json]
  subagent-tree doctor    [--global|--local] [--cwd PATH]
  subagent-tree version

Scope flags:
  (default)  write to ~/.claude/skills/ (applies everywhere) — same as --global.
  --global   explicit: write to ~/.claude/skills/.
  --local    operate ONLY when <cwd>/.claude/ already exists — refuse to
             create a new .claude/ in an unrelated directory. Combines
             with --cwd to point the guard at a different path.
  --cwd PATH use PATH/.claude/skills/ instead of the process working
             directory (implies local scope).

--global and --local are mutually exclusive.
`;

export function run(argv) {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }

  const sub = argv[0];
  const rest = argv.slice(1);

  switch (sub) {
    case 'install':
      return cmdInstall(rest);
    case 'uninstall':
      return cmdUninstall(rest);
    case 'list':
      return cmdList(rest);
    case 'doctor':
      return cmdDoctor(rest);
    case 'version':
      return cmdVersion();
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`subagent-tree: unknown subcommand "${sub}"\n\n`);
      process.stderr.write(USAGE);
      return 2;
  }
}

function parseScopeFlags(rest, extra = {}) {
  const options = {
    global: { type: 'boolean', default: false },
    local: { type: 'boolean', default: false },
    cwd: { type: 'string', default: '' },
    ...extra,
  };
  return parseArgs({ args: rest, options, strict: true });
}

export function resolveScope(values) {
  if (values.global && values.local) {
    throw new Error('--global and --local are mutually exclusive');
  }
  if (values.global && values.cwd) {
    throw new Error('--global and --cwd are mutually exclusive');
  }
  if (values.local || values.cwd) {
    return new Scope({ global: false, strict: values.local, cwd: values.cwd });
  }
  return new Scope({ global: true });
}

function report(verb, n, skipped, pruned = 0, preserved = []) {
  const extras = [];
  if (pruned > 0) extras.push(`pruned ${pruned} (orphan)`);
  if (preserved && preserved.length > 0) extras.push(`preserved ${preserved.length} (user data)`);
  const tail = extras.length > 0 ? `, ${extras.join(', ')}` : '';
  process.stdout.write(`  skills: ${verb} ${n}, skipped ${skipped.length} (foreign)${tail}\n`);
  for (const p of skipped) {
    process.stdout.write(`    ${p}\n`);
  }
  for (const p of preserved || []) {
    process.stdout.write(`    kept: ${p}\n`);
  }
}

function cmdInstall(rest, source = bundledSource()) {
  let parsed;
  try {
    parsed = parseScopeFlags(rest);
  } catch (e) {
    process.stderr.write(`subagent-tree install: ${e.message}\n`);
    return 2;
  }
  const vals = parsed.values;

  let scope;
  try {
    scope = resolveScope(vals);
  } catch (e) {
    process.stderr.write(`subagent-tree install: ${e.message}\n`);
    return 1;
  }

  let result;
  try {
    result = install(source, scope);
  } catch (e) {
    process.stderr.write(`subagent-tree install: ${e.message}\n`);
    return 1;
  }

  process.stdout.write(`installing into ${scope.describe()}\n`);
  report('wrote', result.written, result.skipped, result.pruned, result.preserved);
  // A foreign file at an owned path blocks that skill — surface it as failure.
  return result.skipped.length > 0 ? 1 : 0;
}

function cmdUninstall(rest, source = bundledSource()) {
  let parsed;
  try {
    parsed = parseScopeFlags(rest);
  } catch (e) {
    process.stderr.write(`subagent-tree uninstall: ${e.message}\n`);
    return 2;
  }
  const vals = parsed.values;

  let scope;
  try {
    scope = resolveScope(vals);
  } catch (e) {
    process.stderr.write(`subagent-tree uninstall: ${e.message}\n`);
    return 1;
  }

  let result;
  try {
    result = uninstall(source, scope);
  } catch (e) {
    process.stderr.write(`subagent-tree uninstall: ${e.message}\n`);
    return 1;
  }

  process.stdout.write(`uninstalling from ${scope.describe()}\n`);
  report('removed', result.removed, result.skipped, 0, result.preserved);
  return 0;
}

function cmdList(rest, source = bundledSource()) {
  let parsed;
  try {
    parsed = parseScopeFlags(rest, {
      json: { type: 'boolean', default: false },
    });
  } catch (e) {
    process.stderr.write(`subagent-tree list: ${e.message}\n`);
    return 2;
  }
  const vals = parsed.values;

  let scope;
  try {
    scope = resolveScope(vals);
  } catch (e) {
    process.stderr.write(`subagent-tree list: ${e.message}\n`);
    return 1;
  }

  let rows;
  try {
    rows = inspectInstall(source, scope);
  } catch (e) {
    process.stderr.write(`subagent-tree list: ${e.message}\n`);
    return 1;
  }

  if (vals.json) {
    for (const r of rows) {
      process.stdout.write(JSON.stringify(r) + '\n');
    }
    return 0;
  }

  const nameW = Math.max(4, ...rows.map((r) => r.name.length));
  const kindW = Math.max(4, ...rows.map((r) => r.kind.length));
  process.stdout.write(`${'NAME'.padEnd(nameW)}  ${'KIND'.padEnd(kindW)}  STATE\n`);
  for (const r of rows) {
    process.stdout.write(`${r.name.padEnd(nameW)}  ${r.kind.padEnd(kindW)}  ${r.state}\n`);
  }
  return 0;
}

function cmdDoctor(rest, source = bundledSource()) {
  let parsed;
  try {
    parsed = parseScopeFlags(rest);
  } catch (e) {
    process.stderr.write(`subagent-tree doctor: ${e.message}\n`);
    return 2;
  }
  const vals = parsed.values;

  let scope;
  try {
    scope = resolveScope(vals);
  } catch (e) {
    process.stderr.write(`subagent-tree doctor: ${e.message}\n`);
    return 1;
  }

  let status;
  try {
    status = doctorStatus(source, scope);
  } catch (e) {
    process.stderr.write(`subagent-tree doctor: ${e.message}\n`);
    return 1;
  }

  const { rows } = status;
  const mine = rows.filter((r) => r.state === 'mine').length;
  const legacy = rows.filter((r) => r.state === 'legacy').length;

  process.stdout.write(`scope: ${scope.describe()}\n`);
  process.stdout.write(`mine: ${mine}, legacy: ${legacy}, foreign: ${status.foreign}, missing: ${status.missing} (out of ${rows.length} total)\n`);

  if (legacy > 0) {
    process.stdout.write("hint: run 'subagent-tree install' to migrate legacy files to new sentinels\n");
  }

  if (status.foreign > 0) {
    process.stdout.write(`warning: ${status.foreign} foreign manifest(s) block installation — they will not be touched. Inspect with 'subagent-tree list'.\n`);
  }
  // Health gate for CI/scripts: 2 when a foreign manifest blocks a skill,
  // 1 when expected files are simply not installed yet.
  return status.code;
}

function cmdVersion() {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  process.stdout.write(`subagent-tree ${pkg.version || '(dev)'} skills=${ALL_SKILLS.length}\n`);
  return 0;
}
