// git.js — per-cell git bookkeeping: a tiny supervisor subprocess that owns
// each git invocation and can confirm a timeout tree-kill by confirming the
// ROOT pid's death (root-only confirmation — see killTree's Windows branch
// for the accepted residual risk)
// (gitCell), the project-root and per-cell .gitignore maintenance, cell repo
// initialization, and the post-turn commit. Depends on state.js (paths,
// writeJsonAtomic, sleepMs) and locks-core.js (withCellMutex, for
// commitCell's serialization).

import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { projectDir, AGENTS_ROOT, cellDir, metaDir, toGlobPath, writeJsonAtomic, sleepMs, EngineDie } from './state.js';
import { withCellMutex } from './locks-core.js';

// Version history of an agent's own memory (charter.md/notes/), kept by the
// ENGINE — the GUARANTEED history. The agent is also taught (systemPrompt)
// to commit at real checkpoints so the log carries its own words; this
// commit is the unconditional safety net over whatever that left
// uncommitted, including an agent that never bothers. `git push` is denied
// to it, so the repo stays local. "Nothing changed" is normal — commitCell
// detects an empty index explicitly rather than swallowing a non-zero exit.
// Every gitCell invocation is the engine's OWN bookkeeping (init/config/add/
// diff/commit inside a cell's own repo — no user git passthrough) and runs
// under the cell mutex with the session lock held: one blocking git —
// commit.gpgsign=true waiting on pinentry, a credential helper, a hook, a
// wedged filter — used to hang the engine on that cell FOREVER. Bound each
// invocation; a timeout surfaces as a loud non-zero status, the same shape
// as any other git failure (commitCell already reports those without
// dying, and the mutex's finally still runs). AT_GIT_TIMEOUT_MS exists
// purely for tests; the default is far above any real local op on a
// cell-sized tree.
//
// Round 16b: spawnSync's `timeout` kills only the DIRECT child. A wedged
// filter/hook descendant (git runs clean/smudge filters through a shell)
// used to survive the bound — reproduced: a hung `filter.slow.clean` kept a
// real process alive past the bound, holding the cell's files after the
// engine had reported the cell free. git now runs under the same genuine
// tree supervision as the Claude backend's worker (backends/claude.js
// killTree), transplanted into a synchronous shape: a tiny supervisor
// process (`node -e`, reporting via a temp file — the WORKER_SRC pattern)
// owns the real git child and, past the deadline, kills the WHOLE tree
// WHILE IT IS STILL ALIVE — Windows: `taskkill /PID <pid> /T /F`, whose
// exit status is the only confirmation it ever gives; POSIX: git is
// spawned as a process-group leader (detached) and the group gets SIGKILL,
// which stays precise even after the leader is gone because a new group
// can't reuse a live group's pgid. Killing AFTER the fact isn't an option:
// Node has already reaped git by then, `taskkill /T` on a dead root pid
// finds no tree to walk (or, on a reused pid, the wrong one), and a POSIX
// kill(-pid) without `detached` never had git leading that group. The
// supervisor's report carries `killConfirmed` — present only for timeout
// kills, true only when the ROOT pid's death is CONFIRMED (root-only — see
// the killTree Windows-branch note for the permanently-accepted residual
// risk) — and an unconfirmed or supervisor-lost kill surfaces as an honest
// degraded result (killConfirmed: false, note on stderr) instead of a
// silent claim that the cell is safely free.
const GIT_CELL_TIMEOUT_MS = Number(process.env.AT_GIT_TIMEOUT_MS) || 30 * 1000;
// If the tree refuses to die, the supervisor force-reports past the kill
// (the force-finish guard). The spawnSync timeout below only guards against
// the supervisor ITSELF wedging — it must comfortably outlast that guard
// (plus node startup and taskkill latency on a loaded machine), and if it
// ever fires, the honest answer is "supervision lost", not a silent return.
const GIT_SUPERVISOR_FORCE_FINISH_MS = 15 * 1000;
const GIT_SUPERVISOR_WATCHDOG_MS = GIT_CELL_TIMEOUT_MS + 25 * 1000;
const GIT_SUPERVISOR_SRC = [
  "const { spawn, spawnSync } = require('node:child_process');",
  "const { writeFileSync, existsSync } = require('node:fs');",
  "let cfg;",
  "try { cfg = JSON.parse(process.env.AT_GIT_SUPERVISOR_CFG); } catch { process.exit(3); }",
  "let finished = false;",
  "let killedByUs = null; // { code, note, confirmed } — set when WE killed the tree",
  "let spawnErr = null;",
  "const stdout = [];",
  "const stderr = [];",
  "let outLen = 0;",
  "let errLen = 0;",
  "const git = spawn(cfg.cmd, cfg.args, {",
  "  cwd: cfg.cwd,",
  "  // POSIX: group leader, so kill(-pid) below reaches the whole tree.",
  "  // Windows doesn't need it: taskkill /T walks parent/child links directly.",
  "  detached: process.platform !== 'win32',",
  "  windowsHide: true,",
  "});",
  "git.stdout.on('data', d => {",
  "  outLen += d.length;",
  "  if (outLen > cfg.maxBuffer) { killTree('ENOBUFS', 'git stdout exceeded maxBuffer'); return; }",
  "  stdout.push(d);",
  "});",
  "git.stderr.on('data', d => {",
  "  errLen += d.length;",
  "  if (errLen > cfg.maxBuffer) { killTree('ENOBUFS', 'git stderr exceeded maxBuffer'); return; }",
  "  stderr.push(d);",
  "});",
  "git.stdin.on('error', () => {}); // EPIPE if git exits without draining stdin",
  "git.stdin.end(); // gitCell's git calls are non-interactive — the empty-pipe EOF spawnSync always gave",
  "// A bare 'taskkill' resolves via PATH/cwd — cwd here is the CELL's own",
  "// writable directory, and Windows searches cwd before PATH, so a planted",
  "// no-op taskkill.exe there would win the search and fake a confirmed kill",
  "// while the real process tree keeps running (round 17). Round 18: the",
  "// round-17 fix still trusted the CALLING process's own environment for",
  "// resolution — an AT_TASKKILL_OVERRIDE_PATH read unconditionally, plus a",
  "// %SystemRoot%/%windir%-derived absolute path — and whatever launches the",
  "// engine (not just the sandboxed agent) can set either. Reproduced:",
  "// rundll32.exe /PID 999999 /T /F exits status 0 without killing anything,",
  "// so redirecting resolution at a directory holding a same-named no-op",
  "// binary faked a confirmed kill. Neither hole is trusted any more: the",
  "// path below is a HARDCODED literal, never derived from any env var, and",
  "// even a genuine `tk.status === 0` is no longer sufficient by itself —",
  "// confirmTreeGone() independently re-verifies the pid the supervisor",
  "// itself spawned is actually gone before `confirmed` is ever set true, so",
  "// no stand-in for taskkill.exe (spoofed path or not) can fake a confirmed",
  "// kill by merely exiting 0.",
  "let __sysDir; // per-process memo of the loader-derived system directory (null = the loader source yielded nothing)",
  "function resolveSystemDir() {",
  "  if (__sysDir !== undefined) return __sysDir;",
  "  try {",
  "    // process.report.getReport().sharedObjects carries the absolute paths",
  "    // of the modules the OS loader ACTUALLY loaded for this process,",
  "    // kernel32.dll among them. The directory it loaded from IS the real",
  "    // system directory — correct on any drive letter, and derived from the",
  "    // OS loader's own record rather than from SystemRoot/windir/PATH/cwd,",
  "    // every one of which stays forbidden after the round-17/18 lessons",
  "    // (all are set by whatever process launches the engine).",
  "    const report = process.report.getReport();",
  "    const shared = report && report.sharedObjects;",
  "    if (Array.isArray(shared)) {",
  "      for (const so of shared) {",
  "        if (typeof so !== 'string') continue;",
  "        const norm = so.replace(/[\\\\/]+/g, '/');",
  "        if (!norm.toLowerCase().endsWith('/kernel32.dll')) continue;",
  "        const cut = norm.lastIndexOf('/');",
  "        if (cut > 0) { __sysDir = norm.slice(0, cut); break; }",
  "      }",
  "    }",
  "  } catch { /* diagnostics report unavailable — __sysDir stays undefined */ }",
  "  if (__sysDir === undefined) __sysDir = null; // memoize the miss too — one lookup per process",
  "  return __sysDir;",
  "}",
  "function resolveTaskkillPath() {",
  "  // PRIMARY (round 19): the loader-derived system directory above, with",
  "  // <sysDir>/taskkill.exe verified to exist. The old hardcoded",
  "  // C:/Windows/System32 literal is now the LAST RESORT only: on a Windows",
  "  // install on any other drive it silently resolved to nothing, and every",
  "  // timeout there degraded to the direct-child SIGKILL fallback with the",
  "  // kill left UNCONFIRMED — a supported configuration turned into a",
  "  // permanent refusal.",
  "  const sysDir = resolveSystemDir();",
  "  if (sysDir) {",
  "    const cand = sysDir + '/taskkill.exe';",
  "    try { if (existsSync(cand)) return cand; } catch { /* fall through to the literal */ }",
  "  }",
  "  // LAST RESORT: the round-17/18 hardcoded literal, never derived from any",
  "  // env var (that hole and its history are documented at",
  "  // resolveTaskkillPath's callsite in killTree below). This literal is also",
  "  // the anchor the test suite's sandbox patch seam replaces. A total",
  "  // resolution failure (loader source unavailable AND literal missing)",
  "  // degrades to the exact same safe path as 'taskkill missing from PATH'",
  "  // always was: confirmed stays false, the direct-child SIGKILL fallback",
  "  // still runs.",
  "  const p = 'C:/Windows/System32/taskkill.exe';",
  "  try { return existsSync(p) ? p : null; } catch { return null; }",
  "}",
  "function isPidAlive(p) {",
  "  try { process.kill(p, 0); return true; }",
  "  catch (e) { return e.code !== 'ESRCH'; } // ESRCH: definitively gone; anything else, conservatively treat as still alive",
  "}",
  "function sleepSyncMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }",
  "function confirmTreeGone(pid) {",
  "  // taskkill's own exit status is not sufficient trust BY ITSELF (round",
  "  // 18): a resolved stand-in could exit 0 without killing anything.",
  "  // Independently re-verify the pid the supervisor itself spawned is gone",
  "  // before ever reporting a confirmed kill — holds regardless of which",
  "  // binary produced the exit code. A genuine kill is normally reflected",
  "  // by the OS within single-digit ms, but this poll's budget is generous",
  "  // (~19.1s worst case) on purpose: on a loaded machine a false NEGATIVE",
  "  // here (declaring a REAL confirmed kill unconfirmed just because the",
  "  // scheduler was slow to update the process table) is worse than the",
  "  // rare extra latency, since it fails the whole cell closed for nothing.",
  "  // Widened from an initial ~1.6s budget after reproducing real false",
  "  // negatives (tk.status===0 on a genuinely successful taskkill, yet the",
  "  // pid still read alive for the whole original budget) under heavy",
  "  // machine-wide contention from unrelated processes (multiple concurrent",
  "  // codex.js sessions, other dev servers) — not a logic bug, a starved",
  "  // scheduler needing more real time to reflect the kill. Widened AGAIN",
  "  // (~7.6s -> ~19.1s): the 7.6s budget still produced a real false",
  "  // negative on this same machine under its actual observed contention",
  "  // (~20 concurrent unrelated node processes) — this supervisor runs as a",
  "  // plain child process, not a worker thread, so unlike claude.js's",
  "  // identical function there is no heartbeat watchdog to starve; only the",
  "  // GIT_SUPERVISOR_WATCHDOG_MS ceiling (well above this) bounds it.",
  "  for (let attempt = 0; attempt < 100; attempt++) {",
  "    if (!isPidAlive(pid)) return true;",
  "    sleepSyncMs(attempt < 5 ? 20 : 200);",
  "  }",
  "  return !isPidAlive(pid);",
  "}",
  "function killTree(code, note) {",
  "  if (killedByUs) return;",
  "  killedByUs = { code, note, confirmed: false };",
  "  const pid = git.pid;",
  "  if (pid === undefined || git.exitCode !== null || git.signalCode !== null) return;",
  "  try {",
  "    if (process.platform === 'win32') {",
  "      // taskkill's exit status decides NOTHING, in either direction. Round",
  "      // 18 established that 0 does not prove a kill; the mirror case is just",
  "      // as real: /T walks the tree leaf-first, and an intermediate process",
  "      // that exits on its own the moment its child dies (git after a failed",
  "      // required filter, the shell git ran that filter through) is already",
  "      // gone when taskkill reaches it — taskkill then reports ACCESS_DENIED",
  "      // for it and exits nonzero (observed: 255) having killed the whole",
  "      // tree. Trusting that status cost a false UNCONFIRMED, which fails the",
  "      // cell closed and demands a manual `locks clear-git-orphan --force`",
  "      // for a kill that actually succeeded. Only the independent",
  "      // re-verification below decides; the status is kept for diagnostics.",
  "      // Round 19: confirmation is deliberately ROOT-ONLY and stays that",
  "      // way — it re-verifies the pid this supervisor itself spawned,",
  "      // never an enumerated descendant set. Residual risk, accepted",
  "      // permanently rather than left as a TODO: a chain-intact",
  "      // descendant that survives `taskkill /T` alongside a confirmed-",
  "      // dead root reads as a confirmed kill. Whole-tree confirmation",
  "      // was built once and deliberately REVERTED unfixed: every",
  "      // dependency-free enumeration mechanism available on Windows was",
  "      // either a heavyweight script host or a deprecated upstream",
  "      // binary, and this project ships zero external-tool dependencies",
  "      // beyond taskkill.exe/git/claude themselves — the programs being",
  "      // orchestrated, not helper scripts.",
  "      const taskkillPath = resolveTaskkillPath();",
  "      if (taskkillPath) {",
  "        const tk = spawnSync(taskkillPath, ['/PID', String(pid), '/T', '/F']);",
  "        // Kept for the report: what taskkill said, when the verdict disagrees.",
  "        killedByUs.tk = { status: tk.status, errCode: tk.error && tk.error.code,",
  "          out: (String(tk.stdout || '') + String(tk.stderr || '')).replace(/\\s+/g, ' ').trim().slice(0, 500) };",
  "        // !tk.error only: taskkill never ran, so there is nothing to confirm",
  "        // and no reason to spend the poll budget.",
  "        killedByUs.confirmed = !tk.error && confirmTreeGone(pid);",
  "      }",
  "    } else {",
  "      process.kill(-pid, 'SIGKILL');",
  "      killedByUs.confirmed = true;",
  "    }",
  "  } catch { /* fall through to the direct-child SIGKILL below */ }",
  "  if (!killedByUs.confirmed) {",
  "    // Shared fallback for both failure modes: SIGKILL the direct child. It",
  "    // reaches only git, not the whole tree — better than nothing, and",
  "    // `confirmed` stays false so the report says UNCONFIRMED.",
  "    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }",
  "  }",
  "}",
  "const timer = setTimeout(() => killTree('ETIMEDOUT', 'git exceeded the ' + cfg.timeout + 'ms cell-git timeout'), cfg.timeout);",
  "const forceFinish = setTimeout(() => finish(null, null), cfg.timeout + cfg.forceFinishMs);",
  "function finish(code, signal) {",
  "  if (finished) return;",
  "  finished = true;",
  "  clearTimeout(timer);",
  "  clearTimeout(forceFinish);",
  "  const outS = Buffer.concat(stdout).toString('utf8');",
  "  const errS = Buffer.concat(stderr).toString('utf8');",
  "  let out;",
  "  if (spawnErr) {",
  "    out = { pid: git.pid, status: null, signal: null, stdout: outS, stderr: errS,",
  "      error: { code: spawnErr.code || 'ERR', message: spawnErr.message } };",
  "  } else if (killedByUs && !(code === 0 && signal === null)) {",
  "    // A 0/null close after we killed means the kill landed on a git that",
  "    // was already exiting on its own — report the normal completion it is.",
  "    const tk = killedByUs.tk;",
  "    const tkDetail = tk ? ' [taskkill: status=' + tk.status + (tk.errCode ? ' spawn-error=' + tk.errCode : '') + (tk.out ? '; ' + tk.out : '') + ']' : '';",
  "    const killNote = killedByUs.confirmed",
  "      ? killedByUs.note + ': killed the whole process tree (Windows: taskkill /T /F; POSIX: SIGKILL to the process group).'",
  "        + (tk && tk.status !== 0 ? ' The root pid was independently verified dead, so the nonzero taskkill status below is a leaf-first race, not a failure.' + tkDetail : '')",
  "      : killedByUs.note + ': kill UNCONFIRMED — the root pid was still alive after the verification budget, or taskkill could not be run at all, so parts of the process tree may STILL be running.' + tkDetail;",
  "    out = { pid: git.pid, status: null, signal: 'SIGTERM', stdout: outS,",
  "      stderr: errS + (errS ? '\\n' : '') + '[agent-tree] ' + killNote,",
  "      error: { code: killedByUs.code, message: 'agent-tree: ' + killedByUs.note } };",
  "    out.killConfirmed = killedByUs.confirmed === true;",
  "  } else {",
  "    out = { pid: git.pid, status: code, signal, stdout: outS, stderr: errS, error: null };",
  "  }",
  "  try { writeFileSync(cfg.outPath, JSON.stringify(out)); process.exit(0); } catch { process.exit(4); }",
  "}",
  "git.on('error', e => { spawnErr = e; finish(null, null); });",
  "git.on('close', (code, signal) => finish(code, signal));",
].join('\n');
export function gitCell(address, args) {
  // The engine's own COMMITS are pinned invocation-locally: never sign
  // (commit.gpgsign=false — no pinentry), never run user hooks
  // (core.hooksPath= — empty path, no pre-commit/commit-msg). A human
  // committing by hand inside a cell keeps whatever their repo config says;
  // only these automatic bookkeeping commits are pinned.
  const fullArgs = args[0] === 'commit'
    ? ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args]
    : args;
  const cfg = {
    cmd: 'git',
    args: fullArgs,
    cwd: cellDir(address),
    timeout: GIT_CELL_TIMEOUT_MS,
    forceFinishMs: GIT_SUPERVISOR_FORCE_FINISH_MS,
    maxBuffer: 1024 * 1024, // spawnSync's own default, enforced inside the supervisor
    outPath: join(tmpdir(), `agent-tree-git-cell-${randomUUID()}.json`),
  };
  try {
    const sup = spawnSync(process.execPath, ['-e', GIT_SUPERVISOR_SRC], {
      cwd: cfg.cwd,
      encoding: 'utf8',
      timeout: GIT_SUPERVISOR_WATCHDOG_MS,
      windowsHide: true,
      env: { ...process.env, AT_GIT_SUPERVISOR_CFG: JSON.stringify(cfg) },
    });
    return readGitSupervisorResult(sup, cfg);
  } finally {
    try { unlinkSync(cfg.outPath); } catch { /* best effort — same posture as runViaWorker's outPath */ }
  }
}
// Turn the supervisor's report into the spawnSync-shaped result every
// gitCell caller already consumes (gitCellChecked reads status/stderr,
// commitCell reads status). When the supervisor died without reporting —
// crashed, or its own watchdog fired — NOTHING here may claim the cell is
// safely free: the git tree may still be running, so the degraded result
// says so explicitly (killConfirmed: false, note on stderr).
function readGitSupervisorResult(sup, cfg) {
  let r = null;
  try { r = JSON.parse(readFileSync(cfg.outPath, 'utf8')); } catch { /* no report — fall through to the degraded shape */ }
  if (r && typeof r === 'object' && r.status !== undefined) {
    const res = { pid: r.pid, status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', error: null };
    if (r.error) res.error = Object.assign(new Error(r.error.message), { code: r.error.code });
    if (r.killConfirmed !== undefined) res.killConfirmed = r.killConfirmed === true;
    return res;
  }
  const lostNote = sup.error && sup.error.code === 'ETIMEDOUT'
    ? `git supervision lost: the supervisor did not report within ${GIT_SUPERVISOR_WATCHDOG_MS}ms — git ${cfg.args[0]} was killed but its process tree could NOT be confirmed dead and may still be running`
    : `git supervision lost: the supervisor exited without reporting (status=${sup.status}, signal=${sup.signal}) — the git process tree could NOT be confirmed dead and may still be running`;
  return {
    pid: null,
    status: null,
    signal: 'SIGTERM',
    stdout: '',
    stderr: `[agent-tree] ${lostNote}` + (sup.stderr && sup.stderr.trim() ? `\n${sup.stderr.trim()}` : ''),
    error: Object.assign(new Error(`agent-tree: ${lostNote}`), { code: 'EGITSUPLOST' }),
    killConfirmed: false,
  };
}

// Bug 2 fix: readGitSupervisorResult can hand back killConfirmed: false (the
// tree-kill was lost, unconfirmed, or the whole supervisor died unreported)
// — and until now NOTHING downstream respected that signal. gitCellChecked
// only logged it, initCellGit kept running config/add/commit right next to
// a process that may still be alive, commitCell ignored `add`'s result
// outright and ran diff/commit regardless, and withCellMutex released the
// cell mutex as if the section had finished cleanly. A stale git
// filter/hook process left running by an unconfirmed kill could then keep
// mutating the cell's working tree WHILE the engine ran new git commands
// right next to it.
//
// The fix is a durable, CELL-scoped marker — same mere-existence-is-the-
// signal shape as locks-core.js's markLockSuspectedOrphan/
// `<lock>.orphan-suspected` sidecar for a SESSION, but this one is not tied
// to any one session (a stale git process isn't a session's call) and is
// deliberately NOT shaped like a lock file: it lives beside passport.json,
// not inside locks/, so acquireLock's stale-corpse reclaim logic (which
// only ever looks at locks/*.json) can never mistake it for a torn lock and
// silently delete it. Every git-pipeline entry point (gitCellChecked,
// initCellGit, commitCell) refuses outright while it's present, and any
// gitCell() result whose kill went unconfirmed sets it — mid-pipeline, not
// just at entry — and aborts the REST of that pipeline immediately (no
// diff/commit after an unconfirmed `add`, no config/add/commit after an
// unconfirmed `init`).
//
// No automatic staleness/liveness rule ever clears it, on purpose (same
// posture as markLockSuspectedOrphan): only a human who has CONFIRMED the
// possibly-orphaned process is really gone should lift it, via
// clearCellGitOrphanSuspected(address) or by deleting the file directly —
// this module doesn't own a CLI verb of its own, so unlike a session lock
// there is no `locks release --force` wired to this specific marker yet.
// Round 19: the CLI verb now EXISTS — only a human who has CONFIRMED the
// possibly-orphaned process is really gone should lift the flag, via
// `locks clear-git-orphan <address> --force` (which clears exactly the
// ACTIVE markers named by cellGitOrphanActiveMarkerPaths). Direct file
// deletion is no longer the documented remedy.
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
    mkdirSync(metaDir(address), { recursive: true });
    writeJsonAtomic(p, body);
    return { ok: true, path: p };
  } catch (e) {
    const fp = cellGitOrphanFallbackPath(address);
    try {
      writeJsonAtomic(fp, JSON.stringify({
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
function haltIfKillUnconfirmed(address, res, step) {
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

// Idempotent, called from commitCell rather than only cmdNew: cells born on
// an older engine build have no repo of their own, and `git` with cwd
// inside such a cell walks UP to the enclosing PROJECT repo. Every turn of
// every pre-existing agent was therefore committing `git add -A` against
// the project's own branch, sweeping in whatever was dirty, under messages
// like "turn 22 [task-57]". Retrofitting on the next commitCell closes that
// with no migration step.
//
// The project's own .gitignore must exclude the nested .git (else it
// registers as an embedded-repo gitlink) and the transient lock files
// under _meta. Left to be remembered by hand, it was missed twice — both
// entries added after the symptom showed up. The engine owns the
// requirement, so it maintains the file: idempotent by marker,
// append-only, never reordering what a human wrote.
const PROJECT_GITIGNORE_MARKER = '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)';

// Local runtime/session-state directories of coding CLIs an agent might
// invoke from inside a cell — researched, not guessed: rush (rush.db/
// locks/logs at cwd), Codex (project .codex/config.toml), Gemini
// (.gemini/storage/ session data), OpenCode (.opencode/opencode.db).
// `.crush/` and `.dsh/` are mostly global XDG dirs today, listed
// defensively — ignoring a directory that's never created costs nothing.
// This is NOT the backend contract (backends/README.md), which stays
// generic and names no tool: this is the opposite kind of list — concrete,
// named, growing as tools are observed, like any language's own .gitignore
// template naming node_modules/.
//
// `.claude/` is deliberately absent: meant to be COMMITTED (settings.json,
// skills/), and conversation history lives in ~/.claude/projects/, not
// here. Ignoring it would discard memory, not clutter.
const KNOWN_TRANSIENT_TOOL_DIRS = ['.rush/', '.crush/', '.codex/', '.gemini/', '.opencode/', '.dsh/'];

function ensureProjectGitignore() {
  const path = join(projectDir, '.gitignore');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const relSegments = pathRelative(projectDir, AGENTS_ROOT);
  const relAgentsRoot = relSegments && !relSegments.startsWith('..') ? toGlobPath(relSegments) : '.agents';
  const requiredLines = [
    `${relAgentsRoot}/**/.git/`,
    `${relAgentsRoot}/_meta/**/locks/`,
    // writeJsonAtomic's tmp-<pid> sibling (passport.json.tmp-1234,
    // config.json.tmp-1234) outlives a hard kill between the write and the
    // rename. _meta/ (unlike a cell's own tasks/) is tracked by the
    // PROJECT's own git, not a nested cell repo, so this pattern belongs
    // here too.
    `${relAgentsRoot}/**/*.tmp-*`,
    // Round 18: cellGitOrphanSuspectedPath()'s local process-safety marker
    // (a possibly-still-alive git tree-kill flag) — _meta/ is tracked by the
    // PROJECT's own git, so without this it could get committed and then
    // permanently block that cell in every OTHER checkout, where the
    // original orphaned process never existed.
    `${relAgentsRoot}/_meta/**/.git-suspected-orphan`,
    ...KNOWN_TRANSIENT_TOOL_DIRS,
  ];
  if (!existing.includes(PROJECT_GITIGNORE_MARKER)) {
    const block = ['', PROJECT_GITIGNORE_MARKER, ...requiredLines, ''].join('\n');
    writeJsonAtomic(path, existing.replace(/\n*$/, '\n') + block);
    return;
  }
  // Marker already present (a project on an older engine build, before
  // some of requiredLines existed) — append whatever this build
  // additionally requires, idempotently, without touching or reordering
  // anything already there.
  const missing = requiredLines.filter((line) => !existing.includes(line));
  if (missing.length === 0) return;
  writeJsonAtomic(path, existing.replace(/\n*$/, '\n') + missing.join('\n') + '\n');
}

// The same list seeds the CELL's own .gitignore: a cell is its own repo, so
// a tool run from inside it would otherwise commit its runtime state into
// the cell's history too. Never overwrites an existing .gitignore — a
// human or a backend may have written a more specific one.
//
// Git identity is the ADDRESS, not a shared "agent-tree" name: `git log`
// inside a cell is already scoped to that agent, but commits travel
// between cells (up/fork/rebirth), and the identity should travel with the
// content.
//
// isBirth is an explicit signal, not inferred from disk: cmdNew writes the
// starter charter.md BEFORE calling this, so existsSync(charterPath())
// would be true every time and report every real birth as an "adopt".
// Loud, not fatal, same posture as commitCell's own retry loop: a birth
// already paid for a backend call, and failing the whole command over a
// git hiccup would discard that. But a silently swallowed `git
// init`/`config` failure used to surface much later as an unexplained
// "commit FAILED after retries" somewhere else entirely — name the actual
// failing step here.
export function gitCellChecked(address, cmdArgs, label) {
  refuseIfCellGitOrphanSuspected(address);
  const res = gitCell(address, cmdArgs);
  haltIfKillUnconfirmed(address, res, `${cmdArgs[0]} (${label})`);
  if (res.status !== 0) {
    console.error(`[agent-tree] git ${cmdArgs[0]} failed while ${label} for "${address}" (status=${res.status}): ${(res.stderr || '').trim()}`);
  }
  return res;
}

// Bug 2: an unconfirmed tree-kill on any step below (gitCellChecked throws
// GitTreeKillUnconfirmedError) must stop the REST of this sequence
// immediately — no config/add/commit after an unconfirmed init, no commit
// after an unconfirmed add. The throw unwinds the function for that; the
// catch below is what keeps this a LOUD-but-not-fatal degradation for the
// caller, same posture the file already documents for every other git
// failure ("Loud, not fatal... failing the whole command over a git hiccup
// would discard [a birth that already paid for a backend call]") — the
// durable git-suspected-orphan marker (already written before the throw)
// is what actually blocks the NEXT attempt, not an escaping exception here.
export function initCellGit(address, { isBirth = false } = {}) {
  try {
    refuseIfCellGitOrphanSuspected(address);
    const ignore = join(cellDir(address), '.gitignore');
    // Migrate an existing cell's .gitignore (written by an older engine
    // build, before *.tmp-* existed) even when .git is already there — this
    // used to live only inside the "no .git yet" branch below, so a
    // pre-existing cell never picked it up.
    if (existsSync(ignore)) {
      const existingIgnore = readFileSync(ignore, 'utf8');
      if (!existingIgnore.includes('*.tmp-*')) {
        writeJsonAtomic(ignore, existingIgnore.replace(/\n*$/, '\n') + '*.tmp-*\n');
      }
    }
    if (existsSync(join(cellDir(address), '.git'))) return;
    ensureProjectGitignore();
    gitCellChecked(address, ['init', '-q'], 'initializing the cell repo');
    gitCellChecked(address, ['config', 'user.name', address], 'setting git identity');
    gitCellChecked(address, ['config', 'user.email', `${address.replace(/\//g, '.')}@agent-tree.local`], 'setting git identity');
    // *.tmp-*: writeJsonAtomic's tmp-<pid> sibling for tasks/*.md
    // (writeTaskBrief, follow-ups, task done) outlives a hard kill between
    // the write and the rename — without this, commitCell's `git add -A`
    // sweeps that partial file into the cell's own permanent history.
    if (!existsSync(ignore)) writeJsonAtomic(ignore, [...KNOWN_TRANSIENT_TOOL_DIRS, '*.tmp-*'].join('\n') + '\n');
    gitCellChecked(address, ['add', '-A'], 'staging the initial commit');
    gitCellChecked(address, ['commit', '-q', '-m', isBirth ? 'birth: initial charter' : 'adopt: existing cell state'], 'creating the initial commit');
  } catch (e) {
    if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
    console.error(`[agent-tree] ${e.message}`);
  }
}

// Serialized per cell by withCellMutex: two turns of one address race on a
// single index (observed: "git commit FAILED after retries" from two of
// three parallel dispatches), and worse, each `add -A` stages whatever the
// other turn has half-written. The retry loop stays as the second line of
// defence against an index.lock held from outside. A still-failing commit
// is reported loudly but is NOT fatal — the turn's answer must still reach
// its caller.
export function commitCell(address, message) {
  withCellMutex(address, 'git', () => {
    // See initCellGit's identical catch above for why this is a throw
    // (immediate stop of the REST of this pipeline — no diff/commit after
    // an unconfirmed add) that is nonetheless swallowed into a loud log
    // here rather than escaping commitCell: the durable marker written
    // before the throw is what blocks the next attempt, and a still-failing
    // commit has always been reported without dying — the turn's answer
    // must still reach its caller.
    try {
      refuseIfCellGitOrphanSuspected(address);
      initCellGit(address); // already catches this same error class internally
      // initCellGit may have just discovered (and swallowed) an unconfirmed
      // kill on one of ITS OWN steps (init/config/add/commit for a fresh or
      // re-adopted cell) — re-check before touching the index again, or this
      // sequence would run right next to the same possibly-still-alive
      // process initCellGit just flagged.
      refuseIfCellGitOrphanSuspected(address);
      const addRes = gitCell(address, ['add', '-A']);
      haltIfKillUnconfirmed(address, addRes, 'add -A');
      if (addRes.status !== 0) {
        console.error(`[agent-tree] commitCell("${address}"): git add -A failed (status=${addRes.status}): ${(addRes.stderr || '').trim()}`);
      }
      // Ordinary nothing-to-commit case detected WITHOUT running a doomed
      // commit: `diff --cached --quiet` exits 0 iff nothing is staged.
      const diffRes = gitCell(address, ['diff', '--cached', '--quiet']);
      haltIfKillUnconfirmed(address, diffRes, 'diff --cached --quiet');
      if (diffRes.status === 0) return;
      let res = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) sleepMs(attempt === 1 ? 300 : 900);
        res = gitCell(address, ['commit', '-q', '-m', message]);
        haltIfKillUnconfirmed(address, res, 'commit');
        if (res.status === 0) return;
      }
      console.error(`[agent-tree] commitCell("${address}"): git commit FAILED after retries; git says: ${(res.stderr || '').trim()}`);
    } catch (e) {
      if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
      console.error(`[agent-tree] ${e.message}`);
    }
  });
}
