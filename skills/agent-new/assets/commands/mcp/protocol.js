// JSON-RPC 2.0 framing (one message per line) and the MCP lifecycle. No I/O here.
import { isUtf8 } from 'node:buffer';

export const PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2024-11-05']);
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// Byte-level line splitting, so a UTF-8 character cut between chunks stays whole.
// An over-long line is reported once and dropped up to its newline.
export function createLineReader(onLine, onOversize, maxBytes = MAX_MESSAGE_BYTES) {
  let parts = [];
  let size = 0;
  let dropping = false;
  return {
    push(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        size += end - start;
        if (!dropping && size > maxBytes) {
          dropping = true;
          parts = [];
          onOversize();
        }
        if (!dropping) parts.push(chunk.subarray(start, end));
        if (newline === -1) return;
        if (!dropping) onLine(Buffer.concat(parts));
        parts = [];
        size = 0;
        dropping = false;
        start = newline + 1;
      }
    },
    pending: () => size > 0,
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Returns handle(line) -> the response object, or null when nothing is to be sent.
// `callTool(name, args)` returns null for a name it does not know.
export function createMessageHandler({ serverInfo, listTools, callTool }) {
  let initialized = false;

  function respond(id, method, params) {
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'ping') return ok({});
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      if (typeof asked !== 'string') return errorResponse(id, -32602, 'initialize needs params.protocolVersion');
      initialized = true;
      const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return ok({ protocolVersion, capabilities: { tools: {} }, serverInfo });
    }
    if (method !== 'tools/list' && method !== 'tools/call') return errorResponse(id, -32601, 'Method not found');
    if (!initialized) return errorResponse(id, -32600, 'Server not initialized: send initialize first');
    if (method === 'tools/list') return ok({ tools: listTools() });
    const args = params?.arguments === undefined ? {} : params.arguments;
    if (typeof params?.name !== 'string' || !isObject(args)) {
      return errorResponse(id, -32602, 'tools/call needs params.name and an object in params.arguments');
    }
    const result = callTool(params.name, args);
    return result === null ? errorResponse(id, -32602, `Unknown tool: ${params.name.slice(0, 100)}`) : ok(result);
  }

  return function handle(line) {
    if (!isUtf8(line)) return errorResponse(null, -32700, 'Parse error: not valid UTF-8');
    const text = line.toString('utf8').trim();
    if (!text) return null;
    let message;
    try { message = JSON.parse(text); } catch { return errorResponse(null, -32700, 'Parse error: not valid JSON'); }
    if (!isObject(message)) return errorResponse(null, -32600, 'Invalid Request');
    const { jsonrpc, id, method, params } = message;
    const validId = typeof id === 'string' || typeof id === 'number';
    // This server sends no requests, so a response from the client is ignored.
    if (jsonrpc === '2.0' && method === undefined && ('result' in message || 'error' in message)) return null;
    if (jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) {
      return errorResponse(validId ? id : null, -32600, 'Invalid Request');
    }
    if (id === undefined) return null; // a notification is never answered, and never writes
    try { return respond(id, method, params); } catch { return errorResponse(id, -32603, 'Internal error'); }
  };
}
