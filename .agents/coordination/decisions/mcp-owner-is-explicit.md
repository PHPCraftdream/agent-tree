```ktav agent-tree-metadata
format: 1
id: doc-c78bd24d-c2e2-4442-a894-7d17a52a34b7
key: mcp-owner-is-explicit
owner: owner
kind: decision
links: []
sources: [
    skills/agent-new/assets/commands/mcp/server.js
    dev/docs/knowledge/mcp.md
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Owner rights over MCP are explicit

Decision (2026-12-22, PR #28): the MCP server acts as the tree owner only with `mcp --owner`. Without an agent identity and without the flag it refuses to start; an agent server never changes identity while it runs.

Reason: live checks showed the silent fallback happening. Codex does not forward `AGENT_TREE_CALLER` to its MCP servers, and Claude Code started at the project root has none, so an agent received the rights of the owner.

Rejected: documentation only (a missing variable would still raise rights without notice); trusting the variable of the harness environment (each harness treats it differently).
