// `mcp`: the stdio MCP server over the CLI write commands. Stdout carries protocol
// messages only; anything else written to it goes to stderr while the server runs.
import { CALLER_ENV, die, pinCaller, resolveCaller } from '../../lib/foundation/state.js';
import { MAX_MESSAGE_BYTES, createLineReader, createMessageHandler, errorResponse } from './protocol.js';
import { TOOLS, toolListing } from './tools.js';
import { callTool } from './invoke.js';

export const SERVER_INFO = Object.freeze({ name: 'agent-tree', version: '0.1.0' });
export const MCP_USAGE = 'Usage: mcp [--owner] [--cwd <project>] [--agents-root <tree>]   (MCP server on stdin/stdout; no operands, no --output-format)';

// Owner rights are served only on request (`--owner`): a harness that drops the agent's
// identity must fail at start, not act as the owner. The flag never raises an agent.
function refuseIdentity(caller, owner) {
  if (caller.agent && owner) {
    die(`Refused: "mcp --owner" does not raise rights, and this server is agent "${caller.agent}" `
      + `(identified by ${caller.via === 'env' ? CALLER_ENV : 'its working directory'}). Remove --owner, or start the owner's server without an agent identity.`, 1);
  }
  if (!caller.agent && !owner) {
    die(`Refused: the MCP server has no agent identity. Either set ${CALLER_ENV}="<address>" in this server's configuration, `
      + 'or add --owner to give the server the rights of the tree owner.', 1);
  }
}

export function cmdMcp({
  parsedArgs, dispatch, caller = resolveCaller(), input = process.stdin, output = process.stdout,
  diagnostics = process.stderr, maxBytes = MAX_MESSAGE_BYTES,
}) {
  const { owner } = parsedArgs;
  if (parsedArgs._.length || parsedArgs['output-format'] !== undefined || (owner !== undefined && owner !== true)) die(MCP_USAGE, 1);
  refuseIdentity(caller, owner);
  pinCaller(caller.agent);
  const write = output.write;
  const send = (message) => { write.call(output, `${JSON.stringify(message)}\n`); };
  output.write = (...parts) => diagnostics.write(...parts);

  const handle = createMessageHandler({
    serverInfo: SERVER_INFO,
    listTools: toolListing,
    callTool: (name, args) => {
      const tool = TOOLS.find((entry) => entry.name === name);
      return tool ? callTool(tool, args, dispatch) : null;
    },
  });
  const reader = createLineReader(
    (line) => {
      const reply = handle(line);
      if (reply) send(reply);
    },
    () => send(errorResponse(null, -32600, `Message exceeds ${maxBytes} bytes`)),
    maxBytes,
  );

  // A client that went away closes stdout first: there is nobody left to tell.
  output.on('error', () => {});
  input.on('data', (chunk) => reader.push(chunk));
  input.on('end', () => {
    if (reader.pending()) diagnostics.write('[agent-tree mcp] stdin closed inside a message; it was dropped\n');
    output.write = write;
    pinCaller(null);
  });
}
