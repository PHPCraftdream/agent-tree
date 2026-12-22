```ktav agent-tree-metadata
format: 1
id: doc-0389a95b-7775-4b3b-8614-5042b5f86ba5
key: locks-and-stamp-rules
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/coordination/locks-core/process.js
    skills/agent-new/assets/lib/coordination/format.js
    skills/agent-new/assets/lib/views/locks-display/core.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Lock and stamp rules I rely on

Conclusions. Paths relative to the project root under `skills/agent-new/assets/lib/`.

## Session locks (coordination/locks-core)

- Per-session exclusive `wx` lock; the token holds the owner identity `<pid>-<hrtime>` (v1) or `<pid>-<hrtime>-<start>` (v2, Linux).
- Liveness is tri-state: alive, dead, unknown. Only dead or torn owners are reclaimed. Unknown counts as alive. EPERM counts as unknown.
- Staleness = the lock's own call timeout + 5 min grace; fallback ceiling 25 min.
- Reclaim runs under an exclusive `<path>.reclaim` guard and re-verifies under it. A guard is auto-recovered only when its recorded owner is provably dead (ESRCH).
- Suspected-orphan locks (backend `orphanPossible: true`, or the timeout text) are never reclaimed by age or PID. Only `locks release --force` clears them. The git-suspected-orphan marker is cleared only by its own command or by deleting the marker.
- Read-only scan: `lockEntriesReadOnly(address)` in `lib/views/locks-display/core.js`. It has no side effects.

## Live-lock test used by migrate

- `liveNodeLocks()` in `lib/views/cold/migrate.js`: a row is live when it is not stale, or when `gitOrphanSuspected` is set.
- Any live row refuses migrate with exit 7 and changes nothing.

## Format stamp

- Stamp writes happen under `_meta/locks/_config.mutex` (`withConfigMutex`) and re-read the format first.
- First birth: `stampFirstBirth()` is called from `lib/lifecycle/birth/impl.js` only when the tree had no nodes before the birth. If the re-read format is 0, it writes the whole format 7 layout through `applySettingsMigration()`: `config.ktav` and the fence in `_meta/config.json`.
- A failed stamp is non-fatal: the birth stays done, one stderr line tells the operator to run `migrate`, and the tree stays at 0.
- A birth into a tree that already has nodes never stamps, even a tree at format 0.
- An empty project (no config, no passport) stamps nothing and prints nothing from the gate.
- `readTreeFormat()` reads `config.ktav` first, then `readRawConfig()`: the raw `_meta/config.json` with no defaults merged, so a missing field is still format 0. A format 7 fence without `config.ktav` is refused, never read as defaults.
- Steps up to format 6 stamp with `writeLegacyConfig()`; the format 7 step writes its own files (`stamp: false`).
- `config set` on an empty tree writes the format 7 layout at once; the first birth then has nothing to stamp.

## Not verified

- Race behaviour of two simultaneous first births beyond the reasoning above: no test that runs them concurrently is known to me.
