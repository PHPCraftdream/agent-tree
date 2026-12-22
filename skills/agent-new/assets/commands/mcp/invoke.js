// One tool call = the CLI command with `--output-format json-v2`, run in process:
// same caller resolution, access rules, revision checks, refusals and safe projection.
// Nothing is refused here: a bad argument takes the form the CLI itself refuses.
import { forgetProcessStartTimes } from '../../lib/coordination/locks-core.js';
import { FIELDS } from './tools.js';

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
    else if (name !== 'body' && !positional.includes(name)) flags[name.replaceAll('_', '-')] = accepted ? FIELDS[name].encode(value) : true;
  }
  // A missing or non-text operand leaves none, so the command refuses with its usage.
  const complete = positional.every((name) => FIELDS[name].accepts(input[name]));
  const operands = complete ? positional.map((name) => input[name]) : [];
  return { valid, parsedArgs: { _: [tool.verb, ...operands], ...flags, 'output-format': 'json-v2' } };
}

function argumentHint(tool) {
  const allowed = tool.fields.map((name) => `${name} (${[FIELDS[name].schema.type].flat().join(' or ')})`);
  return `${tool.name} accepts only: ${allowed.join(', ')}.`;
}

export function callTool(tool, input, dispatch) {
  forgetProcessStartTimes();
  const { valid, parsedArgs } = cliForm(tool, input);
  // The body takes the place of stdin, which belongs to the protocol.
  const run = (options) => tool.run({ ...options, readStdin: () => (input.body === undefined ? '' : input.body) });

  const written = [];
  const log = console.log;
  console.log = (line) => written.push(line);
  try {
    // argv is empty: the server's own process.argv never reaches a command.
    dispatch({ commandName: tool.command, subName: tool.verb, parsedArgs, argv: [], deps: { [tool.dep]: run } });
  } catch {
    // The json-v2 dispatcher has already written the document for this failure.
  } finally {
    console.log = log;
  }
  const document = JSON.parse(written.join('\n'));
  const content = [{ type: 'text', text: JSON.stringify(document) }];
  if (!valid) content.push({ type: 'text', text: argumentHint(tool) });
  return { content, structuredContent: document, isError: document.exit_code !== 0 };
}
