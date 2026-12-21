// Ktav parse/serialize layer over the vendored @ktav-lang/ktav/pure 0.9.0.
import { loads, loadsStrict, dumps, format } from './vendor/ktav-0.9.0/pure.js';
import { validateKtav } from './validate.js';

export function parseKtav(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('Ktav source must be a string');
  }
  const value = options.strict === true ? loadsStrict(source) : loads(source);
  return options.schema === undefined ? value : validateKtav(value, options.schema);
}

export function serializeKtav(value) {
  return dumps(value);
}

export function formatKtav(source) {
  if (typeof source !== 'string') {
    throw new TypeError('Ktav source must be a string');
  }
  return format(source);
}
