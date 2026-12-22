// `mcp`: the stdio MCP server over the CLI write commands. Stdout carries protocol
// messages only; anything else written to it goes to stderr while the server runs.
import { die } from '../../lib/foundation/state.js';
import { MAX_MESSAGE_BYTES, createLineReader, createMessageHandler, errorResponse } from './protocol.js';
import { TOOLS, toolListing } from './tools.js';
import { callTool } from './invoke.js';

export const SERVER_INFO = Object.freeze({ name: 'agent-tree', version: '0.1.0' });
export const MCP_USAGE = 'Usage: mcp [--cwd <project>] [--agents-root <tree>]   (MCP server on stdin/stdout; no operands, no --output-format)';

export function cmdMcp({
  parsedArgs, dispatch, input = process.stdin, output = process.stdout,
  diagnostics = process.stderr, maxBytes = MAX_MESSAGE_BYTES,
}) {
  if (parsedArgs._.length || parsedArgs['output-format'] !== undefined) die(MCP_USAGE, 1);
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
  });
}
