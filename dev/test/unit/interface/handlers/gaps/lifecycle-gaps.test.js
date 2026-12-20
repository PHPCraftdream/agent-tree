// Unit coverage of small lifecycle refusals and the owner-map publisher that no
// installed-copy e2e run counts: `send` to an unknown agent, `specialist search`
// query bounds, and the area-handoff owner map (publish, retry, foreign data,
// recipient outside the tree).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const project = mkdtempSync(join(tmpdir(), 'agent-tree-lifecycle-gaps-'));
const agents = join(project, '.agents');
mkdirSync(join(agents, '_meta'), { recursive: true });
writeFileSync(join(agents, '_meta', 'config.json'), JSON.stringify({ format_version: 6, prompt_retention: 'local', cell_commits: 'off' }));
process.argv = [process.execPath, 'unit', 'send', '--agents-root', agents];
const lib = '../../../../../../skills/agent-new/assets/lib/';
const { EngineDie } = await import(`${lib}foundation/state.js`);
const { setOutcomeObserver } = await import(`${lib}foundation/backend-call/outcome.js`);
const { cmdSend } = await import(`${lib}lifecycle/wake/commands.js`);
const { specialistSearch } = await import(`${lib}views/cold/specialist.js`);
const { publishOwnerMap } = await import(`${lib}lifecycle/area/handoff-owner-map.js`);

test.after(() => rmSync(project, { recursive: true, force: true }));

function refusal(fn) {
  try { fn(); } catch (error) { assert.ok(error instanceof EngineDie, String(error)); return error; }
  return assert.fail('expected a refusal');
}

test('send to an unknown agent reports an admission refusal and exits 3', () => {
  const events = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  try {
    const error = refusal(() => cmdSend('ghost', 'hello'));
    assert.equal(error.code, 3);
    assert.match(error.message, /Agent "ghost" not found/);
  } finally { restore(); }
  assert.deepEqual(events, [{ type: 'admission_refusal', reason: 'target_not_found' }]);
});

test('specialist search refuses a padded or oversized query', () => {
  const search = (query) => specialistSearch({ parsedArgs: { _: ['search', query] }, caller: null, output: () => {} });
  assert.match(refusal(() => search(' padded')).message, /Usage: specialist search <area>/);
  assert.match(refusal(() => search('x'.repeat(5000))).message, /Usage: specialist search <area>/);
});

const STORED = {
  operation_id: '90000000-0000-4000-8000-000000000001', sender: 'lead', recipient: 'lead/spec',
  topic: 'Search', overview: 'Owns search.', boundaries: ['no writes'], plan_sha256: 'a'.repeat(64),
};
const mapOf = (stored) => join(agents, ...stored.sender.split('/'), 'notes', 'area-handoffs', `${stored.operation_id}.md`);

test('the owner map links the recipient copy, is idempotent on retry and refuses foreign data', () => {
  publishOwnerMap(STORED);
  const first = readFileSync(mapOf(STORED), 'utf8');
  assert.match(first, /^<!-- area-handoff:90000000-0000-4000-8000-000000000001:a{64} -->\n/);
  assert.match(first, /Specialist: \[lead/);
  assert.match(first, /\.handoff\/90000000-0000-4000-8000-000000000001\/\)/);
  publishOwnerMap(STORED);
  assert.equal(readFileSync(mapOf(STORED), 'utf8'), first);
  assert.match(refusal(() => publishOwnerMap({ ...STORED, topic: 'Different' })).message, /belongs to different data/);
});

test('a recipient outside the tree is linked by agent address instead of a relative path', () => {
  const stored = { ...STORED, operation_id: '90000000-0000-4000-8000-000000000002', recipient: '../outside/spec' };
  publishOwnerMap(stored);
  assert.equal(existsSync(mapOf(stored)), true);
  assert.match(readFileSync(mapOf(stored), 'utf8'), /\(agent:\.\.\/outside\/spec\)/);
});

test('reserved URL characters in a recipient are percent-encoded in the owner-map link', () => {
  const stored = { ...STORED, operation_id: '90000000-0000-4000-8000-000000000003', recipient: "lead/a(b)'c!*" };
  publishOwnerMap(stored);
  assert.match(readFileSync(mapOf(stored), 'utf8'), /a%28b%29%27c%21%2A\/notes\/\.handoff\//);
});
