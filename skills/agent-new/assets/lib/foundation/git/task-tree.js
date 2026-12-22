// task-tree.js — plumbing-only publication of a task snapshot (cell_commits=task).
//
// The task path publishes the bytes the close confirmed — as git itself would
// store them — through git plumbing, and NEVER writes the user's index before
// publication. Blobs are hashed from the confirmed bytes (`hash-object
// --stdin --path`, so .gitattributes/core.autocrlf are applied as if the bytes
// lived at the repo path), the new ROOT tree is assembled LEVEL BY LEVEL from
// the HEAD tree down, one commit object is written with commit-tree, and
// `update-ref HEAD` is the only ref mutation — it either lands the whole
// snapshot or nothing.
//
// Tree rebuild (blocker-1 design): git runs with cwd = the CELL, but
// `ls-tree -z --full-tree <tree>` answers entries RELATIVE TO THE QUERIED
// TREE (--full-tree lifts the cwd-prefix limit), so every entry path is
// converted ONCE to a repo-root-relative path. The rebuild walks the root
// tree downward, descending ONLY into subtrees that contain our changed
// paths; every OTHER entry at each level is CARRIED VERBATIM, preserving
// every foreign entry even for nested cells and linked worktrees. A rebuilt
// child that comes up empty is PRUNED — except never the root. Any U+FFFD in
// a tree name (or one of our own paths) REFUSES the publication outright.
//
// Index (exclusive-ownership contract): the real index is untouched until the
// commit object exists. PHASE 1 PREPARES the full new index in a PRIVATE copy
// (`<gitDir>/agent-tree-prepared-index-<pid>-<n>`) — `GIT_INDEX_FILE`-scoped
// `update-index` calls over an exact byte copy of the current index — then
// VERIFIES it against a full `ls-files -s` capture, refuses a staged conflict
// (captured entry != HEAD entry) and a STALE base (real index bytes changed
// since the copy; at most 2 prepare attempts); a foreign index.lock is never
// deleted. PHASE 2 takes EXCLUSIVE ownership by writing the prepared bytes to
// the standard `<gitDir>/index.lock` (exclusive 'wx' write — a lock that
// appeared in the window leaves the intent pending), re-checks the real
// index bytes UNDER that lock, publishes with one CAS `update-ref HEAD
// <commit> <bornSha>`, and INSTALLS with the atomic rename(index.lock,
// index). update-ref failure = NON-publication: our lock removed, index
// byte-identical, pending intent with the reason. Rename failure =
// PUBLISHED-BUT-UNALIGNED: 'committed' + `unaligned` + one diagnostic naming
// the exact manual update-index commands — NEVER retried. A crash between our
// lock write and the rename leaves OUR index.lock (standard stale-lock
// residual, cleared by the owner).
//
// Entries: the CALLER decides content. Each entry is
// { path (cell-relative), blob (Buffer — the bytes to publish),
//   mode ('100644'|'100755'|null → reuse the existing entry's mode, else
//   '100644'), remove?: true }. Mismatch screening (hash vs --confirm, pending
// versions) is the caller's job; this module only publishes what it is given.
import { relative as pathRelative } from 'node:path';
import { cellDir } from '../state.js';
import { repositoryDeps, hashBlob } from './repository.js';
import { haltIfKillUnconfirmed } from './orphan.js';
import { linkNavigation, relinkNavigation } from '../../coordination/meta/knowledge-write/navigation.js';

const errText = (res) => (res.stderr || '').trim();

function run(address, args, label, opts) {
  const res = repositoryDeps.gitCell(address, args, opts);
  haltIfKillUnconfirmed(address, res, `${args[0]} (${label})`);
  return res;
}

const failed = (reason) => ({ result: 'failed', reason });

// The close documents (§12, path -> pinned sha256) that need a commit; a clean one is left
// out. When git cannot answer, all stay and the per-path screening fails closed.
export function changedDocuments(address, declared) {
  const paths = Object.keys(declared);
  if (!paths.length) return declared;
  const res = run(address, ['ls-files', '-m', '-o', '--exclude-standard', '-z', '--', ...paths.map((p) => `:(literal)${p}`)], 'close documents');
  if (res.status !== 0) return declared;
  const changed = new Set((res.stdout || '').split('\0'));
  return Object.fromEntries(paths.filter((p) => changed.has(p)).map((p) => [p, declared[p]]));
}

// Every id git answers with is validated: empty or non-hex output is an
// infrastructure failure. 40-hex (sha1) or 64-hex (sha256 repos) accepted.
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const oid = (res) => (res.stdout || '').trim();

// The POSIX relative path from the project root to the cell dir, with a
// trailing '/', or '' when the cell sits AT the project root. The ONE place
// that converts cell-relative entry paths to repo-root-relative tree paths.
function repoRootPrefix(address) {
  const rel = pathRelative(repositoryDeps.projectDir, cellDir(address)).replace(/\\/g, '/');
  if (rel.startsWith('..')) return null; // a cell outside the project can never be published
  return rel && rel !== '.' ? `${rel}/` : '';
}

// Thrown by buildLevel for owner-state refusals (a non-blob HEAD entry where
// our file goes — publishing would delete a subtree — a non-tree entry where
// our path descends, removing a non-blob HEAD entry): the caller turns it
// into a REFUSAL — nothing is published.
class TaskRefusal extends Error {}

class NonUtf8NameRefusal extends TaskRefusal {}
const utf8Suspect = (name) => name.includes('\uFFFD') || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(name);

const utf8Refusal = (name) => ({
  result: 'failed', refused: true,
  reason: `the repository tree contains a name that is not valid UTF-8 (${JSON.stringify(String(name).slice(0, 40))}) — refusing to rebuild the tree rather than corrupt it`,
});

// Read one tree level: `git ls-tree -z --full-tree <tree>` (NO -r) →
// [{mode,type,id,name}] with names RELATIVE TO THE QUERIED TREE. A tree id
// that cannot be read, a line without the mode/type/id<TAB>name shape, or a
// name with U+FFFD after the runner's UTF-8 decode is fatal: infrastructure
// (null) or the UTF-8 refusal.
function parseTree(address, treeId, fnName) {
  const res = run(address, ['ls-tree', '-z', '--full-tree', treeId], `ls-tree (${treeId})`);
  if (res.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git ls-tree failed (status=${res.status}): ${errText(res)}`);
    return null;
  }
  const level = [];
  for (const line of (res.stdout || '').split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) {
      console.error(`[agent-tree] ${fnName}("${address}"): git ls-tree answered a line without the mode/type/id<TAB>name shape: ${JSON.stringify(line.slice(0, 80))}`);
      return null;
    }
    const [mode, type, id] = line.slice(0, tab).split(' ');
    const name = line.slice(tab + 1);
    if (utf8Suspect(name)) throw new NonUtf8NameRefusal(name);
    level.push({ mode, type, id, name });
  }
  return level;
}

// Git's tree entry order: names compare as raw bytes, and a DIRECTORY name
// sorts as if it carried a trailing '/' (base_name_compare) — mktree requires
// this exact order.
function treeEntryCompare(a, b) {
  return Buffer.compare(
    Buffer.from(a.type === 'tree' ? `${a.name}/` : a.name, 'utf8'),
    Buffer.from(b.type === 'tree' ? `${b.name}/` : b.name, 'utf8'),
  );
}

// mktree -z: entries are NUL-separated, so a newline inside a foreign
// sibling's name can never corrupt the input (names are screened for U+FFFD
// and control characters at parse time; NUL/empty names throw below). The
// serialized stdin is size-guarded BEFORE spawning (aligned with the ~32K
// Windows environment-variable ceiling): an entry list past the bound refuses
// as a named infrastructure failure. Carried entries keep their EXACT names.
const MKTREE_STDIN_LIMIT = 30_000;
function mktree(address, list, fnName) {
  const sorted = [...list].sort(treeEntryCompare);
  for (const e of sorted) {
    if (!e.name || e.name.includes('\0')) {
      throw new Error(`a tree entry name is corrupt (empty or contains a NUL): ${JSON.stringify(String(e.name).slice(0, 40))}`);
    }
  }
  const stdin = sorted.map((e) => `${e.mode} ${e.type} ${e.id}\t${e.name}`).join('\0');
  if (stdin.length > MKTREE_STDIN_LIMIT) {
    throw new Error(`the tree entry list is too large to hand to git mktree (${stdin.length} bytes)`);
  }
  const res = run(address, ['mktree', '-z'], 'mktree', { stdin });
  if (res.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git mktree failed (status=${res.status}): ${errText(res)}`);
    return null;
  }
  const id = oid(res);
  if (!SHA_RE.test(id)) {
    console.error(`[agent-tree] ${fnName}("${address}"): git mktree did not answer a 40/64-hex tree id: ${JSON.stringify(id.slice(0, 80))}`);
    return null;
  }
  return id;
}

// Build one directory level from the root down and return its new tree id.
// Foreign entries at the level are carried VERBATIM; only our changed paths
// are replaced/added/removed. A NON-ROOT level in which every entry was
// removed returns '' — the PRUNE signal (the root itself is never pruned).
// `aligned` collects the published entries with their RESOLVED mode/blob plus
// the HEAD blob each path replaces (null = new), which the index prepare
// (cacheinfo argv) and the staged-conflict check need without extra git calls.
function buildLevel(address, node, treeId, prefix, fnName, isRoot, blobs, aligned) {
  const existing = treeId ? parseTree(address, treeId, fnName) : [];
  if (existing === null) return null;
  const merged = new Map(existing.map((e) => [e.name, e]));
  for (const [name, sub] of Object.entries(node)) {
    const path = `${prefix}${name}`;
    const was = existing.find((e) => e.name === name);
    if (sub.remove) {
      if (was && was.type !== 'blob') {
        throw new TaskRefusal(`the HEAD entry at ${path} is a ${was.type}, not a regular file — refusing to remove it`);
      }
      merged.delete(name);
      aligned.push({ rootRel: path, remove: true, headMode: was ? was.mode : null, headBlob: was && was.type === 'blob' ? was.id : null });
      continue;
    }
    if (sub.blob) {
      // mode null → the existing BLOB entry's mode (only 100644/100755 may be
      // reused: a symlink/gitlink predecessor must never leak its mode onto a
      // regular file), else '100644' for a new file. An explicit sub.mode wins.
      if (was && was.type !== 'blob') {
        throw new TaskRefusal(`refusing to replace the existing ${was.type} at ${path}`);
      }
      const mode = sub.mode
        || (was && was.type === 'blob' && (was.mode === '100644' || was.mode === '100755') ? was.mode : '100644');
      const id = blobs.get(path);
      merged.set(name, { mode, type: 'blob', id, name });
      aligned.push({ rootRel: path, mode, blob: id, headMode: was ? was.mode : null, headBlob: was && was.type === 'blob' ? was.id : null });
      continue;
    }
    // A directory segment: merge with the existing subtree (missing → empty),
    // recurse, prune the directory entirely when the child level came up empty.
    const childTree = was && was.type === 'tree' ? was.id : null;
    if (was && was.type !== 'tree') {
      throw new TaskRefusal(`the path ${path} conflicts with an existing non-tree entry — refusing rather than replacing foreign content`);
    }
    const child = buildLevel(address, sub.dir, childTree, `${path}/`, fnName, false, blobs, aligned);
    if (child === null) return null; // infrastructure failure bubbles up
    if (child === '') { merged.delete(name); continue; }
    merged.set(name, { mode: '040000', type: 'tree', id: child, name });
  }
  if (merged.size === 0) return isRoot ? mktree(address, [], fnName) : ''; // '' = pruned empty directory
  return mktree(address, merged.values(), fnName);
}

// Group the ROOT-RELATIVE entry paths into the nested map buildLevel consumes:
// { '.agents': { addr: { 'x.md': { blob } } } } with { remove: true } markers
// for deletions. Blob ids are resolved per full path inside buildLevel.
function entryNode(entries) {
  const root = {};
  for (const e of entries) {
    const segments = e.rootRel.split('/');
    let node = root;
    for (const seg of segments.slice(0, -1)) {
      node[seg] = node[seg] || { dir: {} };
      node = node[seg].dir;
    }
    node[segments.at(-1)] = e.remove ? { remove: true } : { blob: true, mode: e.mode };
  }
  return root;
}

// Best-effort temp cleanup; every prepare/lock failure path and the success
// path remove the prepared copy through here. /* node:coverage ignore next 1 */ // temp cleanup used only on prepare/lock failure paths
const discardTemp = (p) => { try { repositoryDeps.unlink(p); } catch { /* already gone */ } };

// PHASE 0 of the task publication (task-pending.js's commitTaskSnapshot owns
// PHASE 1-2): guards → read-only screening → odb-only object writes. All git
// goes through repositoryDeps.gitCell (each call bounded by
// haltIfKillUnconfirmed). Failure kinds: a REFUSAL (refused: true — unborn
// HEAD, non-UTF-8 names, an owner-state tree conflict: the caller must NOT
// record a pending) and infrastructure failures (every git error — the caller
// records the pending intent with the reason). Returns { commit, bornSha,
// tree, aligned } on success; `aligned` carries each published entry's
// resolved { rootRel, cellRel, mode, blob | remove, headMode, headBlob } for
// the index prepare and the staged-conflict check.
// A close commit that leaves out index.md (nobody confirmed its bytes) still moves or adds the brief's
// link in the committed version, and nothing else of it. A staged index.md is the owner's: left alone.
function withClosedLink(address, message, entries) {
  const name = message.match(/^task done: (.+)$/)?.[1];
  const brief = entries.find((entry) => entry.path === `tasks/done/${name}`);
  if (!name || !brief || entries.some((entry) => entry.path === 'index.md')) return entries;
  if (run(address, ['diff', '--cached', '--quiet', '--', ':(literal)index.md'], 'index.md staged').status !== 0) return entries;
  // Only a regular file committed at HEAD: never create one here, never rewrite a link.
  const listed = run(address, ['ls-tree', '-z', 'HEAD', '--', 'index.md'], 'index.md listed at HEAD');
  if (listed.status !== 0 || !/^100(?:644|755) blob /.test(listed.stdout || '')) return entries;
  const head = run(address, ['cat-file', 'blob', 'HEAD:./index.md'], 'index.md at HEAD');
  if (head.status !== 0 || head.stdout.includes('\uFFFD')) return entries;
  const next = relinkNavigation(head.stdout, `tasks/${name}`, `tasks/done/${name}`)
    ?? linkNavigation(head.stdout, `tasks/done/${name}`, brief.blob.toString('utf8'));
  return next === null ? entries : [...entries, { path: 'index.md', blob: Buffer.from(next, 'utf8'), mode: null }];
}

export function buildTaskSnapshot(address, message, entries, { fnName = 'commitTaskCell' } = {}) {
  // ===== PHASE 0: guards → read-only screening → odb-only object writes =====
  // 1. Unborn HEAD vs a broken repository: `rev-parse --verify -q HEAD` exits
  // 1 exactly when HEAD points at nothing — the first commit belongs to the
  // owner, so refuse WITHOUT a pending (a retry must never create the root
  // commit); any other exit is infrastructure (the caller records the pending).
  const born = run(address, ['rev-parse', '--verify', '-q', 'HEAD'], 'rev-parse --verify HEAD');
  if (born.status === 1) {
    return { result: 'failed', refused: true, reason: 'the repository has no commits yet — the first commit belongs to the owner; the change stays uncommitted' };
  }
  if (born.status !== 0) {
    return failed(`git could not verify HEAD (rev-parse exited ${born.status}): ${errText(born)}`);
  }
  const bornSha = oid(born);
  if (!SHA_RE.test(bornSha)) {
    return failed(`git rev-parse --verify HEAD did not answer a 40/64-hex commit id: ${JSON.stringify(bornSha.slice(0, 80))}`);
  }
  // 2. The ROOT tree to merge against.
  const headTree = run(address, ['rev-parse', 'HEAD^{tree}'], 'rev-parse HEAD^{tree}');
  if (headTree.status !== 0) return failed(`git could not read the HEAD tree (rev-parse exited ${headTree.status}): ${errText(headTree)}`);
  const headTreeId = oid(headTree);
  if (!SHA_RE.test(headTreeId)) {
    return failed(`git rev-parse HEAD^{tree} did not answer a 40/64-hex tree id: ${JSON.stringify(headTreeId.slice(0, 80))}`);
  }
  // 3. Root-relative paths, ONCE. Our own paths are UTF-8-screened too: a
  // path that lost bytes in the decode could publish under a corrupted name.
  const prefix = repoRootPrefix(address);
  if (prefix === null) { /* node:coverage ignore next 2 */ // agents root outside the repository layout
    return { result: 'failed', refused: true, reason: `the cell "${address}" is outside the project directory — refusing to publish into an unknown repository layout` };
  }
  const rooted = withClosedLink(address, message, entries).map((e) => ({ ...e, rootRel: `${prefix}${e.path}` }));
  for (const e of rooted) {
    if (utf8Suspect(e.rootRel)) return utf8Refusal(e.rootRel);
  }
  // 3b. Pre-screen the foreign names at every HEAD level the rebuild will
  // descend into, BEFORE any hash-object write, so a refusal never leaves
  // dangling blob objects.
  const dirs = [...new Set(rooted.map((e) => e.rootRel.split('/').slice(0, -1).join('/')))]
    .filter(Boolean).sort();
  for (const dir of dirs) {
    let id = headTreeId;
    const segments = dir.split('/');
    for (let i = 0; i < segments.length; i++) {
      let level;
      try { level = parseTree(address, id, fnName); }
      catch (err) { if (err instanceof NonUtf8NameRefusal) return utf8Refusal(err.message); throw err; }
      if (level === null) return failed(`git could not assemble the new tree for "${address}" (ls-tree/mktree failed)`);
      for (const fe of level) if (utf8Suspect(fe.name)) return utf8Refusal(fe.name);
      const next = level.find((e) => e.name === segments[i] && e.type === 'tree');
      if (!next) break; // the subtree does not exist in HEAD: nothing deeper to screen
      id = next.id;
    }
  }
  // 4. Blob ids from the given bytes (removals have none).
  for (let i = 0; i < rooted.length; i++) {
    const e = rooted[i];
    if (e.remove) continue;
    const blobId = hashBlob(address, e.rootRel, e.path, e.blob);
    if (blobId.result) return blobId; // hash failure (infrastructure)
    e.blobId = blobId;
  }
  // 5. The new ROOT tree, level by level, without an index. A mktree
  // size-guard breach throws its named reason; a non-UTF-8 tree name throws
  // the UTF-8 refusal; git-level failures come back as null (infra).
  const blobs = new Map(rooted.filter((e) => !e.remove).map((e) => [e.rootRel, e.blobId]));
  const node = entryNode(rooted);
  const aligned = [];
  let tree;
  try {
    tree = buildLevel(address, node, headTreeId, '', fnName, true, blobs, aligned);
  } catch (err) {
    if (err instanceof TaskRefusal) return { result: 'failed', refused: true, reason: err.message };
    return failed(err.message);
  }
  if (tree === null) return failed(`git could not assemble the new tree for "${address}" (ls-tree/mktree failed)`);
  if (tree === headTreeId) {
    // A mode-only/typechange-style edge that assembles HEAD's exact tree
    // would publish an empty commit — refuse instead.
    return { result: 'failed', refused: true,
      reason: 'nothing would change — the assembled tree is identical to the HEAD tree (mode-only edge); refusing an empty commit' };
  }
  for (const a of aligned) a.cellRel = a.rootRel.slice(prefix.length);
  // 6. The commit object — PHASE 0's LAST write, still odb-only (identity:
  // gitCell pins -c user.* for commit-tree; no hooks, never signs).
  const committed = run(address, ['commit-tree', tree, '-p', 'HEAD', '-m', message], 'commit-tree');
  if (committed.status !== 0) return failed(`git commit-tree failed (status=${committed.status}): ${errText(committed)}`);
  const commit = oid(committed);
  if (!SHA_RE.test(commit)) {
    return failed(`git commit-tree did not answer a 40/64-hex commit id: ${JSON.stringify(commit.slice(0, 80))}`);
  }
  // PHASE 0 ends here: the commit object exists in the odb and NOTHING
  // index- or HEAD-related has happened. PHASE 1 (prepare the full new index
  // outside the real index) and PHASE 2 (exclusive index.lock ownership ->
  // CAS update-ref -> atomic install) live in task-pending.js
  // (commitTaskSnapshot): task-tree cannot import task-pending (it imports
  // this module) and the git/ directory is capped at seven files.
  return { commit, bornSha, tree, aligned };
}
