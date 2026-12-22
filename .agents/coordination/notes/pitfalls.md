```ktav agent-tree-metadata
format: 1
id: doc-941dfa95-313b-4040-8045-bc813fd8d62e
key: pitfalls
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/views/locks-display/core.js
    skills/agent-new/assets/lib/foundation/state/args.js
    skills/agent-new/assets/lib/coordination/format.js
    skills/agent-new/assets/commands/dispatch.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Pitfalls found

Conclusions. Each one has a reason in the code.

1. `lockEntries(address)` (`lib/views/locks-display/core.js`) unlinks the legacy `_meta/<address>/lock.json` on every call. Any check that must leave the tree untouched uses `lockEntriesReadOnly()`. The migrate refusal test (`migrate.test.js`, "changes nothing") caught this once.

2. `CONFIG_DEFAULTS` (`lib/foundation/state/args.js`) must not carry `format_version`. The merged config reader `{ ...CONFIG_DEFAULTS, ...stored }` would report a missing field as the default, so every old tree would read as current and migrate would never run. Format reads go through `readTreeFormat()` (`config.ktav`, then the raw `config.json`).

3. Tests that build a "newer" tree must derive the version as `ENGINE_FORMAT_VERSION + 1`. A hard-coded 2 or 3 breaks as soon as the format moves.

4. A test that hand-builds a tree with passports and no `config.json` models a legacy tree. Do not stamp it in the test helper unless the test is about the stamp.

5. Adding a migration step changes `MIGRATION_STEPS` and `ENGINE_FORMAT_VERSION`, and `dev/scripts/artifacts.js` checks both plus the CHANGELOG mention of `format_version`. `artifacts.test.js` covers the CHANGELOG line.

6. The format gate sits in `dispatch()`, and for `--output-format` in `dispatchOutputFormat()` (`json-v2.js`): a change to one needs the other. Putting it in `dispatchCommand()` changes the parity harness results against the frozen baseline.

7. `migrate` refuses when a node lock is live, but takes only the config mutex itself. It must not take session locks; a session that starts during a run is not blocked, which is accepted because the steps touch no session state.

8. A torn lock is not counted as live by migrate: an unreadable file is stale, and the migration leaves it as it is. Covered by "a torn (unparseable) lock file is not live" in `migrate.test.js` (PR #28).
