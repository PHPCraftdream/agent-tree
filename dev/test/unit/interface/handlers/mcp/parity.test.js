// CLI and MCP on two identical trees give the same documents, refusals and files
// (§14, #96). Real processes of the source engine; no git and no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  BRIEF, ID_A, ID_B, ID_D, mcpCall, portableFiles, runEngine, tempProject,
} from '../../../../helpers/interface/mcp.js';

function pair(t) {
  const cliProject = tempProject(t);
  const mcpProject = tempProject(t);
  // One request both ways; `code` is the reason_code both must report.
  return function same(code, [args, input = ''], [tool, toolArgs], env = {}) {
    const cli = runEngine([...args, '--cwd', cliProject, '--output-format', 'json-v2'], { cwd: cliProject, input, env });
    const mcp = mcpCall(mcpProject, tool, toolArgs, { env });
    const document = JSON.parse(cli.stdout);
    assert.equal(document.reason_code, code, cli.stdout);
    assert.deepEqual(mcp.structuredContent, document, code);
    assert.equal(mcp.isError, cli.status !== 0, code);
    assert.equal(cli.status, document.exit_code, code);
    assert.deepEqual(portableFiles(mcpProject), portableFiles(cliProject), code);
    const answer = JSON.stringify(mcp);
    for (const secret of [basename(mcpProject), 'secret-BODY', 'secret-BRIEF']) {
      assert.ok(!answer.includes(secret), `${code} leaked ${secret}`);
    }
    return { revision: document.result?.document.revision, projects: [cliProject, mcpProject] };
  };
}

const NOTE = '# Alpha\r\nsecret-BODY\n';
const saveA = [
  ['knowledge', 'save', '--area', 'coord', '--id', ID_A, '--key', 'alpha', '--kind', 'note',
    '--expected-revision', 'null', '--links', '', '--sources', 'src/a.js'],
  NOTE,
];
const toolSaveA = ['knowledge_save', {
  area: 'coord', id: ID_A, key: 'alpha', kind: 'note', expected_revision: null, links: [], sources: ['src/a.js'], body: NOTE,
}];
const saveB = [['knowledge', 'save', '--area', 'coord', '--id', ID_B, '--key', 'beta', '--kind', 'note'], '# Beta\n'];
const toolSaveB = ['knowledge_save', { area: 'coord', id: ID_B, key: 'beta', kind: 'note', body: '# Beta\n' }];

test('every operation and its retry give the same document and the same files', (t) => {
  const same = pair(t);
  const note = same('knowledge_save_published', saveA, toolSaveA);
  same('knowledge_save_unchanged', saveA, toolSaveA);
  same('knowledge_save_published', saveB, toolSaveB);
  const linked = same('knowledge_link_published',
    [['knowledge', 'link', '--area', 'coord', '--source', ID_A, '--target', ID_B, '--expected-revision', note.revision]],
    ['knowledge_link', { area: 'coord', source: ID_A, target: ID_B, expected_revision: note.revision }]);
  same('knowledge_archive_published',
    [['knowledge', 'archive', '--area', 'coord', '--id', ID_A, '--superseded-by', ID_B, '--expected-revision', linked.revision]],
    ['knowledge_archive', { area: 'coord', id: ID_A, superseded_by: ID_B, expected_revision: linked.revision }]);

  const decision = [['decision', 'record', '--area', 'coord', '--id', ID_D, '--key', 'stdio', '--superseded-by', 'null', '--verified', 'null'], '# Stdio\n'];
  const toolDecision = ['decision_record', { area: 'coord', id: ID_D, key: 'stdio', superseded_by: null, verified: null, body: '# Stdio\n' }];
  same('decision_record_published', decision, toolDecision);
  same('decision_record_unchanged', decision, toolDecision);
  same('decision_already_exists', [decision[0], '# Other\n'], [toolDecision[0], { ...toolDecision[1], body: '# Other\n' }]);

  const update = [['task', 'update', 'coord', 'alpha', '--goal', 'ship', '--criteria', '["tests"]', '--depends-on', '',
    '--status', 'in_progress', '--next-step', 'write', '--links', ID_A, '--attempt', 'main']];
  const toolUpdate = ['task_update', {
    address: 'coord', brief: 'alpha', goal: 'ship', criteria: ['tests'], depends_on: [],
    status: 'in_progress', next_step: 'write', links: [ID_A], attempt: 'main',
  }];
  same('task_update_published', update, toolUpdate);
  same('task_update_unchanged', update, toolUpdate);

  const checkpoint = [['checkpoint', 'save', '--area', 'coord', '--goal', 'g', '--done', 'a', '--decisions', 'b',
    '--blockers', '', '--verification', 'v', '--next-step', 'n']];
  const toolCheckpoint = ['checkpoint_save', {
    area: 'coord', goal: 'g', done: ['a'], decisions: ['b'], blockers: [], verification: 'v', next_step: 'n',
  }];
  same('checkpoint_save_published', checkpoint, toolCheckpoint);
  same('checkpoint_save_unchanged', checkpoint, toolCheckpoint);
});

test('a concurrent edit and a held publication lock are refused the same way', (t) => {
  const same = pair(t);
  const { revision, projects } = same('knowledge_save_published', saveB, toolSaveB);
  for (const project of projects) appendFileSync(join(project, '.agents', 'coord', 'notes', 'beta.md'), 'by hand\n');
  same('knowledge_revision_conflict',
    [['knowledge', 'save', '--area', 'coord', '--id', ID_B, '--expected-revision', revision], '# Beta 2\n'],
    ['knowledge_save', { area: 'coord', id: ID_B, expected_revision: revision, body: '# Beta 2\n' }]);

  for (const project of projects) {
    const locks = join(project, '.agents', '_meta', 'locks');
    mkdirSync(locks, { recursive: true });
    writeFileSync(join(locks, '_knowledge-publication.mutex'), JSON.stringify({
      started_at: new Date().toISOString(), what: 'test', pid: process.pid, token: `${process.pid}-1`,
    }));
  }
  same('knowledge_publication_locked', saveA, toolSaveA, { AT_MUTEX_WAIT_MS: '200' });
});

test('writes outside the caller\'s scope are refused the same way', (t) => {
  const same = pair(t);
  const child = { AGENT_TREE_CALLER: 'coord/child' };
  same('knowledge_forbidden', saveA, toolSaveA, child);
  same('checkpoint_save_forbidden', [['checkpoint', 'save', '--area', 'other', '--goal', 'g']],
    ['checkpoint_save', { area: 'other', goal: 'g' }], { AGENT_TREE_CALLER: 'coord' });
  same('command_failure_outcome_unknown', [['task', 'update', 'coord', 'alpha', '--goal', 'g']],
    ['task_update', { address: 'coord', brief: 'alpha', goal: 'g' }], child);
});

test('wrong parameters are refused the same way', (t) => {
  const same = pair(t);
  same('knowledge_invalid_request', [['knowledge', 'save', '--area', 'coord']], ['knowledge_save', { area: 'coord' }]);
  same('decision_invalid_request', [['decision', 'record', '--area', 'coord', '--id', ID_D]],
    ['decision_record', { area: 'coord', id: ID_D }]);
  same('checkpoint_save_invalid_request', [['checkpoint', 'save', '--goal', 'g']], ['checkpoint_save', { goal: 'g' }]);
  same('task_update_invalid_request', [['task', 'update', 'coord']], ['task_update', { address: 'coord' }]);
  same('task_update_invalid_request', [['task', 'update', 'coord', 'alpha', '--status', 'done']],
    ['task_update', { address: 'coord', brief: 'alpha', status: 'done' }]);
  same('task_update_task_not_found', [['task', 'update', 'coord', 'missing', '--goal', 'g']],
    ['task_update', { address: 'coord', brief: 'missing', goal: 'g' }]);
  same('task_update_agent_not_found', [['task', 'update', 'ghost', BRIEF, '--goal', 'g']],
    ['task_update', { address: 'ghost', brief: BRIEF, goal: 'g' }]);
  // Unknown parameters: the document of an unknown CLI flag, for any name.
  for (const name of ['path', 'owner', 'agents_root']) {
    same('command_failure_outcome_unknown', [['task', 'update', 'coord', 'alpha', '--goal', 'g', `--${name}`, 'x']],
      ['task_update', { address: 'coord', brief: 'alpha', goal: 'g', [name]: 'x' }]);
  }
});
