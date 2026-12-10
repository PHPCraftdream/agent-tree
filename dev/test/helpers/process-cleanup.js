// Test-only process ownership: pass only ChildProcess handles created by the
// caller. PID refs are ONLY for owned fixture descendants read from tmpdir
// pidfiles whose provenance the caller has checked; they are not PID discovery.
import { ChildProcess, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { performance } from 'node:perf_hooks';

const DEADLINE_MS = 30000;
const observedDead = new WeakSet();
const childStates = new WeakMap();
const pidStates = new WeakMap();

function running(child) {
  return !observedDead.has(child)
    && child.exitCode === null && child.signalCode === null;
}

function observeChild(child) {
  if (!(child instanceof ChildProcess)) {
    throw new TypeError('Expected an owned ChildProcess');
  }
  let state = childStates.get(child);
  if (state) return state;

  // Node exposes no public "close already emitted" flag. These counters let a
  // handle first passed after close settle without waiting for a missed event.
  state = {
    closed: child._closesNeeded > 0 && child._closesGot >= child._closesNeeded,
    error: null,
    pending: null,
  };
  childStates.set(child, state);
  if (state.closed || child.exitCode !== null || child.signalCode !== null) {
    observedDead.add(child);
  }
  if (!state.closed) {
    const onExit = () => observedDead.add(child);
    const onError = (error) => { state.error = error; };
    child.once('exit', onExit);
    child.on('error', onError);
    child.once('close', () => {
      state.closed = true;
      observedDead.add(child);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
    });
  }
  return state;
}

/** Probe only a still-running owned handle; known death forbids all PID calls.
 * A missing PID or spawn/probe error is unknown, not confirmed death.
 * Signal zero must not use child.kill(), which changes child.killed.
 */
export function probeChild(child) {
  const state = observeChild(child);
  if (!running(child)) {
    observedDead.add(child);
    return { alive: false, lastProbe: 'ESRCH' };
  }
  if (state.error) {
    return { alive: false, lastProbe: state.error.code || 'UNKNOWN' };
  }
  if (!validPid(child.pid)) {
    return { alive: false, lastProbe: 'invalid' };
  }
  try {
    process.kill(child.pid, 0);
    return { alive: true, lastProbe: 'alive' };
  } catch (error) {
    if (error.code === 'ESRCH') observedDead.add(child);
    return { alive: false, lastProbe: error.code || 'UNKNOWN' };
  }
}

/** Assertion-compatible liveness check without probing a known-dead PID. */
export function assertChildAlive(child) {
  const result = probeChild(child);
  if (!result.alive) {
    const error = new Error(`Child is not confirmed alive: ${result.lastProbe}`);
    error.code = result.lastProbe;
    throw error;
  }
}

/** Stop an owned handle, waiting for close (or rejecting on error/timeout).
 * Exit/close observations permanently forbid further signals to that handle.
 * Concurrent and repeated calls share one stop attempt, including its failure.
 */
export async function stopChild(child, { signal = 'SIGKILL' } = {}) {
  if (child == null) return;
  const state = observeChild(child);
  if (state.pending) return state.pending;
  // Defer work until pending is published, including for synchronous reentry.
  state.pending = Promise.resolve().then(() => new Promise((resolve, reject) => {
    if (state.closed) { resolve(); return; }
    if (state.error) { reject(state.error); return; }

    let finished = false;
    let timer;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.removeListener('close', onClose);
      child.removeListener('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onClose = () => finish();
    const onError = (error) => finish(error);
    child.once('close', onClose);
    child.once('error', onError);
    timer = setTimeout(() => {
      const error = new Error(`Child ${child.pid ?? '(no pid)'} did not close within ${DEADLINE_MS}ms`);
      error.code = 'ETIMEDOUT';
      finish(error);
    }, DEADLINE_MS);

    // Check again immediately before the only signal operation. Never signal
    // via the numeric PID of a ChildProcess, nor trust child.killed as exit.
    if (!running(child)) return;
    // A failed/pending spawn can have no PID yet; await its close/error instead.
    if (!validPid(child.pid)) return;
    try {
      if (!child.kill(signal) && running(child)) {
        finish(new Error(`Could not send ${signal} to child ${child.pid}`));
      }
    } catch (error) {
      finish(error);
    }
  }));
  return state.pending;
}

/** Attempt every handle, then throw the first rejection in collection order. */
export async function stopChildren(children) {
  const results = await Promise.allSettled(Array.from(children, (child) => stopChild(child)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Register immediately after spawn so even early exits forbid later kills. */
export function createChildTracker() {
  const children = new Set();
  return {
    track(child) {
      if (child == null) return child;
      const state = observeChild(child);
      if (!state.closed && !children.has(child)) {
        children.add(child);
        child.once('close', () => children.delete(child));
      }
      return child;
    },
    async cleanup() {
      // Exit does not imply that stdio has closed. Keep every registered handle
      // until close; stopChild waits for it without signalling an exited child.
      await stopChildren(children);
    },
  };
}

function validPid(pid) {
  // Exclude zero/negative process-group targets, coercions, and this process.
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && pid !== process.pid;
}

/** A pid file exists before its content lands (create, then write): wait for the number itself. */
export async function readPidFile(path, { cap = 30000, interval = 50 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const text = readFileSync(path, 'utf8').trim();
      if (/^[0-9]+$/.test(text)) return Number(text);
    } catch { /* not created yet */ }
    if (Date.now() - started > cap) throw new Error('timed out waiting for a pid in ' + path);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/** Poll `check` until true or `cap` ms pass; a reaped-late grandchild needs seconds on a loaded Linux host. */
export async function waitUntil(check, { cap = 10000, interval = 100 } = {}) {
  const started = Date.now();
  for (;;) {
    if (check()) return true;
    if (Date.now() - started >= cap) return false;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/** Only call for an owned fixture descendant PID from a verified tmpdir file. */
export function trackPid(pid) {
  const ref = { pid: validPid(pid) ? pid : null };
  pidStates.set(ref, { pid: ref.pid, pending: null, lastProbe: 'invalid' });
  return ref;
}

/** alive=true means a successful signal-zero probe, NOT merely "not ESRCH".
 * alive=false with EPERM/another error is unknown, not confirmed death.
 * Only ESRCH confirms death and clears a previously valid ref's PID.
 */
export function probePid(ref) {
  const state = ref && pidStates.get(ref);
  if (!state || !validPid(ref.pid) || ref.pid !== state.pid) {
    return { alive: false, lastProbe: state?.lastProbe === 'ESRCH' ? 'ESRCH' : 'invalid' };
  }
  try {
    process.kill(ref.pid, 0);
    state.lastProbe = 'alive';
    return { alive: true, lastProbe: 'alive' };
  } catch (error) {
    state.lastProbe = error.code || 'UNKNOWN';
    if (error.code === 'ESRCH') {
      ref.pid = null;
      state.pid = null;
    }
    return { alive: false, lastProbe: state.lastProbe };
  }
}

function taskkillPath() {
  // Resolve only from the loaded Windows kernel, never an environment variable
  // or PATH lookup. The fixed fallback is also an absolute system-tool path.
  try {
    const kernel = process.report?.getReport().sharedObjects?.find((path) => (
      typeof path === 'string' && /^[a-z]:[\\/]/i.test(path)
      && /[\\/]kernel32\.dll$/i.test(path)
    ));
    if (kernel) return win32.join(win32.dirname(kernel), 'taskkill.exe');
  } catch {
    // Diagnostic reports may be unavailable in a restricted Node build.
  }
  return 'C:/Windows/System32/taskkill.exe';
}

/** Consume an owned PID ref before a single signal attempt, then poll only.
 * Unknown probes never authorize a signal. Failure/timeout rejects rather than
 * claiming the descendant was reaped; consumed refs cannot signal again.
 */
export async function stopTrackedPid(ref) {
  const state = ref && pidStates.get(ref);
  if (!state) return;
  if (state.pending) return state.pending;
  state.pending = Promise.resolve().then(async () => {
    let local;
    try {
      const probe = probePid(ref);
      if (!probe.alive) {
        if (probe.lastProbe === 'ESRCH' || probe.lastProbe === 'invalid') return;
        throw new Error(`Cannot establish owned PID ${ref.pid} is alive: ${probe.lastProbe}`);
      }
      const pid = ref.pid;
      local = trackPid(pid);
      // Publish consumption BEFORE calling taskkill/process.kill. Keep a private
      // ref solely for signal-zero polls, never for another terminating signal.
      ref.pid = null;
      state.pid = null;
      const deadline = performance.now() + DEADLINE_MS;
      let signalError;
      try {
        if (process.platform === 'win32') {
          const executable = taskkillPath();
          const result = spawnSync(executable, ['/PID', String(pid), '/T', '/F'], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
            timeout: Math.max(1, Math.min(15000, Math.ceil(deadline - performance.now()))),
          });
          if (result.error || result.status !== 0) {
            signalError = result.error || new Error(`taskkill failed for owned PID ${pid}: ${result.status}`);
          }
        } else {
          process.kill(pid, 'SIGKILL');
        }
      } catch (error) {
        if (error.code === 'ESRCH') return;
        signalError = error;
      }

      for (;;) {
        const result = probePid(local);
        if (result.lastProbe === 'ESRCH') return;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          const error = new Error(
            `Owned PID ${pid} not confirmed dead within ${DEADLINE_MS}ms (${result.lastProbe})`,
            signalError ? { cause: signalError } : undefined,
          );
          error.code = 'ETIMEDOUT';
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
      }
    } finally {
      ref.pid = null;
      state.pid = null;
      if (local) {
        local.pid = null;
        pidStates.delete(local);
      }
    }
  });
  return state.pending;
}
