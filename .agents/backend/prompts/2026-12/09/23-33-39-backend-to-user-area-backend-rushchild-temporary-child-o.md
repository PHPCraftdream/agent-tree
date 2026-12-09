# Prompt area_request: backend -> user

- kind: area_request
- from: backend
- to: user
- session: main
- time: 2026-12-09T23:33:39+01:00
- chain: backend
- caller: agent backend (via env)

---

Area request from "backend": a new node "backend/rushchild" directly below it.
- role: temporary child on the rush harness
- backend: rush
- model: openai-codex/gpt-6-luna
- effort: low
- charter from (source): (none)
- reason: live check
Decide with: node "<ENGINE>" area approve backend/rushchild --cwd "<PROJECT>", or node "<ENGINE>" area refuse backend/rushchild --reason "..." --cwd "<PROJECT>".
