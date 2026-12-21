// CI entry tests for knowledge-impact/ci.js (§10 #89): hasAgentsTree over a
// real temp tree and an lstat seam, runKnowledgeImpactCheck through the
// cmdKnowledge seam (skip, call-through, EngineDie exit mapping, unknown-error
// rethrow) and real end-to-end runs with a fake git spawnSync: warning-only
// pass, structural failure, unknown base and missing base.
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { EngineDie, ID_A, areaFiles, assert, doc, existsSync, join, mkdirSync, tmpRoot,
} from '../../repair/integrity/fixtures.js';
import {
  hasAgentsTree, knowledgeImpactCiDeps, runKnowledgeImpactCheck,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js';
import { knowledgeImpactDeps } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js';

// Fake git: records nothing; returns `probe` for the rev-parse call and
// `diff` for the diff call, matching the two read-only invocations impact.js
// makes per run.
function fakeGit({ probe, diff }) {
  return (program, args, options) => {
    assert.equal(program, 'git');
    assert.equal(options.encoding, 'buffer');
    assert.equal(options.windowsHide, true);
    return args.includes('rev-parse') ? probe : diff;
  };
}

function withSpawn(fake, fn) {
  const saved = knowledgeImpactDeps.spawnSync;
  knowledgeImpactDeps.spawnSync = fake;
  try { return fn(); } finally { knowledgeImpactDeps.spawnSync = saved; }
}

const OID = `${'a'.repeat(40)}\n`;
const PROBE_OK = { status: 0, stdout: Buffer.from(OID), stderr: Buffer.alloc(0) };
const DIFF = (text) => ({ status: 0, stdout: Buffer.from(text, 'utf8'), stderr: Buffer.alloc(0) });

test('hasAgentsTree: only a missing .agents entry means no installed tree', (t) => {
  const root = tmpRoot(t);
  assert.equal(hasAgentsTree(root), false);
  mkdirSync(join(root, '.agents'));
  assert.equal(hasAgentsTree(root), true);
  const boom = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const saved = knowledgeImpactCiDeps.lstatSync;
  knowledgeImpactCiDeps.lstatSync = () => { throw boom; };
  let thrown;
  try { hasAgentsTree(root); } catch (error) { thrown = error; } finally {
    knowledgeImpactCiDeps.lstatSync = saved;
  }
  assert.equal(thrown, boom, 'a non-ENOENT lstat failure must rethrow');
});

test('runKnowledgeImpactCheck skips a project without .agents and passes the exact args to cmdKnowledge', (t) => {
  const root = tmpRoot(t);
  const lines = [];
  let cmdCalls = 0;
  const saved = { ...knowledgeImpactCiDeps };
  knowledgeImpactCiDeps.cmdKnowledge = () => { cmdCalls += 1; };
  try {
    assert.equal(runKnowledgeImpactCheck(root, 'main', { output: (line) => lines.push(line) }), 0);
    assert.deepEqual(lines, ['Portable memory check: no .agents tree; skipped']);
    assert.equal(cmdCalls, 0);
    mkdirSync(join(root, '.agents'));
    lines.length = 0;
    const output = (line) => lines.push(line);
    assert.equal(runKnowledgeImpactCheck(root, 'main', { output }), 0);
    assert.equal(cmdCalls, 1, 'cmdKnowledge must run once the tree exists');
  } finally {
    Object.assign(knowledgeImpactCiDeps, saved);
  }
});

test('runKnowledgeImpactCheck forwards root/repoRoot/output and maps EngineDie exits', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, '.agents'));
  const lines = [];
  const errs = [];
  const output = (line) => lines.push(line);
  const errorOutput = (line) => errs.push(line);
  let seen = null;
  const saved = { ...knowledgeImpactCiDeps };
  knowledgeImpactCiDeps.cmdKnowledge = (options) => {
    seen = options;
    if (knowledgeImpactCiDeps.nextError) throw knowledgeImpactCiDeps.nextError;
  };
  try {
    assert.equal(runKnowledgeImpactCheck(root, 'main', { output, errorOutput }), 0);
    assert.deepEqual(seen, {
      parsedArgs: { _: ['impact'], base: 'main' },
      root: join(root, '.agents'), repoRoot: root, output,
    });
    for (const [error, code, expectedErrs] of [
      [new EngineDie('boom', 1), 1, ['boom']],
      [new EngineDie('', 1), 1, []],
      [new EngineDie('busy', 7), 7, ['busy']],
    ]) {
      lines.length = 0; errs.length = 0;
      knowledgeImpactCiDeps.nextError = error;
      assert.equal(runKnowledgeImpactCheck(root, 'main', { output, errorOutput }), code);
      assert.deepEqual(errs, expectedErrs);
      assert.deepEqual(lines, []);
    }
    const boom = new TypeError('boom');
    knowledgeImpactCiDeps.nextError = boom;
    let thrown;
    try { runKnowledgeImpactCheck(root, 'main', { output, errorOutput }); } catch (caught) { thrown = caught; }
    assert.equal(thrown, boom, 'a non-EngineDie error must rethrow unchanged');
  } finally {
    delete knowledgeImpactCiDeps.nextError;
    Object.assign(knowledgeImpactCiDeps, saved);
  }
});

function impactFixtureTree(agentsRoot, { broken = false } = {}) {
  areaFiles(agentsRoot, 'backend', {
    'charter.md': '# Legacy\nBODY-SECRET\n',
    'notes/task.md': doc({ id: ID_A, key: 'task-note', owner: 'backend', sources: ['src/a.js'] },
      '# Task\nBODY-SECRET-NOTE\n'),
    'prompts/p.md': 'PROMPT-SECRET\n',
    'node.json': '{"secret":"PROFILE-SECRET"}\n',
  });
  areaFiles(agentsRoot, 'backend/helper', { 'charter.md': '# Helper\nBODY-SECRET-HELPER\n' });
  if (broken) {
    areaFiles(agentsRoot, 'backend', {
      'notes/broken.md': '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\nBODY-SECRET-BROKEN\n',
    });
  }
}

function runCheck(project, base, { lines = [], errs = [] } = {}) {
  const code = withSpawn(fakeGit({ probe: PROBE_OK, diff: DIFF('M\0src/a.js\0M\0src/unlinked.js\0') }),
    () => runKnowledgeImpactCheck(project, base, { output: (line) => lines.push(line), errorOutput: (line) => errs.push(line) }));
  return { code, lines, errs };
}

test('a warning-only run exits 0, prints no secrets or absolute paths and writes nothing', (t) => {
  const project = tmpRoot(t);
  const agentsRoot = join(project, '.agents');
  impactFixtureTree(agentsRoot);
  const docFile = join(agentsRoot, 'backend', 'notes', 'task.md');
  const before = readFileSync(docFile);
  const { code, lines, errs } = runCheck(project, 'main');
  assert.equal(code, 0, lines.join('\n'));
  assert.deepEqual(errs, []);
  assert.deepEqual(lines, [
    'Knowledge impact: ok (2 area(s), 2 change(s), 1 affected document(s), 0 error(s), 1 warning(s))',
    '  ownerless areas: backend/helper',
    '  unlinked paths: src/unlinked.js',
    '  modified src/a.js: documents=.agents/backend/notes/task.md owners=backend',
    '  modified src/unlinked.js: documents=none owners=none',
    '  possibly_stale (warn): path=.agents/backend/notes/task.md owner=backend',
  ]);
  const text = JSON.stringify(lines);
  for (const secret of ['BODY-SECRET', 'PROMPT-SECRET', 'PROFILE-SECRET']) {
    assert.ok(!text.includes(secret), `output leaked ${secret}`);
  }
  assert.ok(!text.includes(project), 'output leaked the absolute project path');
  assert.equal(existsSync(join(agentsRoot, '_meta')), false, 'the check must never create _meta');
  assert.deepEqual(readFileSync(docFile), before, 'the read must not touch document bytes');
});

test('a structural error exits 1 with invalid_document and still writes nothing', (t) => {
  const project = tmpRoot(t);
  const agentsRoot = join(project, '.agents');
  impactFixtureTree(agentsRoot, { broken: true });
  const { code, lines, errs } = runCheck(project, 'main');
  assert.equal(code, 1);
  assert.deepEqual(errs, [], 'the findings exit must carry an empty die message');
  const joined = lines.join('\n');
  assert.ok(joined.startsWith('Knowledge impact: findings (2 area(s)'), joined);
  assert.ok(joined.includes('invalid_document (error): path=.agents/backend/notes/broken.md reason=invalid_metadata'), joined);
  assert.equal(existsSync(join(agentsRoot, '_meta')), false);
});

test('an unresolvable base and a missing base are explicit failures with no output', (t) => {
  const project = tmpRoot(t);
  const agentsRoot = join(project, '.agents');
  impactFixtureTree(agentsRoot);
  const unknown = runCheckWithProbe(project, 'no-such-base', { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  assert.equal(unknown.code, 1);
  assert.deepEqual(unknown.lines, []);
  assert.deepEqual(unknown.errs, ['Knowledge impact refused (unknown_base): base could not be resolved to a commit']);
  assert.equal(existsSync(join(agentsRoot, '_meta')), false);
  const missing = withSpawn(fakeGit({ probe: PROBE_OK, diff: DIFF('') }),
    () => {
      const lines = []; const errs = [];
      const code = runKnowledgeImpactCheck(project, undefined, { output: (l) => lines.push(l), errorOutput: (l) => errs.push(l) });
      return { code, lines, errs };
    });
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.lines, []);
  assert.ok(missing.errs[0].startsWith('Usage: knowledge impact --base <ref>'), missing.errs.join('\n'));
  assert.equal(existsSync(join(agentsRoot, '_meta')), false);
});

function runCheckWithProbe(project, base, probe) {
  return withSpawn(fakeGit({ probe, diff: DIFF('') }),
    () => {
      const lines = []; const errs = [];
      const code = runKnowledgeImpactCheck(project, base, { output: (l) => lines.push(l), errorOutput: (l) => errs.push(l) });
      return { code, lines, errs };
    });
}
