```ktav agent-tree-metadata
format: 1
id: doc-3e4f7f24-41f7-4d9f-8758-5e9ff781e6b3
key: codex-works-inside-agents
owner: owner
kind: decision
links: []
sources: [
    skills/agent-new/assets/lib/foundation/git/runner.js
    skills/agent/references/integration.md
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Codex leads the tree from inside `.agents`

Decision (2026-12-22, PR #28): when Codex is the harness, its working folder is `<PROJECT>/.agents` and the sources get a separate write rule in a permission profile. Commits are left to the owner.

Reason: the Codex sandbox keeps `.git`, `.agents`, `.codex` and `.aws` inside the working folder read-only, and Node cannot start any child process in it, so git never runs. Checked on Windows with codex-cli 0.178.0 in the unelevated mode, live and with `codex sandbox`.

Rejected:
- the project as working folder with a rule `".agents" = "write"`: still denied on Windows;
- switching the sandbox off: it removes every protection to open one folder.

Not checked: Linux, macOS and the elevated mode.
