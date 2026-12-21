import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KtavError, KtavValidationError, formatKtav, parseKtav, serializeKtav, validateKtav,
} from '../../../../../../skills/agent-new/assets/ktav/index.js';

test('parse and serialize Ktav with typed scalars, big integers and error paths', () => {
  const source = [
    '## leading comment',
    'port: 8080',
    'ratio: 0.5',
    'enabled: true',
    'missing: null',
    'big: 9007199254740993',
    'safe: 9007199254740991',
    'min: -9223372036854775808',
    'over: 9223372036854775808',
    'text: hello world',
    '',
  ].join('\n');
  const value = parseKtav(source);
  assert.deepEqual(value, {
    port: 8080,
    ratio: 0.5,
    enabled: true,
    missing: null,
    big: 9007199254740993n,
    safe: 9007199254740991,
    min: -9223372036854775808n,
    over: '9223372036854775808',
    text: 'hello world',
  });
  assert.equal(serializeKtav({ port: 8080, big: 9007199254740993n }), 'port: 8080\nbig: 9007199254740993\n');
  assert.throws(() => serializeKtav(5), KtavError);
  assert.throws(() => parseKtav(Buffer.from('a: 1')), /Ktav source must be a string/);
  assert.throws(() => formatKtav(Buffer.from('a: 1')), /Ktav source must be a string/);
});

test('comments, multiline strings, dotted keys and format behavior stay explicit', () => {
  const source = [
    '## leading',
    'a.b: 1',
    'a.c: 2',
    '"a.b": 3',
    'escaped\\.dot: 4',
    'stripped: (',
    '    first',
    '      second',
    ')',
    'verbatim: ((',
    'line one',
    '## not a comment',
    '  line two',
    '))',
    '',
  ].join('\n');
  const parsed = parseKtav(source);
  assert.deepEqual(parsed, {
    a: { b: 1, c: 2 },
    'a.b': 3,
    'escaped.dot': 4,
    stripped: 'first\n  second',
    verbatim: 'line one\n## not a comment\n  line two',
  });
  const formatted = formatKtav('## header\n\n\n\nport:   8080\n');
  assert.ok(formatted.includes('## header'));
  assert.equal(formatted.includes('\n\n\n'), false);
  assert.equal(formatKtav(formatted), formatted);
  const withoutComments = serializeKtav(parseKtav('## keep\nport:   8080\n'));
  assert.equal(withoutComments.includes('## keep'), false);
  assert.equal(withoutComments, 'port: 8080\n');
});

test('strict mode and schema validation reject lossy scalars, duplicates, types, ranges and unknown fields', () => {
  assert.deepEqual(parseKtav('a: +1\n'), { a: 1 });
  assert.throws(() => parseKtav('a: +1\n', { strict: true }), (error) => (
    error instanceof KtavError && error.error === 'LossyScalar'
  ));
  assert.throws(() => parseKtav('a: 1\na: 2\n'), (error) => (
    error instanceof KtavError && error.error === 'DuplicateKey' && error.path?.[0] === 'a'
  ));
  assert.throws(() => parseKtav('a: 1\na.b: 2\n'), (error) => (
    error instanceof KtavError && error.error === 'KeyPathConflict'
  ));
  const schema = {
    type: 'object',
    required: ['name', 'count'],
    fields: {
      name: { type: 'string', minLength: 1, maxLength: 4, oneOf: ['ok', 'good'] },
      count: { type: 'integer', min: 0, max: 10 },
      ratio: { type: 'number', min: 0, max: 1 },
      tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 },
      extra: { type: 'boolean', nullable: true },
    },
  };
  assert.deepEqual(
    parseKtav('name: ok\ncount: 3\nratio: 0.5\ntags: [a]\nextra: null\n', { schema }),
    { name: 'ok', count: 3, ratio: 0.5, tags: ['a'], extra: null },
  );
  assert.throws(() => parseKtav('name: ok\n', { schema }), (error) => (
    error instanceof KtavValidationError && error.code === 'missing_field' && error.path[0] === 'count'
  ));
  assert.throws(() => parseKtav('name: bad\ncount: 3\n', { schema }), (error) => error.code === 'enum');
  assert.throws(() => parseKtav('name: toolong\ncount: 3\n', { schema }), (error) => error.code === 'range');
  assert.throws(() => parseKtav('name: ok\ncount: -1\n', { schema }), (error) => (
    error.code === 'range' && error.path.join('.') === 'count'
  ));
  assert.throws(() => parseKtav('name: ok\ncount: 3\nunknown: 1\n', { schema }), (error) => error.code === 'unknown_field');
  assert.throws(() => parseKtav('name: ok\ncount: 3\nratio: 2\n', { schema }), (error) => error.code === 'range');
});

test('validateKtav covers every schema type and refusal code', () => {
  assert.equal(validateKtav('x', { type: 'any' }), 'x');
  assert.equal(validateKtav(null, { type: 'string', nullable: true }), null);
  assert.throws(() => validateKtav(null, { type: 'string' }), (error) => error.code === 'type');
  assert.equal(validateKtav(true, { type: 'boolean' }), true);
  assert.throws(() => validateKtav(1, { type: 'boolean' }), (error) => error.code === 'type');
  assert.equal(validateKtav('ok', { type: 'string' }), 'ok');
  assert.throws(() => validateKtav(1, { type: 'string' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav('', { type: 'string', minLength: 1 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav('long', { type: 'string', maxLength: 2 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav('b', { type: 'string', oneOf: ['a'] }), (error) => error.code === 'enum');
  assert.equal(validateKtav(3, { type: 'integer' }), 3);
  assert.equal(validateKtav(3n, { type: 'integer', min: 1, max: 4 }), 3n);
  assert.throws(() => validateKtav(1.5, { type: 'integer' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav(-1, { type: 'integer', min: 0 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav(11, { type: 'integer', max: 10 }), (error) => error.code === 'range');
  assert.equal(validateKtav(0.5, { type: 'number', min: 0, max: 1 }), 0.5);
  assert.throws(() => validateKtav(Infinity, { type: 'number' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav(NaN, { type: 'number' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav(1.5, { type: 'number', max: 1 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav(0.25, { type: 'number', min: 0.5 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav(2, { type: 'number', max: 1 }), (error) => error.code === 'range');
  assert.equal(validateKtav(2, { type: 'number', min: 0.5, max: 2.5 }), 2);
  assert.equal(validateKtav(2n, { type: 'integer', min: 0.5, max: 2.5 }), 2n);
  assert.throws(() => validateKtav(2, { type: 'number', min: 2.5 }), (error) => (
    error instanceof KtavValidationError && error.code === 'range'
  ));
  assert.throws(() => validateKtav(3, { type: 'number', max: 2.5 }), (error) => (
    error instanceof KtavValidationError && error.code === 'range'
  ));
  assert.throws(() => validateKtav(3n, { type: 'integer', max: 2.5 }), (error) => (
    error instanceof KtavValidationError && error.code === 'range'
  ));
  assert.deepEqual(
    validateKtav([1, 2], { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 2 }),
    [1, 2],
  );
  assert.throws(() => validateKtav('x', { type: 'array' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav([], { type: 'array', minItems: 1 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav([1, 2], { type: 'array', maxItems: 1 }), (error) => error.code === 'range');
  assert.throws(() => validateKtav(['x'], { type: 'array', items: { type: 'integer' } }), (error) => error.code === 'type');
  const nested = { type: 'object', required: ['a'], fields: { a: { type: 'object', fields: { b: { type: 'integer' } } } } };
  assert.equal(validateKtav({ a: { b: 1 } }, nested).a.b, 1);
  assert.throws(() => validateKtav([], { type: 'object' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav('x', { type: 'object' }), (error) => error.code === 'type');
  assert.throws(() => validateKtav({}, nested), (error) => error.code === 'missing_field' && error.path[0] === 'a');
  assert.throws(() => validateKtav({ a: { b: 'x' } }, nested), (error) => (
    error.code === 'type' && error.path.join('.') === 'a.b' && error.message.includes('a.b')
  ));
  assert.throws(() => validateKtav({ a: { b: 1 }, extra: 1 }, nested), (error) => error.code === 'unknown_field');
  assert.throws(() => validateKtav({ a: { b: 1 }, extra: 1 }, { ...nested, additional: false }), (error) => (
    error.code === 'unknown_field'
  ));
  const mapSchema = { type: 'object', additional: { type: 'integer' } };
  assert.deepEqual(validateKtav({ one: 1 }, mapSchema), { one: 1 });
  assert.throws(() => validateKtav({ one: 'x' }, mapSchema), (error) => (
    error.code === 'type' && error.path[0] === 'one'
  ));
  assert.throws(() => validateKtav(1, {}), (error) => error.code === 'schema');
  assert.throws(() => validateKtav(1, { type: 'nope' }), (error) => error.code === 'schema');
});
