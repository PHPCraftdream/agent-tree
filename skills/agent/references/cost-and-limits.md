# Cost, limits, and billed-but-unborn calls

When this applies: a refusal over budget or unknown cost, a limit you need raised, or a billed call that never produced an agent.

## Failed turns and unknown cost

- A failed turn from a process that actually launched is recorded, not erased: a `[TURN FAILED: ...]` entry plus a `partial: failed turn` commit when the cell's git state is safe; if it becomes unsafe, that salvage commit is skipped with a warning. `launchFailed` means the process never launched and does not get this salvage handling. When the backend prices a failed turn, the real figure is booked like any other turn — no under-count, no block. When it doesn't (no figure to trust), `cost` under-counts afterwards and the session's `unknown_cost_calls` increments, so if `budget_usd` is set on this scope, the *next* call there is refused ("the cap can no longer be trusted") until a human sorts out the real spend: `cost unresolved` lists the blocking journal entries and `cost acknowledge <id> (--cost N | --unknown-accepted)` resolves each — that two-step resolves an unknown-cost journal entry. An unpriced failed turn doesn't just under-report — it can block the scope outright.

## budget_usd is an admission threshold, not a hard guarantee

- `budget_usd` is an admission threshold, not a hard guarantee. A call first reserves a conservative cost estimate via a journal intent record — one short atomic check-and-reserve under the cost journal's mutex (committed spend + live reservations' estimates vs. the cap) — then runs with NO budget lock held, so concurrent calls sharing a capped scope are not serialized anymore. The reservation only bounds the admission estimate; it does not cap backend spend. The estimate is the average of the last 8 trusted settled calls in the scope, floored at $0.01 — a sliding window, so one expensive outlier ages out instead of raising the bar forever. Real costs can exceed estimates, and concurrent real costs may exceed the sum of their estimates, so there is no guaranteed hard upper bound on budget overshoot. When the cap would be exceeded by an estimate, the call is refused BEFORE it runs (exit 2, nothing billed) and the refusal names `request-limit <address> --field budget_usd --value <N> --reason "..."` as the way to ask for more. Trust is the gate: a scope with an untrusted cost figure (unknown-cost or abandoned intent) is refused outright until a human resolves the real spend via the `cost unresolved` → `cost acknowledge` flow above.

## Limit increases are escalated, never decided by you

A limit refusal names the command: `request-limit <address> --field F --value V --reason "..."`. Run it — it only records the ask (exit 5). Relay it up the chain to the root, whose "parent" is the user, and ask them in the chat. Only after an explicit yes run `limits approve <address> --field F --value V`, never on your own judgment.

## Failed births

A `runs` row marked `(no node)` means there is a recorded call for an address without a passport; it does not prove that the call was billed. `launchFailed` can mean no billed turn occurred. Inspect the run outcome and cost availability rather than treating `(no node)` as proof of spend. When a call did run, whether its cost is available decides which half of the unknown-cost flow above applies: priced → booked like any turn; unpriced → `cost unresolved` / `cost acknowledge`, the same two-step as an unpriced failed turn.
