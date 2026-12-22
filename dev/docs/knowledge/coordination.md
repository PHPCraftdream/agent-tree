# Coordination module: newcomer guide

This page describes the current implementation and separates it from recovered history. Coordination
protects per-session ownership, shared cell metadata, and cost accounting. Paths that own an admission
or money decision refuse when required state cannot be established; observational reads and some
bookkeeping are best-effort, so this is not a universal I/O guarantee.

## Map and boundaries

The coordination layer has three public facades: [locks-core][locks], [journal][journal], and
[meta][meta-facade]. The lock implementation depends on foundation state and does not import passport
or journal I/O. The journal uses lock primitives; metadata uses cell and root mutexes; journal storage
uses metadata only for one-way legacy migration. Keep those directions: reversing them risks import
cycles and duplicate shared state. The implementation boundary is documented in the
[lock-core header][lock-header], not just in the facade.

Lifecycle callers include [birth][birth], [wake/send][wake], session creation in [sessions][sessions],
retire, close, [compact][compact] and area approval. Paid backend calls run outside the short cell-mutex
sections. Repository operations take the cell mutex through [Git coordination][git-repository]; task
briefs use it through [work/tasks][tasks]. Lock display and force-release live under views:
[display classification][display-locks] and [command dispatch][lock-commands].

`updateMeta` rereads the passport while holding the cell mutex. Mutation callbacks should apply a
delta to that fresh state, not overwrite it with a snapshot read before the lock. `recomputeLedger`
derives aggregate counters from sessions; last cache-read tokens are latest-observation fields, not
sums ([metadata implementation][meta-impl]).

## Lock scopes and admission

A session lock protects one conversation, not the whole address. Different sessions in one cell may
run concurrently. A lock records its backend timeout plus grace, so a long configured call is not
mistaken for a corpse by a shorter fixed ceiling ([lock timing][lock-timing]). Acquisition uses
exclusive `wx`. After `EEXIST`, the engine rereads for up to 200 ms, in 20 ms intervals, before
judging content; this avoids mistaking the winner's brief empty-file window for a torn lock.

A well-formed lock with a valid timestamp is reclaimable only after its ceiling and when its owner is
proven dead. Malformed or torn content is a separate case: after the reread window it is treated as
torn and reclaimable, including valid JSON whose `started_at` is absent or invalid. A suspected-orphan
flag bypasses both classifications and refuses admission ([session admission][session-admission]).

Cell mutexes protect shared passport and Git work; root and config mutexes protect tree-wide work
without a cell scope. Keep these critical sections short and do not hold them across backend calls.
Lifecycle mutexes immediately refuse with busy/exit 7 for session create or retire. Session creation
holds its lifecycle mutex through its backend call, serializing create/retire for that cell. Birth
holds the parent lifecycle mutex only while checking the parent and creating a per-child in-flight
marker; the backend call runs unlocked, so sibling births can remain parallel while retire sees the
marker and refuses. A separate mutex (parent cell mutex, or root mutex for a top-level birth) protects fanout and address reservation, not the
birth call ([lifecycle callers][sessions], [birth markers][birth], [fanout reservation][fanout-reserve], [mutexes][mutex]).

`withMutexAt` checks its deadline on every loop, including lost-reclaim retries. Its default timeout
throws `MutexTimeoutError` (exit 7); `failClosed: true` returns `MUTEX_TIMEOUT` so check-then-act
callers cannot continue without the lock. The callback is synchronous and release runs in `finally`.
Defaults are a 30 s wait, 2 min mutex stale ceiling, 5 min lock grace, and 25 min fallback lock
ceiling; `AT_MUTEX_WAIT_MS` is a test seam ([timing defaults][state-timing], [mutex implementation][mutex]).
The args comment describes age-only lock staleness; admission additionally requires owner-death proof
for a well-formed lock ([session admission][session-admission]). A timeout alone never proves the owner dead.

Exclusive creates in the lock layer (`withMutexAt` and the guard/final creates in
`claimReclaimedPath`) keep `EEXIST` as contention. On Windows, `CREATE_NEW` can also report
`EPERM`/`EACCES`/`EBUSY` while a just-unlinked lock or guard name is pending deletion; that
transient state is never assumed from the error code. `retryExclusiveCreate` requires two pieces of
evidence: a unique probe file can be exclusively created and removed in the same directory (the
directory accepts creates, so the refusal is not a directory permission verdict), and one
immediate retry of the SAME exclusive create succeeds (or loses to `EEXIST`, which the caller
handles as ordinary contention). Every other outcome rethrows the original error immediately: no
deadline wait, no corpse/reclaim analysis, no section entry, and a reclaim is never started on a
permission error alone. Deterministic tests pin the transient retry and the persistent failure
(fast original error, body not entered) in `dev/test/unit/core/process/reclaim.test.js` and
`dev/test/unit/core/process/locks.test.js`.

## Process identity and reclaim

Identity is tri-state: `alive`, `dead`, or `unknown`. Unknown is treated as alive. `kill(pid, 0)` with
`ESRCH` proves the PID is absent; `EPERM` and other failures are unknown. A comparable Linux start
time mismatch proves PID reuse. On Linux, the engine normally reads `/proc/<pid>/stat` field 22 and
writes a v2 token when that fingerprint is available. If the fingerprint is unavailable, it falls
back to v1 (`<pid>-<hrtime>`). Windows and other platforms also use native v1 because Node has no
dependency-free process-start probe ([process identity][process-identity]).

A native v1 token whose PID is still live reports `alive`: the engine cannot distinguish its owner
from a reused PID. By contrast, an imported token with an uncheckable suffix, such as a legacy
`-pin` suffix, reports `unknown` on a non-Linux platform. On Linux, a legacy suffix is compared
with the numeric `/proc` fingerprint and a mismatch can be classified as dead.

| Case | Native token or probe | Live PID classification |
| --- | --- | --- |
| Linux, fingerprint available | v2: `<pid>-<hrtime>-<start>` | `alive` if matched; `dead` if reused/mismatched |
| Linux, fingerprint unavailable | v1 fallback: `<pid>-<hrtime>` | `alive`; PID reuse is indistinguishable |
| Windows or other platform | native v1: `<pid>-<hrtime>` | `alive`; PID reuse is indistinguishable |
| Imported suffixed token, non-Linux | start fingerprint cannot be checked | `unknown`, treated as alive |
| Imported suffixed token, Linux | compare with `/proc` | mismatch may mean `dead` |

A successful `kill(pid, 0)` does not make a later Linux `/proc` `ENOENT` proof of death: the
per-invocation probe cache collapses that result to unknown. Do not describe this race as automatic
dead-owner recovery.

Reclaim creates `<path>.reclaim` with `wx`, rereads the original lock under that guard, compares the
token, removes only the judged corpse, and recreates with `wx`. Only the guard owner releases it.
Token-checked release prevents a second `finally` from deleting a later acquisition. This is not
general filesystem compare-and-swap: unlink-then-create and compare-before-unlink still have races.
The source documents why rename-as-claim was rejected after concurrent Windows renames returned
success with empty destinations ([claim implementation][claim-path], [token release][token-release]).

A hard kill inside the reclaim guard's tiny critical section can leave `.reclaim`. A parseable guard
for the matching target can now be recovered when its owner is proven dead by `ESRCH`; this recovery
deliberately does not verify a v2 fingerprint. A live or undeterminable owner, or a malformed guard,
remains for inspection. One old comment still says a stranded guard is manual-only; later code
implements the automatic dead-owner recovery, so the comment is stale ([old comment][reclaim-comment],
[recovery][reclaim-recovery]).

`.reserving` is read and written under the same parent/root mutex; malformed content is reclaimable
because no live writer can be observed mid-write. Birth-in-flight markers are per child; dead ones
are ignored and evicted on the next birth of that child ([markers][markers]).

## Suspected-orphan outcome

The orphan verdict is distinct from ordinary lock age and PID reclaim. For a backend error,
`orphanPossible: true` means the process may still be running: mark the session lock suspected-orphan
and keep it held. An explicit `orphanPossible: false` wins over the timeout-text fallback; the text
fallback is used only when the field is absent, for older backends. A malformed backend return can
still carry the raw `orphanPossible: true` signal and be classified as suspect. A normal confirmed
failure releases the lock. Suspected-orphan state is never reclaimed automatically by age or PID
liveness; it requires inspection and a deliberate force action ([orphan classification][orphan-result],
[mark/release behavior][orphan-release], [manual command][lock-commands]).

The two durable signals are the lock's `suspectedOrphan` field and a `<lock>.orphan-suspected`
sidecar. If neither can be written, the lock is still left unreleased, but its on-disk state no longer
proves the risk; the warning says not to treat the scope as safe ([orphan marking][orphan-mark]).
Marking writes the sidecar with exclusive `wx` first, then rewrites the lock JSON; admission honors
the sidecar even if the main lock is missing, and force-release removes both artifacts
([sidecar admission][session-admission], [mark/release behavior][orphan-mark], [force release][lock-commands]).

## Journal and metadata contracts

`_meta/cost-journal.jsonl` is the source of truth for spend and unknown-cost taint. Passport ledgers
and orphan counters are compatibility/display mirrors. A billed call gets an intent before backend
work and a settlement afterward. An unpaired intent owned by a dead process means unknown cost;
alive or undeterminable owners stay pending. Addressless migrated orphans and root-birth unknowns
taint every scope ([journal contract][journal-storage], [pending classification][journal-readers], [scope readers][journal-scope-readers]).

Budget admission checks trust, spend, and reservations, then appends its intent under one short
journal-mutex hold; backend work runs after release. Migration failure, replay failure, corruption,
unknown cost, or reservation-append failure refuses before paid work. Pending reservations count
toward headroom. The next-call estimate averages up to eight latest settled, non-unknown, non-import
entries in scope, floored at $0.01; it is an estimate, not a hard billing cap ([budget gate][budget]).

Fixed in `c882d71`: the estimator excludes `ack === 'accepted'` (`--unknown-accepted`) although readers
clear unknown taint: accepted zero-cost entries no longer dilute the average, while `--cost` overrides
count. Source: [budget estimator][budget] (`budgetCallEstimateUsd`, lines 46-52, same lines as at `c882d71`);
regression coverage: [budget estimate test][budget-estimate-test]; [reader override][journal-override]
still clears the unknown taint.

Settlement dedupe belongs inside the append mutex; an outbox pre-check is a separate acquisition and
can race. Replay runs before admissions and cost reads, but not under the journal mutex because
settlement reacquires it. A first mutex timeout aborts the replay pass; a failed replay gates budget
admission. Sidecars preserve undefined or malformed-return state, but malformed sidecars are silently
skipped, which is a recovery risk ([outbox][outbox]).

Migration publishes a marker and imports atomically. Deterministic keys make same-version partial
completion idempotent; known spend and unknown taint import separately. There is no `fsync`; temp-file
plus rename is the documented durability bar. An older mixed record shape has no tested cross-version
partial-import path and may hide known spend ([migration][journal-migration]). Readers ignore an invalid
last nonblank line, terminated or not, but invalid middle lines are corruption. Before appending, the
writer truncates invalid unterminated garbage and preserves a valid record missing only its newline.
It does not repair an invalid terminated tail; a later row makes it interior corruption
([tail handling][journal-tail]).

`readMeta` synthesizes legacy `sessions.main` in memory; writes preserve `session_id` as a mirror.
Sessions use a null-prototype map. `postCallCellRetry` retries one mutex timeout. `runs.jsonl` records
what the wrapper observed, so a missing end record does not prove the backend did not finish
([metadata implementation][meta-impl], [runs ledger][meta-runs]). Machine-readable output: every `--json` command prints one schema-1 document, the list commands (`locks list`, `contacts list`, `task list`, `session list`, `runs`, `cost unresolved`) included (rows under one plural key, `scope` beside it; [shapes](../../../skills/agent/references/json-output.md), [code](../../../skills/agent-new/assets/lib/views/json.js)). It reports the same journal-derived figures and unknown-cost counts as the text and adds no writes of its own. The send-like documents carry the cost line as `cost_footer`, not in `warnings` (`printCostFooter`, `collectSendRun` in `json.js`).

Tree format: `format_version` in `_meta/config.json` for legacy formats (engine 7; a missing field is format 0). Format 2 is the tree policy; format 3 is the shared project repository (cells have no `.git`, moved aside by `migrate` for 2→3, `lib/foundation/git/legacy.js`); format 4 accepts pending area requests; format 5 adds their `backend` and `backend_opts`, which a format 4 engine would approve as claude; format 6 adopts prompt-retention semantics because format-5 engines ignore `prompt_retention` and default `prompt_journal` to `on`. The 5→6 step changes only `_meta/config.json` `format_version`: prompt files, other config settings and Git history are untouched; old tracked prompt copies may already exist in Git. An older engine refuses the tree. Format 7 keeps legacy settings in private `.agents/_meta/local.ktav` unless the owner explicitly chooses portable fields with `migrate --portable` (`config.ktav` starts with `format_version` only); the private snapshot, migration record and local layer must be ignored/untracked before writing (gitignore first refreshed to the target Ktav private-path rules with the fence still ignored, then `.agents/_meta/*` plus `!.agents/_meta/config.json` after the fence switches); writes are hash-verified after each step (config/local/fence); the snapshot and migration record live under ignored `_meta/settings-migration/`; effective settings equality is verified before switching; the record is resumable after interruption; `migrate --rollback` uses an explicit resumable `rolling_back` phase (forward `migrate` refuses over an unfinished rollback), restores hash-checked exact original bytes with private permissions 0600, and Git privacy preconditions (untracked `config.ktav`/fence, ignored fence when the original was present) fail closed on unexpected status 128 and detect parent repositories; `config set` refuses a legacy-layout tree or a below-format-7 tree with nodes and splices Ktav sources comment-preservingly; the engine-managed `.gitignore` rules are `.agents/_meta/*` plus `!.agents/_meta/config.json` (legacy `.agents/_meta/`), refreshed on migration; a first birth into an empty tree bootstraps format 7 before its birth commit; older engines refuse the fence and newer formats. `migrate` runs under the config mutex, refuses (exit 7) while a node lock is live or a git-suspected-orphan marker exists, and each step stamps last (`lib/coordination/format.js`, `lib/views/cold/migrate.js`). Existing trees require `migrate`; on a tree below the engine format with a node, wake commands refuse with exit 1. A birth into a tree with nodes never stamps; the config mutex/live-lock and collision first-birth details are unchanged.

Portable profiles (task #81, §4): a node's tracked portable profile is `agent.ktav` (format-7 Ktav trees and new/empty trees) or the legacy `node.json` (formats 5/6, still readable everywhere); both files for one address refuse — no winner; updates and `profile export --apply` preserve the existing file kind. Private `.agents/_meta/local.ktav` (ignored, 0600) gains per-address sections holding model, effort, limits, policy, `local_activation`, restored flags and session backends/options; `readMeta` overlays the address section onto the passport view and fails closed on disagreement; `writeMeta` splits local settings into `local.ktav` (cell mutex then config mutex, local-first) and strips them from `passport.json` (the derived profile mirror and runtime session id/state/history stay in the passport). Profile migration runs after the tree reaches format 7 (`migrate --check` previews read-only; the same config mutex and live-lock exit 7 apply): legacy `node.json` becomes `agent.ktav` with `schema_version` preserved and round-trip validated, and moved passport local settings become `local.ktav` address sections; private snapshot+record live under ignored `_meta/settings-migration/` (`original-profiles.json`, `profiles-record.json`), git-protected before writing, resumable (`in_progress`) and hash-verified. `migrate --rollback` rolls profiles back first with an explicit resumable `rolling_back` phase, verifies files against the planned post-migration state, refuses over newer changes (record untouched) and restores exact original `node.json`/passport/`local.ktav` bytes with 0644/0600/0600 (or removes created files) before the settings rollback. A completed profile migration record (`phase: complete`) refuses newly appeared legacy profiles or passport local settings instead of reporting already/up-to-date — roll back or resolve those files manually first, then run `migrate` again (no false success). `move apply`/`move rollback` transfer `local.ktav` address sections with the moved subtree under the tree config mutex (never nested with another config mutex), refuse destination/lost-original conflicts before any write, and rollback returns the current section, preserving fresh edits.

## Prompt retention

`work/prompts` records each prompt before the backend call. On a format-7 tree `prompt_retention` lives in private `_meta/local.ktav`; legacy config reads map in memory without rewriting, and an explicit `config set` after migration persists it. New trees store copies privately below `.agents/_meta/<address>/prompt-journal/YYYY-MM/DD/`; for example, root `prompts` uses `_meta/prompts/prompt-journal/` and root `_prompt-journal` keeps its passport at `_meta/_prompt-journal/passport.json` with copies alongside under `prompt-journal/`. Raw prompt text and message-derived file names are ignored by Git. `off` writes none; `tracked` explicitly writes to cell `prompts/` and exposes both text and names to normal commits. Historical cell-local copies remain readable and untouched. Legacy `prompt_journal: on` maps in memory on config read to local; `off` maps to off, with a warning that old tracked history may exist. Explicit task briefs/reports remain in tracked `tasks/` by contract and may contain raw prompt text.

## Node reach and delegation

Reach is checked before a node is read: `reachOf` and `refuseOutOfReach` in [caller.js][reach-code]
(strict descendants; own node or below, `task list` included; own node only for `up`, `request-limit`, `area list`).
`delegate task` ([dispatch][delegate-code]) is `send --task` with the delegator (`user` for the owner) recorded.
A nested delegation can be refused by budget: the outer call's reserve counts in the shared scope (untested).

## Area requests (`delegate area`, `area list|approve|refuse`)

Code: `lib/lifecycle/area/` (`request.js`, `decide.js`, `backend.js`, `list.js`, `store.js`). A request is recorded
in the requester's passport (`pending_requests`, kind `area`, with `backend` and `backend_opts`) and exits 5. Backend: the requester's `main` session unless `--backend`/`--backend-opt` name one; explicit options replace the inherited ones, and inherited options apply only to the same backend. The owner's `policy-unenforced=ack` is never inherited or accepted in a request; only the owner passes it at approval (an agent decider is refused, naming the keys). A Claude id is the default model; another backend needs `--model`, unless the requester runs it. A request runs `preflightBirth` (the function `new` uses, [preflight][birth-preflight]) with the ack check deferred, and records nothing when refused. Approval calls `birthNode` ([birth][birth]) with every check re-run; a failed birth keeps the request. The owner decides always; an agent only as the requester's direct parent, never its own request; `--from` stays inside the requester's subtree. The requester learns the outcome from its `area_decision` copy and from `subtree`; nothing wakes it. `delegate area --json` prints the request; `area approve|refuse` have no JSON form.

Hints: every hint that names the engine is built by `engineHint` ([hint.js][hint-code]), decided by the caller: an agent gets `node "$AGENT_TREE_ENGINE" … --cwd "$AGENT_TREE_PROJECT"`, the owner `node "<ENGINE>" … --cwd "<PROJECT>"`. Journal copies use the senior's form.

## Area knowledge handoff state and commands

`lib/lifecycle/area/handoff.js` is the private manifest/phase/receipt journal used by `delegate area --handoff`, `area approve --handoff`, and `area handoff`. Requests without the handoff flag remain on the existing path. The sender chooses a direct-child address, topic, an explicit concise overview (trimmed, at most 1000 characters), boundaries, first task and at most seven `notes/`-relative note paths; the operation records SHA-256 digests and verifies source bytes and links. `area handoff status` is model-free and private to the sender/recipient; it reads durable operation state only. The API has no operation-key idempotency: the journal records birth/task intent before external calls and refuses automatic replay when the outcome is unknown. A child receipt may persist reentrantly during the synchronous first-task call, but approval finalizes an early acceptance only after that call returns successfully and the `task_sent` phase is durable; an early rejection returns without publishing an owner map, and an uncertain call never finalizes or replays. Birth recovery accepts only an exact operation marker on the child passport. Selected note destinations and the owner map are exclusive and never replace conflicting existing data.

## Subtree view (read-only)

`subtree` ([command][subtree-command]) lists a node and its descendants: state, busy label, cost, open briefs and, with `--knowledge`, charter head, notes digest and brief paths ([knowledge reader][subtree-knowledge]). It writes nothing and takes no lock-listing deletion ([read-only lock listing][display-locks]). An uncertified journal gives `journal_degraded` ([read-only journal reader][journal-readonly]); it does not drain the settlement outbox. An agent may ask only for itself and its descendants ([scope][subtree-scope]).

## Verification map (not run for this page)

Navigation aids, not a claim that tests ran now. Unit tests inject dependencies; process and end-to-end
tests use temporary sandboxes and a local stub backend, never a user's agent tree or a paid backend
([contributor test safety][contributing], [process test setup][process-readme]).

- **Unit:** process identity and token behavior in [identity.test.js][identity-test]; lock acquire,
  orphan classification, mutexes, and reclaim in [locks.test.js][locks-test] and
  [reclaim.test.js][reclaim-test]. Journal, metadata, and helper coverage live in
  [journal-integration.test.js][journal-test], [meta.test.js][meta-test], and
  [core-modules.test.js][core-modules-test]. Budget-estimator regression coverage is in
  [budget-estimate.test.js][budget-estimate-test] (tests at lines 7-17).
- **Real-process:** session lock behavior and races in [runtime.locks.test.js][runtime-lock-test],
  admission and retire race files under `dev/test/process/locks/`, accounting files under
  `dev/test/process/accounting/` and `dev/test/process/cost/`, and post-call/compact scenarios under
  `dev/test/process/postcall/`. The three adjudicated cases are in [runtime.pin-lock.test.js][pin-test] and [postcall-birth-session-compact.test.js][compact-test].
  Unit/injected coverage is not evidence that a process race was exercised.
- **End-to-end:** lifecycle workflows with a local stub in [stub-engine.test.js][stub-e2e-test]; lock
  display and force-release coverage is in [display-commands.test.js][display-test]. `--json` shapes and the stub-backed send/up/relay documents are in [json-output.test.js (unit)](../../test/unit/interface/json-output.test.js) and [json-output.test.js (e2e)](../../test/e2e/interface/json-output.test.js); the list documents (rows, empty case, agent scope) in `dev/test/process/cost/cover-json-lists.test.js`.
- **Subtree:** unit tests in [subtree.test.js][subtree-unit] (scope rule, digest and render rules, CLI shape, depth, refusals, read-only snapshot); end-to-end through the real entry in [subtree-cli.test.js][subtree-e2e].
- **Prompt retention:** [prompt-journal.test.js][prompt-unit] and [prompt-journal-cli.test.js][prompt-e2e] cover local/private copies, mode changes, legacy compatibility and knowledge views.
- **Delegation and reach:** [delegate.test.js][delegate-unit] (reach table, provenance, busy and unknown targets) and [delegate-cli.test.js][delegate-e2e] (owner call, agent call to a child, refusal outside the subtree).
- **Area requests:** [area-rules.test.js][area-unit] (in process: decider rules, refusals, records, list visibility, approval and limit re-checks, failed birth, refusal), [area-cli.test.js][area-e2e] (real entry, stub backend, format gate) and [area-backend.test.js][area-backend-e2e] (backend default and override, ack rule, request-time refusal, old requests).
- **Hints:** [caller-identity.test.js][caller-unit] (`engineHint` both forms; run and birth hints) and the parity baseline ([dispatch ASK][parity]).

The process README lists unrecovered real-process gaps, including outbox drain/bounded replay,
uncapped-intent refusal, and mutex guard visibility ([process-test gaps][process-readme]).

One file (not run for this page): `node --test <file>`. `npm run test:unit` and `npm run test:e2e` exclude
process tests; process files run sequentially, with `capc 10` on Windows ([process test instructions][process-run]).

Historical: `b54ae1e` ran pin 4/4 and compact 3/3 under `capc 10` on Windows; no Node version, no Linux run ([reported history][process-history]).
No tests, builds, linters, or runtime checks were run for this change.

## Updating this page

When lock format, platform probes, or timeouts change, update the identity/reclaim table and its tests.
When admission, migration, or outbox behavior changes, update the money invariants and recovery gaps. Refresh changed line references; record platform and run history separately from source claims.

[locks]: ../../../skills/agent-new/assets/lib/coordination/locks-core.js#L1-L5
[journal]: ../../../skills/agent-new/assets/lib/coordination/journal.js#L1-L4
[meta-facade]: ../../../skills/agent-new/assets/lib/coordination/meta.js#L1
[lock-header]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L1-L6
[lock-timing]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L28-L40
[state-timing]: ../../../skills/agent-new/assets/lib/foundation/state/args.js#L22-L39
[process-identity]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L69-L194
[session-admission]: ../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L11-L81
[mutex]: ../../../skills/agent-new/assets/lib/coordination/locks-core/mutex.js#L90-L239
[claim-path]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L197-L315
[token-release]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L382-L386
[reclaim-comment]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L232-L235
[reclaim-recovery]: ../../../skills/agent-new/assets/lib/coordination/locks-core/process.js#L265-L379
[markers]: ../../../skills/agent-new/assets/lib/coordination/locks-core/markers.js#L8-L99
[orphan-result]: ../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L189-L220
[orphan-release]: ../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L223-L246
[orphan-mark]: ../../../skills/agent-new/assets/lib/coordination/locks-core/session.js#L149-L187
[lock-commands]: ../../../skills/agent-new/assets/lib/views/display/locks.js#L42-L190
[meta-impl]: ../../../skills/agent-new/assets/lib/coordination/meta/impl.js#L20-L157
[meta-runs]: ../../../skills/agent-new/assets/lib/coordination/meta/impl.js#L305-L376
[journal-storage]: ../../../skills/agent-new/assets/lib/coordination/journal/storage.js#L9-L49
[journal-migration]: ../../../skills/agent-new/assets/lib/coordination/journal/storage.js#L145-L359
[journal-tail]: ../../../skills/agent-new/assets/lib/coordination/journal/storage.js#L96-L323
[journal-readers]: ../../../skills/agent-new/assets/lib/coordination/journal/readers.js#L171-L225
[journal-scope-readers]: ../../../skills/agent-new/assets/lib/coordination/journal/readers.js#L31-L45
[journal-override]: ../../../skills/agent-new/assets/lib/coordination/journal/readers.js#L231-L258
[budget]: ../../../skills/agent-new/assets/lib/coordination/journal/budget.js#L33-L125
[outbox]: ../../../skills/agent-new/assets/lib/coordination/journal/outbox.js#L33-L141
[birth]: ../../../skills/agent-new/assets/lib/lifecycle/birth/impl.js#L52-L191
[fanout-reserve]: ../../../skills/agent-new/assets/lib/lifecycle/birth/impl.js#L165-L191
[wake]: ../../../skills/agent-new/assets/lib/lifecycle/wake/core.js#L78-L96
[sessions]: ../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/sessions.js#L99-L246
[compact]: ../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/compact.js#L8-L114
[git-repository]: ../../../skills/agent-new/assets/lib/foundation/git/repository.js#L1-L8
[tasks]: ../../../skills/agent-new/assets/lib/work/tasks/impl.js#L1-L14
[display-locks]: ../../../skills/agent-new/assets/lib/views/locks-display/core.js#L16-L55
[pin-test]: ../../test/process/locks/runtime.pin-lock.test.js#L61-L198
[compact-test]: ../../test/process/postcall/postcall-birth-session-compact.test.js#L225-L302
[process-readme]: ../../test/process/README.md#L3-L144
[process-run]: ../../test/process/README.md#L18-L23
[process-history]: ../../test/process/README.md#L123-L148
[identity-test]: ../../test/unit/core/process/identity.test.js#L5-L34
[locks-test]: ../../test/unit/core/process/locks.test.js#L16-L202
[reclaim-test]: ../../test/unit/core/process/reclaim.test.js#L15-L66
[journal-test]: ../../test/unit/core/coordination/journal-integration.test.js
[meta-test]: ../../test/unit/lifecycle/meta.test.js
[core-modules-test]: ../../test/unit/core/core-modules.test.js
[budget-estimate-test]: ../../test/unit/core/budget-estimate.test.js#L7-L17
[runtime-lock-test]: ../../test/process/locks/runtime.locks.test.js#L65-L187
[stub-e2e-test]: ../../test/e2e/lifecycle/stub-engine.test.js#L34-L78
[display-test]: ../../test/e2e/interface/display-commands.test.js
[birth-preflight]: ../../../skills/agent-new/assets/lib/lifecycle/birth/preflight.js
[area-unit]: ../../test/e2e/lifecycle/area-rules.test.js
[area-e2e]: ../../test/e2e/lifecycle/area-cli.test.js
[area-backend-e2e]: ../../test/e2e/lifecycle/area-backend.test.js
[hint-code]: ../../../skills/agent-new/assets/lib/foundation/hint.js
[caller-unit]: ../../test/unit/entry/caller-identity.test.js
[parity]: ../../test/unit/entry/parity.test.js
[contributing]: ../../../.github/CONTRIBUTING.md#L29-L36
[subtree-command]: ../../../skills/agent-new/assets/lib/views/subtree/command.js
[subtree-scope]: ../../../skills/agent-new/assets/lib/views/subtree/scope.js
[subtree-knowledge]: ../../../skills/agent-new/assets/lib/views/subtree/knowledge.js
[journal-readonly]: ../../../skills/agent-new/assets/lib/coordination/journal/readers.js
[subtree-unit]: ../../test/unit/interface/subtree.test.js
[subtree-e2e]: ../../test/e2e/interface/subtree-cli.test.js
[prompt-record]: ../../../skills/agent-new/assets/lib/work/prompts/record.js
[prompt-chain]: ../../../skills/agent-new/assets/lib/work/prompts/chain.js
[skill-journal]: ../../../skills/agent/references/prompt-journal.md
[prompt-unit]: ../../test/unit/entry/prompt-journal.test.js
[prompt-e2e]: ../../test/e2e/interface/prompt-journal-cli.test.js
[reach-code]: ../../../skills/agent-new/assets/lib/foundation/state/caller.js
[delegate-code]: ../../../skills/agent-new/assets/commands/dispatch.js
[delegate-unit]: ../../test/unit/entry/delegate.test.js
[delegate-e2e]: ../../test/e2e/interface/delegate-cli.test.js
