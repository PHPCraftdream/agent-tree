// Shared fixtures for the portable-memory-integrity tests (service, command,
// projections — §7 task #87). Plain ESM helper code — no test() calls. The
// production modules are imported through the public facade index.js so the
// facade re-export lines stay covered.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyPortableMemoryRepair, checkPortableMemoryIntegrity, portableIntegrityDeps,
  previewPortableMemoryRepair, projectIntegrityResult, summarizePortableMemoryDoctor,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/index.js';
import { PortableMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';
import { MarkdownSnapshotError } from '../../../../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import { EngineDie } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { setOutcomeObserver } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import {
  defaultDispatchDeps, dispatchCommand, validateCommandFlags,
} from '../../../../../../../../../../skills/agent-new/assets/commands/dispatch.js';
import { projectResult } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';
import { cmdDoctor, cmdIntegrity } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory-integrity/index.js';

// Everything the repair-layer fixtures already export (builders, tmp roots,
// seam overrides, write-forbidden guard, leak assertions, snapshot helpers).
export * from '../fixtures.js';
import { areaFiles, doc, ID_A, ID_B, ID_C, ID_STALE, syncMarkdownMemory } from '../../fixtures.js';

export {
  EngineDie, MarkdownSnapshotError, PortableMemoryError, applyPortableMemoryRepair,
  assert, checkPortableMemoryIntegrity, cmdDoctor, cmdIntegrity, defaultDispatchDeps,
  dispatchCommand, existsSync, join, mkdirSync, projectIntegrityResult, projectResult,
  previewPortableMemoryRepair, setOutcomeObserver, statSync, summarizePortableMemoryDoctor,
  utimesSync, validateCommandFlags, writeFileSync,
};

export { portableIntegrityDeps };

// A unique metadata document id for the defect fixtures (never used by the
// repair fixtures themselves).
export const ID_E = 'doc-55555555-5555-4555-8555-555555555555';

// Save/restore the service's dependency seam around fn, so tests inject
// deterministic dependency failures without leaking into other tests.
export function withIntegrityDeps(overrides, fn) {
  const saved = { ...portableIntegrityDeps };
  Object.assign(portableIntegrityDeps, overrides);
  try { return fn(); } finally { Object.assign(portableIntegrityDeps, saved); }
}

// Throw-if-touched replacements for every seam entry: anything that reaches a
// dependency during a refusal that must happen BEFORE discovery/IO fails loud.
export function throwingDeps() {
  const out = {};
  for (const key of Object.keys(portableIntegrityDeps)) {
    out[key] = () => { throw new Error(`dependency ${key} must not run`); };
  }
  return out;
}

// A PortableMemoryError with the exact code (and, when given, message) escapes fn.
export function expectMemoryError(fn, code, message) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected PortableMemoryError ${code}, nothing thrown`);
  assert.ok(thrown instanceof PortableMemoryError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.code, code);
  if (message !== undefined) assert.equal(thrown.message, message);
  return thrown;
}

// Tree with every structural defect the checker reports, plus a private
// profile file. `notes/a.md` keeps owner coordination and source src/a.js so
// known-list filtering has a positive control.
export function defectTree(root) {
  areaFiles(root, 'coord', {
    'charter.md': doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n'),
    'checkpoint.md': doc({ id: ID_B, key: 'checkpoint', kind: 'checkpoint' }, '# Checkpoint\n'),
    'notes/a.md': doc({ id: ID_C, key: 'note-a', kind: 'note', links: [ID_A], sources: ['src/a.js'] }, '# Note A\n'),
    'notes/dup.md': doc({ id: ID_B, key: 'dup', kind: 'note', links: [ID_B], superseded_by: ID_B, owner: 'ghost' }, '# Dup\n'),
    'notes/stale.md': doc({ id: ID_E, key: 'stale', kind: 'note', links: [ID_STALE], superseded_by: ID_STALE }, '# Stale\n'),
    'notes/bad.md': '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\n',
    'tasks/done/old.md': '# Legacy task\n',
    'node.json': '"PROFILE-SECRET"\n',
  });
}

// All defect codes a full check of defectTree must report (with known facts
// supplied). missing_source is the only warning.
export const DEFECT_CODES = [
  ['duplicate_id', 'error'], ['invalid_document', 'error'], ['stale_link', 'error'],
  ['ambiguous_link', 'error'], ['stale_superseded_by', 'error'],
  ['ambiguous_superseded_by', 'error'], ['unknown_owner', 'error'],
  ['missing_source', 'warn'],
];

// Publish the derived snapshot for exactly the given areas (complete list).
export function publishSnapshot(root, areas = ['coord']) {
  const published = syncMarkdownMemory(root, areas, { completeAreas: true });
  assert.equal(published.status, 'published');
  return published;
}

// Same-length body rewrite that also restores the previous mtime, so only a
// full content re-read (never size or mtime) can notice it.
export function sameSizeEdit(file, from, to) {
  assert.equal(from.length, to.length, 'edit must keep the byte length');
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes(from), 'the fragment to replace is missing from the document');
  const next = text.replace(from, to);
  assert.equal(next.length, text.length, 'edit must keep the total document length');
  const before = statSync(file);
  writeFileSync(file, next, 'utf8');
  utimesSync(file, before.atime, before.mtime);
}

// Install an outcome observer, run fn, restore the observer in finally.
export function capture(fn) {
  const events = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  let value;
  let error;
  try { value = fn(); } catch (caught) { error = caught; } finally { restore(); }
  return { value, error, events, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}

export const dieOf = (fn) => {
  const out = capture(fn);
  assert.ok(out.error instanceof EngineDie, `expected EngineDie, got: ${String(out.error)}`);
  return out;
};

export const refusal = (reason_code, exit_code, safe_next_action) => ({
  outcome: 'pre_call_refusal', reason_code, exit_code, work_started: false,
  partial: false, paid_stage: 'not_started', ids: {}, safe_next_action,
});

// Privacy needles: the absolute root in both separator spellings (JSON escapes
// backslashes, so the raw form can never appear, but the slash form could).
export function leakNeedles(root, markers) {
  return [root, root.replaceAll('\\', '/'), ...markers];
}
