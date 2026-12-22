# MCP server over the write commands (§14, #96)

`node <ENGINE> mcp` is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server that
lets a harness save Agent Tree memory through tools. A tool call runs the CLI command with
`--output-format json-v2` inside the server process, so identity, access rules, revision checks,
codes, documents on disk and the result document are those of the CLI. Code:
[`commands/mcp`](../../../skills/agent-new/assets/commands/mcp).

The server is optional. The CLI does not need it, and the installer only copies the engine: it
registers no server with any harness.

## Tools

| Tool | CLI command |
| --- | --- |
| `checkpoint_save` | `checkpoint save` |
| `task_update` | `task update <address> <brief>` |
| `knowledge_save` | `knowledge save` (`body` takes the place of stdin) |
| `knowledge_link` | `knowledge link` |
| `knowledge_archive` | `knowledge archive` |
| `decision_record` | `decision record` (`body` takes the place of stdin) |

Argument names are the CLI flag names with `_` for `-` (`next_step`, `expected_revision`,
`superseded_by`, `depends_on`). Lists are arrays of strings, so an item may contain a comma.
`expected_revision` and `superseded_by` also take `null`; `verified` is an object or `null`.
There are no read or search tools: use the harness's own file reading and search.

`knowledge move`, `task done` and recovery are not exposed yet (#72).

## Results and refusals

- `structuredContent` is the schema-2 document described in
  [json-output.md](../../../skills/agent/references/json-output.md); `content[0].text` is the same
  document as text. `isError` is true when its `exit_code` is not 0 (refusal or partial result).
  It carries no document bodies, absolute paths, tokens or session ids, and no error message.
- No argument names the caller or a destination. An unknown argument (`owner`, `agent`, `caller`,
  `path`, ...) is refused with the document the CLI gives for an unknown flag (`reason_code`
  `command_failure_outcome_unknown`); nothing is written.
- A value of the wrong type is refused like a flag given without a value (`*_invalid_request`).
- For both, a second text block lists the accepted arguments.

## Identity

The caller is resolved on every call from the server process, as in the CLI: `AGENT_TREE_CALLER`
if set, else a working directory inside a cell, else the tree owner. `--cwd` selects the tree and
does not change identity. A forged `AGENT_TREE_CALLER` stops the server at start.

A server therefore has the rights of the process that started it. When an agent is to use it,
check that the harness passes `AGENT_TREE_CALLER` to the server or starts it inside the agent's
cell; a server started outside every cell without that variable acts as the owner. What each
harness does with the environment and working directory of its MCP servers is not verified here.

## Connecting

The server takes this command line (`<ENGINE>` is the installed `agent-tree.js`, `<PROJECT>` the
project that holds `.agents`):

```text
node <ENGINE> mcp --cwd <PROJECT>
```

`--agents-root <tree>` is accepted as for other commands; operands and `--output-format` are not.

For Claude Code, Codex, OpenCode and Rush, register it as a local stdio server with command `node`
and arguments `<ENGINE>`, `mcp`, `--cwd`, `<PROJECT>`. The configuration file and syntax of each of
these four harnesses are not described in this repository and were not verified, so none is given:
follow the harness's own documentation.

## Protocol

- JSON-RPC 2.0, one message per line on stdin and stdout; diagnostics go to stderr.
- Revisions `2025-11-25`, `2025-06-18`, `2024-11-05`; another request is answered with the first.
- `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. The tool methods
  need a prior `initialize`. JSON-RPC batches are not accepted.
- Protocol errors: `-32700` (not JSON or not UTF-8), `-32600` (invalid request, not initialized,
  message over 4 MiB, which is skipped to its newline), `-32601` (unknown method), `-32602` (bad
  parameters, unknown tool), `-32603` (unexpected failure, without details).
- Closing stdin ends the process; an unterminated last line is dropped with a note on stderr.
- Calls run one at a time. A call waiting for a lock delays every later message, `ping` included.

## Adding a tool

Add an entry to `TOOLS` in [`tools.js`](../../../skills/agent-new/assets/commands/mcp/tools.js),
with new argument names in `FIELDS`. The command must accept `parsedArgs` from its caller and
support `--output-format json-v2`. A command that reads the global parse (`args`, `process.argv`)
has to be changed first: the server's own command line never describes a tool call.

A long-running server must not keep per-command state between calls. The one such memo found, the
process start times used to judge lock owners (`forgetProcessStartTimes`), is dropped per call.

## Verification

Run by CI, not locally: [`protocol.test.js`](../../test/unit/interface/handlers/mcp/protocol.test.js),
[`server.test.js`](../../test/unit/interface/handlers/mcp/server.test.js),
[`parity.test.js`](../../test/unit/interface/handlers/mcp/parity.test.js) (CLI and MCP on two
identical trees) and [`mcp-server.test.js`](../../test/e2e/installer/mcp-server.test.js) (installed
engine, real process).
