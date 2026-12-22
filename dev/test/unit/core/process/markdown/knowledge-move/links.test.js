// Link rewrite tests for knowledge-move/links.js (§9, #92 chunk 5A): pure
// relative destination splitting, moved-document link recomputation and
// incoming-link recomputation across code fences, comments, code spans,
// reference definitions and inline link tails. No fs or network access.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  rewriteMovedDocumentLinks, rewriteIncomingLinks, splitRelativeDestination,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/links.js';
import { docContent, ID_A, ID_B, ID_C, ID_D } from './fixtures.js';

const FROM = '.agents/alpha/notes/x.md';
const TO = '.agents/beta/notes/x.md';

// Asserts the metadata block is intact and returns the result with the body alone.
function bodyResult(content, body, result) {
  const prefix = content.slice(0, content.length - body.length);
  assert.ok(result.content.startsWith(prefix), 'metadata block must stay intact');
  return { ...result, content: result.content.slice(prefix.length) };
}

function moved(body, from = FROM, to = TO) {
  const content = docContent({ id: ID_A, key: 'x', body });
  return bodyResult(content, body, rewriteMovedDocumentLinks(content, from, to));
}

function incoming(body, docPath, from = FROM, to = TO) {
  const content = docContent({ id: ID_B, key: 'g', body });
  return bodyResult(content, body, rewriteIncomingLinks(content, docPath, from, to));
}

test('splitRelativeDestination rejects empty, fragment, query, absolute, scheme, backslash and control destinations', () => {
  for (const bad of ['', '#frag', '?q=1', '/abs', '//host/x', 'https://x', 'mailto:a', 'a\\b', 'a\u0001b']) {
    assert.equal(splitRelativeDestination(bad), null, bad);
  }
});

test('splitRelativeDestination splits pathPart and suffix including ? before #', () => {
  assert.deepEqual(splitRelativeDestination('a/b.md#sec'), { pathPart: 'a/b.md', suffix: '#sec' });
  assert.deepEqual(splitRelativeDestination('a/b.md'), { pathPart: 'a/b.md', suffix: '' });
  assert.deepEqual(splitRelativeDestination('a/b?q#f'), { pathPart: 'a/b', suffix: '?q#f' });
  assert.deepEqual(splitRelativeDestination('a/b#f?q'), { pathPart: 'a/b', suffix: '#f?q' });
});

test('rewriteMovedDocumentLinks recomputes equal-depth area links and reports rewrites', () => {
  const result = moved('[d](../decisions/d.md)\n');
  assert.equal(result.changed, true);
  assert.equal(result.content, '[d](../../alpha/decisions/d.md)\n');
  assert.deepEqual(result.rewrites, [{ from: '../decisions/d.md', to: '../../alpha/decisions/d.md' }]);
  assert.deepEqual(result.unsupported, []);
});

test('rewriteMovedDocumentLinks handles deeper destination directory', () => {
  const result = moved('[d](../decisions/d.md)\n', FROM, '.agents/alpha/notes/sub/x.md');
  assert.equal(result.content, '[d](../../decisions/d.md)\n');
  assert.deepEqual(result.rewrites, [{ from: '../decisions/d.md', to: '../../decisions/d.md' }]);
});

test('rewriteMovedDocumentLinks skips links whose rendered destination is unchanged', () => {
  const body = '[d](../../decisions/d.md)\n';
  const result = moved(body, '.agents/a/notes/x.md', '.agents/b/notes/x.md');
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
  assert.deepEqual(result.rewrites, []);
});

test('rewriteMovedDocumentLinks rewrites a self link when depth differs', () => {
  const result = moved('[self](../sub/x.md)\n', '.agents/alpha/notes/sub/x.md', '.agents/beta/notes/sub/x.md');
  assert.equal(result.content, '[self](x.md)\n');
  assert.deepEqual(result.rewrites, [{ from: '../sub/x.md', to: 'x.md' }]);
});

test('rewriteMovedDocumentLinks preserves query and fragment suffixes', () => {
  const result = moved('[d](../decisions/d.md#section?x=1)\n[e](../decisions/d.md?query)\n');
  assert.equal(result.content, '[d](../../alpha/decisions/d.md#section?x=1)\n[e](../../alpha/decisions/d.md?query)\n');
});

test('rewriteMovedDocumentLinks keeps angle destinations angle-wrapped without extra brackets', () => {
  const result = moved('[d](<../decisions/d.md>)\n');
  assert.equal(result.content, '[d](<../../alpha/decisions/d.md>)\n');
  assert.deepEqual(result.rewrites, [{ from: '../decisions/d.md', to: '../../alpha/decisions/d.md' }]);
});

test('rewriteMovedDocumentLinks wraps bare destinations outside the plain path pattern', () => {
  const result = moved('[d](a,b.md)\n');
  assert.equal(result.content, '[d](<../../alpha/notes/a,b.md>)\n');
});

test('rewriteMovedDocumentLinks reports unrenderable destinations with > and leaves content unchanged', () => {
  const body = '[d](a>b.md)\n';
  const result = moved(body, '.agents/alpha/notes/a>b.md', '.agents/beta/notes/a>b.md');
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
  assert.deepEqual(result.unsupported, [{ destination: 'a>b.md', reason: 'unrenderable_destination' }]);
});

test('rewriteMovedDocumentLinks reports percent-encoded destinations as unsupported', () => {
  const body = '[p](a%20b.md)\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
  assert.deepEqual(result.unsupported, [{ destination: 'a%20b.md', reason: 'percent_encoded_destination' }]);
});

test('rewriteMovedDocumentLinks skips non-relative and empty destinations unchanged', () => {
  const body = [
    '[w](https://example.com/x)',
    '[a](/abs.md)',
    '[f](#frag)',
    '[q](?q)',
    '[m](mailto:x)',
    '[e]()',
    '',
  ].join('\n');
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
  assert.deepEqual(result.rewrites, []);
  assert.deepEqual(result.unsupported, []);
});

test('rewriteMovedDocumentLinks skips fenced code blocks and unclosed fences', () => {
  const body = [
    '```',
    '[d](../decisions/d.md)',
    '```',
    '~~~',
    '[e](../decisions/d.md)',
    '~~~',
    '````',
    '[f](../decisions/d.md)',
    '[after](still fenced)',
    '',
  ].join('\n');
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks resumes rewriting after a closed fence with trailing spaces', () => {
  const body = '```\n[d](../decisions/d.md)\n```   \n[g](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, '```\n[d](../decisions/d.md)\n```   \n[g](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks treats a fence closer with four leading spaces as content', () => {
  const body = '```\n[d](../decisions/d.md)\n    ```\n[g](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks does not treat a fence opener with a backtick info string as a fence', () => {
  const body = '```js `x` [d](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, '```js `x` [d](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks does not close a fence when junk follows the marker', () => {
  const body = '~~~\n[d](../decisions/d.md)\n~~~ junk\n[e](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks skips inline code spans of one and two backticks', () => {
  const body = '`[d](../decisions/d.md)`\n``[d](../decisions/d.md)``\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks treats an unclosed backtick run as literal text', () => {
  const body = 'x ` y [d](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, 'x ` y [d](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks handles four-backtick spans around one-backtick runs', () => {
  const body = 'x ``a`b`` [d](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, 'x ``a`b`` [d](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks resumes after backtick runs adjacent to other runs', () => {
  const body = 'x `a```b [d](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, 'x `a```b [d](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks skips single-line comments and resumes after them', () => {
  const body = '<!-- [d](../decisions/d.md) --> [g](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, '<!-- [d](../decisions/d.md) --> [g](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks skips multi-line comments until the closer', () => {
  const body = '<!--\n[d](../decisions/d.md)\n--> [g](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, '<!--\n[d](../decisions/d.md)\n--> [g](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks skips the rest of a line after an unterminated comment opener', () => {
  const body = '<!-- [d](../decisions/d.md)\nstill inside\n-->\n[g](../decisions/d.md)\n';
  const result = moved(body);
  assert.equal(result.content, '<!-- [d](../decisions/d.md)\nstill inside\n-->\n[g](../../alpha/decisions/d.md)\n');
});

test('rewriteMovedDocumentLinks rewrites bare reference definitions with a title', () => {
  const result = moved('[lbl]: ../decisions/d.md "title"\n');
  assert.equal(result.content, '[lbl]: ../../alpha/decisions/d.md "title"\n');
  assert.deepEqual(result.rewrites, [{ from: '../decisions/d.md', to: '../../alpha/decisions/d.md' }]);
});

test('rewriteMovedDocumentLinks rewrites angle reference definitions with single-quoted title', () => {
  const result = moved("[lbl]: <../decisions/d.md> 'title'\n");
  assert.equal(result.content, "[lbl]: <../../alpha/decisions/d.md> 'title'\n");
  assert.deepEqual(result.rewrites, [{ from: '../decisions/d.md', to: '../../alpha/decisions/d.md' }]);
});

test('rewriteMovedDocumentLinks rewrites reference definitions without and with parenthesised titles', () => {
  const plain = moved('[lbl]: ../decisions/d.md\n');
  assert.equal(plain.content, '[lbl]: ../../alpha/decisions/d.md\n');
  const paren = moved('[lbl]: ../decisions/d.md (title)\n');
  assert.equal(paren.content, '[lbl]: ../../alpha/decisions/d.md (title)\n');
});

test('rewriteMovedDocumentLinks treats malformed definition lines as inline text', () => {
  const body = '[lbl]:\n[lbl]: <broken\n[lbl]: ../x.md trailing junk\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks skips definitions inside fenced code', () => {
  const body = '```\n[lbl]: ../decisions/d.md\n```\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks parses plain, angle, quoted and parenthesised inline link tails', () => {
  const result = moved([
    '[x](notes/a.md)',
    '[x](<notes/a.md>)',
    '[x](notes/a.md "t")',
    "[x](<notes/a.md> 't')",
    '[x](notes/a.md (t))',
  ].join('\n') + '\n');
  assert.equal(result.content, [
    '[x](../../alpha/notes/notes/a.md)',
    '[x](<../../alpha/notes/notes/a.md>)',
    '[x](../../alpha/notes/notes/a.md "t")',
    "[x](<../../alpha/notes/notes/a.md> 't')",
    '[x](../../alpha/notes/notes/a.md (t))',
  ].join('\n') + '\n');
});

test('rewriteMovedDocumentLinks leaves malformed inline links untouched', () => {
  const body = '[x](a b)\n[x](<a)\n[x](a\n[x](a "unterminated)\n';
  const result = moved(body);
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
});

test('rewriteMovedDocumentLinks scans a final line without a trailing newline', () => {
  const result = moved('no trailing newline [d](../decisions/d.md)');
  assert.equal(result.content, 'no trailing newline [d](../../alpha/decisions/d.md)');
});

test('rewriteMovedDocumentLinks applies multiple replacements in reverse order', () => {
  const result = moved('[d](../decisions/d.md)\n[e](../decisions/d.md)\n');
  assert.equal(result.content, '[d](../../alpha/decisions/d.md)\n[e](../../alpha/decisions/d.md)\n');
  assert.equal(result.rewrites.length, 2);
});

test('rewriteMovedDocumentLinks renders a directory destination that resolves to the new directory', () => {
  const result = moved('[n](../../b/notes/)\n', '.agents/a/notes/x.md', '.agents/b/notes/x.md');
  assert.equal(result.content, '[n](./)\n');
  assert.deepEqual(result.rewrites, [{ from: '../../b/notes/', to: './' }]);
});

test('rewriteIncomingLinks recomputes cross-area, same-area and destination-area links', () => {
  const cross = incoming('[n](../../alpha/notes/x.md#frag)\n', '.agents/gamma/notes/g.md');
  assert.equal(cross.content, '[n](../../beta/notes/x.md#frag)\n');
  assert.deepEqual(cross.rewrites, [{ from: '../../alpha/notes/x.md#frag', to: '../../beta/notes/x.md#frag' }]);

  const same = incoming('[n](x.md)\n', '.agents/alpha/notes/y.md');
  assert.equal(same.content, '[n](../../beta/notes/x.md)\n');

  const dest = incoming('[n](../../alpha/notes/x.md)\n', '.agents/beta/notes/y.md');
  assert.equal(dest.content, '[n](x.md)\n');

  const angle = incoming('[n](<../../alpha/notes/x.md>)\n', '.agents/beta/notes/y.md');
  assert.equal(angle.content, '[n](<x.md>)\n');
});

test('rewriteIncomingLinks skips links that do not resolve to the moved path', () => {
  const body = '[o](../../other/notes/x.md)\n[p](../../alpha/notes/x%2Emd)\n[e]()\n';
  const result = incoming(body, '.agents/gamma/notes/g.md');
  assert.equal(result.changed, false);
  assert.equal(result.content, body);
  assert.deepEqual(result.rewrites, []);
});

test('rewriteIncomingLinks keeps the trailing slash of directory links to the moved path', () => {
  const result = incoming('[n](../../alpha/notes/x.md/)\n', '.agents/alpha/notes/y.md');
  assert.equal(result.content, '[n](../../beta/notes/x.md/)\n');
});

test('rewriteIncomingLinks reports unrenderable bare destinations and leaves content unchanged', () => {
  const body = '[n](../../alpha/notes/a>b.md)\n';
  const content = docContent({ id: ID_C, key: 'g', body });
  const result = rewriteIncomingLinks(
    content,
    '.agents/gamma/notes/g.md',
    '.agents/alpha/notes/a>b.md',
    '.agents/beta/notes/a>b.md',
  );
  assert.equal(result.changed, false);
  assert.equal(result.content, content);
  assert.deepEqual(result.unsupported, [{ destination: '../../alpha/notes/a>b.md', reason: 'unrenderable_destination' }]);
});

test('rewriteIncomingLinks reports unrenderable angle destinations', () => {
  const result = rewriteIncomingLinks(
    docContent({ id: ID_D, key: 'g', body: '[n](<a<b.md>)\n' }),
    '.agents/alpha/notes/g.md',
    '.agents/alpha/notes/a<b.md',
    '.agents/beta/notes/a<b.md',
  );
  assert.equal(result.changed, false);
  assert.deepEqual(result.unsupported, [{ destination: 'a<b.md', reason: 'unrenderable_destination' }]);
});

test('rewriteIncomingLinks keeps metadata bytes, BOM and CRLF outside the destination intact', () => {
  const body = '# Body\r\n[x](../../alpha/notes/x.md)\r\n';
  const content = `\uFEFF${docContent({ id: ID_A, key: 'g', body, eol: '\r\n', links: [ID_B] })}`;
  const result = rewriteIncomingLinks(content, '.agents/gamma/notes/g.md', FROM, TO);
  assert.equal(result.changed, true);
  assert.equal(result.content, `\uFEFF${docContent({ id: ID_A, key: 'g', body: '# Body\r\n[x](../../beta/notes/x.md)\r\n', eol: '\r\n', links: [ID_B] })}`);
  const prefix = content.slice(0, content.indexOf('# Body'));
  assert.equal(result.content.startsWith(prefix), true);
});

test('rewrite functions return the identical content string when nothing changed', () => {
  const movedContent = docContent({ id: ID_A, key: 'g', body: '[k](../../alpha/notes/keep.md)\n' });
  const movedResult = rewriteMovedDocumentLinks(movedContent, '.agents/alpha/notes/x.md', TO);
  assert.equal(movedResult.changed, false);
  assert.equal(movedResult.content, movedContent);
  const incomingContent = docContent({ id: ID_B, key: 'g', body: '[k](keep.md)\n' });
  const incomingResult = rewriteIncomingLinks(incomingContent, '.agents/gamma/notes/g.md', FROM, TO);
  assert.equal(incomingResult.changed, false);
  assert.equal(incomingResult.content, incomingContent);
});

test('rewriteIncomingLinks handles legacy documents without a metadata block', () => {
  const content = '# Legacy\n[x](../../alpha/notes/x.md)\n';
  const result = rewriteIncomingLinks(content, '.agents/gamma/notes/legacy.md', FROM, TO);
  assert.equal(result.changed, true);
  assert.equal(result.content, '# Legacy\n[x](../../beta/notes/x.md)\n');
});

test('rewriteIncomingLinks skips code spans and comments around the moved link', () => {
  const body = '`[n](../../alpha/notes/x.md)`\n<!-- [n](../../alpha/notes/x.md) --> [n](../../alpha/notes/x.md)\n';
  const result = incoming(body, '.agents/gamma/notes/g.md');
  assert.equal(result.content, '`[n](../../alpha/notes/x.md)`\n<!-- [n](../../alpha/notes/x.md) --> [n](../../beta/notes/x.md)\n');
});
