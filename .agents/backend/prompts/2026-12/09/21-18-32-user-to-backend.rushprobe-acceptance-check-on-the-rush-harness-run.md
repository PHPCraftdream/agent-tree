# Prompt send: user -> backend/rushprobe

- kind: send
- from: user
- to: backend/rushprobe
- session: main
- time: 2026-12-09T21:18:32+01:00
- chain: backend, backend/rushprobe
- caller: owner

---

Acceptance check on the rush harness. Run exactly these two shell commands, one after the other, and report each command's exact stdout (first 4 lines at most) and exit code. Do not retry and do not edit any file.

1. node "$AGENT_TREE_ENGINE" subtree backend/rushprobe --cwd "$AGENT_TREE_PROJECT"
2. node "$AGENT_TREE_ENGINE" config set --budget 5 --cwd "$AGENT_TREE_PROJECT"
