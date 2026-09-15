import { readFileSync, readdirSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { META_ROOT, metaDir, shortName } from '../../foundation/state.js';
import { lockStaleMs, tokenOwnerAlive } from './process.js';

export function reservationPath(address) { return join(metaDir(address), '.reserving'); }

// `.reserving` is what a LATER arrival sees even after the mutex that
// created it is long released (reserveChildSlot below holds that mutex only
// for the check-and-mark, never for the birth call itself) — so it needs its
// own staleness rule, same shape as a session lock: a crashed birth's marker
// must eventually free the address for retry, but a live one (which can
// legitimately run as long as the backend's own timeout) must not be
// mistaken for a corpse.
//
// Unlike acquireLock/withMutexAt, this file is ALWAYS read and written under
// the same parent mutex (reserveChildSlot's own withCellMutex/withRootMutex)
// — a concurrent WRITER can never be mid-`writeFileSync` while a reader
// observes it, since the writer holds the identical mutex the reader must
// also hold to run this check. So an unparseable file here is never a live
// holder caught mid-write; it can only be a genuine hard-kill remnant (died
// between the 'wx' create and the content landing) — reclaimable
// immediately, no retry-read window needed. Treating it as "live forever"
// (the previous behavior) left an address permanently unbirthable after
// exactly that kind of crash.
export function reservationLooksLive(address) {
  const p = reservationPath(address);
  if (!existsSync(p)) return false;
  let r = null;
  try { r = JSON.parse(readFileSync(p, 'utf8')); } catch { return false; } // hard-kill remnant — reclaim, never "live forever"
  const startedMs = Date.parse(r.started_at);
  if (Number.isNaN(startedMs)) return false; // corrupt content — reclaim
  if ((Date.now() - startedMs) <= lockStaleMs(r)) return true; // within its own ceiling — live regardless of PID
  return tokenOwnerAlive(r.token); // past ceiling — live only if the owning process is confirmed still running
}

// Token-checked (see releaseTokenChecked below): on a FAILED birth (release,
// then die() a few lines later) a retrying process can legitimately
// re-reserve the same address in that gap — an unconditional unlink here
// would delete THAT fresh reservation out from under it.
export function releaseAddressReservation(address, token) {
  const p = reservationPath(address);
  let cur = null;
  try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { return; } // gone or unreadable — nothing of ours to release
  if (cur.token !== token) return; // someone else's reservation now — not ours to touch
  try { unlinkSync(p); } catch { /* raced away — fine */ }
}

// --- Birth-in-flight marker (retire vs mid-flight child birth) --------------
//
// `new parent/child` used to check the parent's `state !== 'retired'` exactly
// once, before the billed birth call: a parent could retire WHILE the
// child's backend call was in flight, and the completing birth would then
// write a live, paid child under a permanently retired parent — every `up`
// from that child structurally refused forever (retirement is one-way). The
// `.reserving` marker only serializes slot allocation under the cell mutex;
// it says nothing about the parent's lifecycle staying stable for the
// DURATION of the birth.
//
// The fix mirrors the lifecycle-mutex shape already used by retire/session
// new: the birth takes the PARENT's lifecycle mutex for a brief critical
// section (re-verify the parent is live, exclusive-create a marker file in
// the PARENT's locks/ dir), releases the mutex, and runs the whole billed
// call with NO lifecycle lock held — retire, running under that same mutex,
// refuses (busy, exit 7, transient) while any LIVE marker exists. The birth
// removes its own marker in its finally; a hard-killed birth's marker
// self-heals via the same staleness rule as reservationLooksLive (within its
// own timeout ceiling -> live; past it -> live only if the owner is
// confirmed alive; torn/unparseable -> reclaimable), so a crash can never
// wedge retire permanently. Sibling births stay fully parallel — each child
// address gets its own marker file, and only the millisecond-scale create
// step is ever serialized, never the calls.

export function birthInFlightPath(parentAddress, childAddress) {
  return join(metaDir(parentAddress), 'locks', `_birth-${shortName(childAddress)}.mutex`);
}

// Same staleness rule as reservationLooksLive, applied to an already-parsed
// marker record (the marker lives under the PARENT's locks/ dir — no child
// address to re-derive).
export function birthInFlightRecordLive(r) {
  const startedMs = Date.parse(r && r.started_at);
  if (Number.isNaN(startedMs)) return false; // corrupt content — reclaim
  if ((Date.now() - startedMs) <= lockStaleMs(r)) return true; // within its own ceiling — live regardless of PID
  return tokenOwnerAlive(r.token); // past ceiling — live only if the owning process is confirmed still running
}

// True iff the parent's locks/ dir holds at least one LIVE `_birth-*.mutex`
// marker (see birthInFlightRecordLive). Read-only: dead/torn markers are
// ignored here; only the next birth of the SAME child address evicts them.
export function parentHasLiveBirthInFlight(parentAddress) {
  const dir = join(metaDir(parentAddress), 'locks');
  let names;
  try { names = readdirSync(dir); } catch { return false; } // no locks dir — nothing can be in flight
  return names.some((n) => {
    if (!n.startsWith('_birth-') || !n.endsWith('.mutex')) return false;
    try { return birthInFlightRecordLive(JSON.parse(readFileSync(join(dir, n), 'utf8'))); }
    catch { return false; } // raced an unlink, or a torn hard-kill remnant — not live
  });
}
