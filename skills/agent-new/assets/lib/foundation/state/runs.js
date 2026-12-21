// Run descriptors of detached calls (`send --detach`, `delegate task --detach`): one JSON file per
// run under _meta/runs/<run-id>.json. Service data, never inside a cell, so the project history
// does not carry it. The descriptor is the hand-off between the starting process and its detached
// child; `runs wait` and `runs result` read it. The start/end ledger stays in <address>/runs.jsonl.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { META_ROOT } from './paths.js';

export const RUNS_DIR = join(META_ROOT, 'runs');
const RUN_ID = /^\d+-\d+$/;
let descriptorProbeSeq = 0;

// `<pid>-<epoch ms>`: the same shape runStart gives a backend call, so `runs <address>` matches it.
export function newRunId() { return `${process.pid}-${Date.now()}`; }

export function validRunId(id) { return typeof id === 'string' && RUN_ID.test(id); }

export function runDescriptorPath(id) { return join(RUNS_DIR, `${id}.json`); }

// Classified read: 'ok' | 'missing' | 'unreadable' | 'invalid' (never throws). The descriptor is a
// cross-process handoff; a transient unreadable read must not seed a partial replacement, so update
// callers fail closed on anything but 'ok' instead of writing over it.
export function probeRunDescriptor(id) {
  if (!validRunId(id)) return { status: 'missing', descriptor: null };
  let d;
  try {
    d = readFileSync(runDescriptorPath(id), 'utf8');
  } catch (error) {
    return { status: error && error.code === 'ENOENT' ? 'missing' : 'unreadable', descriptor: null };
  }
  try {
    const descriptor = JSON.parse(d);
    return descriptor && typeof descriptor === 'object' && descriptor.run_id === id
      ? { status: 'ok', descriptor }
      : { status: 'invalid', descriptor: null };
  } catch { return { status: 'invalid', descriptor: null }; }
}

// null for an unknown, unreadable or malformed run (never throws).
export function readRunDescriptor(id) {
  const probe = probeRunDescriptor(id);
  return probe.status === 'ok' ? probe.descriptor : null;
}

export function writeRunDescriptor(id, desc, previous = null) {
  mkdirSync(RUNS_DIR, { recursive: true });
  const path = runDescriptorPath(id);
  const tmp = `${path}.tmp-${process.pid}`;
  runsDeps.writeFileSync(tmp, JSON.stringify(desc, null, 2) + '\n');
  try {
    runsDeps.renameSync(tmp, path);
  } catch (error) {
    if (!retryDescriptorReplace(path, tmp, error, previous)) {
      try { runsDeps.unlinkSync(tmp); } catch { /* best-effort cleanup; keep the publication error primary */ }
      throw error;
    }
  }
}

// Fail closed: updating without a verified current descriptor could overwrite a missing/unreadable/
// invalid file (a transient read failure must not seed a partial replacement), so any status other
// than 'ok' — or a state mismatch under expectedStates — throws without touching the file.
export function updateRunDescriptor(id, change, { expectedStates = null } = {}) {
  const probe = probeRunDescriptor(id);
  if (probe.status !== 'ok') {
    throw new Error(`Cannot update run descriptor "${id}": ${probe.status}`);
  }
  if (expectedStates !== null && !expectedStates.includes(probe.descriptor.state)) {
    throw new Error(`Cannot update run descriptor "${id}" from state ${String(probe.descriptor.state)}`);
  }
  const previous = JSON.stringify(probe.descriptor, null, 2) + '\n';
  writeRunDescriptor(id, change(probe.descriptor), previous);
}

export function removeRunDescriptor(id) {
  const p = runDescriptorPath(id);
  if (existsSync(p)) unlinkSync(p);
}

// Test seams: the signal sender, descriptor publication and platform (the shipped values are real).
export const runsDeps = {
  kill: (pid, signal) => process.kill(pid, signal),
  readFileSync, renameSync, unlinkSync, writeFileSync, platform: process.platform,
};

// Windows only, evidence-gated: renaming a descriptor over a target another process is reading can
// fail with a permission-class code (EPERM/EACCES/EBUSY). The error code alone is not assumed to be
// transient: the existing target must be readable and a fresh probe file must be creatable in the
// same directory, then one immediate retry of the same rename must land. No sleeps, no loop;
// every other failure rethrows the original error and removes the temp file.
function retryDescriptorReplace(path, tmp, error, previous) {
  if (runsDeps.platform !== 'win32' || previous === null) return false;
  const code = error && error.code;
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') return false;
  const probe = `${path}.rename-probe-${process.pid}-${++descriptorProbeSeq}`;
  try {
    runsDeps.writeFileSync(probe, '', { flag: 'wx' });
  } catch {
    return false;
  }
  try { runsDeps.unlinkSync(probe); } catch { /* best-effort cleanup; a probe name is never a run */ }
  try {
    if (runsDeps.readFileSync(path, 'utf8') !== previous) return false;
    runsDeps.renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

// EPERM means the process exists but is not ours to signal.
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { runsDeps.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Exit code of a run stopped by `runs cancel` (its descriptor's exit, and what runs wait|result exit with).
export const RUN_CANCELLED_EXIT = 12;

export function isTerminalRun(desc) {
  return desc.state === 'done' || desc.state === 'failed' || desc.state === 'refused';
}

// Effective state: 'done' | 'failed' | 'refused' from the child's terminal write; otherwise 'running'
// while the child lives, and 'lost' when it is gone with no terminal record. A reused pid reads as
// running, which is the conservative direction: a lost run is never resubmitted automatically.
export function effectiveRunState(desc) {
  if (isTerminalRun(desc)) return desc.state;
  return processAlive(desc.pid) ? 'running' : 'lost';
}

// `runs cancel` transitions. The request is recorded before any signal is sent; the stopped run
// ends as failed with exit RUN_CANCELLED_EXIT and a `cancelled` marker. Nothing else is written.
export function withCancelRequest(desc, by, at) {
  return { ...desc, cancel_requested: { by, at } };
}

export function cancelledRun(desc, { error, document, ended_at }) {
  return { ...desc, state: 'failed', exit: RUN_CANCELLED_EXIT, ended_at, error, result: null, document, cancelled: true };
}
