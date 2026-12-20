// Owner-map publication for accepted area knowledge handoffs. Split out of
// handoff.js (which keeps the lifecycle state machine) so each module stays
// within the structure limits; the refusal convention is shared with
// handoff.js, which imports publishOwnerMap/safeDestination from here and
// exports invalid/safeDestination back — a deliberate, declaration-only cycle
// (every use is at call time, so ESM live bindings resolve it).
import { existsSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AGENTS_ROOT } from '../../foundation/state.js';
import { commitCell } from '../../foundation/git.js';
import { invalid, safeDestination } from './handoff.js';

function markdownText(value) {
  const special = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '.', '!', '|', '>', '~']);
  return Array.from(value, (char) => { const code = char.codePointAt(0); return code < 32 || code === 127 ? `\\u${code.toString(16).padStart(4, '0')}` : special.has(char) ? `\\${char}` : char; }).join('');
}
function encodedPathPart(part) { return part === '.' || part === '..' ? part : encodeURIComponent(part).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`); }
function ownerMapLink(stored, mapPath) {
  const copyDir = join(AGENTS_ROOT, ...stored.recipient.split('/'), 'notes', '.handoff', stored.operation_id);
  const target = relative(dirname(mapPath), copyDir), rootRelative = relative(resolve(AGENTS_ROOT), resolve(copyDir));
  if (target && !isAbsolute(target) && resolve(dirname(mapPath), target) === resolve(copyDir)
    && rootRelative && rootRelative !== '..' && !rootRelative.startsWith(`..${sep}`)) return `${target.split(sep).map(encodedPathPart).join('/')}/`;
  return `agent:${stored.recipient.split('/').map(encodedPathPart).join('/')}`;
}
function ownerBytes(stored, mapPath) {
  const body = `# Area owner: ${stored.topic}\n\nSpecialist: [${markdownText(stored.recipient)}](${ownerMapLink(stored, mapPath)})\n\nOverview:\n${stored.overview}\n\nBoundaries:\n${stored.boundaries.map((v) => `- ${v}`).join('\n')}\n`;
  return Buffer.from(`<!-- area-handoff:${stored.operation_id}:${stored.plan_sha256} -->\n${body}<!-- /area-handoff:${stored.operation_id} -->\n`);
}
export function publishOwnerMap(stored) {
  const dest = safeDestination(join(AGENTS_ROOT, ...stored.sender.split('/'), 'notes', 'area-handoffs', `${stored.operation_id}.md`)), bytes = ownerBytes(stored, dest);
  if (existsSync(dest)) {
    if (!readFileSync(dest).equals(bytes)) invalid('owner-map destination belongs to different data.');
    commitCell(stored.sender, `area handoff: ${stored.operation_id} owner map`); // retry must persist even when the destination already exists
    return;
  }
  mkdirSync(dirname(dest), { recursive: true }); const temp = `${dest}.${randomUUID()}.tmp`; let owned = false;
  try { writeFileSync(temp, bytes, { flag: 'wx' }); owned = true; linkSync(temp, dest); } catch (error) { invalid(`owner-map publication failed exclusively: ${error.message}`); } finally { if (owned) try { unlinkSync(temp); } catch {} }
  commitCell(stored.sender, `area handoff: ${stored.operation_id} owner map`);
}
