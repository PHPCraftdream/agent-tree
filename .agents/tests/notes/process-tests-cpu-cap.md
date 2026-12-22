```ktav agent-tree-metadata
format: 1
id: doc-7cc4fae4-93ae-4edc-8b97-8c0ab365f45a
key: process-tests-cpu-cap
owner: owner
kind: note
links: []
sources: [
    dev/scripts/tests.js
    .github/workflows/ci.yml
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Process tests under a CPU cap

Conclusion: process-test deadline misses come from running test files in parallel inside one CPU cap. Each file alone passes; the parallel set does not fit the cap and the process tests time out. The fix is to run files one at a time.

Evidence: under `wnice -c 10` (10 percent CPU cap), `npm test` misses deadlines in five slow process tests. `npm run test:serial` on main (December 9): 585 tests, 583 pass, 2 skipped, 0 fail, about 20 minutes.

How to run:
1. `npm test` — default, parallel files, unchanged.
2. `npm run test:serial` — adds `--test-concurrency=1` after `--test`; needs Node 20.10 or later; on older Node it errors (except `--list`, which never launches).
3. `npm run check:tests` (`--list`) — lists test files without running them, on any Node version.

CI does not need serial mode: `npm run test:coverage` runs files in parallel on all eight runners (Ubuntu and Windows, Node 18.17 to 24) and passes. The misses belong to a capped local run.

Do not raise test timeouts to hide this; the process tests are not edited unless a task says so.
