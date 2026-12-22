// `--help` / `help`: text only. Never reads the tree, resolves a caller or runs the command.
import { COMMAND_FLAGS, GLOBAL_FLAGS } from '../../lib/foundation/state/args.js';
import { engineHint } from '../../lib/foundation/hint.js';
import { FLAG_VALUES, HELP, HIDDEN_FLAGS } from './specs.js';

const has = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
const FOOTER = `Every command also takes: --cwd <project>, --agents-root <tree>, --output-format json-v2.`;

export function helpRequested(commandName, parsedArgs) {
  return parsedArgs.help !== undefined || commandName === 'help' || commandName === '--help';
}

/** Flags a leaf accepts: its own list, else the dispatcher's table. */
export function leafFlags(command, sub, leaf, commandFlags = COMMAND_FLAGS) {
  const spec = commandFlags[command];
  return leaf.flags ?? (Array.isArray(spec) ? spec : spec?.[sub] ?? []);
}

export function leafText(leaf) {
  return [...leaf.forms, leaf.stdin, leaf.notes, leaf.example].filter(Boolean).join('\n');
}

function optionalFlags(flags, leaf) {
  const written = new Set([...leaf.forms.join(' ').matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
  return flags.filter((flag) => !written.has(flag) && !HIDDEN_FLAGS.has(flag)).map((flag) => {
    const value = leaf.values?.[flag] ?? FLAG_VALUES[flag];
    return value ? `[--${flag} ${value}]` : `[--${flag}]`;
  });
}

function leafHelp(command, sub, leaf) {
  const name = sub ? `${command} ${sub}` : command;
  const optional = optionalFlags(leafFlags(command, sub, leaf), leaf);
  const usage = leaf.forms.map((form) => [name, form, ...optional].filter(Boolean).join(' '));
  const lines = [`${name}: ${leaf.purpose}`,
    ...usage.map((line, index) => `${index ? '      ' : 'Usage:'} ${line}`),
    'Required: everything outside [ ].',
    `Stdin: ${leaf.stdin ?? 'not read.'}`];
  if (leaf.notes) lines.push(`Note: ${leaf.notes}`);
  if (leaf.example) lines.push(`Example: ${engineHint(leaf.example, null)}`);
  lines.push(FOOTER);
  return lines.join('\n');
}

const rows = (entries) => {
  const width = Math.max(...entries.map(([name]) => name.length));
  return entries.map(([name, purpose]) => `  ${name.padEnd(width)}  ${purpose}`);
};

function groupHelp(command, entry) {
  return [`${command}: ${entry.purpose}`, 'Subcommands:',
    ...rows(Object.entries(entry.subs).map(([sub, leaf]) => [sub ? `${command} ${sub}` : command, leaf.purpose])),
    `Syntax of one: ${command} <subcommand> --help`, FOOTER].join('\n');
}

function commandList() {
  return ['Commands:', ...rows(Object.entries(HELP).map(([name, entry]) => [name, entry.purpose])),
    'Syntax of one: <command> --help, or <command> <subcommand> --help.', FOOTER].join('\n');
}

/**
 * The command the request is about and its help; `text` is null for an unknown command.
 * `--help` may sit anywhere: the value it swallowed counts as a word too.
 */
export function resolveHelp(commandName, parsedArgs) {
  const words = [...parsedArgs._];
  if (typeof parsedArgs.help === 'string') words.push(parsedArgs.help);
  let command = commandName;
  if (command === 'help' || command === '--help') command = words.shift();
  if (command === undefined || command === 'help') return { name: 'help', text: commandList() };
  if (!has(HELP, command)) return { name: 'help', text: null, unknown: command };
  const entry = HELP[command];
  if (!entry.subs) return { name: command, text: leafHelp(command, '', entry) };
  const sub = words.find((word) => word !== '' && has(entry.subs, word));
  if (sub === undefined) return { name: command, text: groupHelp(command, entry) };
  return { name: `${command} ${sub}`, text: leafHelp(command, sub, entry.subs[sub]) };
}
