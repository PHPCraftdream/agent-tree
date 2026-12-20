# Area handoff diagnostics (`area handoff diagnose`)

`area handoff diagnose [address] [--json | --output-format json-v2]` is a read-only knowledge
diagnostics command for area handoffs (it is also the ONLY action of `area handoff` that
accepts `--json`; `area handoff status|accept|reject|finalize <id> --json` is refused). It
walks the accessible subtree and reports observations
about handoff records; a human specialist judges their meaning. There is no model call, no
daemon, no wake, and no auto-fix — the command never creates a file, never takes a lock or a
`.mutex`, and never follows a symbolic link (a symlinked service or record path is an
`unsafe_path` error, not a traversal). Every ancestor is proven safe before anything deeper
is stat'ed or read — handoff.js `service()`/`checkedPath` ordering — and an unexpected
filesystem failure never surfaces a raw error message: it becomes a generic refusal naming at
most the `.agents`-relative path. Reads use the same lstat/read/lstat plus double-content
stability pattern as `handoff.js` `readJson`.

## Where the evidence lives

Two record families exist, and they port differently (see area-handoff-harness.md):

- Portable owner maps: `notes/area-handoffs/<operation-id>.md` under the sender, written by
  `area handoff finalize`. A map carries the marker comment `<!-- area-handoff:<id>:<plan_sha256> -->`
  with the plan hash, plus one specialist link: either `agent:<address>` (percent-encoded
  segments) or a relative directory link to the recipient's `notes/.handoff/<id>/` copies
  (handoff-owner-map.js). It never carries source-note hashes.
- Private manifests: `.agents/_meta/area-handoffs/<id>.json` plus per-phase and receipt
  artifacts. This is engine-private state and does not survive into a clean Git clone.

The boundary rule drives finding `private_state_absent`: when portable evidence (an owner map,
or the recipient's `notes/.handoff/<id>/` copies) exists but the private manifest is absent,
the command reports one informational finding — "no private state available (for example in a
clean clone)". Absence of evidence is never reported as staleness, and two portable copies
diverging is not reported as corruption. Absence is distinguished from INVALIDITY: a manifest
that exists but is unreadable or fails the lifecycle's integrity validation is an explicit
`unsafe_path` error (never `private_state_absent`), for the owner and — attributed through an
in-scope owner map carrying the same operation ID — for a scoped caller; an invalid manifest
that cannot be attributed says nothing to a scoped caller. Only when the private manifest IS
present and valid does the command compare against it (source hashes below).

Maps must be consistent with their own evidence: the copy link's operation-id segment must
equal the map marker's ID, and a complete manifest whose sender/recipient differ from the
map's own link is not evidence for that map. Either mismatch is an `unsafe_path` error
reporting the map's path only (no sender, recipient or operation ID), and the map is never
counted as a competing owner.

## Findings

Each finding is `{ code, severity, sender?, recipient?, operation_id?, path?, detail }` where
`path` is relative to `.agents` with forward slashes. Only addresses, operation IDs and such
paths are ever output; topic text, overview, boundaries, note contents and rejection reasons
never leave the process. Severities: `warn` (a human decides), `info`, `error`.

| Code | Severity | Meaning |
| --- | --- | --- |
| `owner_specialist_missing` | warn | An owner map's specialist link — the `agent:<address>` shape or the recipient decoded from the relative copy-directory link — names an address that is no longer a live node (no passport, or passport state not `live`). Only the link inside the `Specialist: [...](...)` line counts (the match is escape-aware: an address label containing an escaped `\]`, as markdownText renders it, does not end the match); a markdown link in the `# Area owner: <topic>` heading never substitutes. |
| `handoff_copy_missing` | warn | An owner map's relative directory link — or a manifest-recorded selected copy — targets `notes/.handoff/<id>/` material that is missing or empty; transferred materials are lost. |
| `handoff_incomplete` | warn | The private manifest exists and its computed status (the same `stateOf` semantics as `area handoff status`) is non-terminal — anything other than `complete`/`rejected`, e.g. `awaiting_receipt`, `task_uncertain`, `copy_pending`, `birth_uncertain`. The status value is included in `detail`. |
| `source_hash_mismatch` | warn | The private manifest is present and the sender's original note under `notes/` is missing, or its sha256 no longer matches `manifest.selected_notes[].sha256`. Only possible in the live tree (a manifest must be present). |
| `competing_owners` | warn | Under one sender, two or more complete owner maps name different ACTIVE (live) specialist recipients for the same area. Maps are grouped by casefolded topic internally; the finding lists the operation IDs and recipient addresses pairwise (entry *i* of each array comes from the same map) and never the topic. One finding per competing area. |
| `private_state_absent` | info | Portable evidence exists but the private manifest is absent — for example in a clean clone. Not staleness; see the boundary above. |
| `unsafe_path` | error | A refused path: a symlink/junction in ANY ancestor of a read (node cell, `notes/`, `notes/area-handoffs/`, `notes/.handoff/`, `_meta/`, `_meta/area-handoffs/`), a symlinked or wrong-type service directory, owner map, manifest, phase artifact, copy or sender note, a manifest that fails the lifecycle's own integrity validation, or an owner map inconsistent with its own evidence (copy-link ID ≠ marker ID, or a complete manifest naming participants the map's own link does not — reported with the map's path only). The finding names the offending ancestor's `.agents`-relative path; nothing below it is read. Wording mirrors `handoff.js` `checkedPath`. |

## Area return evidence (#47)

Since task #47 the same diagnose pass also verifies portable area-return evidence
(`lib/area-return/diagnose.js`, `scanReturnEvidence`; see area-return.md):

- Portable area-return owner maps under `notes/area-handoffs/<operation-id>.md` (of the
  parent) carry the marker `<!-- area-return:<id>:<plan_sha256> -->`, `Owner:` and
  `Former specialist:` links, and `Returned notes:` rows with sha256 digests.
- Private state lives under `_meta/area-returns/` (manifest, decision receipt, journal)
  and is engine-private like `_meta/area-handoffs/`.
- New findings: `return_incomplete` (warn — private state exists and its status is
  non-terminal), `return_map_missing` (warn — a completed operation has no surviving
  portable map) and `return_notes_missing` (warn — a note recorded by a map is missing
  under the parent or no longer matches its recorded sha256). Findings may carry the
  `specialist`/`parent` fields (safe addresses, redacted when out of scope like the
  handoff sender/recipient).
- Suppression: a valid area-return map proves the parent/specialist pair returned, so
  `owner_specialist_missing` is suppressed for that proven returned pair.
- `private_state_absent` (info) is reused for return maps whose private operation state
  is absent (for example a clean clone). Unsafe or invalid return maps are reported as
  `unsafe_path`, including a map for an operation that was not applied.

## Rights and scoping

- With an address operand the scope is that node's subtree: owner maps of senders in scope,
  copy directories of recipients in scope, and manifests whose sender or recipient is in scope.
  Owner-map links pointing at out-of-scope recipients are neither followed nor judged, and a
  manifest whose sender AND recipient are both out of scope is skipped entirely — `stateOf`
  never reads its phase markers or receipts, and no entry, finding or operation ID is kept.
  When exactly ONE participant is in scope, the findings keep the in-scope party and omit the
  out-of-scope address field entirely (redaction, not masking) — in text and in JSON. An
  invalid private manifest is reported to a scoped caller only when it can be attributed to an
  in-scope owner map; otherwise nothing leaks (no foreign operation ID, path or error text —
  not in text, not in JSON).
- A missing manifest in a clean clone stays `private_state_absent` (info): absence of private
  state is never corruption or staleness. An INVALID manifest is an explicit `unsafe_path`
  error, as above.
- An agent caller may diagnose only itself and its descendants (`inSubtree`); anything else is
  refused with exit 1 and a message naming the boundary, like the other subtree reads. Without
  an operand the scope is the agent's own subtree.
- The owner (`AGENT_TREE_CALLER` unset and cwd outside the tree) may diagnose the whole tree or
  any address. An unknown address is refused with exit 3, like `area list`.

## Output

Text: one line per finding — `code (severity): detail [sender=... recipient=... operation=... path=...]`
— followed by a summary count line (`diagnose: N finding(s): code=count, ...`).

Schema 1 (`--json`): `{ "schema": 1, "scope": <address|null>, "findings": [...] }`.

Schema 2 (`--output-format json-v2`): the result projection re-applies the per-finding
allowlist (`skills/agent/references/json-output.md`). The machine outcome is `success` with
`diagnostics_ok` (exit 0) on a clean run, or `diagnostics_findings_present` with exit 4 when
findings exist (same explicit machine-outcome convention as the pending `delegate area` exit;
`work_started: false` — no backend was ever called). `ids` carries only the scope address when
it passes the safe identity check. For `competing_owners`, `operation_id` (and `recipient`) are
arrays of IDs/addresses; every other finding carries single values.

## Verification

Static-contract only; no command was run for this change. CI verification remains the
protected matrix (`npm run test:coverage`, `check:tests`, `check:embedded`, `check:structure`,
`check:artifacts`). The module lives in `lib/views/cold/` because `lib/lifecycle/area/` is
already at the structure checker's 7-entry directory limit.
