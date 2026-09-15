import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { AGENTS_ROOT, metaDir, writeJsonAtomic, EngineDie } from '../state.js';

export const orphanDeps = { mkdirSync, writeJsonAtomic };

export function cellGitOrphanSuspectedPath(address) {
  return join(metaDir(address), '.git-suspected-orphan');
}

// Round 18: independent failure domain for markCellGitOrphanSuspected's
// fallback — system tmpdir, never inside AGENTS_ROOT/_meta, so a broken or
// readonly _meta/<address> tree (the exact scenario that makes the PRIMARY
// write fail) does not also take this one down. Keyed by address, with the
// '/' segment separator replaced (unsafe in a single path segment on every
// filesystem this engine targets).
// Round 19 (review P1): the name used to be a lossy character-replace of
// the address alone (`/` and `\` -> `_`), so (a) cell "a" in EVERY project
// shared one fallback file in the shared OS tempdir — project A's marker
// blocked innocent project B and B's clear re-admitted A's possibly-live
// process — and (b) distinct addresses collided outright (`a/b` vs `a_b`).
// The name is now the first 32 hex chars of sha256 over the null-byte-
// joined {AGENTS_ROOT, address} pair: collision-resistant across projects
// AND addresses, and no address characters survive into a filename to be
// mangled. 32 hex chars is far beyond any realistic collision concern for
// markers that are created and deleted one project at a time.
export function cellGitOrphanFallbackPath(address) {
  const scope = `${AGENTS_ROOT}\u0000${address}`;
  const hash = createHash('sha256').update(scope, 'utf8').digest('hex').slice(0, 32);
  return join(tmpdir(), `agent-tree-git-orphan-fallback-${hash}.json`);
}

// Round 19 (review P1): a fallback file is only trusted — as a block, or as
// clearable — when it is PROVEN to belong to THIS project and address. Two
// proofs are accepted, matching the two body formats that can exist in the
// shared tempdir: (a) the current format records {agentsRoot, address} and
// both must match; (b) LEGACY COMPAT for a marker written by an older engine
// build whose fallback body recorded only {primaryWriteFailed: true,
// primaryPath} — there the recorded primary path must be THIS project's own
// primary marker path (a foreign project's primary path is inside ITS
// _meta/<address>, never ours). Anything else — a foreign project's current-
// format marker, an address mismatch, an unparseable/torn body — is NOT
// ours: it must never block this cell and must never be deleted by this
// project's clear.
export function fallbackMarkerOwnedByHere(address, body) {
  if (!body || typeof body !== 'object') return false;
  if (body.agentsRoot !== undefined || body.address !== undefined) {
    return body.agentsRoot === AGENTS_ROOT && body.address === address;
  }
  return body.primaryWriteFailed === true && body.primaryPath === cellGitOrphanSuspectedPath(address);
}

function readFallbackMarkerBody(fp) {
  try { return JSON.parse(readFileSync(fp, 'utf8')); } catch { return null; }
}

export function cellGitOrphanSuspected(address) {
  // The primary lives INSIDE this project's own _meta/<address>/ — mere
  // existence is ownership there. The fallback sits in the SHARED OS
  // tempdir, so it is trusted only when its body proves ownership.
  if (existsSync(cellGitOrphanSuspectedPath(address))) return true;
  const fp = cellGitOrphanFallbackPath(address);
  return existsSync(fp) && fallbackMarkerOwnedByHere(address, readFallbackMarkerBody(fp));
}

// Round 19 (review P2): every location CURRENTLY blocking this cell — the
// primary if a real file sits at it, plus the fallback if it exists AND is
// owned by this project/address. Operator surfaces (locks list --json's
// `paths` field, the refusal messages, locks clear-git-orphan) name THESE,
// because a fallback-only flag has no primary file to point at and the old
// single-path display sent operators hunting for a path that was not the
// one actually blocking the cell.
export function cellGitOrphanActiveMarkerPaths(address) {
  const out = [];
  const p = cellGitOrphanSuspectedPath(address);
  if (existsSync(p)) out.push(p);
  const fp = cellGitOrphanFallbackPath(address);
  if (existsSync(fp) && fallbackMarkerOwnedByHere(address, readFallbackMarkerBody(fp))) out.push(fp);
  return out;
}

// Round 18: this used to catch its own mkdir/writeJsonAtomic failure, print a
// warning, and return — with no way for ANY caller to learn the marker did
// not actually land. haltIfKillUnconfirmed() still threw
// GitTreeKillUnconfirmedError regardless, but initCellGit/commitCell
// intentionally swallow that exception type to keep the "loud, not fatal"
// contract for the CURRENT turn — and by the time that command exits, the
// session lock is already released via wake.js's normal success path. If the
// marker write genuinely failed, nothing durable was left to block the NEXT
// process from starting a fresh git pipeline right next to a possibly-still-
// alive one; the stderr warning only ever reached a command that had already
// finished.
//
// Fixed two ways: (a) a checkable verdict instead of swallow-and-log, so
// haltIfKillUnconfirmed (and any future caller) can act on a real failure
// instead of hoping the log line was read; (b) a durable fallback in a
// DIFFERENT failure domain when the primary write fails —
// cellGitOrphanSuspected() checks both locations, so a fallback-only write
// still blocks the next attempt exactly like the primary would have.
// Round 19: both marker bodies now record {agentsRoot: AGENTS_ROOT, address},
// so the shared-tempdir fallback can be PROVEN to belong to this project
// (see fallbackMarkerOwnedByHere). If BOTH writes fail the verdict is still
// ok:false — and since round 19 the caller (wake.js/session-lifecycle.js)
// transitions the STILL-HELD session lock to suspected-orphan on the
// resulting GitOrphanMarkerUnrecordedError, so the double-failure no longer
// fails open for the next process (the comment at GitOrphanMarkerUnrecordedError
// below already explains the error-class side).
export function markCellGitOrphanSuspected(address, detail) {
  const p = cellGitOrphanSuspectedPath(address);
  const body = JSON.stringify({ flagged_at: new Date().toISOString(), detail, agentsRoot: AGENTS_ROOT, address }) + '\n';
  try {
    orphanDeps.mkdirSync(metaDir(address), { recursive: true });
    orphanDeps.writeJsonAtomic(p, body);
    return { ok: true, path: p };
  } catch (e) {
    const fp = cellGitOrphanFallbackPath(address);
    try {
      orphanDeps.writeJsonAtomic(fp, JSON.stringify({
        flagged_at: new Date().toISOString(), detail, primaryWriteFailed: true,
        agentsRoot: AGENTS_ROOT, address,
        primaryPath: p, primaryError: e && e.message ? e.message : String(e),
      }) + '\n');
      console.error(`[agent-tree] primary git-suspected-orphan marker write failed for "${address}" (${p}): ${e && e.message ? e.message : e} — wrote a durable fallback sidecar instead at ${fp}. Treat this cell's git state as unsafe regardless.`);
      return { ok: true, path: fp, fallback: true };
    } catch (e2) {
      console.error(`[agent-tree] BOTH primary (${p}) and fallback (${fp}) git-suspected-orphan marker writes failed for "${address}": ${e && e.message ? e.message : e} / ${e2 && e2.message ? e2.message : e2} — this cell's fail-closed marker could NOT be durably recorded anywhere.`);
      return { ok: false, error: e2 };
    }
  }
}

export function clearCellGitOrphanSuspected(address) {
  // The primary lives inside THIS project's _meta/<address>/ — always ours
  // to remove. The fallback sits in the SHARED OS tempdir: it is deleted
  // ONLY when its body proves it belongs to this project/address
  // (fallbackMarkerOwnedByHere) — the exact mirror of the ownership check
  // that lets it block. Deleting a foreign project's fallback here would
  // re-admit ITS possibly-still-live process (review P1's second failure).
  try { unlinkSync(cellGitOrphanSuspectedPath(address)); } catch { /* already gone */ }
  const fp = cellGitOrphanFallbackPath(address);
  if (fallbackMarkerOwnedByHere(address, readFallbackMarkerBody(fp))) {
    try { unlinkSync(fp); } catch { /* already gone */ }
  }
}

// Typed the same way OrphanSuspectWakeError (state.js) types wake()'s post-
// call orphan-suspect classification: a plain EngineDie (instanceof checks
// unaffected, same exit code 4 as that sibling) carrying the extra fields a
// catcher may want, so nothing downstream can mistake this for an ordinary
// git-command failure.
export class GitTreeKillUnconfirmedError extends EngineDie {
  constructor(address, message) {
    super(message, 4);
    this.name = 'GitTreeKillUnconfirmedError';
    this.address = address;
  }
}

// Round 18: escalation for the doubly-degenerate case — an unconfirmed kill
// AND both the primary marker and its tmpdir fallback failed to write. The
// "loud, not fatal" contract initCellGit/commitCell give
// GitTreeKillUnconfirmedError exists BECAUSE the durable marker written
// before the throw is what actually blocks the next attempt; with no durable
// record anywhere, swallowing this the same way would let the CURRENT
// command finish as an ordinary success while nothing at all protects the
// next one. Deliberately a DIFFERENT class from GitTreeKillUnconfirmedError
// (not a subclass), so the `instanceof GitTreeKillUnconfirmedError` guards in
// initCellGit/commitCell do NOT match it and it propagates past them
// uncaught, same exit code (4) as its sibling.
export class GitOrphanMarkerUnrecordedError extends EngineDie {
  constructor(address, message) {
    super(message, 4);
    this.name = 'GitOrphanMarkerUnrecordedError';
    this.address = address;
  }
}

// Exported (round 18) so a future admission-path caller (wake.js, session-
// lifecycle.js's sessionNew()) can refuse a backend call on a git-suspected-
// orphan cell BEFORE it's billed, reusing this exact marker logic rather than
// duplicating it — see cellGitOrphanSuspected/markCellGitOrphanSuspected
// above for the durability contract this throw relies on.
export function refuseIfCellGitOrphanSuspected(address) {
  if (!cellGitOrphanSuspected(address)) return;
  // The : cellGitOrphanSuspectedPath(address) fallback below exists only for
  // the pathological "flagged but no active path found" case.
  const active = cellGitOrphanActiveMarkerPaths(address);
  throw new GitTreeKillUnconfirmedError(address,
    `Refused: "${address}" is flagged git-suspected-orphan — an earlier git supervisor tree-kill on this cell could not be confirmed, so the process may still be running and mutating this cell's files. Confirm it is really gone, then clear the flag with: locks clear-git-orphan ${address} --force. The flag can live in TWO places (the primary marker beside the passport, plus a project-scoped fallback sidecar in the OS tempdir); every currently-active one: ${active.length ? active.join(', ') : cellGitOrphanSuspectedPath(address)}`);
}

// Shared trigger, called after EVERY gitCell() result the git pipeline
// consumes: an unconfirmed kill means the process the supervisor tried to
// kill may still be alive right now, so no further git command in this
// pipeline is safe to run next to it — mark durably and stop immediately,
// same severity as any other newly-discovered orphan-suspect fact
// elsewhere in the engine.
export function haltIfKillUnconfirmed(address, res, step) {
  if (res.killConfirmed !== false) return;
  const verdict = markCellGitOrphanSuspected(address, { step, stderr: (res.stderr || '').trim() });
  // The supervisor's own note carries WHY the kill went unconfirmed (taskkill
  // status/output, or "supervision lost"). Without it the operator is told to
  // confirm the process is gone and clear the flag by hand, with nothing to
  // judge from — the marker records it, but the marker lives where nobody looks.
  // Tail, not head, and bounded: git's own output can run to the supervisor's
  // 1MB maxBuffer, and the note we actually need is appended at the very end.
  const why = (res.stderr || '').trim();
  const tail = why.length > 800 ? `…${why.slice(-800)}` : why;
  const cause = tail ? `\nCause: ${tail}` : '';
  if (!verdict.ok) {
    // Round 18: neither the primary marker nor its fallback landed — see
    // GitOrphanMarkerUnrecordedError above for why this must NOT degrade
    // into the ordinary swallowed GitTreeKillUnconfirmedError path.
    throw new GitOrphanMarkerUnrecordedError(address,
      `FATAL: git ${step} for "${address}" hit an unconfirmed tree-kill AND the git-suspected-orphan marker could not be durably recorded anywhere (primary: ${cellGitOrphanSuspectedPath(address)}; fallback also failed). Refusing to let this command finish as if nothing happened — a possibly-still-alive process may be mutating "${address}", and no durable record exists to block the next attempt.${cause}`);
  }
  throw new GitTreeKillUnconfirmedError(address,
    `git ${step} for "${address}" hit its supervised timeout and the process-tree kill could NOT be confirmed — it may still be running and mutating this cell's files. "${address}" is now flagged git-suspected-orphan; refusing to continue this cell's git pipeline until it is cleared (see ${cellGitOrphanSuspectedPath(address)}).${cause}`);
}
