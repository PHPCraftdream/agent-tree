// backends/claude.js — reference backend: native Claude Code CLI. The contract
// it implements, and the checklist every backend (this one included) must pass
// empirically, are in backends/README.md.
//
// permissionModel 'path-scoped': the only shipped backend able to grant
// Write/Edit on one named file (charter.md) while denying the same tools on its
// sibling in the same directory. plan §19 records why coarser classes are a real
// capability gap for this engine, not a cosmetic one.
//
// The REAL permission model, measured with two otherwise-identical `claude -p`
// calls: with `--allowedTools` ALONE the agent reports it cannot run Bash; the
// same list plus any single `--disallowedTools` entry, and Bash runs. Once any
// deny exists, the allowlist stops being restrictive — everything not denied is
// available. An earlier header called the denies defense-in-depth over a
// restrictive allowlist; that was wrong, and the deny flag is what opened Bash.
//
// What actually holds:
//   (i)  `cwd` IS the cell — only charter.md and notes/ live there, and
//        Write/Edit are anchored to that view. This directory boundary is the
//        primary guarantee, and the one portable across backends.
//   (ii) The `_meta` denies close the one lateral leak: dialog.md and the
//        passport live outside cwd and --add-dir, and Read is granted unscoped
//        (it must reach real project files), so without them an absolute-path
//        Read could reach them. Verified.
//   (iii) Bash IS available, intentionally — agents need it to build, test and
//        record their work (a production node ran `cargo build`, inspected
//        mtimes, read lock output).
//
// The Bash denies below are accident guard rails, NOT a security boundary —
// best-effort text patterns against a free-form command line. The authoritative
// rules live in the system prompt, which agent-tree.js owns.

import { spawnSync } from 'node:child_process';

let spawnSyncImpl = spawnSync;

// Test seam for process supervision; production always uses Node's spawnSync.
export function setSpawnSyncForTests(fn) {
  if (typeof fn !== 'function') throw new TypeError('spawn seam requires a function');
  const previous = spawnSyncImpl;
  spawnSyncImpl = fn;
  return () => { spawnSyncImpl = previous; };
}

export const name = 'claude';
export const permissionModel = 'path-scoped';

// 20 minutes: a real multi-file review on a strong model ran past 10 (observed,
// not guessed), and since the router backgrounds these calls a higher ceiling
// costs no perceived latency — only runaway-call patience. It is a DEFAULT, not
// a constant: which ceiling fits depends on the model and the size of the task,
// which is why --backend-opt timeout exists.
const TIMEOUT_DEFAULT_MS = 20 * 60 * 1000;
const KNOWN_OPTS = ['timeout'];

// `90m`, `45s`, `2h`, `500ms`; a bare number is MINUTES, matching how a human
// says "give it ninety". Rejects anything else rather than falling back to the
// default: a typo'd duration that silently kept the 20-minute ceiling is the
// same silent-no-op class of bug as an ignored flag.
function parseDuration(raw) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(raw).trim());
  if (!m) throw new Error(`claude backend: invalid --backend-opt timeout=${JSON.stringify(raw)} — expected e.g. 90m, 45s, 2h, 500ms (a bare number means minutes).`);
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 'm'];
  if (!(ms > 0)) throw new Error(`claude backend: --backend-opt timeout must be greater than zero, got ${JSON.stringify(raw)}.`);
  return ms;
}

/// OPTIONAL contract export (see backends/README.md): validate the whole
/// --backend-opt bag. The engine calls it BEFORE the billed call, so a typo dies
/// at the command line instead of after money is spent. An unknown key is an
/// error, not a shrug — silently accepting it is how an operator ends up sure
/// they configured something they didn't.
export function validateOpts(backendOpts = {}) {
  for (const key of Object.keys(backendOpts)) {
    if (!KNOWN_OPTS.includes(key)) {
      throw new Error(`claude backend: unknown --backend-opt "${key}". Known: ${KNOWN_OPTS.join(', ')}.`);
    }
  }
  timeoutMs(backendOpts);
}

/// OPTIONAL contract export: how long a call on these opts may run. The engine
/// stores it on the session lock so lock staleness tracks the REAL ceiling —
/// without it a 90-minute call would be judged dead at 25 minutes and another
/// process could steal its session mid-flight.
export function timeoutMs(backendOpts = {}) {
  return backendOpts.timeout === undefined ? TIMEOUT_DEFAULT_MS : parseDuration(backendOpts.timeout);
}

// Quoting is defensive, not stylistic: user-supplied values reach argv (role
// text, reasons) and may contain any script or language.
//
// `%` is REJECTED rather than escaped: cmd.exe expands %VAR% during its own
// parsing, before and inside double quotes, so quoting doesn't neutralize it
// (confirmed: a quoted "hello %USERNAME% world" came back substituted). Doubling
// the sign is reliable only inside .bat bodies, not on a one-off `cmd /c` line —
// also tested. Rather than ship an escape we can't verify, refuse the input,
// same as the newline guard.
function quoteArg(a) {
  if (a.includes('%')) {
    throw new Error(`claude backend: arg contains "%", which cmd.exe expands even inside quotes and which we cannot reliably escape — rephrase without a literal percent sign. Arg: ${JSON.stringify(a)}`);
  }
  return /[\s"«»()Ѐ-ӿ]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

// Guards a bug found in testing: an embedded newline breaks cmd.exe's parsing
// under shell:true, so flags after the \n (notably --resume) never reach claude
// and the call quietly starts a FRESH session instead of failing (plan §9.3).
function assertSingleLineArgs(claudeArgs) {
  for (const a of claudeArgs) {
    if (typeof a === 'string' && a.includes('\n')) {
      throw new Error(`claude backend: an arg contains a newline — this breaks --resume under shell:true (see docs/plan-agent-tree.md §9.3, §17.2, §19). Arg: ${JSON.stringify(a)}`);
    }
  }
}

// Atomics.wait is a real sync sleep on Node's main thread (no child process,
// no dependency).
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

export function call({ cwd, addDir, agentsRootAbs, model, effort, systemPrompt, resumeSessionId, fork, message, backendOpts = {} }) {
  validateOpts(backendOpts);
  const timeout = timeoutMs(backendOpts);
  const metaGlob = `${agentsRootAbs}/_meta/**`;
  const claudeArgs = [
    '-p', '--output-format', 'json',
    '--model', model, '--effort', effort,
    '--append-system-prompt', systemPrompt,
    '--add-dir', addDir,
    '--allowedTools', 'Read', 'Glob', 'Grep',
    // Listed explicitly so intent is visible — though with any deny present
    // this list is not what gates Bash anyway (see header).
    'Bash',
    'Write(charter.md)', 'Edit(charter.md)',
    'Write(notes/**)', 'Edit(notes/**)',
    '--disallowedTools', `Read(${metaGlob})`, `Glob(${metaGlob})`, `Grep(${metaGlob})`,
    // Engine invocation and `git push` stay the router's: an agent never wakes
    // another agent, spends on its own initiative, or grants itself reach — and
    // may commit in its own cell but never publish. Textual matching of a
    // free-form command line is best-effort, so these are accident guard rails,
    // not a boundary; the authoritative rules are system-prompt policy.
    'Bash(node agent-tree.js:*)', 'Bash(*agent-tree.js*)',
    'Bash(git push)', 'Bash(git push:*)',
  ];
  if (resumeSessionId) {
    claudeArgs.push('--resume', resumeSessionId);
    if (fork) claudeArgs.push('--fork-session');
  }
  assertSingleLineArgs(claudeArgs);

  // Pass ONE command string, not a separate args array: Node's own escaping
  // for spawnSync(cmd, args, {shell:true}) is a bare join with no quoting —
  // that's exactly what it warns about (DEP0190) and exactly why we quote
  // every arg ourselves above. Folding the command down to a single string
  // moves us out of that code path entirely (verified: no warning either way
  // once we own the quoting) instead of just suppressing the warning.
  const cmd = 'claude ' + claudeArgs.map(quoteArg).join(' ');
  if (process.env.AGENT_TREE_DEBUG) {
    console.error('DEBUG cwd=' + cwd);
    console.error('DEBUG cmd=' + cmd);
  }
  let res = spawnSyncImpl(cmd, {
    cwd, shell: true, encoding: 'utf8', input: message,
    maxBuffer: 64 * 1024 * 1024, timeout,
  });
  // ETIMEDOUT is ambiguous: the same code comes back when the timeout kills a
  // call that RAN — but that result carries signal 'SIGTERM'. A launch
  // failure (spawnSync hitting ETIMEDOUT/EAGAIN under load, a dozen concurrent
  // claude processes, before the child launched) carries status AND signal null:
  // nothing existed, so nothing had side effects. Only THAT case is retried —
  // never one that ran, since the agent may already have written files and a
  // re-run would double-execute them. ENOENT is not retried either; it's futile.
  for (
    let retry = 1;
    res.error && res.status === null && res.signal === null &&
      (res.error.code === 'ETIMEDOUT' || res.error.code === 'EAGAIN') &&
      retry <= 3;
    retry++
  ) {
    sleepSync(500 * 2 ** (retry - 1));
    res = spawnSyncImpl(cmd, {
      cwd, shell: true, encoding: 'utf8', input: message,
      maxBuffer: 64 * 1024 * 1024, timeout,
    });
  }
  if (res.error) {
    // True only when the child never started: the engine then skips salvage and
    // failed-call bookkeeping for a turn that never ran.
    const launchFailed = res.status === null && res.signal === null;
    // The two cases MUST NOT share a sentence. Both surface ETIMEDOUT, and one
    // "Failed to launch" template for both is what happened in production: a
    // turn killed after the full 20 minutes read as "never started", so the
    // router treated the work tree as untouched, merged an intermediate commit,
    // and found the real output afterwards. The discriminator is already
    // computed — it belongs in the text too, since the flag is read by code and
    // the text is what a human acts on.
    return {
      isError: true,
      result: launchFailed
        ? `claude never started (child not spawned; ${res.error.code}): ${res.error.message}`
        : `claude RAN and then died — it may have written files and committed. `
          + `Killed by the ${Math.round(timeout / 60000)}-minute call timeout, or exited abnormally `
          + `(${res.error.code}, signal=${res.signal}, status=${res.status}): ${res.error.message}`,
      launchFailed,
    };
  }
  // res.error is only set for a spawn-level failure or a timeout/maxBuffer
  // kill (see the retry loop above) — an ordinary abnormal EXIT (non-zero
  // status, or killed by a signal outside our own timeout) leaves res.error
  // undefined, and falling straight into JSON.parse would declare success on
  // whatever partial JSON happened to be on stdout when it died. The process
  // DID run, so this is the "may have written files" case, same as the
  // res.error branch above — never launchFailed.
  if (res.status !== 0 || res.signal) {
    return {
      isError: true,
      result: `claude exited abnormally (status=${res.status}, signal=${res.signal}) — it may have written files and committed.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    };
  }
  let out;
  try { out = JSON.parse(res.stdout); }
  catch { return { isError: true, result: `Could not parse JSON response:\n${res.stdout}\n${res.stderr}` }; }
  if (out.is_error) return { isError: true, result: out.result };
  return {
    isError: false,
    result: out.result,
    sessionId: out.session_id,
    costUsd: out.total_cost_usd || 0,
    // Distinguishes "reported zero" from "field absent" — a flat-rate/
    // subscription CLI can genuinely emit 0 for a call that cost real
    // capacity, indistinguishable from free without this (backends/README.md
    // due-diligence item 3). `total_cost_usd` is a number on every real
    // response this backend has been measured against.
    costAvailable: typeof out.total_cost_usd === 'number',
    cacheReadTokens: out.usage?.cache_read_input_tokens || 0,
  };
}
