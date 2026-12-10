// Run descriptors of detached calls (`send --detach`, `delegate task --detach`): one JSON file per
// run under _meta/runs/<run-id>.json. Service data, never inside a cell, so the project history
// does not carry it. The descriptor is the hand-off between the starting process and its detached
// child; `runs wait` and `runs result` read it. The start/end ledger stays in <address>/runs.jsonl.
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { META_ROOT, writeJsonAtomic } from './paths.js';

export const RUNS_DIR = join(META_ROOT, 'runs');
const RUN_ID = /^\d+-\d+$/;

// `<pid>-<epoch ms>`: the same shape runStart gives a backend call, so `runs <address>` matches it.
export function newRunId() { return `${process.pid}-${Date.now()}`; }

export function validRunId(id) { return typeof id === 'string' && RUN_ID.test(id); }

export function runDescriptorPath(id) { return join(RUNS_DIR, `${id}.json`); }

// null for an unknown, unreadable or malformed run (never throws).
export function readRunDescriptor(id) {
  if (!validRunId(id)) return null;
  try {
    const d = JSON.parse(readFileSync(runDescriptorPath(id), 'utf8'));
    return d && typeof d === 'object' && d.run_id === id ? d : null;
  } catch { return null; }
}

export function writeRunDescriptor(id, desc) {
  mkdirSync(RUNS_DIR, { recursive: true });
  writeJsonAtomic(runDescriptorPath(id), JSON.stringify(desc, null, 2) + '\n');
}

export function updateRunDescriptor(id, change) {
  writeRunDescriptor(id, change(readRunDescriptor(id)));
}

export function removeRunDescriptor(id) {
  const p = runDescriptorPath(id);
  if (existsSync(p)) unlinkSync(p);
}

// Test seam: the signal sender (kill(pid, 0) sends none).
export const runsDeps = { kill: (pid, signal) => process.kill(pid, signal) };

// EPERM means the process exists but is not ours to signal.
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { runsDeps.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Effective state: 'done' | 'failed' | 'refused' from the child's terminal write; otherwise 'running'
// while the child lives, and 'lost' when it is gone with no terminal record. A reused pid reads as
// running, which is the conservative direction: a lost run is never resubmitted automatically.
export function effectiveRunState(desc) {
  if (desc.state === 'done' || desc.state === 'failed' || desc.state === 'refused') return desc.state;
  return processAlive(desc.pid) ? 'running' : 'lost';
}
