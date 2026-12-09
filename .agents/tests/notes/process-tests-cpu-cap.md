# Process tests under a CPU cap

Conclusion: process-test deadline misses come from running test files in parallel inside one CPU cap. Each file alone passes; the parallel set does not fit the cap and the process tests time out. The fix is to run files one at a time.

Evidence: under `wnice -c 10` (10 percent CPU cap), `npm test` misses deadlines in five slow process tests. `npm run test:serial` on main: 585 tests, 583 pass, 2 skipped, 0 fail, about 20 minutes.

How to run:
1. `npm test` — default, parallel files, unchanged.
2. `npm run test:serial` — adds `--test-concurrency=1` after `--test`; needs Node 20.10 or later; on older Node it errors (except `--list`, which never launches).
3. `npm run check:tests` (`--list`) — lists test files without running them, on any Node version.

Not decided: whether CI runners (Ubuntu, Windows, Node 18.17, `npm run test:coverage`) miss the same deadlines. No CI evidence; CI does not use serial mode.

Do not raise test timeouts to hide this; the process tests are not edited unless a task says so.
