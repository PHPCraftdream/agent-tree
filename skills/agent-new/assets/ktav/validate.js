// Schema validation for parsed Ktav documents.
export class KtavValidationError extends Error {
  constructor(code, path, message) {
    super(message);
    this.name = 'KtavValidationError';
    this.code = code;
    this.path = path;
  }
}

function describeValue(value) {
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function fail(code, path, message) {
  const where = path.length > 0 ? `${path.join('.')}: ` : '';
  throw new KtavValidationError(code, path, `${where}${message}`);
}

function checkBounds(value, schema, path) {
  if (schema.min !== undefined && value < schema.min) {
    fail('range', path, `must be >= ${schema.min}`);
  }
  if (schema.max !== undefined && value > schema.max) {
    fail('range', path, `must be <= ${schema.max}`);
  }
}

export function validateKtav(value, schema, path = []) {
  if (schema === null || typeof schema !== 'object' || typeof schema.type !== 'string') {
    fail('schema', path, 'schema node requires a string type');
  }
  if (value === null) {
    if (schema.nullable === true) return value;
    fail('type', path, 'expected a non-null value');
  }
  switch (schema.type) {
    case 'any':
      return value;
    case 'string': {
      if (typeof value !== 'string') {
        fail('type', path, `expected string, got ${describeValue(value)}`);
      }
      const length = [...value].length;
      if (schema.minLength !== undefined && length < schema.minLength) {
        fail('range', path, `string length must be >= ${schema.minLength}`);
      }
      if (schema.maxLength !== undefined && length > schema.maxLength) {
        fail('range', path, `string length must be <= ${schema.maxLength}`);
      }
      if (schema.oneOf !== undefined && !schema.oneOf.includes(value)) {
        fail('enum', path, `must be one of: ${schema.oneOf.join(', ')}`);
      }
      return value;
    }
    case 'boolean':
      if (typeof value !== 'boolean') {
        fail('type', path, `expected boolean, got ${describeValue(value)}`);
      }
      return value;
    case 'integer':
      if (!(typeof value === 'bigint' || Number.isInteger(value))) {
        fail('type', path, `expected integer, got ${describeValue(value)}`);
      }
      checkBounds(value, schema, path);
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail('type', path, `expected finite number, got ${describeValue(value)}`);
      }
      checkBounds(value, schema, path);
      return value;
    case 'array': {
      if (!Array.isArray(value)) {
        fail('type', path, `expected array, got ${describeValue(value)}`);
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        fail('range', path, `array length must be >= ${schema.minItems}`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        fail('range', path, `array length must be <= ${schema.maxItems}`);
      }
      if (schema.items !== undefined) {
        value.forEach((item, index) => validateKtav(item, schema.items, [...path, index]));
      }
      return value;
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('type', path, `expected object, got ${describeValue(value)}`);
      }
      const fields = schema.fields ?? {};
      for (const key of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          fail('missing_field', [...path, key], 'required field is missing');
        }
      }
      for (const key of Object.keys(value)) {
        const nextPath = [...path, key];
        if (Object.prototype.hasOwnProperty.call(fields, key)) {
          validateKtav(value[key], fields[key], nextPath);
        } else if (schema.additional === false) {
          fail('unknown_field', nextPath, 'unknown parameter');
        } else if (schema.additional !== undefined) {
          validateKtav(value[key], schema.additional, nextPath);
        } else {
          fail('unknown_field', nextPath, 'unknown parameter');
        }
      }
      return value;
    }
    default:
      return fail('schema', path, `unknown schema type "${schema.type}"`);
  }
}
