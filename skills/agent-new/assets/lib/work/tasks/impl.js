// tasks.js — task-brief management: writing/appending briefs under a cell's
// tasks/ (agent-writable read-only reference material), the preamble
// substitution pipeline, and cold reads (listing, resolving by fragment,
// slug-clash detection). Depends on state.js (paths, die, taskFileName,
// normalizeSlug), locks-core.js (withCellMutex/MUTEX_TIMEOUT), and meta.js
// (stamp, for follow-up headers).

import { mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  die, EngineDie, taskFileName, normalizeSlug, cellDir, tasksDir, tasksDoneDir, META_ROOT, writeJsonAtomic,
} from '../../foundation/state.js';
import { withCellMutex, MUTEX_TIMEOUT } from '../../coordination/locks-core.js';
import { stamp } from '../../coordination/meta.js';

/// Writes the brief into the agent's OWN cell as a file it can reread. The
/// message still goes over the wire in full — this is the durable copy: a
/// compacted session loses the conversation, not the file, and since the
/// agent's cwd IS the cell, `tasks/<name>` is a plain relative read for it.
// Thrown (rather than die()'d) from inside the mutex callback below, so the
// caller — not the callback — decides the refusal message and exit code
// for a benign naming collision. (Kept as-is now that die() throws: a
// die() here would unwind the mutex's finally correctly too, but this
// structure isn't wrong, just no longer the only safe shape. A normal
// throw unwinds the finally correctly either way; the caller converts it
// to die() only once back outside the mutex.)
export class TaskBriefCollision extends Error {}

// Thrown when the cell mutex itself couldn't be had — fail-closed, not a
// silent unprotected write. Every task-file read-compute-write (brief
// creation, follow-up append, closing a brief) goes through this one choke
// point so none of them can quietly inherit withCellMutex's default
// give-up-and-proceed-unguarded fallback (fine for a passport/git
// housekeeping write, where a lost update is an accepted risk — NOT fine
// for a task file, which exists specifically to survive a crash and must
// not silently lose a round to a 30s contention window).
export class TaskMutexBusy extends Error {}

let taskCellMutex = withCellMutex;
export function setTaskDeps({ mutex } = {}) {
  taskCellMutex = mutex || withCellMutex;
}

export function withTaskMutex(address, fn) {
  const result = taskCellMutex(address, 'task', fn, { failClosed: true });
  if (result === MUTEX_TIMEOUT) {
    throw new TaskMutexBusy(`"${address}" is busy handling another task-file operation right now — retry shortly.`);
  }
  return result;
}
export function writeTaskBriefLocked(address, slug, body) {
  // The CALLER must hold withTaskMutex — every check below is race-free only under it.
  mkdirSync(tasksDir(address), { recursive: true });
  const name = taskFileName(slug);
  const path = join(tasksDir(address), name);
  // Two dispatches of one slug in the same MINUTE collide (the name is
  // HHMM, not seconds). Rare, but a silent overwrite destroys the first brief.
  if (existsSync(path)) {
    throw new TaskBriefCollision(`${address}/tasks/${name} already exists — pick a different slug, or continue that brief with --task-resume`);
  }
  // Brief names are HHMM-slug: a slug reused in the same clock minute AFTER
  // its earlier brief was closed passes the open-dir check above but
  // wedges at close time — task done refuses "already exists" against the
  // file already in tasks/done/. Refuse here, at creation, instead.
  if (existsSync(join(tasksDoneDir(address), name))) {
    throw new TaskBriefCollision(`${address}/tasks/done/${name} already exists (an already-closed brief of the same name — names are minute-granular) — pick a different slug, or wait a minute`);
  }
  writeJsonAtomic(path, body.endsWith('\n') ? body : `${body}\n`);
  return `tasks/${name}`;
}
export function writeTaskBrief(address, slug, body) {
  // Two concurrent `send --task`/`task open` on the SAME slug used to both
  // pass a bare existsSync() before either wrote, so the second silently
  // clobbered the first's brief (reproducible in principle; the mutex
  // closes it the same way it already closes the fanout/address-reservation
  // race).
  return withTaskMutex(address, () => writeTaskBriefLocked(address, slug, body));
}

/// Standing "rules of the game" text, mixed into every NEW brief but not
/// follow-ups (round 1 carries it; repeating would bury the actual
/// message). Two levels, resolved like limits: this cell's file, else the
/// tree-wide one.
///
/// The MECHANISM is universal, the CONTENT never is — "stay in your own
/// scope", "every bugfix needs a regression test", "don't merge or push"
/// have the same shape everywhere and different wording each time. The
/// engine supplies the slot; the text belongs to whoever runs the tree.
/// Router-owned like tasks/.
export function preambleText(address) {
  for (const p of [join(cellDir(address), 'preamble.md'), join(META_ROOT, 'preamble.md')]) {
    if (existsSync(p)) {
      const text = readFileSync(p, 'utf8').trim();
      if (text) return text;
    }
  }
  return '';
}

/// Fills `{{name}}` placeholders in a preamble from --task-var pairs.
///
/// A static preamble couldn't hold the rules it exists for: which working
/// copy this task owns, who else is running and in what scope, which
/// suffix keeps fixtures from colliding with a sibling's — all computed at
/// dispatch. A file that can't express that gets bypassed for a
/// hand-written brief generator, which is exactly what happened. The
/// router computes the values (it's already a program), the engine only
/// substitutes: interpolation, not a hook.
///
/// Both directions are hard errors: a placeholder with no value would ship
/// a literal "{{worktree}}" that reads as a rule nobody wrote, and a value
/// with no placeholder is a misspelled key — the dispatch goes out
/// silently MISSING a rule the router believed it attached, failing
/// quietly here and loudly hours later in someone else's files.
export function renderPreamble(text, vars) {
  const used = new Set();
  const rendered = text.replace(/\{\{([a-z0-9][a-z0-9_-]*)\}\}/g, (_, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      die(`preamble.md references {{${key}}}, but no --task-var ${key}=... was given.`, 2);
    }
    used.add(key);
    return vars[key];
  });
  const unused = Object.keys(vars).filter((k) => !used.has(k));
  if (unused.length) {
    die(`--task-var ${unused.join(', ')} passed, but the preamble has no {{${unused[0]}}} placeholder `
      + '— a typo here silently drops a standing rule from the dispatch.', 2);
  }
  return rendered;
}

/// The brief body as written to disk AND sent: the router's message, then
/// the rendered preamble. One function so `send --task` and `task open`
/// can't drift into composing it differently.
export function composeBrief(address, message, vars) {
  const preamble = preambleText(address);
  if (!preamble) {
    if (Object.keys(vars).length) {
      die(`--task-var was passed, but ${address} has no preamble.md (nor a tree-wide _meta/preamble.md) to substitute into.`, 2);
    }
    return message;
  }
  return `${message}\n\n---\n\n${renderPreamble(preamble, vars)}`;
}

/// Appends a round to an EXISTING open brief instead of starting a new
/// file. The middle of a task's life — dispatched, nudged/corrected N
/// times, closed — is where the record is most easily lost: the follow-up
/// ends up in an ad-hoc scratch path, or nowhere. One growing file per task
/// beats a scatter nobody correlates later. N is counted from the file, so
/// it survives out-of-band appends.
export function appendTaskFollowup(address, name, body, reason) {
  // Read-compute-write, same shared-cell mutex as writeTaskBrief: two
  // concurrent --task-resume on one brief used to both read the SAME
  // "existing" content, both compute the same follow-up number, and the
  // second writer's full rewrite silently discarded the first's round.
  return withTaskMutex(address, () => {
    const path = join(tasksDir(address), name);
    // resolveTaskFile() ran BEFORE this mutex — a concurrent `task done`
    // that already moved this brief to done/ while this call waited for
    // the mutex leaves `path` gone. Without this check, readFileSync below
    // throws a raw, unhandled ENOENT instead of a clean refusal.
    if (!existsSync(path)) {
      const donePath = join(tasksDoneDir(address), name);
      if (existsSync(donePath)) {
        throw new TaskBriefCollision(`${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
      }
      throw new TaskBriefCollision(`${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
    }
    const existing = readFileSync(path, 'utf8');
    const n = (existing.match(/^## Follow-up \d+/gm) || []).length + 1;
    const head = `## Follow-up ${n} (${stamp()})${reason ? ` — ${reason}` : ''}`;
    writeJsonAtomic(path, `${existing.replace(/\s+$/, '')}\n\n---\n\n${head}\n\n${body}\n`);
    return { rel: `tasks/${name}`, round: n };
  });
}

/// Cold read of a cell's briefs — open at the top level, closed under
/// done/. "What is this agent working on" should be one command, like
/// every other piece of node state; without it, callers reimplement the
/// directory walk and the resolve-by-substring rule in whatever language
/// their orchestration uses.
export function listTaskBriefs(address) {
  const read = (dir, state) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => {
        const body = readFileSync(join(dir, e.name), 'utf8');
        return {
          agent: address,
          brief: e.name,
          state,
          followups: (body.match(/^## Follow-up \d+/gm) || []).length,
        };
      })
      .sort((a, b) => (a.brief < b.brief ? -1 : a.brief > b.brief ? 1 : 0));
  };
  return [...read(tasksDir(address), 'open'), ...read(tasksDoneDir(address), 'done')];
}

/// Resolves one brief inside a cell's tasks/ from a full filename or any
/// unambiguous fragment (the slug alone is the common case). Ambiguity is
/// an error rather than a guess: closing the wrong task writes a report
/// onto the wrong brief, and nothing downstream would catch it.
export function openTaskFiles(address) {
  const dir = tasksDir(address);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name);
}

export function doneTaskFiles(address) {
  const dir = tasksDoneDir(address);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name);
}

export function resolveTaskFile(address, rawNeedle) {
  const dir = tasksDir(address);
  if (!existsSync(dir)) die(`${address} has no tasks/ — nothing to close`, 2);
  // `task open` prints "tasks/<name>", the natural thing to paste straight
  // back into --task-file/--task-resume/`task done`. Brief names never
  // contain a separator, so dropping everything up to the last one costs
  // nothing and removes a pointless usage error.
  const needle = String(rawNeedle).split(/[/\\]/).pop();
  // An empty needle matches EVERY name (`''.includes` is always true), so
  // an argument like `tasks/` would resolve to whichever brief happens to
  // be the only open one and dispatch it — a billed call carrying a brief
  // nobody named. Fewer open briefs makes it MORE likely to slip through:
  // two or more would at least trip the ambiguity check.
  if (!needle) die(`"${rawNeedle}" names no brief — pass a brief filename, or any unambiguous part of it.`, 2);
  // Same normalization the filename got at creation (taskFileName), tried
  // as a FALLBACK when the raw needle misses: `send --task MY-FIX` writes
  // `...-my-fix.md`, and the IDENTICAL casing typed back — `--task-resume
  // MY-FIX`, `task done MY-FIX` — used to miss it, since the needle
  // matched only its raw bytes. Exact raw match still wins, so a needle
  // that legitimately distinguishes two briefs keeps working unchanged; a
  // needle that normalizes to '' (e.g. "---") is never retried, since ''
  // matches everything.
  const normNeedle = normalizeSlug(needle);
  const matches = (n) => (name) => name === n || name.includes(n);
  const open = openTaskFiles(address);
  let hits = open.filter(matches(needle));
  if (!hits.length && normNeedle && normNeedle !== needle) hits = open.filter(matches(normNeedle));
  if (!hits.length) {
    // A miss is itself ambiguous — typo, or already closed? "It's done,
    // under tasks/done/" is a materially different answer from "no such
    // brief ever existed", and otherwise they read identically.
    const closedHit = doneTaskFiles(address).find(matches(needle))
      || (normNeedle && normNeedle !== needle ? doneTaskFiles(address).find(matches(normNeedle)) : null);
    if (closedHit) dieMiss('already_closed', `"${needle}" matches an already-closed brief: tasks/done/${closedHit}`);
    if (!open.length) die(`${address} has no open briefs in tasks/`, 2);
    die(`no open brief in ${address}/tasks/ matches "${needle}". Open: ${open.join(', ')}`, 2);
  }
  if (hits.length > 1) dieMiss('brief_ambiguous', `"${needle}" is ambiguous in ${address}/tasks/: ${hits.join(', ')}`);
  return hits[0];
}

// `miss` names why no single open brief matched, so a caller never reads it off the message.
function dieMiss(miss, message) {
  throw Object.assign(new EngineDie(message, 2), { miss });
}

/// An open brief already containing this slug makes the slug ambiguous
/// RIGHT NOW: a second round on that task, or a new one sharing a word?
/// Refusing and naming the alternative is the house idiom (as with
/// request-limit and the ASK suggestions); silently appending to whatever
/// matched is how a fresh dispatch lands in a stale two-week-old brief with
/// no signal. The timestamped filename exists precisely BECAUSE one slug
/// can mean two different tasks.
export function assertNoOpenSlugClash(address, slug) {
  const norm = normalizeSlug(slug);
  const clash = openTaskFiles(address).filter((n) => n.includes(norm));
  if (clash.length) {
    die(`${address} already has an open brief matching "${slug}": ${clash.join(', ')}.\n`
      + `  continue it:  --task-resume ${slug}\n`
      + '  or start a separate task under a different slug.', 2);
  }
}
