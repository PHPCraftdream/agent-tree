// Cold, read-only specialist discovery from portable node.json profiles in caller reach.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENTS_ROOT, args, die, assertValidAddress, existingAddressCollision, resolveCaller } from '../../foundation/state.js';
import { readMeta } from '../../coordination/meta.js';
import { emitJson, jsonRequested } from '../json.js';
import { inSubtree } from '../subtree/scope.js';
import { assertPortableNodeProfilePath } from '../../work/profile-export.js';
import { inspectProfile, parseProfileText, profileKindLabel } from '../../work/profiles/profile-store.js';

const MEMORY_DIRS = new Set(['notes', 'tasks', 'prompts', 'prompt-journal']);
const TOKEN = /[\p{L}\p{N}]+/gu;
const MAX_QUERY_LENGTH = 180;
const compareAddress = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const statPath = (path) => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// Every component of a specialist search path — the tree root, every scope
// ancestor, and every address component — is lstat-validated BEFORE any
// readdir or read: a symlinked or non-directory component anywhere between
// AGENTS_ROOT and the leaf refuses the whole traversal (fail closed), never
// starts enumeration or reads under a potentially linked scope. Returns null
// only for an absent component; link/type violations die.
function realDirectoryAt(root, address) {
  let current = root;
  let info = statPath(current);
  if (info && (info.isSymbolicLink() || !info.isDirectory())) die('Refused linked or non-directory specialist search tree root.', 1);
  if (!info) return null;
  for (const segment of address ? address.split('/') : []) {
    current = join(current, segment);
    info = statPath(current);
    if (info && (info.isSymbolicLink() || !info.isDirectory())) {
      die(`Refused linked or non-directory specialist search path at ${current}.`, 1);
    }
    if (!info) return null;
  }
  return current;
}

function normalizedTokens(value) { return (value.normalize('NFKC').toLowerCase().match(TOKEN) || []); }

function queryTokens(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > MAX_QUERY_LENGTH) {
    die(`Usage: specialist search <area> (1-${MAX_QUERY_LENGTH} characters).`, 1);
  }
  const tokens = [...new Set(normalizedTokens(value))];
  if (!tokens.length) die('Specialist search needs at least one letter or number.', 1);
  return tokens;
}

function fieldMatches(value, query, terms) {
  if (typeof value !== 'string') return false;
  const normalized = value.normalize('NFKC').toLowerCase();
  if (normalized.includes(query.normalize('NFKC').toLowerCase())) return true;
  const available = new Set(normalizedTokens(value));
  return terms.every((term) => available.has(term));
}

function safeProfileAt(root, address) {
  assertValidAddress(address);
  const collision = existingAddressCollision(address);
  if (collision) return null;
  assertPortableNodeProfilePath(root, address);
  const directory = realDirectoryAt(root, address);
  if (!directory) return null;
  const seen = inspectProfile(address, { root, read: false });
  if (seen.state === 'missing') return null;
  if (seen.state === 'conflict') die(`Both node.json and agent.ktav exist at ${address}; refusing to choose a winner.`, 1);
  const label = profileKindLabel(seen.kind);
  if (seen.state === 'unsafe') die(`Refused linked or non-file ${label} at ${address}.`, 1);
  let profile;
  try { profile = parseProfileText(readFileSync(seen.path, 'utf8'), seen.kind, address); }
  catch { die(`Invalid ${label} at ${address}.`, 1); }
  return profile;
}

function listProfileAddresses(root, scope) {
  const addresses = [];
  // Validate the FULL chain from AGENTS_ROOT through every scope component
  // before the first readdir: a linked ancestor scope must be refused, not
  // walked as if it were a real directory.
  const start = realDirectoryAt(root, scope);
  if (!start) return addresses;
  const visit = (directory, address) => {
    if (address) addresses.push(address);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) die(`Refused linked specialist search path below ${address || '(root)'}.`, 1);
      if (!entry.isDirectory()) continue;
      if ((!address && entry.name === '_meta') || (address && MEMORY_DIRS.has(entry.name))) continue;
      const childAddress = address ? `${address}/${entry.name}` : entry.name;
      if (scope && !inSubtree(scope, childAddress)) continue;
      const child = join(directory, entry.name);
      const info = statPath(child);
      if (!info || info.isSymbolicLink()) continue;
      if (!info.isDirectory()) continue;
      visit(child, childAddress);
    }
  };
  visit(start, scope || '');
  return addresses.sort(compareAddress);
}

function explanation(profile, query, terms) {
  const role = fieldMatches(profile.role, query, terms);
  const competencies = profile.schema_version === 2
    ? profile.competencies.flatMap((value, index) => fieldMatches(value, query, terms) ? [index + 1] : []) : [];
  if (!role && !competencies.length) return null;
  const boundaries = profile.schema_version === 2
    ? profile.boundaries.flatMap((value, index) => fieldMatches(value, query, terms) ? [index + 1] : []) : [];
  return { role, competencies, boundaries };
}

// The portable profile alone is NEVER authority: visibility needs a local
// passport for the exact address that is a valid object, live/non-retired,
// carrying the same stable identity as profile.id (case-insensitive, when
// the passport has one) and matching role/state. Any mismatch, missing or
// stale/foreign passport fails closed and the address is excluded.
function visibleProfileState(address, profile) {
  const passport = readMeta(address);
  if (!passport || typeof passport !== 'object' || Array.isArray(passport)) return false;
  if (passport.state !== 'live' && passport.state !== 'active') return false; // non-retired, known-live states only
  if (passport.address !== undefined && passport.address !== address) return false;
  if (passport.role !== profile.role || profile.state !== 'active') return false;
  const identity = passport.node_id ?? passport.id ?? null;
  if (identity !== null
    && (typeof identity !== 'string' || typeof profile.id !== 'string'
      || identity.toLowerCase() !== profile.id.toLowerCase())) return false;
  return true;
}

function renderExplanation(match) {
  const positives = [
    ...(match.explanation.role ? ['role'] : []),
    ...match.explanation.competencies.map((index) => `competency ${index}`),
  ];
  return `${positives.join(', ')} matched${match.explanation.boundaries.length
    ? `; boundary overlap ${match.explanation.boundaries.join(', ')}—review fit` : ''}`;
}

export function specialistSearch({ parsedArgs = args, caller = resolveCaller(), output = console.log } = {}) {
  if (parsedArgs._[0] !== 'search' || parsedArgs._.length < 2) die('Usage: specialist search <area> [--json].', 1);
  const query = parsedArgs._.slice(1).join(' ');
  const terms = queryTokens(query);
  const json = jsonRequested(parsedArgs);
  const scope = caller?.agent ?? null;
  const addresses = listProfileAddresses(AGENTS_ROOT, scope);
  const matches = [];
  for (const address of addresses) {
    const profile = safeProfileAt(AGENTS_ROOT, address);
    if (!profile) continue;
    const why = explanation(profile, query, terms);
    if (!why || !visibleProfileState(address, profile)) continue;
    matches.push({ address, explanation: why });
  }
  const result = {
    scope,
    status: matches.length > 1 ? 'ambiguous' : matches.length === 1 ? 'one_match' : 'no_match',
    selected: null,
    matches,
  };
  if (json) emitJson(result);
  else if (!matches.length) output('No matching active local specialists.');
  else {
    output(`${matches.length} possible specialist${matches.length === 1 ? '' : 's'}; no node selected, created, or woken.`);
    for (const match of matches) output(`${match.address} — ${renderExplanation(match)}`);
  }
  return result;
}
