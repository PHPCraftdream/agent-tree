// `move preview <src-address> [new-parent-address] [--json | --output-format json-v2]`: read-only
// preview of moving a subtree under a new parent (`target` is the NEW PARENT, not a new name:
// `move preview a/b c` moves `a/b` to `c/b`; with no target the source itself becomes a root).
// Like `area handoff diagnose` (#44) it is an observation pass: it never creates, renames
// or deletes anything and reports findings only; the application is `move apply` (#46),
// which also ships `move rollback` of an uncompleted run. Owner-only: it dies before ANY tree
// read for an agent caller. Privacy:
// findings carry only addresses, operation/run IDs, session names/backends, portable UUID
// identities and `.agents`-relative paths; no content is read or output.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { args, die, dieBeforeWork, inSubtree } from '../../foundation/state.js';
import { segCount } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../json.js';
import { safeAddress, safeName } from '../../foundation/backend-call/result-projections.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { RUNS_DIR, effectiveRunState, readRunDescriptor, validRunId } from '../../foundation/state/runs.js';
import { lockEntriesReadOnly } from '../locks-display.js';
import { PROFILE_ID_PATTERN } from '../../work/profiles/profile-schema.js';
import { cellDir, checkTreeRoot, failRead, handoffMapLinks, manifestStatuses, passportAt, readNodeId,
  previewAddresses, readPassport, rel, safeConfig, safeCountLiveOrReservedChildren, safeLockFiles, safePassport,
  safeResolveLimit, scanCellLinks, stat, unsafeAncestor, walkMetaSafe } from './move-preview-scan.js';

// Sorted finding order. `error` = a blocker: apply must refuse; `warn` = rewrite/care; `info` = observation.
const CODES = ['source_missing', 'target_missing', 'target_inside_subtree', 'address_collision',
  'child_limit_exceeded', 'depth_limit_exceeded', 'node_identity_missing', 'node_id_conflict',
  'unsafe_path', 'open_handoff_operation', 'active_run', 'active_lock', 'pending_request',
  'external_parent_ref', 'external_child_ref', 'external_contact_ref', 'contact_ref',
  'completed_handoff_link',
  'handoff_map_link', 'cwd_bound_session', 'rollback_plan'];
const SEVERITY = { external_parent_ref: 'warn', external_child_ref: 'warn', external_contact_ref: 'warn', contact_ref: 'warn',
  completed_handoff_link: 'info', handoff_map_link: 'info', cwd_bound_session: 'warn', rollback_plan: 'info' };
// Lock rows that block the move, exactly locks-display/core.js's active/suspect set:
// live, liveness-unknown, session suspected-orphan and the cell git-suspected-orphan
// marker (which carries stale:true but IS an unconfirmed git process). Stale residue
// (`reclaimable`, stranded reclaim guards) does not block.
const ACTIVE_LOCK_STATUSES = ['live', 'unknown', 'suspected-orphan', 'git-suspected-orphan'];
const TERMINAL = ['complete', 'rejected'];
const SESSION_NOTE = 'Native backend resume after the move is unsafe: the backend session is bound to the cwd encoded at its start (the old path). Recover only from the cell memory (charter.md, notes, tasks) at the new location; never pass a resume path.';
const SESSION_CLOSED_NOTE = 'Closed or retired session; recorded for completeness only — there is nothing to resume and the move does not interact with it.';
const ROLLBACK_NOTE = 'The move is applied by `move apply` and reversed, while UNCOMPLETED, by `move rollback` (both #46); this moves map (stable UUID: old -> new) is their plan, with no guarantees while any open operation above remains unresolved.';

function nameOf(address) { return address.split('/').pop(); }

export function cmdMovePreview({ caller } = {}) {
  // Owner gate BEFORE any tree read: an agent (AGENT_TREE_CALLER or a cwd inside a cell) is
  // refused outright; reachOf deliberately does not classify `move preview` as a read.
  if (caller?.agent) {
    dieBeforeWork('owner_only', `Refused: move preview is available only to the tree owner. "${caller.agent}" is an agent (identified by `
      + `${caller.via === 'env' ? 'AGENT_TREE_CALLER' : 'its working directory'}); ask the tree owner to run it.`, 1);
  }
  const src = args._[1], target = args._[2] ?? null;
  if (args._[0] !== 'preview' || !src || args._[3] !== undefined) {
    die('Usage: move preview <src-address> [new-parent-address] [--json]   (the new parent, not a new name; no new-parent moves the subtree under the .agents root; this command never changes anything)', 1);
  }
  if (!safeAddress(src) || (target !== null && !safeAddress(target))) die('Invalid move address.', 1);
  checkTreeRoot();
  return finish(movePreviewScan(src, target));
}

// The scan itself, a pure read shared with `move apply` (#46), which re-runs it as the
// freshness/verification pass before any mutation. Returns { src, target, moves,
// findings } and WRITES NOTHING.
export function movePreviewScan(src, target) {
  const findings = [];
  // One unsafe path is ONE finding with ONE cause list: several passes (walkMetaSafe,
  // scanCellLinks, handoffMapLinks' owner-map and copy sweeps, the collision/limit
  // passes) can hit the same junction/symlink. Dedup contract: keyed by the reported
  // `.agents`-relative rel path; the FIRST finding for a path is kept and every
  // later hit MERGES its fields (address/sender/recipient/ref/run_id/... — any
  // field the first hit lacks) into it and appends a NEW cause to `causes` (detail
  // text never duplicated). Different causes for one path are therefore never
  // lost: `detail` is the first observed cause and `causes` carries them all; two
  // hits with the same cause collapse to one cause entry. Findings with other codes
  // are never deduped.
  const unsafeSeen = new Map();
  const push = (code, fields, detail, severity) => {
    if (code === 'unsafe_path' && typeof fields.path === 'string') {
      const prior = unsafeSeen.get(fields.path);
      if (prior) {
        for (const [key, value] of Object.entries(fields)) {
          if (key !== 'path' && prior[key] === undefined) prior[key] = value;
        }
        if (!prior.causes.includes(detail)) prior.causes.push(detail);
        return;
      }
      const finding = { code, severity: severity ?? SEVERITY[code] ?? 'error', ...fields, detail, causes: [detail] };
      unsafeSeen.set(fields.path, finding);
      findings.push(finding);
      return;
    }
    findings.push({ code, severity: severity ?? SEVERITY[code] ?? 'error', ...fields, detail });
  };
  // The rollback plan is ALWAYS reported, even on an early refusal below: unconditional info.
  push('rollback_plan', {}, ROLLBACK_NOTE);
  const inMove = (value) => inSubtree(src, value);
  // Config is read ONLY after its own path is proven safe (safeConfig lstats `_meta`
  // and `_meta/config.json` first — readConfig does a bare existsSync/readFileSync
  // on CONFIG_PATH). A missing config.json is the valid no-config path (readConfig's
  // defaults); an unsafe one is an unsafe_path blocker and config stays null, which
  // skips every config-dependent limit check below (the blocker refuses the move).
  const config = safeConfig(push);

  // --- 1. validation ---------------------------------------------------------
  // Both hierarchies are proven safe for the operands: the passport path (`_meta/...`) and the
  // cell path (`...`) are walked ancestor by ancestor with lstat only.
  const unsafeBoth = (address) => {
    let any = false;
    for (const parts of [['_meta', ...address.split('/')], [...address.split('/')]]) {
      const bad = unsafeAncestor(parts);
      if (bad) { push('unsafe_path', { path: bad }, 'unsafe or symlinked path ancestor; traversal is refused.'); any = true; }
    }
    return any;
  };
  if (unsafeBoth(src) || (target && unsafeBoth(target))) {
    // Pure return: the scan NEVER prints or exits — all output/emit/die stays in
    // cmdMovePreview's finish (and move apply's own refusal paths). Without this, an
    // early unsafe operand inside `move apply`'s verification pass would print preview
    // text and die(4) mid-apply.
    return { src, target, moves: [], findings };
  }
  // An UNSAFE passport is never reported as a MISSING one: blocked=true has already
  // pushed its unsafe_path blocker, and source_missing/target_missing fire only on a
  // proven CLEAN absence (blocked=false).
  const srcRead = readPassport(push, src);
  const srcMeta = srcRead.meta;
  if (!srcMeta && !srcRead.blocked) push('source_missing', { address: src }, 'The source address has no passport; the subtree to move is unknown (insufficient data).');
  if (target) {
    const targetRead = readPassport(push, target);
    if (!targetRead.meta && !targetRead.blocked) push('target_missing', { address: target }, 'The new parent address has no passport.');
    if (target === src || inMove(target)) {
      push('target_inside_subtree', { address: target }, 'The new parent is the source itself or inside its subtree; moving there would create a cycle.');
    }
  }

  // --- 2. inventory, junction sweep and the moves map ------------------------
  let inventory = [];
  if (srcMeta) inventory = walkMetaSafe(push, src).filter(safeAddress);
  scanCellLinks(push, src);
  // The new parent gains the source under its own name: `move preview a/b c` maps
  // `a/b -> c/b`; with no target the source itself becomes a root under its own name.
  const newRoot = target ? `${target}/${nameOf(src)}` : nameOf(src);
  // A no-op move (the new parent is already the current one, or a root moved to the root) is
  // reported without collision or limit findings: nothing would change.
  const noOp = newRoot === src;
  const moves = inventory.map((old) => {
    const profile = readNodeId(old);
    const { meta, blocked: passportBlocked } = readPassport(push, old);
    // A blocked passport keeps only its unsafe_path blocker: the identity below falls
    // back to node.json alone and never re-reports the unread passport as a finding.
    if (profile.problem === 'unsafe') {
      // The cell path was proven unsafe before ANY read: report the path, nothing else.
      push('unsafe_path', { path: profile.unsafe }, 'unsafe or symlinked cell path ancestor; the node profile is not read and no identity is emitted for this node.');
    } else if (profile.problem === 'conflict') {
      // Both node.json and agent.ktav exist: no winner, the identity must be reconciled.
      push('node_id_conflict', { address: old, ...(profile.path ? { path: rel(profile.path) } : {}) },
        'Both node.json and agent.ktav exist for this node; the portable identities must be reconciled before the move.');
    } else if (profile.problem === 'unreadable') {
      push('node_identity_missing', { address: old, path: rel(profile.path ?? join(cellDir(old), 'node.json')) },
        'The portable node profile is unreadable or carries no usable UUID; the stable ID for this move row is unknown.');
    }
    let uuid = profile.id ? profile.id.toLowerCase() : null;
    if (!passportBlocked) {
      const rawId = typeof meta?.node_id === 'string' ? meta.node_id : typeof meta?.id === 'string' ? meta.id : null;
      // A passport fallback id must pass the strict portable UUID pattern; a present-but-
      // invalid passport id next to a VALID profile id is an explicit schema conflict.
      const passportId = rawId && PROFILE_ID_PATTERN.test(rawId) ? rawId.toLowerCase() : null;
      let reported = profile.problem === 'unreadable'; // one combined finding per node, never one per source
      if (rawId && !passportId) {
        if (profile.id) {
          push('node_id_conflict', { address: old },
            'The passport carries a non-UUID node_id/id while the node.json identity is valid; the identity schemas disagree and must be reconciled before the move.');
        } else if (!reported) {
          push('node_identity_missing', { address: old },
            'The passport id is not a portable UUID and node.json carries no usable identity either; the move map has no stable ID for this node.');
          reported = true;
        }
      }
      if (!uuid) {
        if (!passportId && !reported) {
          push('node_identity_missing', { address: old },
            'Neither the passport nor node.json carries a usable portable UUID; the move map has no stable ID for this node.');
        } else {
          uuid = passportId;
        }
      } else if (passportId && profile.id && passportId !== profile.id.toLowerCase()) {
        push('node_id_conflict', { address: old },
          'The passport node_id and the node.json id disagree for this node; identity must be reconciled before the move.');
      }
    }
    return { ...(uuid ? { id: uuid } : {}), old, new: old === src ? newRoot : `${newRoot}/${old.slice(src.length + 1)}` };
  });
  const seenIds = new Map();
  for (const move of moves) {
    if (!move.id) continue;
    const prior = seenIds.get(move.id.toLowerCase());
    if (prior) push('node_id_conflict', { address: move.old, ref: prior },
      'Two nodes in the moved subtree share one portable UUID; identity must be reconciled before the move.');
    else seenIds.set(move.id.toLowerCase(), move.old);
  }

  // --- 3. address collisions and unsafe new paths (skipped for a no-op) ------
  if (!noOp) {
    const occupied = new Set(inventory);
    for (const move of moves) {
      let unsafeNew = false;
      for (const parts of [['_meta', ...move.new.split('/')], [...move.new.split('/')]]) {
        const bad = unsafeAncestor(parts);
        if (bad) { push('unsafe_path', { address: move.new, path: bad }, 'unsafe or symlinked target path ancestor; traversal is refused.'); unsafeNew = true; }
      }
      // A proven-unsafe target chain stops THIS move's checks here: no stat (or any read)
      // may touch the unsafe path, so the collision probe below runs only on a
      // demonstrated-clean ancestor chain.
      if (unsafeNew) continue;
      if (!occupied.has(move.new) && (stat(passportAt(move.new)) || stat(cellDir(move.new)))) {
        push('address_collision', { address: move.new }, 'A passport or cell already exists at the target address.');
      }
    }
  }

  // --- 4. tree limits, resolved exactly like birth/preflight -----------------
  if (srcMeta && !noOp && config) {
    // depth_max per new address with PIN GLUING, resolved EXACTLY like birth/preflight.js:
    // birth takes depth_max from the PARENT (resolveLimit(parent, ...)), so a node's own
    // pin governs only its DESCENDANTS — it never allows the node itself to be deeper.
    // The pin chain for move.old therefore starts at PARENT(move.old) and walks up to and
    // including src (pins inside the moved subtree travel with it; a pin AT a node keeps
    // applying to its descendants after re-stitching). For src itself the chain starts
    // outside the subtree, so only the FUTURE chain applies: resolveLimit from the new
    // parent (its real passport and its real external ancestors; a root move has no future
    // ancestors — config default only). With no in-subtree pin on a descendant's parent
    // chain, the future chain from `target` applies too (the subtree part is pinless by
    // the failed walk). Every passport on the chain is read through the SAFE readPassport.
    const parentOf = (address) => { const i = address.lastIndexOf('/'); return i === -1 ? null : address.slice(0, i); };
    for (const move of moves) {
      // The pin chain is read through safePassport (ancestor chain AND leaf proven
      // at every step). A blocked step is a blocker — this move's depth check is
      // SKIPPED, never downgraded to "no pin".
      let pinned = null;
      let pinBlocked = false;
      for (let cur = parentOf(move.old); cur !== null && (cur === src || cur.startsWith(`${src}/`)); cur = parentOf(cur)) {
        const { meta: m, blocked } = safePassport(push, cur);
        if (blocked) { pinBlocked = true; break; }
        if (m?.limits && Object.prototype.hasOwnProperty.call(m.limits, 'depth_max')) { pinned = { value: m.limits.depth_max, scope: cur }; break; }
        if (cur === src) break;
      }
      if (pinBlocked) continue;
      let depthMax, newScope;
      if (pinned) {
        depthMax = pinned.value;
        newScope = pinned.scope === src ? newRoot : `${newRoot}${pinned.scope.slice(src.length)}`;
      } else {
        // The future chain (target's real passport and its external ancestors) goes
        // through safeResolveLimit: an unsafe/unreadable passport ANYWHERE on the
        // chain blocks this check (the unsafe_path blocker is already pushed) — it
        // is never treated as "no limit".
        const future = safeResolveLimit(push, target ?? null, 'depth_max', config);
        if (future.blocked) continue;
        depthMax = future.value;
        newScope = future.scopeAddress;
      }
      const relDepth = segCount(move.new) - segCount(newScope ?? '');
      if (Number.isInteger(depthMax) && relDepth > depthMax) {
        push('depth_limit_exceeded', { address: move.new },
          `Depth ${relDepth} exceeds the depth_max=${depthMax}${newScope ? ` bound at "${newScope}"` : ' from config'}; a birth at the new address would be refused.`);
      }
    }
    // fanout_max at the new parent, the SAME count and resolveLimit birth uses
    // (countLiveOrReservedChildren: live passports plus live birth reservations). Birth
    // checks fanout only when a parent exists, so a root move (no target) is NEVER
    // stricter than birth: no child_limit_exceeded there.
    if (target) {
      // Birth's own count and limit resolution, each made safe: the fanout count is
      // taken only when every child entry, passport leaf and `.reserving` marker
      // under `_meta/<target>` is a proven plain file (safeCountLiveOrReservedChildren
      // — birth's countLiveOrReservedChildren existsSync'es them blind), and the
      // fanout_max chain through safeResolveLimit. Either blocked → this check is
      // skipped (the pushed unsafe_path blocker refuses the move); the count is
      // never treated as "0 children" on an unsafe path.
      const counted = safeCountLiveOrReservedChildren(push, target);
      const fan = safeResolveLimit(push, target, 'fanout_max', config);
      if (!counted.blocked && !fan.blocked) {
        const currentChildren = counted.count;
        const { value: fanoutMax } = fan;
        if (Number.isInteger(fanoutMax) && currentChildren + 1 > fanoutMax) {
          push('child_limit_exceeded', { address: target },
            `The new parent holds ${currentChildren} child node(s); adding "${src}" exceeds its fanout_max=${fanoutMax}.`);
        }
      }
    }
  }

  // --- 5. knowledge handoffs: open operations are blockers, completed links ---
  // are informational evidence the move must re-stitch (they exist even in a clean clone).
  for (const entry of manifestStatuses(push, inMove)) {
    const names = {
      ...(safeAddress(entry.sender ?? '') ? { sender: entry.sender } : {}),
      ...(safeAddress(entry.recipient ?? '') ? { recipient: entry.recipient } : {}),
      operation_id: entry.id,
    };
    if (TERMINAL.includes(entry.status)) {
      push('completed_handoff_link', { ...names, direction: entry.direction },
        `Completed handoff operation (${entry.status}) links the moved subtree (${entry.direction}); its recorded addresses must be re-stitched by the move. Informational only.`);
      continue;
    }
    push('open_handoff_operation', { ...names, direction: entry.direction },
      `Handoff operation is not terminal (status: ${entry.status}); the move would invalidate its sender/recipient addresses.`);
  }
  // Portable owner maps: every link touching the moved subtree is informational.
  for (const map of handoffMapLinks(push, inMove)) {
    const names = { address: map.address, operation_id: map.id,
      ...(map.ref ? { ref: map.ref } : {}), direction: map.direction };
    push('handoff_map_link', names, map.copy
      ? (map.ref
        ? `A portable owner map in this ${map.direction === 'outgoing' ? 'moved' : 'outside'} cell links a handoff copy at "${map.ref}/notes/.handoff/" (operation ${map.id}); the move changes that path. Informational only.`
        : `A portable handoff copy directory of this moved cell (notes/.handoff/, operation ${map.id}) has no surviving owner-map reference in this clone; the move changes its path. Informational only.`)
      : `A portable owner map in this ${map.direction === 'outgoing' ? 'moved' : 'outside'} cell ${map.ref ? `links "${map.ref}"` : 'carries a handoff marker'} (operation ${map.id}); the move changes recorded addresses. Informational only.`);
  }

  // --- 6. external links in both directions ----------------------------------
  // Link format (birth/impl.js, area/handoff.js): `parent` is a FULL address; children[]
  // holds SHORT names expanded as `<passport address>/<name>`.
  for (const address of previewAddresses()) {
    if (inMove(address) || !safeAddress(address)) continue;
    const { meta } = readPassport(push, address); if (!meta) continue;
    if (typeof meta.parent === 'string' && safeAddress(meta.parent) && inMove(meta.parent)) {
      push('external_parent_ref', { address, ref: meta.parent },
        'A passport outside the moved subtree names a moved node as its parent; the move must rewrite this link.');
    }
    for (const child of meta.children || []) {
      if (typeof child !== 'string' || !safeName(child)) continue;
      const expanded = `${address}/${child}`;
      if (safeAddress(expanded) && inMove(expanded)) {
        // The OLD PARENT of src is covered here: its children[] holds the moved leaf's
        // SHORT name. Since the #46 apply removes exactly that stale entry
        // (`old_parent_children` step), a short-name row is reported as a removal
        // obligation; a nonstandard full-address row stays a rewrite obligation.
        push('external_child_ref', { address, ref: expanded }, child.includes('/')
          ? 'A passport outside the moved subtree lists a moved node among its children by full address; the move must rewrite this link.'
          : 'A passport outside the moved subtree lists a moved node among its children by short name; the move removes this stale entry from children[].');
      }
    }
    for (const contact of meta.contacts || []) {
      if (contact && typeof contact.address === 'string' && safeAddress(contact.address) && inMove(contact.address)) {
        push('external_contact_ref', { address, ref: contact.address },
          'A passport outside the moved subtree holds a contact pointing into it; the move must rewrite this contact address.');
      }
    }
  }
  // Outgoing: moved passports pointing at contacts or a parent outside the subtree.
  // children[] entries are short names of DIRECT children (always inside the subtree) —
  // an entry whose expansion is not an inventory node is a stale row to reconcile.
  const inventorySet = new Set(inventory);
  for (const address of inventory) {
    const { meta } = readPassport(push, address); if (!meta) continue;
    if (typeof meta.parent === 'string' && safeAddress(meta.parent) && !inMove(meta.parent)) {
      push('external_parent_ref', { address, ref: meta.parent },
        'A moved node names a parent outside the moved subtree; the move must rewrite this link.');
    }
    for (const child of meta.children || []) {
      if (typeof child === 'string' && safeName(child) && !inventorySet.has(`${address}/${child}`)) {
        push('external_child_ref', { address, ref: `${address}/${child}` },
          'A moved passport lists a child name that is not a node of the moved inventory; the stale children[] entry must be reconciled by the move.');
      }
    }
    for (const contact of meta.contacts || []) {
      if (contact && typeof contact.address === 'string' && safeAddress(contact.address) && !inMove(contact.address)) {
        push('contact_ref', { address, ref: contact.address },
          'A moved node holds a contact pointing outside the moved subtree; the move must re-stitch this contact link.');
      }
    }
  }

  // --- 7. active calls: detached runs, session locks, pending requests --------
  const runsRoot = stat(RUNS_DIR);
  if (runsRoot && (runsRoot.isSymbolicLink() || !runsRoot.isDirectory())) {
    push('unsafe_path', { path: rel(RUNS_DIR) }, 'unsafe or symlinked detached-run directory; the run scan is skipped.');
  } else if (runsRoot) {
    let entries;
    try { entries = readdirSync(RUNS_DIR); } catch { failRead('the detached-run directory', RUNS_DIR); }
    for (const name of entries) {
      if (!name.endsWith('.json') || !validRunId(name.slice(0, -5))) continue;
      // lstat the run descriptor BEFORE any read: a symlinked/junction descriptor is
      // reported and skipped, never read through.
      const descPath = join(RUNS_DIR, name);
      const descStat = stat(descPath);
      if (!descStat) continue;
      if (descStat.isSymbolicLink() || !descStat.isFile()) {
        push('unsafe_path', { path: rel(descPath) }, 'unsafe or symlinked detached-run descriptor; it is not read.');
        continue;
      }
      const desc = readRunDescriptor(name.slice(0, -5));
      if (!desc || !safeAddress(desc.address ?? '') || !inMove(desc.address)) continue;
      const state = effectiveRunState(desc);
      if (state === 'running' || state === 'lost') {
        push('active_run', { run_id: desc.run_id, address: desc.address }, `Detached run is ${state}; moving its node while the run is open is not safe.`);
      }
    }
  }
  for (const address of inventory) {
    const live = new Set(); const { meta } = readPassport(push, address); if (!meta) continue;
    // Real session locks (read-only scan: no legacy lock.json is ever unlinked here).
    // Blocked by the active/suspect STATUS set of locks-display/core.js — live,
    // liveness-unknown, session suspected-orphan and the git-suspected-orphan marker
    // (which carries stale:true but IS an unconfirmed git process); stale residue
    // (reclaimable locks, stranded reclaim guards) does not block.
    // The locks directory chain AND every file locks-display/core.js will read are
    // proven BEFORE lockEntriesReadOnly is called: unsafeAncestor over
    // `_meta/<addr>/locks`, then safeLockFiles lstat'ing the directory and each
    // `*.json`/`*.reclaim`/`*.orphan-suspected` entry inside it (the files core.js
    // readFileSync'es with no error handling). Anything unsafe is an unsafe_path
    // blocker and lockEntriesReadOnly is NOT called for this node — never a read
    // through the link.
    const locksBad = unsafeAncestor(['_meta', ...address.split('/'), 'locks']);
    if (locksBad) {
      push('unsafe_path', { address, path: locksBad }, 'unsafe or symlinked locks path; the lock scan is skipped for this node.');
    } else if (safeLockFiles(push, address)) for (const row of previewLocks(address)) {
      if (!ACTIVE_LOCK_STATUSES.includes(row.status)) continue;
      live.add(row.session);
      push('active_lock', { address, ...(safeName(row.session) ? { session: row.session } : {}), ...(safeName(row.call ?? '') ? { call: row.call } : {}) },
        `An active or suspect lock on this node (status: ${row.status}); moving the node while it is held or flagged is not safe.`);
    }
    const pending = (meta.pending_requests || []).length;
    if (pending) push('pending_request', { address, count: pending }, 'The passport carries pending requests; settle them before the move.');
    for (const [name, session] of Object.entries(meta.sessions || {})) {
      if (!session || !session.id || live.has(name)) continue;
      const closed = session.state === 'closed' || session.state === 'retired';
      push('cwd_bound_session', { address, ...(safeName(name) ? { session: name } : {}),
        ...(typeof session.backend === 'string' && safeName(session.backend) ? { backend: session.backend } : {}) },
        closed ? SESSION_CLOSED_NOTE : SESSION_NOTE, closed ? 'info' : undefined);
    }
  }

  // --- 8. rollback plan is pushed UNCONDITIONALLY at the top (see findings setup) ---

  return { src, target, moves, findings };
}

// Text sections + schema-1 document + machine outcome; blockers keep exit 4 via die('',4) like diagnose; warn/info exit 0.
// the allowlisted identifiers in a fixed order (no secrets).
function previewLocks(address) {
  try { return lockEntriesReadOnly(address); }
  catch { failRead('session locks', join(passportAt(address), '..', 'locks')); }
}

function findingTags(f) {
  const tags = ['address', 'sender', 'recipient', 'operation_id', 'ref', 'path', 'run_id']
    .filter((key) => f[key] !== undefined).map((key) => `${key}=${f[key]}`);
  return tags.length ? ` [${tags.join(' ')}]` : '';
}
function finish({ src, target, moves, findings }) {
  findings.sort((a, b) => CODES.indexOf(a.code) - CODES.indexOf(b.code)
    || String(a.address ?? a.path ?? '').localeCompare(String(b.address ?? b.path ?? '')));
  const blockers = findings.filter((f) => f.severity === 'error');
  const result = { scope: src, src, target, moves, findings };
  if (jsonRequested(args)) emitJson(result);
  else {
    // The ID map and the rollback plan print ALWAYS — never hidden by an empty findings list.
    console.log('Moves (stable UUID: old -> new)');
    for (const move of moves) console.log(`  ${move.id ?? '(no stable ID)'}: ${move.old} -> ${move.new}`);
    const section = (title, codes) => {
      const rows = findings.filter((f) => codes.includes(f.code));
      if (!rows.length) return;
      console.log(title);
      for (const f of rows) console.log(`  ${f.code} (${f.severity})${findingTags(f)}: ${f.causes?.join(' ') ?? f.detail}`);
    };
    section('Identity', ['node_identity_missing', 'node_id_conflict']);
    section('Dependencies and links', ['external_parent_ref', 'external_child_ref', 'external_contact_ref', 'contact_ref', 'completed_handoff_link', 'handoff_map_link']);
    section('Active calls and open operations', ['active_run', 'active_lock', 'open_handoff_operation', 'pending_request']);
    const sessions = findings.filter((f) => f.code === 'cwd_bound_session');
    if (sessions.length) {
      console.log('Sessions');
      for (const f of sessions) {
        console.log(`  ${f.address} session=${f.session}${f.backend ? ` backend=${f.backend}` : ''} (${f.severity}): ${f.detail}`);
      }
    }
    section('Blockers', blockers.map((f) => f.code));
    console.log('Rollback plan');
    for (const f of findings.filter((x) => x.code === 'rollback_plan')) console.log(`  ${f.detail}`);
    const counts = CODES.map((code) => [code, findings.filter((f) => f.code === code).length]).filter(([, n]) => n)
      .map(([code, n]) => `${code}=${n}`).join(', ');
    console.log(`move preview: ${moves.length} move(s), ${findings.length} finding(s)${counts ? `: ${counts}` : ''}.`);
    // "warning(s)" counts WARN-severity findings only: info rows (rollback_plan,
    // completed_handoff_link, handoff_map_link, closed sessions) are observations, not warnings.
    if (!blockers.length) console.log(`Preview complete, ${findings.filter((f) => f.severity === 'warn').length} warning(s). The move has NOT been applied.`);
  }
  // The machine outcome carries the target and the moves map so the json-v2 projection
  // loses nothing the caller already saw.
  const document = { outcome: 'success',
    reason_code: blockers.length ? 'move_preview_blockers_present' : 'move_preview_ok',
    exit_code: blockers.length ? 4 : 0, work_started: false, partial: false, paid_stage: 'not_started',
    ids: safeAddress(src) ? { address: src } : {},
    ...(safeAddress(target ?? '') ? { target } : {}),
    ...(moves.length ? { moves } : {}),
    ...(findings.length ? { findings } : {}),
    safe_next_action: blockers.length ? 'resolve_blockers_no_automatic_move' : 'none' };
  observeOutcome({ type: 'machine_outcome', document });
  if (blockers.length) die('', 4);
  return result;
}
