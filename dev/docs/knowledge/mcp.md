# MCP server over the write commands (§14, #96, #72)

`node <ENGINE> mcp` is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server that
lets a harness save Agent Tree memory, close tasks and hand work over through tools. A tool call
runs the CLI command with `--output-format json-v2` inside the server process, so identity, access
rules, revision checks, codes, documents on disk and the result document are those of the CLI. Code:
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
| `knowledge_move_preview` | `knowledge move preview` |
| `knowledge_move_apply` | `knowledge move apply` |
| `knowledge_move_resume` | `knowledge move resume` |
| `knowledge_move_rollback` | `knowledge move rollback` |
| `task_done` | `task done <address> <brief>` (`report` takes the place of stdin) |
| `recovery_show` | `recovery show <address>` |
| `recovery_claim` | `recovery claim <address> [<brief>]` |
| `recovery_release` | `recovery release <address> [<brief>]` |

Argument names are the CLI flag names with `_` for `-` (`next_step`, `expected_revision`,
`superseded_by`, `depends_on`, `no_knowledge`, `take_over`). Lists are arrays of strings, so an item
may contain a comma. `expected_revision` and `superseded_by` also take `null`; `verified` is an
object or `null`; `take_over` is an integer.
There are no read or search tools: use the harness's own file reading and search. `recovery_show`
is the CLI's handoff summary, not a document reader.

The contracts are those of the commands: [task-close.md](task-close.md),
[knowledge-move.md](knowledge-move.md), [recovery.md](recovery.md).

## `task_done`

All close conditions are arguments: `checkpoint`, `verification`, `ci`, `knowledge` or
`no_knowledge`, `claim`, `confirm`. `knowledge` and `confirm` are arrays: each item is one repeated
flag. A single-valued argument cannot repeat in a JSON object, and an array in its place is refused.
`confirm` stays owner-only and needs `cell_commits=task`; `claim` is checked under the task mutex.
As on a command line, a value cannot start with `--`.

## Claim token

`recovery_claim` returns the one-time token once, to the caller, in its second text block: the CLI
text with its warning. The token is not in `structuredContent`, on stderr, in any file (private
state keeps its hash) or in the answer of any other call. The CLI itself still refuses
`recovery claim --output-format` (`recovery_claim_text_only`). The harness that receives the answer
may keep it in its transcript, as it keeps the output of the CLI run from its shell.

A refused claim returns the document only, without the CLI's message: `recovery_show` gives the
epoch of a held claim for `take_over`. A repeated `recovery_claim` of a held target is
`claim_held` and returns no token; a lost token is replaced by taking over.

## Results and refusals

- `structuredContent` is the schema-2 document described in
  [json-output.md](../../../skills/agent/references/json-output.md); `content[0].text` is the same
  document as text. `isError` is true when its `exit_code` is not 0 (refusal, partial result or
  blocked move preview).
  It carries no document bodies, absolute paths, tokens or session ids, and no error message.
- No argument names the caller or a destination path. An argument the tool does not list (`owner`,
  `agent`, `caller`, `path`, `plan` on `knowledge_move_preview`, ...) is refused with the document
  the CLI gives for an unknown flag (`reason_code` `unknown_flag`); nothing is written.
- A value of the wrong type is refused like a flag given without a value (`*_invalid_request`).
  Where the CLI has no such code the result is its own: a non-text `report` counts as no report
  (`task_done_report_required`), `address`/`brief` of a recovery tool give
  `recovery_invalid_request`.
- For both, a second text block lists the accepted arguments.

## Identity

The caller is resolved on every call from the server process, as in the CLI: `AGENT_TREE_CALLER`
if set, else a working directory inside a cell. `--cwd` selects the tree and does not change
identity. Owner rights are not a fallback:

| Identity at start | `--owner` | Server |
| --- | --- | --- |
| an agent | no | runs as that agent |
| none | yes | runs as the tree owner |
| none | no | refuses to start |
| an agent | yes | refuses to start: the flag never raises rights |
| `AGENT_TREE_CALLER` names no node | either | refuses to start |

A refusal is exit 1 with a message on stderr, before `initialize` is answered. The message for a
missing identity names both ways out: set `AGENT_TREE_CALLER` in the server's configuration, or
add `--owner`.

An agent server keeps the identity it started with. If a later call would resolve to anyone else
(the node was moved or removed, so its cell now belongs to the parent or to no node), the call is
refused (`reason_code` `invalid_caller`) and nothing is written; restart the server.

This is a guard rail against accidents, not a security boundary: whoever writes the server's
configuration can add `--owner`.

## Connecting

The server takes this command line (`<ENGINE>` is the installed `agent-tree.js`, `<PROJECT>` the
project that holds `.agents`):

```text
node <ENGINE> mcp --cwd <PROJECT>             # an agent: AGENT_TREE_CALLER in the server's environment
node <ENGINE> mcp --owner --cwd <PROJECT>     # the tree owner
```

`--agents-root <tree>` is accepted as for other commands; operands and `--output-format` are not.
`<ADDRESS>` below is the agent's node. State it in the server's own configuration: what a harness
passes on from its environment differs.

### Claude Code (2.1.354)

`<PROJECT>/.mcp.json`:

```json
{
  "mcpServers": {
    "agent-tree": {
      "type": "stdio",
      "command": "node",
      "args": ["<ENGINE>", "mcp", "--cwd", "<PROJECT>"],
      "env": { "AGENT_TREE_CALLER": "<ADDRESS>" }
    }
  }
}
```

Claude Code also passes the variable from its own environment. To run without the approval dialog,
approve the project's servers beforehand; for one run use
`--mcp-config <file> --strict-mcp-config`.

### Codex (0.178.0)

Values are TOML:

```sh
codex -c 'mcp_servers.agent-tree.command="node"' \
  -c 'mcp_servers.agent-tree.args=["<ENGINE>","mcp","--cwd","<PROJECT>"]' \
  -c 'mcp_servers.agent-tree.env={AGENT_TREE_CALLER = "<ADDRESS>"}'
```

Codex does not pass the variable from its own environment unless
`env_vars=["AGENT_TREE_CALLER"]` is set for the server. Checked by a tool call through Codex's
MCP client, without a model.

### OpenCode (2.0.23)

`<PROJECT>/opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "agent-tree": {
        "type": "local",
        "command": ["node", "<ENGINE>", "mcp", "--cwd", "<PROJECT>"],
        "codemode": false,
        "environment": { "AGENT_TREE_CALLER": "<ADDRESS>" }
      }
    }
  },
  "permissions": [
    { "action": "*", "resource": "*", "effect": "deny" },
    { "action": "agent-tree_*", "resource": "*", "effect": "allow" }
  ]
}
```

These are version 2 keys. With the version 1 form (`mcp.<name>`, `permission` as an object) the
server connected, but the model saw no tools. By OpenCode's documentation, MCP tools are otherwise
reachable only inside its `execute` tool; `"codemode": false` lists them directly. The last
matching permission wins, so the general rule comes first; this example allows nothing but Agent
Tree. Checked by a model's own call of `recovery_show` for another node (`outside_reach`).

The shared background service gives servers the environment of whoever started it, so set the
identity in `environment` only. `opencode run` without `--server` starts that service and leaves it
running: for a separate run start `opencode serve` on its own port and pass `--server`.

### Rush (0.3.0-alpha.1)

`<PROJECT>/.rush/rush.json`:

```json
{
  "mcp": {
    "agent-tree": {
      "type": "stdio",
      "command": "node",
      "args": ["<ENGINE>", "mcp", "--cwd", "<PROJECT>"],
      "env": { "AGENT_TREE_CALLER": "<ADDRESS>" },
      "enabled_in_cli": true
    }
  }
}
```

By Rush's help, without `enabled_in_cli` the server does not start in `rush run`; `rush mcp add
agent-tree --local ...` writes the same entry. With locked settings that command is refused, also
with `--local`: ask the owner of the settings. Rush also passes the variable from its own
environment to the server. Rush converts the file to `rush.ktav` beside it, and the model sees the
tools as `mcp_<server>_<tool>`. Checked by a model's own call of `recovery_show` for another node
(`outside_reach`), on a test copy with a hand-written file.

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
with new argument names in `FIELDS`. The command must support `--output-format json-v2` and take
its parse from its caller: `parsedArgs`, plus `argv` where a flag repeats (`argv: true` in the
entry) and `readStdin` where it reads stdin (`stdin: <argument>`). A command that reads the global
parse (`args`, `process.argv`) has to be changed first: the server's own command line never
describes a tool call.

A long-running server must not keep per-command state between calls. The one such memo found, the
process start times used to judge lock owners (`forgetProcessStartTimes`), is dropped per call.

## Verification

Run by CI, not locally: [`protocol.test.js`](../../test/unit/interface/handlers/mcp/protocol.test.js),
[`server.test.js`](../../test/unit/interface/handlers/mcp/server.test.js),
[`parity.test.js`](../../test/unit/interface/handlers/mcp/parity.test.js) and
[`operations.test.js`](../../test/unit/interface/handlers/mcp/operations.test.js) (CLI and MCP on
two identical trees; `knowledge move`, `task done`, recovery),
[`refusals.test.js`](../../test/unit/interface/handlers/mcp/refusals.test.js) (refusals proven
before any write, and the unknown outcome after one) and
[`mcp-server.test.js`](../../test/e2e/installer/mcp-server.test.js) (installed engine, real
process, start refusals).
