Task #48: a repository check that keeps artifacts consistent with the engine version, so the repository never keeps something an old version could do and the new one cannot.

Your git worktree: `worktrees/check-artifacts` on branch `feature/check-artifacts` (path relative to the project root; from your cell it is `../../worktrees/check-artifacts`). It starts from the current `main`, which already has the tree format version (`lib/coordination/format.js`, `migrate`) and `npm run test:serial`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back.

Why: the project is developed with its own tool, and its artifacts (skills, docs, installer, scripts) must never drift from the engine. Today nothing stops a SKILL.md table from listing a command the dispatcher lacks, a doc from linking a deleted file, or a machine-specific path from reaching the public repository.

Wanted (acceptance):
1. `npm run check:artifacts` runs the checks below over the tracked files (use `git ls-files`, not a directory walk, so ignored local files never count), prints one line per finding with file and line, and exits 1 when anything is found. Put the logic in `dev/scripts/` as importable functions plus a thin entry, like the other scripts there.
2. It also runs as part of `npm test` and CI: a test under `dev/test/` that calls the same functions against the real repository and fails with the findings. A test that only checks a fixture is not enough.
3. Checks (decide the precise rules from the code; where a rule would create false positives, allow it with an explicit short allowlist next to the script and say why):
   1. Command table vs dispatcher: every command named in the table of `skills/agent/SKILL.md` exists in the engine's dispatcher, and every dispatcher command is documented in one of the two SKILL.md files.
   2. Dead references: relative markdown links in tracked `.md` files resolve to existing files; where a link carries a line range anchor (`#L10-L20`), the range lies within the file.
   3. Scripts: every `npm run <name>` mentioned in tracked docs exists in `package.json` scripts.
   4. Private paths: no tracked file contains a machine-specific absolute path (a Windows drive path, a user home path); explain any allowlisted test fixture.
   5. Tree format: `ENGINE_FORMAT_VERSION` equals the highest `to` of `MIGRATION_STEPS`, the steps are contiguous from 0, and `dev/docs/CHANGELOG.md` mentions `format_version`.
   6. Anything else you find that is the same class of drift (for example the skill version markers against the engine, or the installer bundle against the skills sources, if such a relation exists): include it only if you can state its rule in one sentence.
4. Run the new check mentally against the repository as it is now. Fix every real finding in the same change (stale link, stale table row, leftover reference), and list what you fixed and what you left as a documented allowlist entry. Do not weaken a rule just to make the repository pass.
5. Same change, no leftovers: add `check:artifacts` to the commands list in `.github/CONTRIBUTING.md`, update the matching page in `dev/docs/knowledge/` (tests page), a `dev/docs/CHANGELOG.md` line under Unreleased, and keep every file within the structure gate limits (read `dev/scripts/structure.js`; mind the limit on entries per directory).

Non-goals: no new dependencies; do not touch the engine's runtime code; no network.

Report back on task #48: the files you changed, each rule and its false-positive handling, the findings you fixed or allowlisted, and anything you could not verify.

---

## Follow-up 1 (2026-12-09 11:52) — parent ran the check: it passes and bites; one more rule wanted

Task #48, follow-up. The parent staged your files, ran `npm run check:artifacts` (clean) and planted a dead link, a missing npm script and a user-home path in a probe file: all three were reported, so the rules bite. Same worktree, same rules (no commit, no push, no running anything).

The one drift you found is now fixed by the parent, in the same worktree: `Commands: ...` in `skills/agent-new/assets/commands/dispatch.js` (line 207) and in the frozen `dev/test/unit/entry/baseline-entry.js` (line 189) now ends with `runs, migrate`.

Wanted: add the rule you proposed, "the unknown-command message in the dispatcher lists exactly the commands of the switch", to `dev/scripts/artifacts.js`, with a fixture test next to the other rule tests. Keep the file within the structure gate limit (it is already 287 lines, the limit is 500). Add one clause about the rule to the paragraph on `dev/docs/knowledge/tests.md` (298 lines now, limit 300; shorten something else if needed) and mention nothing new in CHANGELOG beyond the existing line.

Report back on task #48: the diff in one paragraph and anything unverified.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (706b263), planted defects found, serial suite green.
