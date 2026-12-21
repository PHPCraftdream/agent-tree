// Pure Ktav profile: schema, parse, and serialize for agent.ktav documents.
// No filesystem access; errors are refusals (die), never silent drops.
import { parseKtav, serializeKtav, validateKtav } from '../../../ktav/index.js';
import { die } from '../../foundation/state/errors.js';
import { readPortableProfile } from './profile-schema.js';

export const PROFILE_KTAV_SCHEMA = {
  type: 'object',
  required: ['schema_version', 'id', 'role', 'state'],
  fields: {
    schema_version: { type: 'integer', min: 1, max: 2 },
    id: { type: 'string', minLength: 1 },
    role: { type: 'string', minLength: 1 },
    state: { type: 'string', oneOf: ['active', 'retired'] },
    competencies: { type: 'array', items: { type: 'string' } },
    boundaries: { type: 'array', items: { type: 'string' } },
  },
};

export function parseProfileKtav(source, where) {
  let value;
  try {
    value = parseKtav(source, { strict: true, schema: PROFILE_KTAV_SCHEMA });
  } catch (error) {
    die(`Invalid Ktav profile in ${where}: ${error.message}`, 1);
  }
  return readPortableProfile(value, where, 'agent.ktav');
}

export function serializeProfileObject(profile, where = 'agent.ktav') {
  try {
    validateKtav(profile, PROFILE_KTAV_SCHEMA);
    readPortableProfile(profile, where, 'agent.ktav');
    return serializeKtav(profile);
  } catch (error) {
    die(`Invalid Ktav profile for ${where}: ${error.message}`, 1);
  }
}
