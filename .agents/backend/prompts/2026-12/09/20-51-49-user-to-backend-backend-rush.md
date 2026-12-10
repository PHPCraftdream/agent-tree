# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T20:51:49+01:00
- chain: backend
- task slug: backend-rush
- brief file: tasks/2026-12-09-1858-backend-rush.md
- caller: owner

---

Task #43, follow-up 2. The parent committed your branch, merged `main` and ran the whole suite serially. The full output is in `.rush/serial-rush.clean` (read it from the line "failing tests:" down). Same worktree, same rules, with ONE CHANGE: because these process tests have never been executed and iterating blind costs a lot, you may now run YOUR OWN test files, and only them, one at a time: `capc 10 node --test <file>` for `dev/test/process/misc/rush-backend.test.js`, `dev/test/unit/backend/rush-units.test.js` and any other file you wrote or changed. Never run the whole suite or `npm test`, never two test runs at once, never kill a process you did not start (by PID), keep each run short and read the output (pipe it through `sed 's/\x1b\[[0-9;]*m//g'` to strip colors). `capc` is on the PATH. Report each run you made and its outcome.

What failed:
1. In `dev/test/process/misc/rush-backend.test.js`, nearly every test that goes through the adapter fails with `rush backend: model "openai-codex/gpt-6-luna" did not resolve with rush models efforts (exit null): Refusing: the harness behind it is unknown. Nothing was sent.` `exit null` means the child did not run or was killed: most likely the fake rush executable does not answer `models efforts` as the adapter expects, or its spawn fails on Windows (Node 24 refuses to spawn `.cmd`/`.bat` files without a shell: EINVAL; the real rush on this machine is installed as an npm shim, so the adapter must handle a `.cmd` the way the Claude adapter's quoting path does, and the fake must be shaped like a real shim). Find the real mechanism by running the file, fix the adapter if the adapter is wrong (a real `rush.cmd` must work: check how `resolve-exe` and the shared quoting treat it, and what `models efforts` uses to spawn), otherwise fix the fake.
2. "a model that resolves to a local CLI harness is refused" fails with an empty message: same family.
3. "new --backend rush with the ack: born, and session list shows the ack with the session" and "session new --backend rush: refused without the ack, created with it" (real engine in a sandbox): exit 1 instead of 0; read the stderr, probably the same cause.
4. In `dev/test/process/misc/detach-runs.test.js` the test "a run whose process is gone without an end record is lost" failed only at cleanup (`EPERM` removing the sandbox: the real child still owned it). The parent already changed the wait loop to 60 seconds and gave the harness cleanup retries; do not touch those two lines.

After the fixes, run both rush test files until they pass and run `node --check` on what you changed. Report back on task #43: one paragraph: the mechanism, the fix, the runs you made, anything unverified.

---
(Follow-up 2 on tasks/2026-12-09-1858-backend-rush.md — the whole task, including this round, is in that one file in your own working directory.)
