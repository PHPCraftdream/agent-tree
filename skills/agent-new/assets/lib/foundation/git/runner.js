// git.js — per-cell git bookkeeping: a tiny supervisor subprocess that owns
// each git invocation and can confirm a timeout tree-kill by confirming the
// ROOT pid's death (root-only confirmation — see killTree's Windows branch
// for the accepted residual risk)
// (gitCell), the project-root and per-cell .gitignore maintenance, and the
// post-turn commit into the shared project repository (repository.js).
// Depends on state.js (paths, writeJsonAtomic, sleepMs) and locks-core.js
// (withCellMutex, withGitMutex, for commitCell's serialization).

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { projectDir, AGENTS_ROOT, cellDir, metaDir, toGlobPath, writeJsonAtomic, sleepMs, EngineDie } from '../state.js';

// Injectable only for deterministic unit tests; production defaults are Node's
// synchronous process and filesystem primitives.
export const gitCellDeps = { spawnSync, readFileSync, unlinkSync, writeFileSync };

// Version history of an agent's own memory (charter.md/notes/), kept by the
// ENGINE — the GUARANTEED history. The agent is also taught (systemPrompt)
// to commit at real checkpoints so the log carries its own words; this
// commit is the unconditional safety net over whatever that left
// uncommitted, including an agent that never bothers. `git push` is denied
// to it, so the repo stays local. "Nothing changed" is normal — commitCell
// detects an empty index explicitly rather than swallowing a non-zero exit.
// Every gitCell invocation is the engine's OWN bookkeeping (add/diff/commit
// with the cell as cwd, so git resolves the project repository — no user git
// passthrough) and runs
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
  "  // opts.env (task path: GIT_INDEX_FILE on the prepared-index calls) is a",
  "  // plain string map layered over the inherited environment — nothing else",
  "  // may add or override variables.",
  "  env: Object.assign({}, process.env, cfg.env || {}),",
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
  "const stdinBytes = cfg.stdinB64 !== undefined ? Buffer.from(cfg.stdinB64, 'base64') // exact bytes (hash-object --stdin)",
  "  : (cfg.stdin === undefined ? undefined : Buffer.from(cfg.stdin, 'utf8')); // mktree's ASCII tree lines",
  "git.stdin.end(stdinBytes); // empty EOF for every command without stdin input",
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
// The author of an engine commit is the node's address: the identity travels
// with the content, and nothing is written into the owner's repo config.
export function cellIdentityEmail(address) {
  return `${address.replace(/\//g, '.')}@agent-tree.local`;
}

export function gitCell(address, args, opts = {}) {
  // The engine's own COMMITS are pinned invocation-locally: never sign
  // (commit.gpgsign=false — no pinentry), never run user hooks
  // (core.hooksPath= — empty path, no pre-commit/commit-msg), author as the
  // node. A human committing by hand keeps whatever their repo config says;
  // only these automatic bookkeeping commits are pinned. The task-path
  // publisher commits with the PLUMBING command commit-tree (task-tree.js):
  // it runs no hooks and never signs, but it honors user.* config the same
  // way `git commit` does — so the same per-invocation identity pin travels
  // with it. opts.stdin (optional, plain string) feeds the command's standard
  // input through the supervisor config (cfg.stdin): the OTHER consumer is
  // hash-object --stdin (task-tree.js), whose confirmed bytes travel base64
  // in cfg.stdinB64 so arbitrary binary survives the JSON environment-
  // variable round trip (mktree's input is a few short ASCII tree lines —
  // never binary).
  const identity = ['-c', `user.name=${address}`, '-c', `user.email=${cellIdentityEmail(address)}`];
  const pin = args[0] === 'commit'
    ? ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...identity]
    : args[0] === 'commit-tree' ? identity : [];
  const fullArgs = [...pin, ...args];
  const cfg = {
    cmd: 'git',
    args: fullArgs,
    cwd: cellDir(address),
    timeout: GIT_CELL_TIMEOUT_MS,
    forceFinishMs: GIT_SUPERVISOR_FORCE_FINISH_MS,
    maxBuffer: 1024 * 1024, // spawnSync's own default, enforced inside the supervisor
    stdin: typeof opts.stdin === 'string' ? opts.stdin : undefined, // mktree's tree lines (see above)
    stdinB64: opts.stdinB64 ? Buffer.from(opts.stdinB64).toString('base64') : undefined, // hash-object --stdin bytes (see above)
    // Plain string env map (opts.env) layered over process.env INSIDE the
    // supervisor — used only for GIT_INDEX_FILE on the prepared-index
    // prepare/verify calls (task-pending.js's commitTaskSnapshot). Never carries values.
    env: opts.env && typeof opts.env === 'object'
      ? Object.fromEntries(Object.entries(opts.env).filter(([, v]) => typeof v === 'string'))
      : undefined,
    outPath: join(tmpdir(), `agent-tree-git-cell-${randomUUID()}.json`),
  };
  try {
    const sup = gitCellDeps.spawnSync(process.execPath, ['-e', GIT_SUPERVISOR_SRC], {
      cwd: cfg.cwd,
      encoding: 'utf8',
      timeout: GIT_SUPERVISOR_WATCHDOG_MS,
      windowsHide: true,
      env: { ...process.env, AT_GIT_SUPERVISOR_CFG: JSON.stringify(cfg) },
    });
    return readGitSupervisorResult(sup, cfg);
  } finally {
    try { gitCellDeps.unlinkSync(cfg.outPath); } catch { /* best effort — same posture as runViaWorker's outPath */ }
  }
}
// Opens the reason of every git call whose supervisor never existed.
export const GIT_NOT_STARTED = 'git was not run';

// Turn the supervisor's report into the spawnSync-shaped result every
// gitCell caller already consumes (gitCellChecked reads status/stderr,
// commitCell reads status). When the supervisor died without reporting —
// crashed, or its own watchdog fired — NOTHING here may claim the cell is
// safely free: the git tree may still be running, so the degraded result
// says so explicitly (killConfirmed: false, note on stderr).
export function readGitSupervisorResult(sup, cfg) {
  let r = null;
  try { r = JSON.parse(gitCellDeps.readFileSync(cfg.outPath, 'utf8')); } catch { /* no report — fall through to the degraded shape */ }
  if (r && typeof r === 'object' && r.status !== undefined) {
    const res = { pid: r.pid, status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', error: null };
    if (r.error) res.error = Object.assign(new Error(r.error.message), { code: r.error.code });
    if (r.killConfirmed !== undefined) res.killConfirmed = r.killConfirmed === true;
    return res;
  }
  // Node reports no pid, exit status or signal only when the process was never created
  // (a sandbox that forbids child processes): then there is nothing that may still run.
  if (sup.error && sup.error.code !== 'ETIMEDOUT' && !sup.pid && sup.status === null && sup.signal === null) {
    const note = `${GIT_NOT_STARTED}: the process that runs git could not be started (${sup.error.code ?? 'no error code'})`;
    return {
      pid: null, status: null, signal: null, stdout: '', stderr: `[agent-tree] ${note}`,
      error: Object.assign(new Error(note), { code: 'EGITNOTSTARTED' }),
    };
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
