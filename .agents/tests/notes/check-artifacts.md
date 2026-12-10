# check:artifacts

Conclusion: `npm run check:artifacts` (`dev/scripts/artifacts.js`) fails on drift between the tracked skills, docs, installer and engine. It runs in `npm test` and in CI after `check:structure`.

Rules it enforces:
1. Command table vs dispatcher: commands, subcommands, flags match.
2. Every dispatcher command is documented in a SKILL.md.
3. The unknown-command usage message lists exactly the switch commands.
4. Relative links resolve; `#L` line ranges are valid.
5. `npm run` names used in docs exist in package.json.
6. No machine-specific absolute paths (drive letter or user home). The Windows system folder is exempt in code, not in the allowlist.
7. Tree migration steps and `format_version` in the changelog agree with the engine.
8. Skill registry: `ALL_SKILLS` matches the skill folders; ownership marker present.

Discovery uses `git ls-files`: ignored local files never count, and new files must be staged before the check sees them.

Engine import: only pure data (`ENGINE_FORMAT_VERSION`, `MIGRATION_STEPS`, `COMMAND_FLAGS`, `GLOBAL_FLAGS`, `SentinelAgentTree`, `ALL_SKILLS`). Dispatcher `case` labels and the usage message are read as text.

Exceptions live only in `dev/scripts/artifacts-allowlist.js`. Each entry needs a `reason`. It has two lists:
1. `NPM_SCRIPTS`: `npm run` names that are not package.json scripts, per file (one entry: `gen:docs` in a historical design note).
2. `PRIVATE_PATH_LINES`: a file, a text fragment unique to the line, and a reason (seven entries: synthetic fixtures in `dev/test/unit/backend/claude-units.test.js`, illustrative samples in `dev/docs/design/test-plan-agent-tree.md`, one comment in `skills/agent-new/assets/backends/claude/argv.js`).

Rule for changes: prefer fixing the doc or code over adding an allowlist entry; keep the list short.
