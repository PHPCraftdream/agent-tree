// The process-tree kill, and why it needs a worker thread. With `shell: true`
// Node's own timeout kill reaches only the shell child — `claude` is a
// grandchild and SURVIVED it (reproduced): it kept spending money after the
// call was already reported dead, and a second send could resume the same
// session concurrently with the orphan. The engine's call() is SYNCHRONOUS, so
// the async spawn + kill timer live in a worker thread; the main thread blocks
// on Atomics.wait until the worker writes its result to a temp file and flips
// the done flag. stdio is drained by the worker's loop, so a chatty child
// can't deadlock a blocked main thread.
// Kill semantics: Windows `taskkill /PID <pid> /T /F`; POSIX spawns the child
// detached (group leader) and kill(-pid) takes the whole group. A kill is
// VERIFIED — only confirmTreeGone's independent re-check of the root pid
// decides (taskkill's exit status decides NOTHING, in either direction — see
// killTree); an unconfirmed kill reports orphanPossible so the engine flags
// the session lock suspectedOrphan. Result parity with spawnSync's shape
// ({status, signal, stdout, stderr, error}) keeps the retry loop, the
// launchFailed discriminator and both message templates working unchanged; a
// timeout kill synthesizes ETIMEDOUT + SIGTERM. The resolveTaskkillPath lines
// are the ONE thing tests vary (round 18) — parameterized, not duplicated.
function buildWorkerSrc(resolveTaskkillPathLines) {
  return [
  "const { workerData } = require('node:worker_threads');",
  "const { spawn, spawnSync } = require('node:child_process');",
  "const { writeFileSync, existsSync } = require('node:fs');",
  "const sab = workerData.sab;",
  "Atomics.store(sab, 1, (Date.now() / 1000) | 0); // heartbeat, in SECONDS — Date.now() overflows Int32Array via ToInt32",
  "setInterval(() => Atomics.store(sab, 1, (Date.now() / 1000) | 0), 250);",
  "let finished = false;",
  "let killedByUs = null; // { code, note, confirmed } — set when WE killed the tree",
  "let spawnError = null;",
  "const stdout = [];",
  "const stderr = [];",
  "let outLen = 0;",
  "let errLen = 0;",
  "const child = spawn(workerData.cmd, {",
  "  cwd: workerData.cwd,",
  "  shell: true,",
  "  // POSIX: group leader, so kill(-pid) below reaches the whole tree.",
  "  // Windows doesn't need it: taskkill /T walks parent/child links directly.",
  "  detached: process.platform !== 'win32',",
  "  windowsHide: true,",
  "});",
  "// A bare 'taskkill' resolves via PATH/cwd — and cwd here is the agent's own",
  "// writable cell, searched by Windows BEFORE PATH, so a planted no-op",
  "// taskkill.exe there won the search and faked a confirmed kill (round 17).",
  "// Round 18 removed the env-derived resolution (AT_TASKKILL_OVERRIDE_PATH and",
  "// %SystemRoot%/%windir% paths): a stand-in exiting 0 (reproduced with",
  "// rundll32.exe) cannot fake a kill any more, because confirmTreeGone",
  "// independently re-verifies the pid; resolution itself is PRIMARY",
  "// loader-derived, LAST RESORT the hardcoded literal, never env-derived.",
  ...resolveTaskkillPathLines,
  "function isPidAlive(p) {",
  "  try { process.kill(p, 0); return true; }",
  "  catch (e) { return e.code !== 'ESRCH'; } // ESRCH: definitively gone; anything else, conservatively treat as still alive",
  "}",
  "function sleepSyncMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }",
  "function confirmTreeGone(pid) {",
  "  // taskkill's own exit status is not sufficient trust BY ITSELF (round",
  "  // 18): independently re-verify the pid the worker itself spawned is gone",
  "  // before ever reporting a confirmed kill. Poll budget ~19.1s worst case",
  "  // (5x20ms, then 200ms x95): a genuine kill normally shows in single-digit",
  "  // ms, but a false NEGATIVE under a starved scheduler fails the whole call",
  "  // closed for nothing — the budget was widened twice after reproducing real",
  "  // false negatives under heavy machine-wide contention. Every iteration",
  "  // refreshes the heartbeat: this synchronous poll would otherwise trip the",
  "  // main thread's WORKER_HEARTBEAT_STALL_MS watchdog on a healthy worker.",
  "  for (let attempt = 0; attempt < 100; attempt++) {",
  "    if (!isPidAlive(pid)) return true;",
  "    Atomics.store(sab, 1, (Date.now() / 1000) | 0);",
  "    sleepSyncMs(attempt < 5 ? 20 : 200);",
  "  }",
  "  return !isPidAlive(pid);",
  "}",
  "function killTree(code, note) {",
  "  if (killedByUs) return;",
  "  killedByUs = { code, note, confirmed: false };",
  "  const pid = child.pid;",
  "  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;",
  "  try {",
  "    if (process.platform === 'win32') {",
  "      // taskkill's exit status decides NOTHING, in either direction: /T walks",
  "      // the tree leaf-first and reports ACCESS_DENIED (nonzero exit, observed",
  "      // 255) for intermediates that already exited on their own — even when",
  "      // the WHOLE tree is dead; and a 0 status never proved a kill either",
  "      // (round 18). Only the independent re-verification below decides;",
  "      // status, spawn error and trimmed output are kept for the report.",
  "      // Round 19: confirmation is deliberately ROOT-ONLY — it re-verifies the",
  "      // pid this worker itself spawned, never an enumerated descendant set; a",
  "      // chain-intact descendant that survives taskkill /T beside a dead root",
  "      // reads as confirmed (residual risk accepted permanently: whole-tree",
  "      // confirmation was built once and REVERTED — Windows offers no",
  "      // dependency-free enumeration this project tolerates).",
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
  "    // The shared fallback for BOTH failure modes (taskkill ran and failed,",
  "    // taskkill could not be spawned, or the POSIX group kill threw): SIGKILL",
  "    // the direct child. It reaches only the shell, not the whole tree —",
  "    // better than nothing, and `confirmed` stays false so the report says",
  "    // UNCONFIRMED instead of claiming a tree kill.",
  "    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }",
  "  }",
  "}",
  "child.stdout.on('data', d => {",
  "  outLen += d.length;",
  "  if (outLen > workerData.maxBuffer) { killTree('ENOBUFS', 'stdout exceeded maxBuffer'); return; }",
  "  stdout.push(d);",
  "});",
  "child.stderr.on('data', d => {",
  "  errLen += d.length;",
  "  if (errLen > workerData.maxBuffer) { killTree('ENOBUFS', 'stderr exceeded maxBuffer'); return; }",
  "  stderr.push(d);",
  "});",
  "child.stdin.on('error', () => {}); // EPIPE if claude exits without draining stdin",
  "child.stdin.end(workerData.input);",
  "child.on('error', e => { spawnError = e; finish(null, null); });",
  "const timer = setTimeout(() => killTree('ETIMEDOUT', 'call timeout'), workerData.timeout);",
  "// Force-finish guard: if the kill was issued but the tree refuses to die",
  "// (taskkill missing, EPERM), close never fires and the engine would hang —",
  "// report the timeout anyway; a leaked process is visible in stderr at least.",
  "const forceFinish = setTimeout(() => finish(null, null), workerData.timeout + 15000);",
  "function finish(code, signal) {",
  "  if (finished) return;",
  "  finished = true;",
  "  clearTimeout(timer);",
  "  clearTimeout(forceFinish);",
  "  const outS = Buffer.concat(stdout).toString('utf8');",
  "  const errS = Buffer.concat(stderr).toString('utf8');",
  "  let out;",
  "  if (spawnError) {",
  "    out = { status: null, signal: null, stdout: outS, stderr: errS,",
  "      error: { code: spawnError.code || 'ERR', message: spawnError.message } };",
  "  } else if (killedByUs && !(code === 0 && signal === null)) {",
  "    // A 0/null close after we killed means the kill landed on a tree that",
  "    // was already exiting on its own — report the normal completion it is.",
  "    // Round 15: the report reflects what was CONFIRMED, not what was",
  "    // attempted, and an unconfirmed kill sets orphanPossible: true on the",
  "    // result so the engine treats the turn like a lost spawn worker",
  "    // (suspectedOrphan lock flag) instead of a cleanly finished one.",
  "    const tk = killedByUs.tk;",
  "    const tkDetail = tk ? ' [taskkill: status=' + tk.status + (tk.errCode ? ' spawn-error=' + tk.errCode : '') + (tk.out ? '; ' + tk.out : '') + ']' : '';",
  "    const killNote = killedByUs.confirmed",
  "      ? killedByUs.note + ': killed the whole process tree (Windows: taskkill /T /F; POSIX: SIGKILL to the process group).'",
  "        + (tk && tk.status !== 0 ? ' The root pid was independently verified dead, so the nonzero taskkill status below is a leaf-first race, not a failure.' + tkDetail : '')",
  "      : killedByUs.note + ': kill UNCONFIRMED — the root pid was still alive after the verification budget, or taskkill could not be run at all, so parts of the process tree may STILL be running.' + tkDetail;",
  "    out = { status: null, signal: 'SIGTERM', stdout: outS,",
  "      stderr: errS + '\\n[claude backend] ' + killNote,",
  "      error: { code: killedByUs.code, message: 'claude backend: ' + killedByUs.note } };",
  "    // Round 16: ride the kill CONFIRMATION out with the result, so call()",
  "    // can return the contract's typed `orphanPossible: false` for a",
  "    // confirmed tree kill (backends/README.md) instead of omitting the",
  "    // field and letting the engine fall back to the timeout-text heuristic.",
  "    out.killConfirmed = killedByUs.confirmed === true;",
  "    if (!killedByUs.confirmed) out.orphanPossible = true;",
  "  } else {",
  "    out = { status: code, signal, stdout: outS, stderr: errS, error: null };",
  "  }",
  "  writeFileSync(workerData.outPath, JSON.stringify(out));",
  "  Atomics.store(sab, 0, 1);",
  "  Atomics.notify(sab, 0, 2147483647);",
  "}",
  "child.on('close', finish);",
  ].join('\n');
}

// Resolution of taskkill.exe, round 19: PRIMARY the OS-loader-derived system
// directory — process.report's sharedObjects record what the loader ACTUALLY
// loaded, and kernel32.dll's directory IS the real system directory (correct
// on any drive letter; derived from the loader's own record, never from
// SystemRoot/windir/PATH/cwd). LAST RESORT: the hardcoded C:/Windows/System32
// literal — kept byte-identical as the round-18 test-seam anchor
// (buildWorkerSrcForTests replaces these lines wholesale). TOTAL resolution
// failure (loader record unavailable AND literal missing) degrades to the
// same safe path as 'taskkill missing': confirmed stays false, the
// direct-child SIGKILL fallback still runs.
const PROD_RESOLVE_TASKKILL_PATH_LINES = [
  "let __sysDir; // memoized loader-derived system directory (null = loader yielded nothing)",
  "function resolveSystemDir() {",
  "  if (__sysDir !== undefined) return __sysDir;",
  "  try {",
  "    // process.report.getReport().sharedObjects carries the absolute paths of",
  "    // the modules the OS loader ACTUALLY loaded; the directory kernel32.dll",
  "    // was loaded from is the real system directory, on any drive letter,",
  "    // never derived from SystemRoot/windir/PATH/cwd (round 17/18 lessons).",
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
  "  } catch { /* diagnostics report unavailable */ }",
  "  if (__sysDir === undefined) __sysDir = null; // memoize the miss too",
  "  return __sysDir;",
  "}",
  "function resolveTaskkillPath() {",
  "  // PRIMARY: loader-derived system dir; LAST RESORT: the hardcoded literal",
  "  // (byte-identical test-seam anchor, never derived from any env var).",
  "  const sysDir = resolveSystemDir();",
  "  if (sysDir) {",
  "    const cand = sysDir + '/taskkill.exe';",
  "    try { if (existsSync(cand)) return cand; } catch { /* fall through */ }",
  "  }",
  "  const p = 'C:/Windows/System32/taskkill.exe';",
  "  try { return existsSync(p) ? p : null; } catch { return null; }",
  "}",
];

export const WORKER_SRC = buildWorkerSrc(PROD_RESOLVE_TASKKILL_PATH_LINES);

// Test-only (round 18): builds the worker source with a FIXED absolute-path
// resolveTaskkillPath, replacing the removed env seam. Only reachable via
// call()'s `inject` parameter — production callers never pass it.
export function buildWorkerSrcForTests(taskkillAbsolutePath) {
  const forwardSlashed = String(taskkillAbsolutePath).replace(/\\/g, '/');
  return buildWorkerSrc([
    'function resolveTaskkillPath() {',
    `  const p = '${forwardSlashed}';`,
    '  try { return existsSync(p) ? p : null; } catch { return null; }',
    '}',
  ]);
}
