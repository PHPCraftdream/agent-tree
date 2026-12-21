// Owner-authorized update of bounded portable responsibility fields.
import { args, die, assertValidAddress } from '../../foundation/state.js';
import { readMeta, updateMeta } from '../../coordination/meta.js';
import { writeNodeProfile } from '../profile-export.js';
import { readProfileFileAt, profileKindLabel } from './profile-store.js';
import { parsePortableList, validatePortableFields } from './profile-schema.js';
import { emitJson, jsonRequested } from '../../views/json.js';

export function cmdProfileUpdate({ parsedArgs = args, output = console.log, root, update = writeNodeProfile } = {}) {
  const address = parsedArgs._[1];
  if (parsedArgs._[0] !== 'update' || !address || parsedArgs._[2] !== undefined) {
    die('Usage: profile update <address> --competencies "a; b" --boundaries "c; d" [--json].', 1);
  }
  assertValidAddress(address);
  if (parsedArgs.competencies === undefined || parsedArgs.boundaries === undefined) {
    die('profile update requires both --competencies and --boundaries; use an empty value to clear either list.', 1);
  }
  const fields = validatePortableFields(
    parsePortableList(parsedArgs.competencies, 'competencies'),
    parsePortableList(parsedArgs.boundaries, 'boundaries'),
  );
  const passport = readMeta(address);
  if (!passport) die(`Agent "${address}" not found.`, 3);
  if (passport.state !== 'live') die(`Agent "${address}" is not active; portable profile update refused.`, 6);
  const stored = readProfileFileAt(address, { root });
  const label = stored ? profileKindLabel(stored.kind) : 'node.json';
  const currentProfile = stored?.profile ?? null;
  if (!currentProfile) die(`Agent "${address}" has no portable node profile; explicitly export profiles before updating responsibility fields.`, 1);
  const freshPassport = readMeta(address);
  if (!freshPassport || freshPassport.state !== 'live') die(`Agent "${address}" is no longer active; portable profile update refused.`, 6);
  if (passport.node_id && passport.node_id.toLowerCase() !== currentProfile.id.toLowerCase()) {
    die(`Agent "${address}" passport identity conflicts with ${label}; no files changed.`, 1);
  }
  if (passport.role !== currentProfile.role
    || JSON.stringify(passport.competencies ?? []) !== JSON.stringify(currentProfile.competencies ?? [])
    || JSON.stringify(passport.boundaries ?? []) !== JSON.stringify(currentProfile.boundaries ?? [])) {
    die(`Agent "${address}" passport fields conflict with ${label}; no files changed.`, 1);
  }
  if (freshPassport.role !== currentProfile.role
    || JSON.stringify(freshPassport.competencies ?? []) !== JSON.stringify(currentProfile.competencies ?? [])
    || JSON.stringify(freshPassport.boundaries ?? []) !== JSON.stringify(currentProfile.boundaries ?? [])) { /* node:coverage ignore next 2 */ // re-read guard against a concurrent writer
    die(`Agent "${address}" passport fields changed during portable profile update; inspect state.`, 1);
  }
  if (!freshPassport.node_id) freshPassport.node_id = currentProfile.id;
  const profile = update(address, { ...freshPassport, ...fields }, { root, updateContent: true });
  if (profile.id.toLowerCase() !== currentProfile.id.toLowerCase() || profile.role !== currentProfile.role) {
    die(`Agent "${address}" profile identity changed during update; inspect state before retrying.`, 1);
  }
  const newPassport = updateMeta(address, (fresh) => {
    if (fresh.state !== 'live' || fresh.role !== profile.role
      || JSON.stringify(fresh.competencies ?? []) !== JSON.stringify(currentProfile.competencies ?? [])
      || JSON.stringify(fresh.boundaries ?? []) !== JSON.stringify(currentProfile.boundaries ?? [])) {
      die(`Agent "${address}" passport fields changed during portable profile update; inspect state.`, 1);
    }
    if (fresh.node_id && fresh.node_id.toLowerCase() !== profile.id.toLowerCase()) {
      die(`Agent "${address}" passport identity conflicts with ${label}; no files changed.`, 1);
    }
    fresh.node_id ??= profile.id;
    fresh.competencies = fields.competencies;
    fresh.boundaries = fields.boundaries;
  });
  if (newPassport.node_id.toLowerCase() !== profile.id.toLowerCase()
    || newPassport.role !== profile.role
    || JSON.stringify(newPassport.competencies ?? []) !== JSON.stringify(fields.competencies)
    || JSON.stringify(newPassport.boundaries ?? []) !== JSON.stringify(fields.boundaries)) { /* node:coverage ignore next 2 */ // defence in depth: updateMeta has just written these values
    die(`Agent "${address}" passport changed during portable profile update; inspect ${label} and passport before retrying.`, 1);
  }
  const result = {
    address,
    status: 'updated',
    competencies_count: profile.competencies?.length ?? 0,
    boundaries_count: profile.boundaries?.length ?? 0,
  };
  if (jsonRequested(parsedArgs)) emitJson(result);
  else output(`Updated portable specialist profile for ${address} (${result.competencies_count} competencies, ${result.boundaries_count} boundaries).`);
  return result;
}
