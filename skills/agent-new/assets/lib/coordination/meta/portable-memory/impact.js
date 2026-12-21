// Knowledge impact: read-only mapping of git working-tree changes onto the derived Markdown index.
// Safety boundary: git is only ever invoked with validated non-flag arguments, `--end-of-options`,
// no shell, an allowlisted inherited environment (no GIT_*/XDG_CONFIG_HOME pass-through, and
// GIT_CONFIG_NOSYSTEM=1 so user/system config cannot alter the diff), and Buffer stdout decoded
// only when strictly valid UTF-8 with NUL-terminated --name-status output enforced. Read-only
// scope: never writes files, never mutates documents or the built index, never updates `verified`,
// no models. Note: copies affect only the destination path; renames affect both endpoints.
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { buildMarkdownIndex } from '../../../../markdown/derived-index.js';
import { checkMarkdownIntegrity } from '../../../../markdown/integrity.js';

export const KNOWLEDGE_IMPACT_VERSION = 1;

// Mutable test seam: always call knowledgeImpactDeps.spawnSync at call time, not the import binding.
export const knowledgeImpactDeps = { spawnSync };

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const OID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const KINDS = new Set(['added', 'deleted', 'modified', 'renamed', 'copied']);
const KIND_BY_STATUS = { A: 'added', D: 'deleted', M: 'modified', T: 'modified', R: 'renamed', C: 'copied' };
// Windows env lookup is case-insensitive; posix allowlist stays minimal.
const ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP'];
const WINDOWS_ENV_ALLOWLIST = new Set(['PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH']);
const CHILD_ENV_NAMES = [...ENV_ALLOWLIST, ...WINDOWS_ENV_ALLOWLIST].filter((name) => process.platform === 'win32' || !WINDOWS_ENV_ALLOWLIST.has(name));

function hostEnvValue(name) {
  // Exact-name lookup on POSIX; case-insensitive lookup on Windows.
  const key = Object.keys(process.env).find((candidate) => candidate === name || (process.platform === 'win32' && candidate.toLowerCase() === name.toLowerCase()));
  return key === undefined ? undefined : process.env[key];
}

function gitEnv() {
  // Fixed child environment: only allowlisted host values are inherited (canonical casing);
  // inherited GIT_* variables and XDG_CONFIG_HOME are excluded, and only the fixed safe GIT_*
  // values below are set, so stray GIT_DIR/GIT_CONFIG_* cannot redirect or alter the read-only diff.
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const name of CHILD_ENV_NAMES) {
    const value = hostEnvValue(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export class KnowledgeImpactError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'KnowledgeImpactError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareChangeRecords(left, right) {
  return compareText(`${left.path}\u0000${left.kind}\u0000${left.from ?? ''}`, `${right.path}\u0000${right.kind}\u0000${right.from ?? ''}`);
}

function validateRepoRoot(repoRoot) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0 || CONTROL_PATTERN.test(repoRoot)) {
    throw new KnowledgeImpactError('invalid_repository', 'repoRoot must be a non-empty string without control characters');
  }
}

function validateBase(base) {
  if (typeof base !== 'string' || base.length === 0 || base.length > 1024 || /\s/.test(base) || CONTROL_PATTERN.test(base) || base.startsWith('-')) {
    throw new KnowledgeImpactError('invalid_base', 'base must be a non-empty string of at most 1024 characters without whitespace, control characters, or a leading dash');
  }
}

function runGit(repoRoot, args) {
  return knowledgeImpactDeps.spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'buffer',
    env: gitEnv(),
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

function resolveBase(repoRoot, base) {
  // Single untrusted-arg-safe invocation: base was validated, no shell, option terminator used,
  // and the Buffer stdout must be strictly valid UTF-8 decoding to a full lowercase OID before
  // it is ever used as a diff argument.
  const result = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
  if (result.error) throw new KnowledgeImpactError('git_failed', 'git rev-parse failed', result.error);
  const oid = Buffer.isBuffer(result.stdout) && isUtf8(result.stdout) ? result.stdout.toString('utf8').trim() : '';
  if (result.status !== 0 || !OID_PATTERN.test(oid)) {
    throw new KnowledgeImpactError('unknown_base', 'base could not be resolved to a commit');
  }
  return oid;
}

function parseNameStatus(output) {
  if (output.length === 0) return [];
  // `git diff --name-status -z` emits exactly one trailing NUL; truncated output is never accepted.
  if (output[output.length - 1] !== 0) {
    throw new KnowledgeImpactError('invalid_git_output', 'git diff --name-status output is truncated');
  }
  const tokens = [];
  let start = 0;
  for (let i = 0; i < output.length; i += 1) {
    if (output[i] === 0) {
      const bytes = output.subarray(start, i);
      if (!isUtf8(bytes)) {
        throw new KnowledgeImpactError('invalid_git_output', 'git diff output contains a token that is not valid UTF-8');
      }
      tokens.push(bytes.toString('utf8'));
      start = i + 1;
    }
  }
  // Последний NUL завершает путь, не добавляя пустого токена.
  const changes = [];
  for (let i = 0; i < tokens.length;) {
    const match = /^([ACDMRT])(?:([0-9]{3}))?$/.exec(tokens[i]);
    if (match === null) {
      throw new KnowledgeImpactError('invalid_git_output', 'git diff --name-status output is malformed');
    }
    const status = match[1];
    const score = match[2] === undefined ? null : Number(match[2]);
    if (status === 'R' || status === 'C') {
      if (score === null || score > 100) {
        throw new KnowledgeImpactError('invalid_git_output', 'git diff rename/copy record has a malformed score');
      }
      const from = tokens[i + 1];
      const path = tokens[i + 2];
      if (typeof from !== 'string' || from.length === 0 || typeof path !== 'string' || path.length === 0 || from === path) {
        throw new KnowledgeImpactError('invalid_git_output', 'git diff rename/copy record is missing path tokens');
      }
      changes.push({ kind: KIND_BY_STATUS[status], from, path });
      i += 3;
    } else {
      if (score !== null) {
        throw new KnowledgeImpactError('invalid_git_output', 'git diff record has an unexpected score');
      }
      const path = tokens[i + 1];
      if (typeof path !== 'string' || path.length === 0) {
        throw new KnowledgeImpactError('invalid_git_output', 'git diff record is missing a path token');
      }
      changes.push({ kind: KIND_BY_STATUS[status], from: null, path });
      i += 2;
    }
  }
  return changes;
}

export function readGitChanges(repoRoot, base) {
  validateRepoRoot(repoRoot);
  validateBase(base);
  const oid = resolveBase(repoRoot, base);
  // Diff the resolved base commit against the current working tree (staged + unstaged tracked
  // changes); untracked files are not included.
  const result = runGit(repoRoot, [
    '--no-pager',
    '-c',
    'core.quotepath=false',
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    '--find-copies',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    oid,
    '--',
  ]);
  if (result.error) throw new KnowledgeImpactError('git_failed', 'git diff failed', result.error);
  if (result.status !== 0) {
    throw new KnowledgeImpactError('git_failed', `git diff exited with status ${result.status}`);
  }
  if (!Buffer.isBuffer(result.stdout)) {
    throw new KnowledgeImpactError('invalid_git_output', 'git diff output is not a Buffer');
  }
  return parseNameStatus(result.stdout).sort(compareChangeRecords);
}

function normalizeChanges(changes) {
  if (!Array.isArray(changes)) {
    throw new KnowledgeImpactError('invalid_changes', 'changes must be an array');
  }
  const seen = new Set();
  const normalized = [];
  for (const [position, entry] of changes.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new KnowledgeImpactError('invalid_changes', `changes[${position}] must be an object`);
    }
    const { kind, path, from } = entry;
    if (typeof kind !== 'string' || !KINDS.has(kind)) {
      throw new KnowledgeImpactError('invalid_changes', `changes[${position}].kind must be one of added, modified, deleted, renamed, copied`);
    }
    if (typeof path !== 'string' || path.length === 0 || path.includes('\u0000')) {
      throw new KnowledgeImpactError('invalid_changes', `changes[${position}].path must be a non-empty string without NUL`);
    }
    if (kind === 'renamed' || kind === 'copied') {
      if (typeof from !== 'string' || from.length === 0 || from.includes('\u0000') || from === path) {
        throw new KnowledgeImpactError('invalid_changes', `changes[${position}].from must be a non-empty string different from path`);
      }
    } else if (from !== undefined && from !== null) {
      throw new KnowledgeImpactError('invalid_changes', `changes[${position}].from must be null for kind ${kind}`);
    }
    // Git may report unusual names (spaces, newlines, leading dashes); they are accepted as-is.
    const record = { kind, from: from ?? null, path };
    const key = `${record.path}\u0000${record.kind}\u0000${record.from ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(record);
    }
  }
  normalized.sort(compareChangeRecords);
  return normalized;
}

function involvedPaths(change) {
  // A rename involves both endpoints; a copy affects only the destination path, so the copy
  // source never becomes stale or unlinked through the copy itself.
  return change.kind === 'renamed' ? [change.from, change.path] : [change.path];
}

function isLinkedSource(index, path) {
  // Own-key check so prototype names like `__proto__` cannot inherit a link.
  return Object.prototype.hasOwnProperty.call(index.sources, path);
}

function findingKey(finding) {
  return [
    finding.code,
    finding.path ?? '',
    finding.target ?? '',
    finding.id ?? '',
    finding.owner ?? '',
    finding.source ?? '',
    finding.reason ?? '',
    Array.isArray(finding.paths) ? finding.paths.join('\u0000') : '',
  ].join('\u0000');
}

export function computeKnowledgeImpact(documents, changes, options = {}) {
  const normalizedChanges = normalizeChanges(changes);
  const index = buildMarkdownIndex(documents);
  const integrity = checkMarkdownIntegrity(documents, options);

  const unlinked = new Set();
  const recordByPath = new Map(index.documents.map((record) => [record.path, record]));

  const matchedByDocument = new Map();
  const docPathsByChange = [];
  const changeOwners = [];
  for (const change of normalizedChanges) {
    const involved = involvedPaths(change);
    const linked = involved.filter((path) => isLinkedSource(index, path));
    for (const path of involved) {
      if (!linked.includes(path)) unlinked.add(path);
    }
    const affected = new Set();
    for (const path of linked) {
      // Own-key check above guards `__proto__`; cite index.sources directly.
      for (const docPath of index.sources[path]) affected.add(docPath);
    }
    const docPaths = [...affected].sort(compareText);
    docPathsByChange.push(docPaths);
    changeOwners.push([...new Set(docPaths.map((docPath) => recordByPath.get(docPath).owner))].sort(compareText));
    for (const path of linked) {
      for (const docPath of index.sources[path]) {
        if (!matchedByDocument.has(docPath)) matchedByDocument.set(docPath, new Set());
        matchedByDocument.get(docPath).add(path);
      }
    }
  }

  const affectedDocuments = index.documents
    .filter((record) => matchedByDocument.has(record.path))
    .map((record) => ({
      path: record.path,
      id: record.id,
      owner: record.owner,
      kind: record.kind,
      ambiguous: record.ambiguous,
      verified: record.verified,
      matchedSources: [...matchedByDocument.get(record.path)].sort(compareText),
    }))
    .sort((left, right) => compareText(left.path, right.path));
  const owners = [...new Set(affectedDocuments.map((document) => document.owner))].sort(compareText);

  const mappedChanges = normalizedChanges.map((change, position) => ({
    kind: change.kind,
    path: change.path,
    from: change.from,
    documents: docPathsByChange[position],
    owners: changeOwners[position],
  }));

  // A `possibly_stale` hit only means the cited source changed; it never affects `ok`.
  const findings = [
    ...integrity.findings,
    ...affectedDocuments.map((document) => ({
      code: 'possibly_stale',
      severity: 'warn',
      path: document.path,
      owner: document.owner,
    })),
  ].sort((left, right) => compareText(findingKey(left), findingKey(right)));
  const ok = findings.every((finding) => finding.severity !== 'error');

  return {
    version: KNOWLEDGE_IMPACT_VERSION,
    ok,
    findings,
    integrity,
    documents: affectedDocuments,
    owners,
    changes: mappedChanges,
    unlinkedPaths: [...unlinked].sort(compareText),
  };
}

export function readKnowledgeImpact(repoRoot, base, documents, options = {}) {
  return computeKnowledgeImpact(documents, readGitChanges(repoRoot, base), options);
}
