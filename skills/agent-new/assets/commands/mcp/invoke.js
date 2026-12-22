// One tool call = the CLI command with `--output-format json-v2`, run in process:
// same caller resolution, access rules, revision checks, refusals and safe projection.
// Nothing is refused here: a bad argument takes the form the CLI itself refuses.
import { forgetProcessStartTimes } from '../../lib/coordination/locks-core.js';
import { FIELDS } from './tools.js';

const flagName = (name) => name.replaceAll('_', '-');

// The CLI invocation of one call, and whether every argument had a known name and type.
function cliForm(tool, input) {
  const positional = tool.operands ?? [];
  const flags = {};
  let valid = true;
  for (const [name, value] of Object.entries(input)) {
    const known = tool.fields.includes(name);
    const accepted = known && FIELDS[name].accepts(value);
    valid &&= accepted;
    // An unknown name (owner, caller, path, ...) is one unknown flag, never passed on by name.
    if (!known) flags['unknown-argument'] = true;
    // A value of the wrong type reads as a flag given without a value.
    else if (name !== tool.stdin && !positional.includes(name)) flags[flagName(name)] = accepted ? FIELDS[name].encode(value) : true;
  }
  // Operands end at the first one missing, as typed on a command line; a non-text one
  // leaves none. Either way the command refuses with its usage.
  const gap = positional.findIndex((name) => input[name] === undefined);
  const wrong = positional.some((name) => input[name] !== undefined && !FIELDS[name].accepts(input[name]));
  const operands = wrong ? [] : positional.slice(0, gap === -1 ? positional.length : gap).map((name) => input[name]);
  const words = tool.action ? [tool.verb, tool.action] : [tool.verb];
  return { valid, parsedArgs: { _: [...words, ...operands], ...flags, 'output-format': 'json-v2' } };
}

// The same flags as argv: a list repeats its flag, a wrong type leaves the flag bare.
// Every value follows its own flag, so a value is never read as another flag.
function argvForm(tool, input) {
  return tool.fields
    .filter((name) => input[name] !== undefined && name !== tool.stdin && !tool.operands.includes(name))
    .flatMap((name) => {
      const flag = `--${flagName(name)}`;
      if (!FIELDS[name].accepts(input[name])) return [flag];
      return [input[name]].flat().flatMap((item) => [flag, item]);
    });
}

// The text that takes the place of stdin, which belongs to the protocol.
function stdinText(tool, input) {
  const given = input[tool.stdin];
  // `task done` trims its report, so a non-text one counts as none; a body is left to the command.
  if (given === undefined || (tool.stdin === 'report' && typeof given !== 'string')) return '';
  return given;
}

function argumentHint(tool) {
  const allowed = tool.fields.map((name) => `${name} (${[FIELDS[name].schema.type].flat().join(' or ')})`);
  return `${tool.name} accepts only: ${allowed.join(', ')}.`;
}

export function callTool(tool, input, dispatch) {
  forgetProcessStartTimes();
  const { valid, parsedArgs } = cliForm(tool, input);
  // argv never holds the server's own process.argv.
  const argv = tool.argv ? argvForm(tool, input) : [];
  // Claim text lives only in this call: it goes to the caller and nowhere else.
  const claimLines = [];
  const host = {
    parsedArgs, argv,
    readStdin: () => stdinText(tool, input),
    ...(tool.claimText ? { claimOutput: (line) => claimLines.push(line) } : {}),
  };
  const run = (options) => tool.run({ ...host, ...options });

  const written = [];
  const log = console.log;
  console.log = (line) => written.push(line);
  try {
    dispatch({ commandName: tool.command, subName: tool.verb, parsedArgs, argv, deps: { [tool.dep]: run } });
  } catch {
    // The json-v2 dispatcher has already written the document for this failure.
  } finally {
    console.log = log;
  }
  const document = JSON.parse(written.join('\n'));
  const content = [{ type: 'text', text: JSON.stringify(document) }];
  if (!valid) content.push({ type: 'text', text: argumentHint(tool) });
  if (claimLines.length) content.push({ type: 'text', text: claimLines.join('\n') });
  return { content, structuredContent: document, isError: document.exit_code !== 0 };
}
