# Module knowledge pages

One page per area, written for a developer who is about to change that area and has not seen the
project's history. They hold what the code and tests do not say by themselves: invariants and what
protects them, traps, why decisions were made, how to check a change, and what is still unknown.

| Page | Area |
| --- | --- |
| [coordination.md](coordination.md) | Session locks, process identity and reclaim, cost journal, metadata, orphan outcome |
| [area-handoff-diagnostics.md](area-handoff-diagnostics.md) | The read-only `area handoff diagnose` command: findings, portable-vs-private evidence, scoping
| [move-preview.md](move-preview.md) | The read-only `move preview` command: moves map, findings, cwd-bound sessions, scoping |
| [area-return.md](area-return.md) | The model-free `area return` lifecycle (#47): request/decide/resume/rollback, private manifest and portable owner map, blockers and crash safety |
| [move-apply.md](move-apply.md) | The owner-only `move apply` / `move rollback` commands (#46): resumable application, run journal, mutex, evidence non-rewrite |
| [backend.md](backend.md) | Claude CLI adapter, process supervision and tree kill, the Git runner next to it |
| [tests.md](tests.md) | Test runner, coverage and structure gates, process-test cleanup and timing, CI lessons |
| [ktav.md](ktav.md) | Vendored Ktav pure runtime, shared parse/serialize/validate/edit layer, provenance and safe-refusal rules |
| [portable-memory-index.md](portable-memory-index.md) | Allowed-area discovery and the owner-only `index sync` / `index rebuild` CLI (#85) |
| [portable-memory-integrity.md](portable-memory-integrity.md) | Portable memory integrity check, doctor and confirmed repair CLI (#87) |
| [knowledge-impact.md](knowledge-impact.md) | Knowledge impact core, owner-only `knowledge impact --base <ref>` CLI and CI portable-documents check (#83, #89) |
| [knowledge-write-cli.md](knowledge-write-cli.md) | The `knowledge save`, `link` and `archive` / `decision record` CLI (#91): flags, stdin body, trusted context and the json-v2 projection |
| [knowledge-move.md](knowledge-move.md) | The `knowledge move` command (§9, #92): preview/apply/resume/rollback of one note between areas, relative-link and navigation recomputation, journal, git policy |
| [task-memory.md](task-memory.md) | §11 `task update` and `checkpoint save`: managed Markdown regions, private attempts, checkpoint rules |
| [recovery.md](recovery.md) | §13 `recovery show` / `claim` / `release`: leader handoff, fenced attempt ownership, harness entry |
| [mcp.md](mcp.md) | §14 `mcp`: the optional stdio MCP server over the write commands, its tools, identity, protocol and how to add a tool (#96) |
| [task-close.md](task-close.md) | §12 `task done`: required verification and knowledge statement, claim vs acceptance, close commits and retries |
| [session-loss.md](session-loss.md) | §15 end-to-end check: total loss of sessions and index, recovery by another backend, criteria to assertions, limits |
| [session-loss-live-run.md](session-loss-live-run.md) | Procedure of the voluntary paid live run on four harnesses and pilot on three specialists |
| [session-loss-live-results.md](session-loss-live-results.md) | What those runs showed on 2026-12-22: results, defects, lessons |

## Rules for a page

- Every claim points at something checkable: file and lines, a test name, or a commit hash. What is
  not confirmed is written as unknown, not smoothed over.
- A page is at most 300 lines. Source and test references that are line ranges go stale first; fix
  them when you touch the page.
- No machine-specific paths.
- Pages are English like the rest of the public documentation. `../design/` holds older notes in
  Russian; they are history, and a page must say so when it relies on them.

## Keeping a page current

- A change that alters an invariant, a platform behavior, a timing, or a gate updates the page in
  the same commit, or in the next one.
- A page review that finds the code or a test disagreeing with its own comment is a finding, not a
  footnote: fix it with a regression test first, then record the history on the page. The first
  reviews produced three fixes this way: the next-call budget estimate, a lock-release assertion
  that looked at the wrong path, and a cleanup that signaled an already dead PID.
- Verification commands on a page are pointers. Do not claim a result that was not run, and keep
  platform and CI evidence apart from source reading.

## Driving a keeper agent

A page can be maintained by a long-lived agent that owns the area. Tell it what changed by commit
hash and ask it to bring the page in line; it reads the diff itself. Keep its scope to its own page:
it reads product code and tests but does not edit them, and the parent verifies and commits.
