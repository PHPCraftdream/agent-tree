# Prompt area_request: backend -> user

- kind: area_request
- from: backend
- to: user
- session: main
- time: 2026-12-09T19:14:37+01:00
- chain: backend
- caller: agent backend (via env)

---

Area request from "backend": a new node "backend/helper" directly below it.
- role: temporary helper for the acceptance check of delegate area
- model: claude-haiku-5-5
- effort: high
- charter from (source): (none)
- reason: live check
Decide with: area approve backend/helper, or area refuse backend/helper --reason "...".
