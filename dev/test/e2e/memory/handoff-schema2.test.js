// #42 regression tests: handoff identity accepts portable schema_version 2
// profiles (competencies/boundaries) while IDs must still match the passports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-handoff-schema2-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const LEAD = 'handoff-lead';
const CHILD = `${LEAD}/specialist`;
const ID = '10000000-0000-4000-8000-000000000001';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const codeOne = (error) => error instanceof state.EngineDie && error.code === 1;

function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
function createNode(address, { parent, children = [], id } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const profileId = id || (address === CHILD ? '30000000-0000-4000-8000-000000000003' : '50000000-0000-4000-8000-000000000005');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: {}, pending_requests: [],
    state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: profileId,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: profileId, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function setupParties() {
  createNode(LEAD, { children: ['specialist'] });
  createNode(CHILD, { parent: LEAD });
}
function note(path, content) {
  const target = join(agentsRoot, LEAD, 'notes', ...path.split('/'));
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
  return target;
}
function plan({ id = ID, topic = 'API compatibility', overview = 'Compatibility overview for the specialist.', paths = ['topic.md', 'details.md'], boundaries = ['API behavior only'] } = {}) {
  const texts = {
    'topic.md': '# Compatibility\n\nSee [details](<details.md#versioning>) and [overview](#local).\n',
    'details.md': '# Versioning\n\nPreserve the stable response shape.\n',
  };
  for (const path of paths) if (texts[path] !== undefined) note(path, texts[path]);
  return {
    operation_id: id, sender: LEAD, recipient: CHILD, topic, overview, boundaries,
    selected_notes: paths.map((path) => ({ path, sha256: HASH(texts[path] ?? '') })),
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
}

// Self-contained sandbox; repeated IDs are stable within this file only.
test('handoff identity accepts portable schema_version 2 profiles and still rejects conflicting IDs', () => {
  setupParties();
  const portableId = '10000000-0000-4000-8000-000000000042';
  const cell = join(agentsRoot, ...LEAD.split('/'));
  // Upgrade the sender profile to schema_version 2 with competency/boundary fields.
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({
    schema_version: 2, id: '50000000-0000-4000-8000-000000000005', role: `role-${LEAD}`, state: 'active',
    competencies: ['API compatibility review'], boundaries: ['No deployment changes'],
  }, null, 2)}\n`);
  const portable = { ...plan({ id: portableId }) };
  const state2 = withCaller(LEAD, () => handoff.prepareHandoff(portable));
  assert.equal(state2.status, 'awaiting_receipt');
  assert.equal(state2.operation_id, portableId);
  assert.equal(state2.sender_identity.token, '50000000-0000-4000-8000-000000000005');
  // A conflicting profile ID must remain rejected even under schema_version 2.
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({
    schema_version: 2, id: '90000000-0000-4000-8000-000000000009', role: `role-${LEAD}`, state: 'active',
    competencies: [], boundaries: [],
  }, null, 2)}\n`);
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff({ ...plan({ id: '10000000-0000-4000-8000-000000000043' }) })),
    codeOne, 'conflicting portable identity must be rejected');
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({
    schema_version: 2, id: '50000000-0000-4000-8000-000000000005', role: `role-${LEAD}`, state: 'active', competencies: [], boundaries: [],
  }, null, 2)}\n`);
  // Child schema_version 2 identity is accepted for parties() checks too.
  const childCell = join(agentsRoot, ...CHILD.split('/'));
  writeFileSync(join(childCell, 'node.json'), `${JSON.stringify({
    schema_version: 2, id: '30000000-0000-4000-8000-000000000003', role: `role-${CHILD}`, state: 'active',
    competencies: ['Versioning review'], boundaries: [],
  }, null, 2)}\n`);
  const childId = '10000000-0000-4000-8000-000000000044';
  const childState = withCaller(LEAD, () => handoff.prepareHandoff({ ...plan({ id: childId }) }));
  assert.equal(childState.status, 'awaiting_receipt');
  assert.equal(childState.recipient_identity.token, '30000000-0000-4000-8000-000000000003');
});
