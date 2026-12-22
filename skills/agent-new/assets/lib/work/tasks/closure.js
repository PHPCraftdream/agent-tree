// Task close with a memory check (§12, #70): required acceptance flags, checkpoint and
// knowledge pins, and the claim/acceptance record appended to the closed brief.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENTS_ROOT, EngineDie, MutexTimeoutError, die, normalizeSlug, tasksDoneDir } from '../../foundation/state.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { DOCUMENT_ID_PATTERN, parseMarkdownDocument } from '../../../markdown/index.js';
import { buildMarkdownIndex } from '../../../markdown/derived-index.js';
import { serializeKtav } from '../../../ktav/index.js';
import { readTextFile } from '../../coordination/meta/knowledge-write/publication.js';
import { knowledgePublicationDeps as publication } from '../../coordination/meta/knowledge-write/service.js';
import { openLockDirectory } from '../../coordination/locks-core.js';
import { collectMarkdownDocuments } from '../../coordination/meta/portable-memory/collect.js';
import { applyManagedRegion } from './record.js';
import { appendTaskFollowup, doneTaskFiles, writeTaskBrief } from './impl.js';
import { assertAttemptOwnership } from './recovery/claim.js';

export const CLOSE_USAGE = '--checkpoint <revision> --verification <text> --ci <passed|failed|absent> '
  + '(--knowledge <doc-id>@<revision>... | --no-knowledge <reason>) [--claim <token>]';

const MARK = '<!-- agent-tree-close:';
const START = `${MARK}start `;
const END = `${MARK}end -->`;
const REPORT_TRAILER = /\n\n---\n\n## Report \([^)\n]*\)\n\n/;
const REVISION = /^[0-9a-f]{64}$/;
const KNOWLEDGE_KINDS = new Set(['charter', 'note', 'decision']);
// Retrying cannot help: control moved on or the private state is damaged.
const INSPECT_CODES = new Set(['claim_superseded', 'claim_mismatch', 'private_state_invalid']);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function refuseClose(code, message) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: `task_done_${code}`, exit_code: 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: INSPECT_CODES.has(code) ? 'inspect_state_no_retry' : 'correct_request',
  } });
  die(`Task done refused (${code}): ${message}`, 1);
}

function guarded(fn) {
  try { return fn(); }
  catch (error) {
    if (error instanceof EngineDie || !error.code) throw error;
    return refuseClose(error.code, error.message);
  }
}

function flagValues(argv, name) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== `--${name}`) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) refuseClose('invalid_request', `--${name} requires a value`);
    out.push(next);
    i++;
  }
  return out;
}

function single(argv, name) {
  const found = flagValues(argv, name);
  if (found.length > 1) refuseClose('invalid_request', `--${name} may be given once`);
  return found[0];
}

function statement(raw, name) {
  const text = raw.replace(/\r\n?/g, '\n').trim(); // Ktav strings carry no CR
  if (!text || text.length > 2000 || text.includes(MARK) || text.includes('\u0000')) {
    refuseClose('invalid_request', `--${name} must be 1..2000 characters without close markers`);
  }
  return text;
}

function knowledgePins(refs) {
  const pins = new Map();
  for (const ref of refs) {
    const [id, revision = '', extra] = ref.split('@');
    if (extra !== undefined || !DOCUMENT_ID_PATTERN.test(id) || !REVISION.test(revision)) {
      refuseClose('invalid_request', `--knowledge "${ref}" must be <doc-id>@<64-hex revision>`);
    }
    if (pins.has(id) && pins.get(id) !== revision) refuseClose('invalid_request', `--knowledge ${id} is pinned twice with different revisions`);
    pins.set(id, revision);
  }
  return [...pins].sort();
}

export function parseCloseFlags(argv) {
  const checkpoint = single(argv, 'checkpoint');
  const verification = single(argv, 'verification');
  const ci = single(argv, 'ci');
  const reason = single(argv, 'no-knowledge');
  const refs = flagValues(argv, 'knowledge');
  const claim = single(argv, 'claim');
  const missing = [
    checkpoint === undefined && '--checkpoint', verification === undefined && '--verification', ci === undefined && '--ci',
    reason === undefined && !refs.length && '--knowledge or --no-knowledge',
  ].filter(Boolean);
  if (missing.length) refuseClose('report_required', `a normal close needs ${missing.join(', ')}. Flags: ${CLOSE_USAGE}`);
  if (!REVISION.test(checkpoint)) refuseClose('invalid_request', '--checkpoint must be the 64-hex revision of the area checkpoint.md');
  if (!['passed', 'failed', 'absent'].includes(ci)) refuseClose('invalid_request', '--ci must be passed, failed or absent');
  if (ci === 'failed') refuseClose('ci_failed', 'a failed CI result cannot be accepted; the task stays open');
  if (reason !== undefined && refs.length) refuseClose('invalid_request', '--knowledge and --no-knowledge are mutually exclusive');
  return {
    checkpoint, ci, verification: statement(verification, 'verification'), knowledge: knowledgePins(refs),
    noKnowledge: reason === undefined ? null : statement(reason, 'no-knowledge'), claim,
  };
}

export function assertCloseReport(report) {
  if (!report) refuseClose('report_required', 'refusing to close a task with an empty report — pipe the report on stdin');
  if (report.includes(MARK)) refuseClose('invalid_request', 'the report must not contain close markers');
}

export function closeDigest(by, report, flags) {
  return sha256(JSON.stringify([by, report, flags.checkpoint, flags.verification, flags.ci, flags.knowledge, flags.noKnowledge]));
}

function locate(address, flags) {
  if (!flags.knowledge.length) return [];
  const records = buildMarkdownIndex(collectMarkdownDocuments(AGENTS_ROOT, [address])).documents;
  return flags.knowledge.map(([id, revision]) => {
    const found = records.filter((record) => record.id === id && KNOWLEDGE_KINDS.has(record.kind));
    return { id, revision, found: found.length === 1 ? found[0] : null };
  });
}

// Cell-relative path -> pinned revision of every document this close names.
export function closeDocuments(address, flags) {
  return guarded(() => Object.fromEntries([['checkpoint.md', flags.checkpoint], ...locate(address, flags)
    .filter((doc) => doc.found).map((doc) => [doc.found.path.slice(`.agents/${address}/`.length), doc.revision])]));
}

// A claimed task (§13) closes only with its holder's current token; call under the task mutex.
export function assertCloseOwnership(address, brief, agent, flags) {
  guarded(() => assertAttemptOwnership(AGENTS_ROOT, { address, brief }, { agent }, flags.claim));
}

// Refuses unless the pins name the CURRENT checkpoint and knowledge documents; call under the task mutex.
export function inspectMemory(address, flags) {
  return guarded(() => {
    const stored = readTextFile(AGENTS_ROOT, [...address.split('/'), 'checkpoint.md'], 'checkpoint document');
    const parsed = stored && parseMarkdownDocument(stored.content);
    const fields = parsed?.metadata?.kind === 'checkpoint' ? applyManagedRegion(parsed.body, 'checkpoint', {}).fields : {};
    if (!Object.keys(fields).length) {
      refuseClose('checkpoint_missing', `${address}/checkpoint.md holds no saved checkpoint — run "checkpoint save --area ${address}" first`);
    }
    if (stored.hash !== flags.checkpoint) {
      refuseClose('checkpoint_stale', `--checkpoint is not the current revision of ${address}/checkpoint.md (now ${stored.hash}); read it, then pass that revision`);
    }
    for (const { id, revision, found } of locate(address, flags)) {
      if (!found) refuseClose('knowledge_unknown', `${id} is not a charter, note or decision of ${address}`);
      if (found.contentHash !== revision) refuseClose('knowledge_stale', `${id} is now at revision ${found.contentHash}`);
    }
    return { id: parsed.id, revision: stored.hash, fields };
  });
}

function block(title, value) {
  return `## ${title}\n\n~~~ktav\n${serializeKtav(value)}~~~`;
}

// The executor's claim is the checkpoint; the acceptance is the closer's own statement.
export function composeClosedBody(body, { report, when, digest, by, flags, memory }) {
  // A half-written close still in tasks/ is replaced, never stacked.
  const at = body.endsWith(END) ? body.lastIndexOf(`\n\n${START}`) : -1;
  const base = at === -1 ? body : body.slice(0, at);
  const trailer = REPORT_TRAILER.test(base) ? '' : `\n\n---\n\n## Report (${when})\n\n${report}`;
  const claim = { checkpoint: memory.id, revision: memory.revision, ...memory.fields };
  const acceptance = {
    by, verification: flags.verification, ci: flags.ci,
    ...(flags.noKnowledge === null
      ? { knowledge: flags.knowledge.map((pin) => pin.join('@')) }
      : { no_knowledge_update: flags.noKnowledge }),
  };
  return `${base}\n\n${START}${digest} -->${trailer}\n\n${block('Executor claim', claim)}\n\n${block('Acceptance', acceptance)}\n\n${END}\n`;
}

const stageCode = (error) => {
  if (error instanceof MutexTimeoutError) return 'publication_locked';
  return typeof error?.code === 'string' && /^[a-z0-9_]{1,64}$/.test(error.code) ? error.code : 'publication_failed';
};

// The managed part of the area's index.md after the brief moved, created like any knowledge write does.
function writeNavigation(address, state) {
  const prefix = `.agents/${address}`;
  const path = `${prefix}/index.md`;
  const segments = [...address.split('/'), 'index.md'];
  const file = publication.readTextFile(AGENTS_ROOT, segments, 'navigation index');
  const documents = publication.collectMarkdownDocuments(AGENTS_ROOT, [address])
    .filter((entry) => entry.path !== path);
  if (file !== null) documents.push({ path, content: file.content });
  state.before = file?.hash ?? null;
  state.after = state.before;
  const plan = publication.planKnowledgeNavigation(documents, { owner: 'owner' }, { path, expectedRevision: state.before });
  for (const change of plan.changes) {
    publication.publishTextFile(AGENTS_ROOT, segments, change.content, {
      expectedRevision: change.expectedRevision, createParent: false, what: 'navigation index',
    });
    state.status = 'updated';
    state.after = change.contentHash;
  }
}

function syncIndex(state) {
  const snapshot = publication.readMarkdownSnapshot(AGENTS_ROOT);
  const areas = publication.discoverAllowedAreas(AGENTS_ROOT);
  publication.syncMarkdownMemory(AGENTS_ROOT, areas, { completeAreas: true, expectedRevision: snapshot.revision });
  state.index = 'synced';
}

// After a brief is written or moved: index.md follows it and the local index matches the tree again.
// Never undoes the brief: a failed stage is reported. Takes only the publication mutex.
export function refreshNavigation(address) {
  const state = { status: 'unchanged', index: 'failed', error: null, before: null, after: null };
  const stage = (fn) => {
    try { fn(); return true; }
    catch (error) { state.error ??= stageCode(error); return false; }
  };
  const locked = stage(() => {
    const locks = join(AGENTS_ROOT, '_meta', 'locks');
    openLockDirectory(() => publication.ensureSafeDirectories(AGENTS_ROOT, ['_meta', 'locks'], 'publication lock directory'), locks);
    publication.withMutexAt(join(locks, '_knowledge-publication.mutex'), 'knowledge publication', () => {
      if (!stage(() => writeNavigation(address, state))) state.status = 'failed';
      stage(() => syncIndex(state));
    });
  });
  if (!locked) state.status = 'failed';
  return state;
}

// Never fails the caller (it may be a paid dispatch): a failure only warns.
export function refreshBriefNavigation(label, address, rel) {
  const { error } = refreshNavigation(address);
  if (error) console.error(`[${label}: ${address} | ${rel} | index.md or the local index NOT updated (${error}) — the brief stands; the next task open or close of this area retries]`);
}

export function publishTaskBrief(address, slug, body) {
  const rel = writeTaskBrief(address, slug, body);
  refreshBriefNavigation('task brief', address, rel);
  return rel;
}

export function publishTaskFollowup(address, name, body, reason) {
  const written = appendTaskFollowup(address, name, body, reason);
  refreshBriefNavigation('task follow-up', address, written.rel);
  return written;
}

// An already closed brief recorded by this very request (a retry after an interruption).
export function findClosed(address, needle, digest) {
  const name = String(needle).split(/[/\\]/).pop();
  const variants = [name, normalizeSlug(name)].filter(Boolean);
  return doneTaskFiles(address).find((file) => variants.some((part) => file.includes(part))
    && readFileSync(join(tasksDoneDir(address), file), 'utf8').includes(`${START}${digest} -->`)) ?? null;
}
