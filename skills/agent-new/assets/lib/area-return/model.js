// Pure model layer for `area return` (#47): validation, plan normalization and
// the portable owner-map bytes. No filesystem access, no side effects — the
// store (store.js) and the read-only scanner (scan.js) build on this.
import { createHash } from 'node:crypto';
import { assertValidAddress, unsafeSegmentReason, die } from '../foundation/state.js';
import { parentAddress } from '../coordination/meta.js';
import { safeAddress } from '../foundation/backend-call/result-projections.js';

export const RETURN_SCHEMA_VERSION = 1;
export const MAX_RETURN_NOTES = 7;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const PLAN_KEYS = ['operation_id', 'specialist', 'parent', 'topic', 'selected_notes'];

export function invalid(message) { die(`Invalid area return: ${message}`, 1); }
export function opId(value) { if (typeof value !== 'string' || !UUID.test(value)) invalid('operation ID must be a lowercase UUID v4.'); return value; }
export function notePath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || /^[a-z]:/i.test(value) || /[:%?#]/.test(value)
    || value.split('/').some((part) => !part || part === '.' || part === '..' || unsafeSegmentReason(part))) {
    invalid('notes must use safe relative paths under notes/.');
  }
  return value;
}
export function plainText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || CONTROL.test(value)) {
    invalid(`${label} must be trimmed text of at most ${max} characters.`);
  }
  return value;
}
function exact(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object.`);
  const got = Object.keys(value).sort(), want = [...keys].sort();
  if (got.length !== want.length || got.some((key, index) => key !== want[index])) invalid(`${label} has missing or unknown fields.`);
}
export function normalizeReturnPlan(input) {
  exact(input, PLAN_KEYS, 'plan');
  if (!Array.isArray(input.selected_notes) || input.selected_notes.length > MAX_RETURN_NOTES) {
    invalid(`selected_notes may contain at most ${MAX_RETURN_NOTES} entries.`);
  }
  const sources = new Set(), destinations = new Set();
  const notes = input.selected_notes.map((entry, index) => {
    exact(entry, ['path', 'sha256', 'destination'], `selected_notes[${index}]`);
    const path = notePath(entry.path);
    if (typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)) invalid(`selected note ${path} must carry a sha256 hex digest.`);
    if (entry.destination !== null) notePath(entry.destination);
    const folded = path.normalize('NFC').toLowerCase();
    if (sources.has(folded)) invalid(`duplicate selected note ${path}.`);
    sources.add(folded);
    if (entry.destination !== null) {
      const destFolded = entry.destination.normalize('NFC').toLowerCase();
      if (destinations.has(destFolded)) invalid(`duplicate return destination ${entry.destination}.`);
      destinations.add(destFolded);
    }
    return { path, sha256: entry.sha256, destination: entry.destination };
  });
  const specialist = input.specialist, parent = input.parent;
  if (typeof specialist !== 'string' || !specialist) invalid('specialist and parent must be addresses.');
  if (typeof parent !== 'string' || !parent) invalid('specialist and parent must be addresses.');
  assertValidAddress(specialist); assertValidAddress(parent);
  if (parent !== parentAddress(specialist)) invalid('parent must be the direct parent of the specialist.');
  return { operation_id: opId(input.operation_id), specialist, parent,
    topic: plainText(input.topic, 'topic', 200), selected_notes: notes };
}
export function storedPlan(stored) {
  return normalizeReturnPlan({ operation_id: stored.operation_id, specialist: stored.specialist,
    parent: stored.parent, topic: stored.topic, selected_notes: stored.selected_notes });
}

export function normalizeRequestInput({ operation, address, notes = [], to = null, topic = undefined, onConflict = 'fail', resolve = new Map() }) {
  const id = opId(operation);
  assertValidAddress(address);
  if (to !== null) assertValidAddress(to);
  if (!['fail', 'skip'].includes(onConflict)) invalid('conflict policy must be fail or skip.');
  if (!(resolve instanceof Map)) invalid('conflict resolution must be a Map.');
  const selected = notes.map((note) => notePath(note));
  for (const [key, value] of resolve) {
    if (!selected.includes(key)) invalid('conflict resolution names an unselected note.');
    if (value?.action === 'skip') continue;
    if (value?.action !== 'path' || typeof value.destination !== 'string') invalid('conflict resolution must skip or rename a note.');
    notePath(value.destination);
  }
  const topicChecked = topic === undefined ? undefined : plainText(topic, 'topic', 200);
  return { id, address, selected, to, topic: topicChecked, onConflict, resolve };
}

// An existing manifest matches the re-issued request exactly, or it conflicts.
export function requestMatches(stored, req) {
  const plan = storedPlan(stored);
  if (plan.specialist !== req.address || (req.to !== null && req.to !== plan.parent)) return false;
  if (plan.selected_notes.length !== req.selected.length) return false;
  for (let i = 0; i < plan.selected_notes.length; i++) {
    const note = plan.selected_notes[i];
    if (note.path !== req.selected[i]) return false;
    const res = req.resolve.get(note.path);
    if (res?.action === 'skip') { if (note.destination !== null) return false; }
    else if (res?.action === 'path') { if (note.destination !== res.destination) return false; }
    else if (!(note.destination === note.path || (req.onConflict === 'skip' && note.destination === null))) return false;
  }
  if (req.topic !== undefined && plan.topic !== req.topic) return false;
  return true;
}

export function returnPlanSha256(plan) { return createHash('sha256').update(Buffer.from(JSON.stringify(plan), 'utf8')).digest('hex'); }
export function validIdentity(value, addr) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'address,role,token'
    && value.address === addr && typeof value.role === 'string' && !!value.role && value.role.length <= 1000
    && typeof value.token === 'string' && !!value.token && value.token.length <= 200 && !CONTROL.test(value.token);
}
export function sameIdentity(a, b) {
  return !!a && !!b && a.address === b.address && a.role === b.role && a.token === b.token;
}
export function markdownText(value) {
  const special = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '.', '!', '|', '>', '~']);
  return Array.from(value, (char) => { const code = char.codePointAt(0); return code < 32 || code === 127 ? `\\u${code.toString(16).padStart(4, '0')}` : special.has(char) ? `\\${char}` : char; }).join('');
}
export function agentLink(address) { return `agent:${address.split('/').map(encodeURIComponent).join('/')}`; }
export function decodeAgentLink(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('agent:')) return null;
  const parts = [];
  for (const segment of raw.slice(6).split('/')) {
    try { parts.push(decodeURIComponent(segment)); } catch { return null; }
  }
  const address = parts.join('/');
  return safeAddress(address) ? address : null;
}
export function encodeNotePath(path) { return path.split('/').map(encodeURIComponent).join('/'); }
// Never throws: null on a malformed escape or an unsafe decoded path.
export function decodeNotePath(encoded) {
  if (typeof encoded !== 'string') return null;
  const parts = [];
  for (const segment of encoded.split('/')) {
    try { parts.push(decodeURIComponent(segment)); } catch { return null; }
  }
  try { return notePath(parts.join('/')); } catch { return null; }
}
export function ownerMapBytes(plan) {
  const lines = plan.selected_notes.filter((note) => note.destination !== null)
    .map((note) => `- ${encodeNotePath(note.destination)} ${note.sha256}`);
  const body = `# Area owner: ${markdownText(plan.topic)}\n\n`
    + `Owner: [${markdownText(plan.parent)}](${agentLink(plan.parent)})\n`
    + `Former specialist: [${markdownText(plan.specialist)}](${agentLink(plan.specialist)})\n`
    + `Returned notes:\n${lines.join('\n')}\n`;
  return Buffer.from(`<!-- area-return:${plan.operation_id}:${returnPlanSha256(plan)} -->\n${body}`);
}
// Portable owner-map parser: null when the text is not a return map at all,
// { invalid: true } for a damaged/partial one, otherwise the decoded record.
export function parseReturnMap(bytes) {
  if (bytes === null || bytes === undefined) return null;
  const text = String(bytes);
  if (!text.includes('<!-- area-return:')) return null;
  const marker = text.match(/^<!-- area-return:([0-9a-f-]{36}):([0-9a-f]{64}) -->\r?$/m);
  if (!marker || !UUID.test(marker[1])) return { invalid: true };
  const owner = text.match(/^Owner: \[(?:\\.|[^\\\]\r\n])*\]\((agent:[^)\s]+)\)\r?$/m);
  const former = text.match(/^Former specialist: \[(?:\\.|[^\\\]\r\n])*\]\((agent:[^)\s]+)\)\r?$/m);
  const parent = owner ? decodeAgentLink(owner[1]) : null;
  const specialist = former ? decodeAgentLink(former[1]) : null;
  if (!parent || !specialist) return { invalid: true };
  const notesLine = text.match(/^Returned notes:\r?$/m);
  const notes = [];
  if (notesLine) {
    const seen = new Set();
    for (const line of text.slice(text.indexOf(notesLine[0]) + notesLine[0].length).split('\n')) {
      if (!line.trim()) continue;
      const entry = line.match(/^- (\S+) ([0-9a-f]{64})$/);
      if (!entry) return { invalid: true };
      const path = decodeNotePath(entry[1]);
      if (!path) return { invalid: true };
      const folded = path.normalize('NFC').toLowerCase();
      if (seen.has(folded)) return { invalid: true };
      seen.add(folded);
      notes.push({ path, sha256: entry[2] });
    }
  }
  return { id: marker[1], planSha256: marker[2], parent, specialist, notes };
}
