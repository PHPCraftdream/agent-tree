// Promotes the frozen engine copy (the worktree on dev/engine-stable) to a verified commit.
// Dry run unless --apply. Refusals throw Refusal; main() prints them and returns 1.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STABLE_BRANCH = 'dev/engine-stable';
const ENGINE_FILE = 'skills/agent-new/assets/agent-tree.js';
const FORMAT_FILE = 'skills/agent-new/assets/lib/coordination/format.js';
const TAG_PREFIX = 'stable/';
const ARTIFACT_SCRIPT = 'dev/scripts/artifacts.js';
const ARTIFACT_SUMMARY = /^(\d+) artifact finding\(s\)$/;
const MAX_SHOWN_FINDINGS = 10;
// `locks list --json` statuses that never block: a dead owner the engine reclaims
// itself, or stranded reclaim guards (they wedge only reclaims). Any other status
// blocks, including ones this list does not know yet.
const NON_BLOCKING_LOCK_STATUSES = new Set(['reclaimable', 'reclaim-guard-stranded', 'mutex-reclaim-guard-stranded']);

export class Refusal extends Error {}

export function parseArgs(argv) {
  const opts = { apply: false, rollback: false, migrate: false, to: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--migrate') opts.migrate = true;
    else if (arg === '--to') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) throw new Refusal('--to needs a commit, branch or tag');
      opts.to = value;
    } else throw new Refusal(`Unknown option: ${arg}`);
  }
  if (opts.rollback && (opts.migrate || opts.to !== null)) throw new Refusal('--rollback takes no --to and no --migrate');
  return opts;
}

export function parseWorktrees(text) {
  return text.split(/\r?\n\r?\n/).filter((block) => block.trim()).map((block) => {
    const entry = { path: '', branch: null };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length);
      if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
    return entry;
  });
}

// Local time, every separator a dash: stable/YYYY-MM-DD-HH-MM-SS.
export function stableTagName(date) {
  const two = (n) => String(n).padStart(2, '0');
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${TAG_PREFIX}${day}-${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`;
}

export function blockingLocks(rows) {
  return rows.filter((row) => !NON_BLOCKING_LOCK_STATUSES.has(row.status));
}

// deps: { root, here, run(command, args, cwd) -> {status, stdout, stderr}, exists(path),
//         readFile(path) -> string | null, now() -> Date, log(line), error(line) }
const short = (sha) => sha.slice(0, 7);
const rel = (deps, path) => relative(deps.root, path).replaceAll('\\', '/') || '.';

function gitOut(deps, cwd, args) {
  const result = deps.run('git', args, cwd);
  if (result.status !== 0) throw new Refusal(`git ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout.trim();
}

function isAncestor(deps, ancestor, descendant) {
  const result = deps.run('git', ['merge-base', '--is-ancestor', ancestor, descendant], deps.root);
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Refusal(`git merge-base failed: ${result.stderr.trim()}`);
}

function resolveCommit(deps, ref) {
  const result = deps.run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], deps.root);
  if (result.status !== 0) throw new Refusal(`"${ref}" is not a commit`);
  return result.stdout.trim();
}

export function mainCheckout(deps) {
  return parseWorktrees(gitOut(deps, deps.here, ['worktree', 'list', '--porcelain']))[0].path;
}

// The stable worktree is found by its branch, so its path can be anything.
function findStable(deps) {
  const entry = parseWorktrees(gitOut(deps, deps.root, ['worktree', 'list', '--porcelain']))
    .find((worktree) => worktree.branch === STABLE_BRANCH);
  if (!entry) throw new Refusal(`no worktree on ${STABLE_BRANCH}: create one with git worktree add worktrees/engine-stable ${STABLE_BRANCH}`);
  if (resolve(entry.path) === resolve(deps.root)) throw new Refusal(`${STABLE_BRANCH} is checked out in the main checkout; it must live in its own worktree`);
  const engine = join(entry.path, ENGINE_FILE);
  if (!deps.exists(engine)) throw new Refusal(`no engine at ${rel(deps, entry.path)}/${ENGINE_FILE}`);
  if (gitOut(deps, entry.path, ['status', '--porcelain'])) throw new Refusal(`${rel(deps, entry.path)} is not clean; commit or discard its changes first`);
  return { path: entry.path, engine, head: gitOut(deps, entry.path, ['rev-parse', 'HEAD']) };
}

// Asked from the CURRENTLY stable engine: it is the one whose lock rules apply now.
// Returns the number of rows listed; refuses when any row blocks.
function requireNoLiveLocks(deps, engine, action) {
  const rows = readLocks(deps, engine);
  const blocking = blockingLocks(rows);
  if (blocking.length) {
    throw new Refusal(`live locks block ${action}: ${blocking.map((row) => `${row.agent} ${row.session} (${row.status})`).join('; ')}. `
      + 'Wait for them to finish (locks list shows them).');
  }
  return rows.length;
}

function readLocks(deps, engine) {
  const result = deps.run(process.execPath, [engine, 'locks', 'list', '--json', '--cwd', deps.root], deps.root);
  if (result.status !== 0) throw new Refusal(`locks list failed on the current stable engine (exit ${result.status}): ${result.stderr.trim()}`);
  let doc;
  try { doc = JSON.parse(result.stdout); } catch { throw new Refusal('locks list --json printed no JSON'); }
  // An older stable engine prints a bare array; the current one prints a schema-1 document with a `locks` array.
  const rows = Array.isArray(doc) ? doc : (doc && doc.schema === 1 ? doc.locks : null);
  if (!Array.isArray(rows)) throw new Refusal('locks list --json did not print a lock list');
  return rows;
}

// Format a commit's engine writes and understands; a commit without the format module understands format 0.
export function engineFormatAt(deps, commit) {
  if (deps.run('git', ['cat-file', '-e', `${commit}:${FORMAT_FILE}`], deps.root).status !== 0) return 0;
  const text = gitOut(deps, deps.root, ['show', `${commit}:${FORMAT_FILE}`]);
  const match = /^export const ENGINE_FORMAT_VERSION = (\d+);/m.exec(text);
  if (!match) throw new Refusal(`ENGINE_FORMAT_VERSION not found in ${FORMAT_FILE} at ${short(commit)}`);
  return Number(match[1]);
}

// Format on disk: format_version in .agents/_meta/config.json; a missing field is format 0.
export function treeFormat(deps) {
  const text = deps.readFile(join(deps.root, '.agents', '_meta', 'config.json'));
  if (text === null) return 0;
  let config;
  try { config = JSON.parse(text); } catch { throw new Refusal('.agents/_meta/config.json is not valid JSON'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Refusal('.agents/_meta/config.json is not a JSON object');
  if (config.format_version === undefined) return 0;
  if (!Number.isInteger(config.format_version) || config.format_version < 0) {
    throw new Refusal(`format_version must be a non-negative integer, found ${JSON.stringify(config.format_version)}`);
  }
  return config.format_version;
}

function verifyNewEngine(opts, deps, engine, commit) {
  const check = () => deps.run(process.execPath, [engine, 'migrate', '--check', '--cwd', deps.root], deps.root);
  const first = check();
  if (first.status === 0) return 'no migration needed';
  const text = `${first.stdout}${first.stderr}`.trim();
  if (first.status !== 1 || !/migration needed/.test(text) || !opts.migrate) {
    throw new Refusal(`new engine migrate --check failed (exit ${first.status}): ${text}. ${STABLE_BRANCH} is already at ${short(commit)}; no tag was made`);
  }
  const migrated = deps.run(process.execPath, [engine, 'migrate', '--cwd', deps.root], deps.root);
  if (migrated.status !== 0) {
    throw new Refusal(`migrate failed (exit ${migrated.status}): ${migrated.stderr.trim()}. ${STABLE_BRANCH} is already at ${short(commit)}; no tag was made`);
  }
  if (check().status !== 0) throw new Refusal('migrate ran but migrate --check still fails; no tag was made');
  return `migrated: ${migrated.stdout.trim()}`;
}

// The candidate must be the main checkout's HEAD: the artifact check reads the working tree, and a clean
// checkout's tracked files are exactly HEAD. Other commits are refused rather than checked in a temporary
// worktree (no git metadata written, dry run stays a dry run). The check runs as the candidate's own
// script in a child process, so it uses the candidate's code, not this file's or the stable copy's.
function requireArtifactsClean(deps, commit, target) {
  const head = gitOut(deps, deps.root, ['rev-parse', 'HEAD']);
  if (head !== commit) {
    throw new Refusal(`${target} is ${short(commit)} but the main checkout is at ${short(head)}: the artifact check runs on the main checkout, so check out ${short(commit)} there first`);
  }
  const result = deps.run(process.execPath, [join(deps.root, ARTIFACT_SCRIPT)], deps.root);
  const lines = result.stderr.split(/\r?\n/).filter(Boolean);
  const summary = lines.map((line) => ARTIFACT_SUMMARY.exec(line)).find(Boolean);
  if (result.status === 0) return;
  if (result.status !== 1 || !summary) {
    throw new Refusal(`artifact check could not run (exit ${result.status}): ${result.stderr.trim() || result.stdout.trim()}. ${STABLE_BRANCH} is not moved; no tag was made`);
  }
  const findings = lines.filter((line) => !ARTIFACT_SUMMARY.test(line));
  const count = Number(summary[1]);
  const shown = findings.slice(0, MAX_SHOWN_FINDINGS);
  const more = count > shown.length ? ` (${count - shown.length} more not shown)` : '';
  throw new Refusal(`artifact check fails on ${target} (${short(commit)}): ${count} finding(s)${more}:\n${shown.join('\n')}\n`
    + `${STABLE_BRANCH} is not moved; no tag was made. Fix the findings, then promote again.`);
}

export function promote(opts, deps) {
  const target = opts.to ?? 'main';
  const stable = findStable(deps);
  const commit = resolveCommit(deps, target);
  if (commit === stable.head) throw new Refusal(`${STABLE_BRANCH} is already at ${short(commit)}: nothing to promote`);
  if (gitOut(deps, deps.root, ['status', '--porcelain', '--untracked-files=no'])) {
    throw new Refusal('the main checkout has uncommitted tracked changes; commit or discard them first');
  }
  if (!isAncestor(deps, stable.head, commit)) {
    throw new Refusal(`${short(commit)} is not a descendant of ${STABLE_BRANCH} (${short(stable.head)}): only fast-forward promotions are allowed`);
  }
  const tag = stableTagName(deps.now());
  if (deps.run('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], deps.root).status === 0) {
    throw new Refusal(`tag ${tag} already exists`);
  }
  deps.log(`1. ${rel(deps, stable.path)} is on ${STABLE_BRANCH} at ${short(stable.head)} and clean`);
  deps.log(`2. ${target} = ${short(commit)}: main checkout clean, fast-forward from ${short(stable.head)}`);
  deps.log(`3. locks: ${requireNoLiveLocks(deps, stable.engine, 'promotion')} listed, none blocking`);
  const tree = treeFormat(deps);
  const engine = engineFormatAt(deps, commit);
  if (tree > engine) throw new Refusal(`tree format ${tree} is newer than format ${engine} of ${target}'s engine; an older engine must not touch it`);
  const migrating = tree < engine;
  if (migrating && !opts.migrate) throw new Refusal(`migration needed: tree format ${tree}, engine format ${engine} at ${short(commit)}; rerun with --migrate`);
  deps.log(`4. format: tree ${tree}, engine ${engine}${migrating ? ', migration will run' : ''}`);
  requireArtifactsClean(deps, commit, target);
  deps.log(`5. artifact check: ${target} = ${short(commit)} passes (run from the main checkout)`);
  if (!opts.apply) {
    deps.log(`6. would fast-forward ${STABLE_BRANCH} ${short(stable.head)} -> ${short(commit)}`);
    deps.log(`7. would verify with the new engine: migrate --check${migrating ? ', then migrate' : ''}`);
    deps.log(`8. would tag ${tag}`);
    deps.log('dry run: nothing changed; rerun with --apply to promote');
    return;
  }
  gitOut(deps, stable.path, ['merge', '--ff-only', commit]);
  deps.log(`6. fast-forwarded ${STABLE_BRANCH} to ${short(commit)}`);
  deps.log(`7. new engine: ${verifyNewEngine(opts, deps, stable.engine, commit)}`);
  gitOut(deps, deps.root, ['tag', tag, commit]);
  deps.log(`8. tagged ${tag}`);
}

// Rollback does NOT run the artifact check: a rollback must stay possible while the tree is red.
// Moves the stable branch back to the newest stable/* tag behind it (an ancestor, not the current head).
// Same live-lock refusal as promote, asked from the same current stable engine, before anything else.
export function rollback(opts, deps) {
  const stable = findStable(deps);
  const listed = requireNoLiveLocks(deps, stable.engine, 'rollback');
  const tags = gitOut(deps, deps.root, ['tag', '--list', `${TAG_PREFIX}*`]).split(/\r?\n/).filter(Boolean).sort().reverse();
  let found = null;
  for (const tag of tags) {
    const commit = resolveCommit(deps, tag);
    if (commit !== stable.head && isAncestor(deps, commit, stable.head)) { found = { tag, commit }; break; }
  }
  if (!found) throw new Refusal(`no ${TAG_PREFIX}* tag behind ${short(stable.head)} to roll back to`);
  const engine = engineFormatAt(deps, found.commit);
  const tree = treeFormat(deps);
  if (tree > engine) {
    throw new Refusal(`tree format ${tree} is newer than format ${engine} of ${found.tag}; an older engine must not touch a newer tree`);
  }
  deps.log(`1. ${rel(deps, stable.path)} is on ${STABLE_BRANCH} at ${short(stable.head)} and clean`);
  deps.log(`2. locks: ${listed} listed, none blocking`);
  deps.log(`3. rollback target ${found.tag} = ${short(found.commit)} (engine format ${engine}, tree format ${tree})`);
  if (!opts.apply) {
    deps.log(`dry run: would move ${STABLE_BRANCH} to ${short(found.commit)}; nothing changed`);
    return;
  }
  gitOut(deps, stable.path, ['reset', '--keep', found.commit]);
  deps.log(`4. moved ${STABLE_BRANCH} to ${short(found.commit)}`);
}

export function runCommand(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) return { status: 1, stdout: '', stderr: result.error.message };
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function defaultDeps() {
  return {
    here: fileURLToPath(new URL('../..', import.meta.url)),
    run: runCommand,
    exists: existsSync,
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    now: () => new Date(),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

export function main(argv, deps = defaultDeps()) {
  try {
    const opts = parseArgs(argv);
    const context = { ...deps, root: deps.root ?? mainCheckout(deps) };
    if (opts.rollback) rollback(opts, context);
    else promote(opts, context);
    return 0;
  } catch (error) {
    deps.error(error instanceof Refusal ? error.message : `promote failed: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
