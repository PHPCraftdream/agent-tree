// Prompt journal writer. Each prompt a caller addresses to a node is copied into the prompts/
// folder of every node on its tree path, before the backend call. A copy that cannot be written
// is a warning, never a failed command.
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveCaller } from '../../foundation/state.js';
import { withCellMutex } from '../../coordination/locks-core.js';
import { treePath } from './chain.js';
import { localStamp, endpointName, promptSlug, slugOfBrief, promptFileName, promptDir, privatePromptDir } from './layout.js';
import { readConfig } from '../../coordination/meta.js';

const reasonOf = (e) => (e && e.message ? e.message : String(e));

function describeCaller(caller) {
  if (!caller || !caller.agent) return 'owner';
  return `agent ${caller.agent} (via ${caller.via})`;
}

// Header of one copy. `missing` lists the chain nodes whose copy failed (empty on the first write).
export function promptHeader({ kind, from, to, session, iso, chain, brief, slug, caller, missing, delegatedBy = null }) {
  const lines = [
    `# Prompt ${kind}: ${endpointName(from)} -> ${to}`,
    '',
    `- kind: ${kind}`,
    `- from: ${endpointName(from)}`,
    `- to: ${to}`,
    `- session: ${session}`,
    `- time: ${iso}`,
    `- chain: ${chain.join(', ')}`,
  ];
  if (delegatedBy) lines.push(`- delegated by: ${delegatedBy}`);
  if (brief) lines.push(`- task slug: ${slug}`, `- brief file: tasks/${brief}`);
  lines.push(`- caller: ${describeCaller(caller)}`);
  if (missing.length) lines.push(`- copies not written: ${missing.map((f) => `${f.node} (${f.reason})`).join('; ')}`);
  return `${lines.join('\n')}\n\n---\n\n`;
}

// The rename that publishes a copy; a seam so a test can make it fail (the default is the real rename).
export const recordDeps = { rename: renameSync };

// Temp file in the same folder, then rename: no reader sees half a copy.
function writeAtomic(path, content) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, content);
  try {
    recordDeps.rename(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

// The first free name: `<base>`, then `<stem>-2.md`, `<stem>-3.md`, ... Never an existing file.
export function freeName(dir, base) {
  if (!existsSync(join(dir, base))) return base;
  const stem = base.slice(0, -'.md'.length);
  for (let n = 2; ; n++) {
    const name = `${stem}-${n}.md`;
    if (!existsSync(join(dir, name))) return name;
  }
}

function placeCopy(address, folder, base, makeContent, retention) {
  return withCellMutex(address, 'prompt journal', () => {
    const dir = retention === 'tracked' ? promptDir(address, folder) : privatePromptDir(address, folder);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, freeName(dir, base));
    writeAtomic(path, makeContent([]));
    return path;
  }, undefined);
}

// Records one prompt. `from` null is the owner; `origin` (default `from`) is where the chain starts,
// which differs only for an ASK_SIBLING consultation (origin = the child that sent `up`).
// `chainOverride`: the explicit chain, for a message whose recipient is not a node (a root request sent to the user).
// Returns { chain, placed, failures }, or null when recording is off or failed as a whole.
export function recordPrompt({ kind, from = null, origin, to, session = 'main', text, slugText, brief = null, caller, delegatedBy = null, enabled = true, retention, now = new Date(), chainOverride = null }) {
  if (!enabled) return null;
  try {
    const mode = retention ?? readConfig().prompt_retention;
    if (mode === 'off') return null;
    if (!['local', 'tracked'].includes(mode)) {
      console.error(`[agent-tree] prompt journal: unknown retention mode ${JSON.stringify(mode)}; nothing recorded.`);
      return null;
    }

    const chain = chainOverride ?? treePath(origin === undefined ? from : origin, to);
    const local = localStamp(now);
    const slug = brief ? slugOfBrief(brief) : promptSlug(slugText ?? text);
    const base = promptFileName({ time: local.time, from, to, slug });
    let who = caller;
    if (who === undefined) {
      try { who = resolveCaller(); } catch { who = null; }
    }
    const makeContent = (missing) => promptHeader({ kind, from, to, session, iso: local.iso, chain, brief, slug, caller: who, missing, delegatedBy }) + `${text}\n`;
    const placed = [];
    const failures = [];
    for (const node of chain) {
      try {
        placed.push({ node, path: placeCopy(node, local.folder, base, makeContent, mode) });
      } catch (e) {
        failures.push({ node, reason: reasonOf(e) });
      }
    }
    for (const f of failures) {
      console.error(`[agent-tree] prompt journal: no copy written on ${f.node} (${f.reason}) — the message is unaffected; the other copies are in place.`);
    }
    if (failures.length) {
      // Only the copies this call just created are rewritten, to add the missing list to their headers.
      for (const p of placed) {
        try {
          withCellMutex(p.node, 'prompt journal note', () => writeAtomic(p.path, makeContent(failures)), undefined);
        } catch (e) {
          console.error(`[agent-tree] prompt journal: could not note the missing copies in ${p.path} (${reasonOf(e)}).`);
        }
      }
    }
    return { chain, placed: placed.map((p) => p.node), failures };
  } catch (e) {
    console.error(`[agent-tree] prompt journal: nothing recorded (${reasonOf(e)}) — the message is unaffected.`);
    return null;
  }
}

// Called by wake() once the call is admitted, before the backend runs. A `brief` may be a function
// that yields the brief file name after the message was composed.
export function recordWakePrompt(to, prompt, text, { enabled, session }) {
  const brief = typeof prompt.brief === 'function' ? prompt.brief() : prompt.brief;
  return recordPrompt({ ...prompt, to, session, text, enabled, brief: brief ?? null });
}
