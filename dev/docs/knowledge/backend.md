# Backend internals: Claude CLI, rush, codex, and Git supervision

Practical map of the shipped backend, its process boundary, and the separate Git bookkeeping supervisor. Current code and the backend contract are authoritative; the recovered design notes preserve reasoning, not current behavior. Evidence citations below use the aliases in the legend; line ranges refer to the checked-in files, not to this page. This page incorporates upstream fixes fc9e2a7 and b209379 read via `git show`, although this checkout may predate them; UWatch and KD citations refer to the b209379 snapshot, UVerdict citations to fc9e2a7, and other citations to checked-in files.

## Evidence key

- [R — backend contract / checklist](../../../skills/agent-new/assets/backends/README.md)
- [E — Claude entry module](../../../skills/agent-new/assets/backends/claude.js)
- [O — Claude options](../../../skills/agent-new/assets/backends/claude/opts.js) · [A — argv quoting](../../../skills/agent-new/assets/backends/shared/argv.js) · [X — executable resolution](../../../skills/agent-new/assets/backends/shared/resolve-exe.js)
- [C — Claude call mapping](../../../skills/agent-new/assets/backends/claude/call.js) · [W — worker source](../../../skills/agent-new/assets/backends/shared/worker-src.js) · [H — worker host/watchdog](../../../skills/agent-new/assets/backends/shared/run-via-worker.js)
- [I — engine backend invocation](../../../skills/agent-new/assets/lib/foundation/backend-call/invoke.js) · [G — Git runner](../../../skills/agent-new/assets/lib/foundation/git/runner.js) · [Q — Git orphan markers](../../../skills/agent-new/assets/lib/foundation/git/orphan.js)
- [UUnits — backend unit tests](../../../dev/test/unit/backend/claude/claude-units.test.js) · [UWatch — watchdog tests](../../../dev/test/unit/backend/claude/claude-watchdog.test.js) · [UKill — timeout tests](../../../dev/test/unit/backend/claude/claude-timeout-kill.test.js) · [UVerdict — orphan verdict tests](../../../dev/test/unit/backend/claude/claude-orphan-verdict.test.js) · [UExe — executable hijack tests](../../../dev/test/unit/backend/claude/claude-exe-hijack.test.js)
- [P — process-test README](../../../dev/test/process/README.md) · [KG — Git kill-tree tests](../../../dev/test/process/kill-tree/lib-git.kill-confirmation.test.js) · [KS — sysdir tests](../../../dev/test/process/kill-tree/runtime.sysdir-resolution.test.js) · [KD — double-failure test](../../../dev/test/process/kill-tree/runtime.git-orphan-double-fail.test.js)
- [CONTRIBUTING](../../../.github/CONTRIBUTING.md) · [SECURITY](../../../.github/SECURITY.md) · [CHANGELOG](../CHANGELOG.md) · [historical design-note warning](../design/README.md) · [historical plan](../design/plan-agent-tree.md)
- [test cleanup helper](../../../dev/test/helpers/process-cleanup.js) · [owned-PID cleanup test](../../../dev/test/process/accounting/process-cleanup.test.js) · [stub process harness](../../../dev/test/helpers/backend-harness.js) · [lock verdict fallback](../../../skills/agent-new/assets/lib/coordination/locks-core/session.js) · [Git runtime timeout test](../../../dev/test/process/kill-tree/runtime.p3-polish.test.js)
- [Git repository orchestration](../../../skills/agent-new/assets/lib/foundation/git/repository.js)
- [J — agent environment](../../../skills/agent-new/assets/lib/foundation/backend-call/agent-env.js) · [K — caller identity](../../../skills/agent-new/assets/lib/foundation/state/caller.js) · [KU — caller tests](../../../dev/test/unit/entry/caller-identity.test.js) · [KE — agent environment tests](../../../dev/test/unit/backend/agent-env.test.js)

## Scope and call path

The backend contract is one synchronous `call(opts)` for one turn. The engine already runs the enclosing CLI as a blocking background job. The Claude backend translates that call into the native `claude -p --output-format json` CLI; session identity, billing, salvage, and lock policy remain engine responsibilities. Backend errors are returned as well-formed failed turns if the call ran; only errors known before launch should throw. [R:20-77,92-119] [I:9-48,81-102] [C:63-96,117-179]

The runtime uses Node built-ins for child processes, workers, filesystem, temp paths, crypto, and synchronization; it relies on the installed `claude` CLI and `git` executable rather than a JavaScript process-management library. Windows kill support uses the OS `taskkill.exe`. [W:1-5,22-24] [G:10-15,72-74] [CONTRIBUTING:9-10]

Call path:

1. Registry discovers the top-level `backends/*.js` plugin. `claude.js` is the entry file; `claude/` is its implementation directory, not a second registered backend. [R:3-18,224-232] [E:33-50]
2. `callBackend()` resolves the plugin, supplies cell `cwd`, project `addDir`, model, effort, system prompt (built from the resolved tree policy's `initiative`), resume/fork identity, message, backend options, and the resolved tree `policy`; then checks the return shape. [I:9-39,49-96] Under `agent_engine=allow` it also passes `env`: the four `AGENT_TREE_*` variables built by `agentEnv()` (`backend-call/agent-env.js`). The key is absent otherwise. [I:23,38]
3. `call()` validates opts, resolves Claude before spawning, builds and quotes CLI arguments, sends message on stdin, and invokes `runViaWorker`. [C:28-96]
4. Worker writes a JSON result file and signals the shared done flag; the main thread returns a spawnSync-shaped result to `call()`. [W:1-18] [H:35-46,68-106]
5. Engine handles successful identity/cost persistence and failed-turn salvage. An already-spawned backend must not throw if supervision is lost: return `isError` and `orphanPossible:true` so the engine can retain the lock. [I:18-20,81-102] [R:50-119]

The split matters at failure boundaries: `callBackend()` classifies throws as pre-call rejection, while a returned malformed object means a call may have run and its cost is unknown. A caller that catches worker loss and throws would incorrectly free the session lock and report a zero-cost rejection. [I:13-48,81-96] [R:56-69,100-119]

This knowledge page describes backend implementation and interactions only. It is not a threat-model certification, backend replacement recipe, or guarantee that every CLI release preserves resume, permissions, cost reporting, or kill behavior. The README contract explicitly requires empirical re-checks after CLI updates. [R:180-184,221-222] [SECURITY:6-19,27-34]

## Contract invariants to preserve

| Situation | Required meaning / behavior | Evidence |
|---|---|---|
| Pre-call input is invalid | Throw before network/spawn; engine journals `rejected` and cost 0. | [R:56-69,123-129] [I:13-48] |
| Process ran and turn failed | Return `isError:true`; engine can salvage partial files and record a failed call. | [R:56-70,207-213] [I:98-102] |
| Process never started | `launchFailed:true` only when it did not start; engine skips salvage/bookkeeping for the absent turn. | [R:92-99] [C:41-54,117-132] |
| Supervision lost after possible launch | `isError:true, orphanPossible:true`, never throw or retry; session lock remains suspected-orphan. | [R:100-119] [C:8-21,97-116] [H:19-32,76-91] |
| Tree kill confirmed | Explicit `orphanPossible:false`; not omission. Engine honors the typed verdict above the legacy timeout-text fallback. | [R:106-115] [C:135-142] [I:69-80] |
| Success | Nonempty `sessionId` is mandatory; engine stores it verbatim for later resume. | [R:70-76] [I:52-65] |
| Cost | Numeric zero is not automatically “unknown”; `costAvailable:false` explicitly marks unavailable/structural-zero billing. Missing both number and `true` is unknown. | [R:77-90] [C:157-179] |
| Response shape invalid | Engine treats it as a call that ran with unknown cost, not a pre-call rejection. | [I:81-96] [R:60-69] |
| `orphanPossible:true` or `launchFailed:true` on success | Semantically invalid; engine rejects malformed shape. | [R:114-119] [I:73-80] |
| Per-session timeout | Backend enforces its timeout; engine records `timeoutMs` in lock metadata so liveness staleness tracks the configured ceiling. |
| Non-default tree policy key not listed in `policyKeys`; or a restrictive default of a rule key (`agent_engine`, `agent_push`) not in `policyEnforced` at `new`/`session new` without `policy-unenforced=ack` (advisory `initiative` never needs it) | Refused at admission (exit 1) in `wake()`, `new` and `session new`, before any lock, journal intent or spawn. Nothing is billed. | [R:121-139] [O:15-24] |
| `agent_engine=allow` for a backend whose `envKeys` lacks one of the four `AGENT_TREE_*` variables | Refused at admission (exit 1) before any lock, journal intent or spawn. Nothing is billed. | [registry.js:67-84](../../../skills/agent-new/assets/lib/foundation/state/registry.js#L67) |
| Default policy | No `env` on the backend call and none on the spawn; argv and system prompt as before. | [I:23,38] [C:95] [prompt.js:11] |

## Options, argv, and executable lookup

- Only known option is `timeout`; default is 20 minutes. Accepts `ms`, `s`, `m`, `h`, or bare minutes; rejects malformed, zero/negative, non-finite, over-24-hour values and unknown keys. Unknown keys are not silently accepted. [O:1-24] [R:121-139]
- Tree policy (`policy`, `policyKeys`): each key resolves per call from the node's `new --policy` override, the nearest ancestor passport, then `config.policy` (`coordination/meta/impl.js` `resolvePolicy`). `admitCallPolicy` refuses a non-default key the backend does not list in `policyKeys` (`state/registry.js` `assertPolicyHonored`) before any lock or journal intent. The adapter lists all three keys: `agent_engine=allow` drops the two engine denies and `agent_push=allow` the two push denies [C:57-62,75]; `initiative=free` changes only the closing sentence of the engine-built system prompt, so the adapter never builds prompt text itself. `initiative` is advisory (`lib/foundation/state/policy.js` `POLICY_ADVISORY`): never in `policyEnforced`, never an ack. [R:36-42] `agent_engine=allow` also brings `env` and one system-prompt paragraph (`prompt.js:11`). `assertPolicyHonored` refuses that policy for a backend whose `envKeys` does not name all four variables ([registry.js:67-84](../../../skills/agent-new/assets/lib/foundation/state/registry.js#L67)). The Claude adapter declares all four, merges them over `process.env` in `call()` [C:95], and the worker passes them to the spawn [W:44]. The default policy changes none of this.
- `validateOpts()` runs before billed work; `timeoutMs()` informs lock staleness. The engine-side resolver calls the optional exports and validates returned values. Registry helpers are in [registry.js:54-84](../../../skills/agent-new/assets/lib/foundation/state/registry.js#L54).
- All arguments are quoted because `shell:true` uses `cmd.exe` on Windows. `%` is rejected on Windows; newline in any CLI arg is rejected because it can break parsing and silently drop `--resume`. User message goes on stdin, not argv. [A:1-56] [C:56-96] [R:156-163]
- Resolve executable before spawn. Windows searches allowed PATHEXT entries in PATH order; POSIX requires executable regular file. Relative PATH entries become absolute and entries equal to `cwd` are skipped. Spawn uses that exact absolute path, rather than allowing shell re-resolution from the writable cell cwd. [X:5-36] [C:41-54,83-96]
- Retry only spawn-level `ETIMEDOUT`/`EAGAIN` when status and signal are both null: up to three retries with 500/1000/2000 ms backoff. A timeout-killed process is not retried, and neither is a possible orphan. [C:97-116]
- Nonzero exit/signal is failed-after-running, not `launchFailed`; malformed JSON and CLI error JSON are also failed turns. Numeric `total_cost_usd` is treated as available even if it is zero; this is a mapping rule, not proof that every account tier’s zero is a true free call. [C:117-179]

### Failure classification at a glance

| Observation at backend boundary | Interpretation | Expected downstream consequence |
|---|---|---|
| Resolver returns no Claude executable | No child attempted. `call()` returns `isError:true, launchFailed:true`. | Engine does not salvage or book a ran call. [C:41-54] [R:92-99] |
| Worker constructor throws | Synchronous proof that worker was never created; safe pre-call throw. | `callBackend()` writes a rejected run; there is no child to orphan. [H:48-56] [I:40-48] |
| Worker starts but no report / heartbeat lost | Child may have been launched; return typed possible-orphan. | Keep session blocked for human reconciliation; do not auto-retry the turn. [H:76-91] [C:97-102] [R:100-119] |
| Timeout tree kill confirmed | Process ran; response is failed, with `orphanPossible:false`. | Normal failed-turn salvage can run, and session lock may release. [W:149-170] [C:135-142] [claude-orphan-verdict.test.js:36-93](../../../dev/test/unit/backend/claude/claude-orphan-verdict.test.js#L36) |
| Timeout tree kill not confirmed | Process ran; response is failed, with `orphanPossible:true`. | Retain suspected-orphan lock; human verifies process is gone before forced release. [W:149-170] [R:100-119] |
| Child exits nonzero without our timeout | Abnormal completed process, not missing launch. | Failed turn with stdout/stderr retained in result text. [C:144-152] |

These are not interchangeable error labels. In particular, do not infer `launchFailed` from stderr text, exit 127/9009, or a timeout sentence after a child existed; README explains that shell error text can also be produced by an agent’s own command. [R:92-99] [C:41-54,117-151]

### Permission boundary and failure classification

- Backend receives `cwd` as the cell, `addDir` as project work area, and `agentsRootAbs` so it can deny `_meta/**`; it is the backend’s job to honor those arguments. [R:141-163] [I:26-39]
- The reference backend labels itself `path-scoped`, but that label is self-reported and engine does not enforce it. Claude allows Bash intentionally; its textual Bash denies are accident guard rails, not a containment boundary. Do not read the permission label as proof that arbitrary shell commands cannot reach siblings or project files. [R:25-35] [E:5-31]
- In particular, the reported `_meta` read denial applies to tool permissions checked in the empirical setup; it does not establish a general filesystem sandbox for Bash. Verify read and write boundaries separately and record which tool path was exercised. [R:194-199] [E:21-31]

### Caller identity

- Caller identity (`AGENT_TREE_CALLER`, cell cwd, owner) and the owner-only command list are engine behaviour (`state/caller.js`, `dispatch.js`), not backend behaviour. Guard rail, not a security boundary: an agent with Bash can still edit files or run the engine from outside its cell.

## Supervision sequence and verdicts

`call()` must remain synchronous at its public boundary, while `spawn()` and its timer run in a Worker. The host thread waits in 500 ms `Atomics.wait` iterations; worker reports output through a unique temp JSON file, sets a done flag, and notifies. Worker drains stdout/stderr so a blocked host does not leave a pipe full. [W:1-18,20-45,120-178] [H:45-46,58-75,94-106]

Heartbeat details matter:

- Worker’s first statement sets heartbeat; an interval refreshes it every 250 ms. Main thread sees integer-second heartbeat values, checks done first, and counts **quiet loop iterations** (500 ms each), not elapsed wall time. This avoids treating machine sleep alone as worker silence. [W:22-28] [H:8-17,58-91]
- Startup deadline is 10 seconds; heartbeat-stall budget is 10 seconds, about 20 quiet 500-ms loop iterations (the heartbeat interval is 250 ms, so that is about 40 missed heartbeat intervals). These are watchdog limits, separate from the configured call timeout. [H:8-17,61-91]
- **Do not interpret heartbeat as proof the child spawned.** The heartbeat is written before `spawn()` (`W:27,36-43`). It proves worker execution, not child creation. If the worker gives no first heartbeat before startup expiry, termination is asynchronous, so code conservatively reports a possible orphan rather than claiming never-started. [H:84-91]
- **Comment/source discrepancy:** `run-via-worker.js:8-12` says heartbeat before spawn proves the child launched; the source order above disproves that claim. Avoid copying the stronger wording into docs or code assumptions.

At call timeout (default 20 minutes; `timeout` override at most 24 hours), worker attempts a process-tree kill and reserves a further 15 seconds before force-finish reporting if child close never arrives. Timeout produces `ETIMEDOUT` + `SIGTERM` in the spawnSync-shaped result. [O:1-24] [W:130-178] [C:37-40,126-151]

| Platform | Kill attempt | Confirmation | Residual / fallback |
|---|---|---|---|
| Windows | Resolve `taskkill.exe` from Node loader’s `kernel32.dll` directory, hardcoded system path as last resort; invoke `/PID <spawned-root> /T /F`. Never resolve through cwd, PATH, or environment variables. | Independently poll the spawned root PID; only `ESRCH` proves gone. `taskkill` status is diagnostic only: both zero/no-op and nonzero/leaf-first races are possible. | Confirmation is root-only. A surviving chain-intact descendant beside a dead root is an explicitly accepted residual risk. If taskkill cannot run or root remains alive after poll, direct-child SIGKILL is only best effort and verdict stays unconfirmed. [W:182-227,55-76,83-118] |
| POSIX | Spawn child detached as process-group leader; `kill(-pid, 'SIGKILL')` attempts the group. | Successful group signal is marked confirmed; unlike the Windows path, code does not independently poll every member afterward. | If group kill throws, direct-child SIGKILL fallback does not establish whole-group death; verdict remains unconfirmed. [W:36-45,106-118] |

Root-only Windows confirmation is an intentional limit, not a blanket assertion that all descendants were independently enumerated. Source says whole-tree confirmation was built and reverted because dependency-free Windows enumeration was not accepted; this is the source’s explanation, not independent inspection of the discarded implementation. [W:90-95]

**Do not signal again after a confirmed verdict.** Code only attempts direct-child fallback inside `if (!killedByUs.confirmed)`; a confirmed kill skips that fallback. This avoids re-signaling a PID after its death has been established. PIDs can be reused on Windows, so re-signaling a confirmed-dead PID can signal an unrelated process belonging to the user. Test fixtures must consume/forget the dead PID. The helper’s `ESRCH forgets an owned dead PID and repeated stops never probe or signal a reused target` models this without signaling anyone. [W:110-118] [process cleanup test:176-204](../../../dev/test/process/accounting/process-cleanup.test.js#L176) [KG:217-225]

On an unconfirmed verdict, the fallback is deliberately described as best-effort: it reaches only the direct shell/child, not necessarily descendants. A correct safety report must leave confirmation false even if the fallback signal call itself returns without throwing. [W:110-118] [G:248-253]

A confirmed timeout sets `killConfirmed:true` in worker report; `runViaWorker` forwards it; `call()` maps it to explicit `orphanPossible:false`. An unconfirmed kill sets `orphanPossible:true`. Lost worker likewise returns typed possible-orphan; call returns without retry. [W:149-170] [H:97-103] [C:97-116,135-142]

### Reading a timeout result

- `launchFailed:true`: nothing started, nothing to salvage. `isError:true` + `orphanPossible:false`: the turn ran and its death is confirmed. `isError:true` + `orphanPossible:true`: the process may still run; the engine keeps the suspected-orphan lock. A missing field is legacy: the engine falls back to timeout text [skills/agent-new/assets/lib/coordination/locks-core/session.js:192-220](../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L192) [R:109-115].

**Inferred risk, not reproduced:** synchronous `spawnSync(taskkillPath, ...)` has no timeout (`W:94-103`). It blocks the worker’s event loop before the confirmation poll starts, so heartbeat refresh is paused; under contention this could trigger the main thread’s 10-second stall watchdog. The later PID poll refreshes heartbeat (`W:66-71`), but only after taskkill returns. This is a source-derived risk, not a recorded failure.

## rush adapter (`backends/rush.js`, task #43)

Labels: **live** = observed in this repository's probes (rush 0.3.0-alpha.1, Windows, 2026-12-09); **help** = read from `rush run --help`, `rush sessions --help`, `rush models`; **fake** = the test fake only; **unknown** = not established.

| Engine input | rush mapping | Evidence |
|---|---|---|
| `model` | `--model <spec>`, overriding the `--role` slot. Resolved first by `rush models efforts <spec>` (read-only, cached per process): an unresolved model, or a provider `local-cli` (a local CLI harness that rush runs with its bypass flag, help), throws before any turn | live: `--model` overrode the slot (`sessions cost --by model`); fake: resolution and refusal |
| `effort` | `--effort`, only low, medium, high; other levels throw | help; providers drop unsupported levels silently; applied level **unknown** |
| `systemPrompt` | `--system-prompt`; replaces rush's default prompt, persisted on the session | live: a prompt-only instruction changed the answer; input tokens fell 10.1k to 8.3k |
| `message` | stdin only (the adapter passes no args) | live |
| `cwd` (cell) | `--cwd <cell> --data-dir <cell>/.rush` | live |
| `addDir`, `agentsRootAbs` | no flag: rush has no add-dir and no deny list | live: write, bash and view all reached `../` above the cell |
| `resumeSessionId` | `--session <id>` after a `sessions show` probe; unknown id throws | live: resume recalled the first message; same id from another cwd = a fresh session |
| `fork` | `sessions fork <src> --session <new>`, then the turn continues the copy | help; **unknown** live |
| `env` (`agent_engine=allow`) | the four `AGENT_TREE_*` names merge over the environment of the rush process (`envKeys`) | live: `AGENT_TREE_PROBE=zebra-42` set for `rush run` printed `zebra-42` from the agent's bash tool |
| `timeout` | `--timeout Ns` plus the worker kill at the same deadline | live: `--timeout 3s` gave exit 1, exit_reason timeout; tree kill: fake only |
| sessionId, answer | envelope `session_id` (equal to the id passed), `final_text` | live |
| cost | `usage.delta_cost_usd`, booked only when > 0; zero is `costAvailable:false` | live: every call 0 with `priced:false` |
| cache | `usage.session.cache_read_tokens` (per call) | live: 0 on a new session, 8064 on a resume |

Failure mapping: `exit_reason` `end_turn` or `stop` completes; any other value is isError with the partial text (live: timeout; the rest from the binary's strings). Exit 75 is `launchFailed` (help). Binary missing or spawn never started: `launchFailed`. A bad `--model` exits 1 with no envelope (live) and is isError with unknown cost. Our confirmed tree kill: isError plus `orphanPossible:false`; unconfirmed or lost worker: `orphanPossible:true`; non-JSON stdout: the malformed text. Continuity lost, or a model that is refused: a throw before any turn (booked rejected, cost 0).

Store: rush writes `<cell>/.rush/` and its own `.gitignore` containing `*`; the engine's cell `.gitignore` also lists `.rush/` (`git/repository.js` `KNOWN_TRANSIENT_TOOL_DIRS`). Live: nothing from the store reached git.

Permissions: `permissionModel: 'none'` means the adapter enforces no restriction at all. Rush auto-approves every tool permission; the user's rush config has no `permissions` block (live check of `rush.ktav`). `policyKeys` lists all three keys (relaxing = "do not deny", which rush satisfies); `policyEnforced` is empty, so the restrictive defaults `deny`, `deny` are prompt text only: `new` and `session new` need `--backend-opt policy-unenforced=ack` (`initiative` is advisory and needs none). `envKeys` lists all four variables. The shell tool of a rush agent is not scoped by the adapter: the engine's reach rules and owner-only list are the only limits on what that agent runs.

Process and tests: the shared worker (`backends/shared/`) gives the same timeout, tree kill and confirmation rules as Claude. Tests: `dev/test/unit/backend/rush-units.test.js` (pure, via inject), `dev/test/process/misc/rush-backend.test.js` (fake rush, tree kill), `dev/test/process/misc/rush-policy-birth.test.js` (birth and session new through the engine).

## codex adapter (`backends/codex.js`, task #44, not released)

Labels: **live** = observed in an earlier round on codex-cli 0.163.0 (ChatGPT login, model gpt-6-luna); that round's raw log was deleted in the follow-up cleanup, so only its outcomes remain here; **help** = `codex exec --help`, `resume --help`, `fork --help` read this round; **fake** = the test fixture; **unknown** = not established.

| Engine input | codex mapping | Evidence |
|---|---|---|
| `systemPrompt` | `-c developer_instructions=<prompt, raw>` (argv; quoting rules below) | help: an unparsable `-c` value is a literal; fake: argv test; live effect on the model: unknown |
| `model` | `-m <model>` on exec, resume and fork | help; live: unknown model refused (exit 1); model used: unknown (no event names it) |
| `effort` | `-c model_reasoning_effort="<level>"` | live: `low` ran; applied level unknown |
| `cwd` (cell) | `-C <cell>` on exec; resume and fork have no `-C` (help), so the spawn cwd is the cell for all three | help; live: resume from another cwd recalled the fact |
| `addDir` | not passed; `--add-dir` exists (help) but widens writable roots | decision |
| resume / fork | `exec resume <id> ... -` / `exec fork <id> ... -` | live: resume recalled the fact; fork returned a new thread id; unknown id: exit 1, stderr only, no turn |
| session id, answer | `thread.started.thread_id`; last `item.completed` with `item.type` `agent_message`, its `text` | live: event shape; fake: last-wins, malformed |
| cost | `turn.completed.usage` has tokens, no price: `costAvailable: false`. Exit before `turn.started`: `costUsd 0`, `costAvailable true` | live: usage fields; fake: cost tests |
| cache read | `usage.cached_input_tokens` | live: field present; fake: 7 |
| timeout | shared worker and tree kill; confirmed kill → `orphanPossible:false` | fake: tree kill; live: not run |
| binary missing | `launchFailed`, nothing spawned | fake |
| `env` (`agent_engine=allow`) | merged over `process.env`; `envKeys` not declared | fake: env reaches the process; live: agent shell not verified (see sandbox) |

Flags the adapter does not use (help): `-o`/`--output-last-message` (last text only, no thread id or turn failure); `--ephemeral` ("without persisting session files", resume needs them); `--ignore-user-config` (live: with it the Windows sandbox read as disabled and every shell call was rejected); `--ignore-rules` (skips execpolicy `.rules`; effect unknown); `-s`/`--sandbox` (absent on resume, so `-c sandbox_mode` is used for all three); `--dangerously-bypass-*` and `danger-full-access` (never). Used: `--skip-git-repo-check` (help: runs outside a git repo; the engine decides git work).

Quoting: help says an unparsable `-c` value is taken literally, so the prompt goes raw. The adapter refuses a prompt that could parse as TOML (it must start with a bare word and a space), a newline, a `%`, and on Windows an odd count of `"` (cmd.exe). The real engine prompt passes under all four policy combinations (checked: starts `You are`, even quote count, no `%`, no newline).

Permission model: `sandbox`.
- Adapter enforces: `sandbox_mode=workspace-write` on every run; `network_access` true only under `agent_push=allow`; no bypass flag. `policyEnforced` is empty.
- Codex should enforce (workspace-write, help names the mode): writes limited to the workspace (the cell). `_meta` and other cells lie outside it. Not observed: live, every shell and file-change call in workspace-write did not complete (5 attempts on Windows), and read-only refuses every tool call. Containment, `git push` blocking and env pass-through are unverified.
- `agent_engine=allow` would need `--add-dir <agents root>`: the engine writes `_meta` and other cells, so that root would open every cell and `_meta` to writes. Not in `policyKeys`; refused at admission.
- `agent_push`: network-off is the workspace-write default (not stated in help; unverified). `initiative`: advisory, prompt text only.

Session store: codex keeps threads in `$CODEX_HOME` (default `~/.codex`, the user's home), keyed by thread id, not cwd (live). A tree moved to another user or machine loses its threads (inference). The adapter never writes there.

Tests: `dev/test/unit/backend/codex-units.test.js` (22; pure via inject, plus registry checks); `dev/test/process/codex/codex-backend.test.js` (16; fake codex, real worker, tree kill, real engine birth).

## Git runner is related, not the same backend

Git supervision protects the engine's own add/diff/commit work on the project repository (see "Shared project repository" below). It is adjacent under `lib/foundation/git/runner.js`, not part of `claude.call()`. Each Git invocation runs under a synchronous `spawnSync(node, ['-e', supervisor])`; supervisor owns direct `git` spawn, writes a temp report, and caller maps it back to spawnSync-like shape. [G:1-8,295-353]

| Difference | Claude backend | Git runner |
|---|---|---|
| Outer supervisor | Node Worker; main thread blocks on shared Atomics flags. | Separate Node supervisor child launched with `spawnSync`; report read after process returns. [H:1-6,35-46] [G:40-71,314-353] |
| Spawn form | One manually quoted command string, `shell:true`, because Windows must run `.cmd`; stdin carries user message. | `spawn('git', args)` without shell; empty stdin for noninteractive engine commands. [A:1-14] [W:36-45,130] [G:83-101] |
| Tree strategy | POSIX detached group; Windows taskkill. | Same broad OS kill approach for owned Git child. [W:36-45,83-108] [G:83-89,209-254] |
| Output buffer bounds | stdout and stderr each independently capped at 64 MiB by `call()`/workerData. | stdout and stderr each independently capped at 1 MiB inside the supervisor. [C:96] [W:120-128] [G:90-101,304-312] |
| Time budget | Claude: default 20m, configurable up to 24h; force finish 15s after call deadline. | Git: default 30s (`AT_GIT_TIMEOUT_MS` test seam); force finish +15s; outer supervisor watchdog +25s. [O:1-24] [W:133-138] [G:63-71,255-256,308-319] |
| Main-thread/watchdog | Worker heartbeat every 250ms; 10-second startup/stall budgets and quiet-iteration clock. | No worker heartbeat. SpawnSync watchdog is `timeout + 25s`; if report missing, return `killConfirmed:false`. [H:8-17,61-91] [G:63-71,326-353] |
| Root-PID confirmation poll | Windows poll is 100 iterations plus a final probe; sleeps 5×20 ms + 95×200 ms (~19.1s worst case); Claude refreshes heartbeat each sleep iteration. | Same 100 iterations plus final probe and sleep schedule; Git has no worker heartbeat to refresh. [W:60-76] [G:174-202] |
| Result / engine action | `killConfirmed` maps to contract `orphanPossible:false` when confirmed; unconfirmed backend results retain session locks as suspected-orphan. [C:135-142] [R:100-119] | Result keeps `killConfirmed`; unconfirmed kill halts Git pipeline, writes cell git-orphan marker/fallback, and refuses later Git work. [G:326-353] [Q:110-131,194-220] |

The timeout kill guard, taskkill resolver, PID poll, output diagnostics, and `0/null` normal-close race handling are near-duplicated in the two embedded supervisors, with separate implementations. Both have per-stream ENOBUFS thresholds. Git also pins its automatic commits (`-c commit.gpgsign=false -c core.hooksPath=` and the node's author identity, `gitCell`); the Claude backend has no equivalent commit step. [W:55-76,77-118,149-172] [G:169-254,268-283,295-312]

Why status is not a verdict: a no-op executable can return 0 without killing anything. Conversely, `taskkill /T` walks leaf-first, so Git or a filter shell can exit on its own after a child dies but before taskkill reaches it. The recorded `ACCESS_DENIED` / status 255 therefore coexisted with a dead tree. Requiring status 0 short-circuited independent death confirmation and falsely wedged cells. Keep status/output for diagnosis; use `!tk.error && confirmTreeGone(pid)`. [W:83-105] [G:209-241] [CHANGELOG:64-79] [a2c6666]

When Git kill cannot be confirmed, primary marker is under `_meta/<address>`; fallback is a project/address-owned sidecar in OS temp. Marker write failure is a checkable result; if both fail, the caller must fail closed. [Q:9-33,47-66,110-131,194-220] See `KD` for lock protection when both markers fail.

The Git repository orchestrator calls the runner through `gitCellChecked()`, `initCellGit()`, and `commitCell()` in `repository.js`; those are the pipeline entry points that consume kill verdicts and stop before the next Git step. On later admission, `refuseIfCellGitOrphanSuspected()` blocks the cell until an operator confirms death and clears the marker. [repository.js:302-336](../../../skills/agent-new/assets/lib/foundation/git/repository.js#L296) [Q:185-220]

Git orphan markers are deliberately separate from backend session-lock orphan flags. Similar operational meaning (uncertain writer may still mutate state), but different protected resource, marker path, caller, and recovery command. Do not clear one kind of marker as though it reconciles the other. [R:100-119] [Q:9-33,185-220] [G:326-353]

### Shared project repository

A cell is a plain folder of the project's own repository and has no `.git` of its own. `repository.js` runs every `add`, `diff`, `commit` and read-only check with the cell as cwd, so git resolves the project repository. Each pathspec is `.` minus each direct child cell (`childCellNames`), because a child commits its own folder. `commit --only` takes only those paths, so a path the owner staged elsewhere stays staged. Author and committer are the node's address, passed per invocation (`cellIdentityEmail`, `gitCell`); the owner's repo config is never written. [repository.js:157-169] [G:291-305] The turn subject is `turn <calls> [<session>]: <local date time>`, `YYYY-MM-DD HH:MM:SS+HH:MM` with seconds and the local UTC offset, the same clock as the prompt journal (`localDateTime` in `work/prompts/layout.js`); built at [core.js:235](../../../skills/agent-new/assets/lib/lifecycle/wake/core.js#L235). Older commits keep their UTC `HH:MM` subject.

Before any `add`, `skipReason()` makes read-only git calls and skips the commit, printing the reason once per process and leaving the index untouched, when: the cell still owns a `.git` (a legacy layout, never committed to) [repository.js:226-229]; the project has no `.git`, or git finds another repository from the cell (no repository is created; one warning) [repository.js:187-199]; a merge, cherry-pick, revert or rebase is in progress, or cell paths are unmerged or gitlinks [repository.js:202-224]. A detached HEAD still commits, with one note. A project `.gitignore` hiding `charter.md`, `notes/` or `tasks/` is reported once and never force-added [repository.js:239-246]. An `index.lock` held by the owner's git is retried with the runner's 300 ms and 900 ms backoff; then the commit is skipped with a stderr line and the turn goes on [repository.js:251-261]. Test seams and the real-git cases: `unit/core/git/git-runner.test.js` and `shared-git.test.js`.

Locking: `commitCell` takes the cell mutex, then the tree-wide `_meta/locks/_git.mutex` (`withGitMutex`) [mutex.js:246]. All cells share one `.git/index`, so a per-cell lock alone would let two nodes collide on `index.lock` or stage each other's paths; the cell lock keeps same-cell order. Lock order is always cell, then git. [repository.js:323-336]

`cell_commits` (config, default `current`) is read on every call; `off` returns before any git call, and an unknown or unreadable value counts as `off` [repository.js:140-153] [args.js:52]. `config set --cell-commits` is owner-only because every `config set` is [args.js:194] [config.js:80-85]. Failed-turn salvage still calls `commitCell`, now scoped to the cell path.

Killed git (trap g): supervision and the marker are unchanged. The marker still sits under the cell's `_meta` and halts only that cell's git work. A surviving git process can still hold `index.lock` for other cells; those cells report it and skip softly. [orphan.js:110-131,200-220]

### Format 3 migration

`MIGRATION_STEPS` 2→3 calls `migrateNestedCellRepos` [format.js:66] [legacy.js:85-97]. Under the git mutex, for each address with its own `.git` (sorted): refuse if `.git` is a file or `_meta/<address>/legacy-cell.git` already exists; stage and `commit --only` the pending work, excluding child cells (`migrate: pending changes before the shared git`); rename `.git` to `_meta/<address>/legacy-cell.git`; report a project-index gitlink for the cell [legacy.js:27-68] [legacy.js:70-80]. Every refusal happens before the rename, so the cell keeps its repo and the format stays 2. A rerun resumes and skips cells that are already plain. Failure modes: a file lock in the cell blocks the rename (the refusal names it); a `.git` in a folder without a passport (a failed birth) is not a cell and is untouched; a gitlink in the project index is reported, never removed. While the tree is older than the engine's format (4), `refuseWakeOnOldTree` refuses every waking command on a tree that has a node, with exit 1: `new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new` and `area approve` [format.js:123-147] [dispatch.js:320]. Process tests build their sandbox with `makeSandbox({ gitRepo: true })` when they need commits.

### Detached calls (`--detach`)

`send --detach` and `delegate task --detach` run the same call in a second engine process (`--run-detached <run-id>`, env marker `AGENT_TREE_DETACHED_RUN`). The starter does the read-only refusals first (`preflightSend`, policy, orphan cell) [detach.js:63-71], writes descriptor `state: starting` and spawns the child detached with stdio ignored and no window [detach.js:74-82]. The child takes the session lock and the budget intent in `wake()` and reports `admitted` from inside the message thunk [detach.js:118-150]; the starter then writes the brief and the prompt record and sets `go` [detach.js:92-109]. The child runs runStart with the pre-allocated run id [core.js:92] [meta/impl.js:387-390], the backend call, then writes the terminal descriptor (`done` | `failed` | `refused`) with the result and the `--json` document [detach.js:163-176]. Descriptors live in `_meta/runs/<run-id>.json` (service data, not in a cell). `runs wait` and `runs result` read them [runs-wait.js:14-82]; a run whose pid is gone without a terminal state is `lost` (exit 4) [state/runs.js:51-55]. No format bump: old engines never read `_meta/runs/`, and an old `runs` shows a start line without end as UNKNOWN. A budget refusal is decided in the child, after the spawn. `runs cancel <run-id>` stops the call [runs-cancel.js:73-126]. Rights are checked first: the run's starter or the owner; any other agent, even one above the run node, exits 1 before anything is written [runs-cancel.js:78-81]. A run whose pid is not proven (gone, or alive with a start-time fingerprint different from the one recorded at spawn [detach.js:91]) is `lost`: exit 4, nothing killed [runs-cancel.js:34-38]. Otherwise `cancel_requested` is written first, then `killProcessTree` [tree-kill.js:90-92]: Windows `taskkill /PID <pid> /T /F` by absolute path [tree-kill.js:57-78]; POSIX SIGKILL to the group and to every descendant `ps` listed before the first signal [tree-kill.js:40-52, 80-88]. Confirmed only when those pids are gone within 10 s, never by taskkill's status. Confirmed: the run ends `failed`, exit 12, `cancelled: true` [state/runs.js:52-75]; the lock the run holds is released token-checked; exit 0. Unconfirmed: that lock is flagged suspected-orphan, nothing released, exit 9. Windows has no start time, so its pid check is liveness only (a reused pid is the residual). A killed child writes no end record, so the cancel writes the call's end record itself, before releasing the lock: outcome `cancelled`, no `cost_usd`, once, and only when the start line exists and no end line does [runs-cancel.js:26-31,115] [meta/impl.js:396-412]; `runs <address>` and its `--json` then show `cancelled`, not UNKNOWN. Its budget intent stays unpaired, and the journal reads it as unknown cost (unchanged rule). The starter's system prompt names `runs cancel` and its exit codes [prompt.js:4]. Tests: unit/backend/tree-kill.test.js, unit/lifecycle/wake/runs-cancel.test.js, process/kill-tree/runs-cancel.test.js.

## Tests and what they establish

These files describe different layers of evidence: injected unit tests exercise module decisions without a real Claude install; process tests use real local Git but replace the backend with a stub; only the commit’s reported CLI checks exercised the real Claude program. Keep those categories separate when interpreting a passing test or a historical verification note. [claude-units.test.js:1-7](../../../dev/test/unit/backend/claude/claude-units.test.js#L1) [stub harness:1-5](../../../dev/test/helpers/backend-harness.js#L1) [P:3-7] [a2c6666]

A test that observes `orphanPossible:false` verifies backend verdict mapping, not descendant completeness: Windows confirms only root PID. The engine-level lock-release assertions now target the real lock path and verify that the session lock and suspected-orphan sidecar are absent after confirmed kill. Separate fixture PID probes are evidence only for those recorded fixture processes. [UVerdict:36-93] [KG:202-225] [W:90-95]

| Test file / case | Main assertion | Evidence |
|---|---|---|
| `claude-units.test.js` — `entry surface: name, permissionModel, and the full export set`; `timeout parsing and validation: units, bare-number minutes, and the error ladder`; `call maps a successful JSON envelope and forwards resume/fork/model arguments`; `a killConfirmed result yields the contract typed orphanPossible:false` | API shape, opts, synthetic call results and typed verdicts. | [UUnits:39-313] |
| `claude-watchdog.test.js` — `lost-after-spawn: a stalled worker that already heartbeated returns a typed orphanPossible result, not a throw`; `never-started: a worker that never heartbeats hits the absolute startup deadline and is reported as a possible orphan, not a clean pre-call failure`; `an unconfirmed taskkill (nonzero exit) reports UNCONFIRMED and sets orphanPossible, never claiming a confirmed tree kill`; startup TOCTOU; resumed heartbeat | Typed uncertainty and watchdog time semantics; taskkill cases are Windows-only. | [UWatch:35-386] |
| `claude-timeout-kill.test.js` — `call timeout kills the whole process tree, not just the shell`; `missing claude binary is launchFailed, not a ran-and-died turn`; `normal completion still parses the JSON envelope end to end` | Fake process tree, launch classification and JSON mapping. | [UKill:31-127] |
| `claude-orphan-verdict.test.js` — `a confirmed timeout tree-kill returns the typed orphanPossible:false verdict with the timeout in configured units`; engine-level lock-release case (real-path assertions verify neither lock nor orphan sidecar remains); priced/unpriced error JSON | Backend verdict mapping, lock release and cost fields. | [UVerdict:36-154] |
| `claude-exe-hijack.test.js` — `win32: a claude.cmd planted in the spawn cwd loses to the PATH-resolved absolute path (.cmd, path with spaces)`; `win32: a .exe resolved from a PATH dir with spaces is quoted and beats a planted cwd claude.cmd (robocopy provenance)`; PATHEXT and POSIX executable checks | Windows absolute PATH resolution and quoting; platform-specific resolution coverage. | [UExe:28-160] |
| `lib-git.kill-confirmation.test.js` — `bug 1`, `bug 2`, `bug 3`; durable marker fallback | PATH shim, unconfirmed path, status-zero no-op, marker durability. | [KG:175-365,393-474] |
| `runtime.git-orphan-double-fail.test.js` — `a marker-unrecorded commit failure leaves the still-held session lock durably flagged suspected-orphan, and a fresh process is refused with zero backend starts` | Still-held suspected-orphan lock blocks next process. | [KD:58-124] |
| `runtime.p3-polish.test.js` — `gitCell fails fast past AT_GIT_TIMEOUT_MS on a slow clean filter, and the filter process is CONFIRMED dead before cleanup (no leaked descendant)` | Git invocation timeout and descendant liveness. | [Git runtime timeout test:227-313](../../../dev/test/process/kill-tree/runtime.p3-polish.test.js#L227) |
| `runtime.sysdir-resolution.test.js` — `claude worker: with the last-resort literal sabotaged to a nonexistent drive, a real timeout tree-kill is still CONFIRMED (loader-derived resolution)`; `git supervisor: with the last-resort literal sabotaged, the slow filter still dies and the kill reads CONFIRMED (loader-derived resolution)` | Loader-derived system directory resolution; Git case is Windows-only. | [KS:74-221] |
| `caller-identity.test.js` — caller resolution for env, cwd and owner; forged-value refusal; owner-only table (`new` refused with and without limit flags); dispatch refusal; `request-limit` open | Who the engine takes for the caller, and the refusals that follow. No backend. | [KU] |
| `agent-env.test.js` — env only under `allow`; adapter env merged with argv unchanged; `envKeys`; admission refusal; prompt paragraph only under `allow` | Environment and prompt contract for agents. Stub backend and injected worker only. | [KE] |
| `unit/core/git/git-runner.test.js` — author pins; birth without a repo (no git call, one warning); birth in a repo (cell path only, no `init`); scoped add/commit with a child excluded; `index.lock` retry and soft skip; merge, unmerged and gitlink skips; detached HEAD; ignored file; `cell_commits=off`; legacy `.git` never committed; killed git flags the cell; mutex order | Each trap driven by fake git answers. No real git. | [unit git-runner] |
| `unit/core/git/shared-git.test.js` — birth with no cell `.git`; owner-staged path survives; child folder left out; `index.lock` held then released; real merge conflict; detached HEAD; owner `.gitignore`; no project repo; `cell_commits off`; legacy `.git`; `config set --cell-commits` | Shared mode against a real repository. | [unit shared-git] |
| `unit/core/git/legacy-migrate.test.js` — two nested cells and a parent-child pair; pending work committed first; idempotence; archive-path and rename refusals; wake gate below the engine's format | Format 2→3 migration on real repos, and the gate. | [unit legacy-migrate] |

The engine-level test checks the real lock location, `.agents/_meta/a/locks/main.json`, and verifies both that it is absent and that `.agents/_meta/a/locks/main.json.orphan-suspected` is absent after confirmed kill. The sandbox helper sets `agentsRoot` to `<tmp>/.agents` (`backend-harness.js:54-62`); `metaDir('a')` and `lockPath()` construct the location (`state/paths.js:16-18,216,219`; `locks-core/session.js:8-10`). [UVerdict:63-93] [stub harness:54-62](../../../dev/test/helpers/backend-harness.js#L54) [state paths:16-18,216,219](../../../skills/agent-new/assets/lib/foundation/state/paths.js#L16) [session locks:8-10](../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L8)

**Known weak oracle (inference from fixture):** `call timeout kills the whole process tree` has no readiness handshake proving the grandchild spawned before its parent’s 1-second timeout; it waits for a marker that the grandchild would write 2.5 seconds after its own start. If it never launched, missing marker alone would pass. This is not an observed test failure or runtime assertion. [UKill:32-66]

## Real CLI due diligence: report only what is known

The checklist has five empirical items, and applies to Claude too. `a2c6666` reports six real CLI calls by its implementing agent (about $0.02): session continuity after changing cwd, refusal of writes outside the cell and reads in `_meta`, a reported cost, `launchFailed`, and `orphanPossible:false` after forced kill. These are historical agent-reported checks, not independently rerun here; `CONTRIBUTING` and `SECURITY` explicitly limit the claim. [R:180-222] [CONTRIBUTING:85-95] [SECURITY:27-34] [a2c6666]

| Checklist | Evidence status; do not overclaim |
|---|---|
| 1. Session continuity | Partial reported check: continuity after cwd change. No record of testing mangled IDs, fork semantics, or current native-session migration; no adapter-side continuity probe is visible. [R:186-192] [C:77-80,169-179] [a2c6666] |
| 2. Restricted-mode containment | Partial reported check: outside-cell write and `_meta` read refusal. Not a comprehensive sibling relative-path read and write matrix, and not proof of Bash boundary assurance. Backend header calls Bash denies accident guard rails, not a security boundary. [R:194-199] [E:10-31] [a2c6666] |
| 3. Reported cost | Partial reported numeric cost. `call.js` marks `costAvailable` true for any numeric value, including 0; no recorded test of subscription/flat-rate structural zero under production billing. [R:201-205] [C:157-179] [a2c6666] |
| 4. Hard timeout | Selected reported `launchFailed` and confirmed forced-kill verdict. No record of full mid-write salvage behavior on each platform or every timeout/failure mode. [R:207-213] [C:41-54,117-151] [a2c6666] |
| 5. Concrete model used | Unverified. Response has no observed-model field; it returns the requested model only to CLI args and maps no actual-used model from JSON. README’s blanket “satisfies every item” at `R:189-190` is unsupported by this item and conflicts with `R:183-187`. [C:56-66,169-179] |

Retain the five checklist items as separate rows: a resume test is not a fork test, a numeric cost is not a structural-zero test, and the `a2c6666` record is not "all five checks passed" (CONTRIBUTING:85-95).

## History: fixes and source discrepancies

- `bd7721f` is the recovered engine baseline. `a2c6666` restored the Claude backend and fixed a regressed `taskkill status === 0` check to independent PID confirmation; `15166bd` centralized owned-process cleanup; `fc9e2a7`, `b209379` fixed test lock paths and the reused-PID signal. `675f9db`, `3fbdbea`, `d053662` raised test and CI time budgets. Do not invent per-round hashes. [bd7721f] [a2c6666] [15166bd] [fc9e2a7] [b209379] [675f9db] [3fbdbea] [d053662]
- `shared/duration.js:18-23` says a huge literal overflows to Infinity; its test shows `999999999999h` is finite and exceeds the 24-hour cap. Follow the test, not the example comment. [O:19-35] [UUnits:56-64]
- Historical design notes are reasoning only; their preamble calls paths and implementation details outdated. [design README:3-10] [plan:1-36]

## Focused verification commands (not run for this page)

Use only when a future change warrants them. Process tests may be slow and Windows-specific; the suite README recommends sequential execution and a capped wrapper on Windows. Do not point tests at a user tree or invoke a paid backend. [P:18-31] [CONTRIBUTING:24-39]

```sh
node --test dev/test/unit/backend/claude/claude-units.test.js
node --test dev/test/unit/backend/claude/claude-policy.test.js
node --test dev/test/unit/interface/policy.test.js
node --test dev/test/unit/backend/claude/claude-watchdog.test.js
node --test dev/test/unit/backend/claude/claude-timeout-kill.test.js
node --test dev/test/unit/backend/claude/claude-orphan-verdict.test.js
node --test dev/test/unit/backend/claude/claude-exe-hijack.test.js
node --test dev/test/unit/backend/agent-env.test.js
node --test dev/test/unit/entry/caller-identity.test.js
node --test dev/test/process/kill-tree/lib-git.kill-confirmation.test.js
node --test dev/test/process/kill-tree/runtime.p3-polish.test.js
node --test dev/test/process/kill-tree/runtime.git-orphan-double-fail.test.js
node --test dev/test/process/kill-tree/runtime.sysdir-resolution.test.js
node --test dev/test/process/accounting/process-cleanup.test.js
```

These are suggested future commands, not results. A real-Claude checklist run is separately billed, environment-specific empirical work; record CLI version, OS, exact checklist legs, outcomes, and whether independently rerun. Do not infer certification from stub tests, unit coverage, or CI configuration. [CONTRIBUTING:33-39,85-95] [SECURITY:27-34]

## Updating this page

Update this guide when contract, entrypoint/module layout, supervision, Git runner behavior, or empirical evidence changes. Recheck both embedded worker sources and their separate test paths; do not assume the two kill implementations remain identical. Keep observed results separate from inference, and scope real-CLI claims to exact version/platform/checklist legs. The embedded worker source is not included in coverage; `check:embedded` parses embedded JavaScript but is not a runtime kill test. [CONTRIBUTING:33-39] [W:1-242] [G:71-288]
