import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy with a stub backend. FAIL makes the call fail after the prompt is recorded;
// WANT_SIBLING / SIBLING_TOPIC drive an ASK_SIBLING consultation through `up`.
function setup() {
  const root = sandbox('agent-tree-prompts-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  if (message.includes('FAIL')) return { isError: true, result: 'stub failure', costUsd: 0, costAvailable: true };",
    "  let result = resumeSessionId ? 'stub resumed' : 'stub born';",
    "  if (message.includes('WANT_SIBLING')) result = 'ASK_SIBLING(sib): SIBLING_TOPIC?';",
    "  if (message.includes('SIBLING_TOPIC')) result = 'sibling answer';",
    "  if (message.includes('Answer from sib:')) result = 'consult closed';",
    "  return { isError: false, result, sessionId: resumeSessionId || 'stub-session', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project');
  const agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const gitInit = spawnSync('git', ['init'], { cwd: project, encoding: 'utf8' });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitConfig = spawnSync('git', ['-C', project, 'config', 'user.name', 'Test Owner'], { encoding: 'utf8' });
  assert.equal(gitConfig.status, 0, gitConfig.stderr);
  const gitEmail = spawnSync('git', ['-C', project, 'config', 'user.email', 'owner@example.invalid'], { encoding: 'utf8' });
  assert.equal(gitEmail.status, 0, gitEmail.stderr);
  writeFileSync(join(project, '.gitignore'), '.agents/_meta/\n');
  const run = (args, { input = '', caller } = {}) => {
    const env = { ...process.env };
    delete env.AGENT_TREE_CALLER;
    if (caller !== undefined) env.AGENT_TREE_CALLER = caller;
    return spawnSync(process.execPath, [join(engine, 'agent-tree.js'), ...args,
      '--cwd', project, '--agents-root', agents], { input, encoding: 'utf8', env });
  };
  return { run, agents, project };
}

function must(out) {
  assert.equal(out.status, 0, out.stderr);
  return out;
}

// Every prompt file of a cell, sorted by path.
function promptFiles(agents, address) {
  const roots = [join(agents, '_meta', ...address.split('/'), 'prompt-journal'), join(agents, ...address.split('/'), 'prompts')];
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.md')) found.push(path);
    }
  };
  roots.forEach(walk);
  return found.sort();
}

const NAME = /^\d{2}-\d{2}-\d{2}-(user|[a-z0-9.]+)-to-[a-z0-9.]+-[a-z0-9-]+\.md$/;

test('prompt journal through the real entry: chain copies, kinds, failed call, failed copy, off switch, knowledge', () => {
  const { run, agents, project } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['new', 'root/sib', '--role', 'worker', '--backend', 'stub']));
  assert.equal(promptFiles(agents, 'root').length, 0, 'a birth records no prompt');

  // Owner to a child: one copy in the parent and one in the child, same name.
  must(run(['send', 'root/child'], { input: 'hello child' }));
  const sentRoot = promptFiles(agents, 'root');
  const sentChild = promptFiles(agents, 'root/child');
  assert.equal(sentRoot.length, 1);
  assert.equal(sentChild.length, 1);
  assert.equal(basename(sentRoot[0]), basename(sentChild[0]));
  assert.match(basename(sentChild[0]), NAME);
  assert.match(basename(sentChild[0]), /-user-to-root\.child-hello-child\.md$/);
  const sent = readFileSync(sentChild[0], 'utf8');
  assert.match(sent, /- kind: send\n- from: user\n- to: root\/child\n- session: main\n/);
  assert.match(sent, /- time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\n/);
  assert.match(sent, /- chain: root, root\/child\n/);
  assert.match(sent, /- caller: owner\n/);
  assert.match(sent, /\n---\n\nhello child\n$/);
  assert.equal(readFileSync(sentRoot[0], 'utf8'), sent, 'the copies are identical');

  // Child up to its parent: chain child, parent.
  must(run(['up', 'root/child'], { input: 'report up' }));
  assert.equal(promptFiles(agents, 'root').length, 2);
  assert.equal(promptFiles(agents, 'root/child').length, 2);
  const up = promptFiles(agents, 'root').find((p) => /-root\.child-to-root-report-up\.md$/.test(p));
  assert.ok(up, 'the up prompt is named from the child to the parent');
  assert.match(readFileSync(up, 'utf8'), /- kind: up\n- from: root\.child\n- to: root\n[\s\S]*- chain: root\/child, root\n/);

  // Relay from a parent to a child: chain parent, child.
  must(run(['relay', 'root', '--to', 'child'], { input: 'ask child' }));
  assert.equal(promptFiles(agents, 'root').length, 3);
  assert.equal(promptFiles(agents, 'root/child').length, 3);
  const relayed = promptFiles(agents, 'root/child').find((p) => /-root-to-root\.child-ask-child\.md$/.test(p));
  assert.ok(relayed);
  assert.match(readFileSync(relayed, 'utf8'), /- kind: relay\n/);

  // A failed call still leaves its prompt: the record is written before the backend.
  const failed = run(['send', 'root/child'], { input: 'FAIL now' });
  assert.equal(failed.status, 4, failed.stderr);
  assert.equal(promptFiles(agents, 'root/child').length, 4);
  assert.equal(promptFiles(agents, 'root').length, 4);

  // ASK_SIBLING through up: chain child, parent, sibling; the answer going back is not journaled.
  const before = { root: promptFiles(agents, 'root').length, child: promptFiles(agents, 'root/child').length };
  must(run(['up', 'root/child'], { input: 'WANT_SIBLING go' }));
  assert.equal(promptFiles(agents, 'root').length - before.root, 2, 'up envelope and the ask_sibling question');
  assert.equal(promptFiles(agents, 'root/child').length - before.child, 2);
  const sibling = promptFiles(agents, 'root/sib');
  assert.equal(sibling.length, 1);
  const consult = readFileSync(sibling[0], 'utf8');
  assert.match(consult, /- kind: ask_sibling\n- from: root\n- to: root\/sib\n/);
  assert.match(consult, /- chain: root\/child, root, root\/sib\n/);

  // A copy that cannot be made is a warning: the send succeeds and the other copy says so.
  must(run(['new', 'root/bad', '--role', 'worker', '--backend', 'stub']));
  writeFileSync(join(agents, '_meta', 'root', 'bad', 'prompt-journal'), 'a file where the private folder should be');
  const rootBefore = promptFiles(agents, 'root').length;
  const partial = run(['send', 'root/bad'], { input: 'broken copy' });
  must(partial);
  assert.match(partial.stderr, /prompt journal: no copy written on root\/bad/);
  assert.equal(promptFiles(agents, 'root').length - rootBefore, 1);
  const noted = readFileSync(promptFiles(agents, 'root').find((p) => /-broken-copy\.md$/.test(p)), 'utf8');
  assert.match(noted, /- copies not written: root\/bad \(/);

  // Knowledge digest: the count and the last five.
  const knowledge = JSON.parse(must(run(['subtree', 'root', '--knowledge', '--json'])).stdout);
  const rootNode = knowledge.nodes[0];
  assert.equal(rootNode.prompts.count, promptFiles(agents, 'root').length);
  assert.equal(rootNode.prompts.last.length, 5);
  assert.ok(rootNode.prompts.last.every((p) => p.startsWith('.agents/_meta/root/prompt-journal/')));
  const digest = must(run(['subtree', 'root', '--depth', '0', '--knowledge'])).stdout;
  assert.match(digest, new RegExp(`prompts: ${promptFiles(agents, 'root').length} recorded`));

  // Canary assertions cover text, names, private ancestor copies and explicit publication opt-in.
  const canary = 'privatecanary9f31';
  must(run(['send', 'root/child'], { input: `${canary} do not publish` }));
  const localCanaryFiles = promptFiles(agents, 'root').filter((p) => basename(p).includes(canary));
  const recipientCanaryFiles = promptFiles(agents, 'root/child').filter((p) => basename(p).includes(canary));
  assert.equal(localCanaryFiles.length, 1, 'the root ancestor has a private copy');
  assert.equal(recipientCanaryFiles.length, 1, 'the root/child recipient has a private copy');
  assert.equal(basename(localCanaryFiles[0]), basename(recipientCanaryFiles[0]));
  assert.ok(readFileSync(localCanaryFiles[0], 'utf8').includes(`${canary} do not publish`));
  assert.ok(readFileSync(recipientCanaryFiles[0], 'utf8').includes(`${canary} do not publish`));
  const rootPrompts = promptFiles(agents, 'root');
  assert.ok(rootPrompts.every((p) => !basename(p).includes(canary) || p.includes(join('_meta', 'root', 'prompt-journal'))));
  const index = spawnSync('git', ['-C', project, 'ls-files', '--', '.agents/_meta/root/prompt-journal'], { encoding: 'utf8' });
  assert.equal(index.status, 0, index.stderr);
  assert.doesNotMatch(index.stdout, /privatecanary9f31/);
  const privateContents = spawnSync('git', ['-C', project, 'log', '--all', '-S', 'privatecanary9f31', '--format=%H'], { encoding: 'utf8' });
  assert.equal(privateContents.status, 0, privateContents.stderr);
  assert.equal(privateContents.stdout.trim(), '', 'raw private canary text is absent from all committed history');
  const privateNames = spawnSync('git', ['-C', project, 'log', '--all', '--name-only', '--format='], { encoding: 'utf8' });
  assert.equal(privateNames.status, 0, privateNames.stderr);
  assert.doesNotMatch(privateNames.stdout, /privatecanary9f31/, 'no committed path contains the private canary');
  must(run(['config', 'set', '--prompt-retention', 'tracked']));
  must(run(['send', 'root/child'], { input: 'tracked privacycanary9f31' }));
  const tracked = promptFiles(agents, 'root').filter((p) => basename(p).includes('tracked-privacycanary9f31'));
  assert.equal(tracked.length, 1);
  assert.ok(tracked.every((p) => p.includes(join('root', 'prompts')) && !p.includes(join('_meta', 'root', 'prompt-journal'))));
  const trackedIndex = spawnSync('git', ['-C', project, 'ls-files', '--', '.agents/root/child/prompts'], { encoding: 'utf8' });
  assert.match(trackedIndex.stdout, /tracked-privacycanary9f31/);
  const trackedLog = spawnSync('git', ['-C', project, 'log', '--all', '--name-only', '--format='], { encoding: 'utf8' });
  assert.match(trackedLog.stdout, /tracked-privacycanary9f31/);
  const trackedContents = spawnSync('git', ['-C', project, 'log', '--all', '-S', 'tracked privacycanary9f31', '--format=%H', '--', '.agents/root/child/prompts'], { encoding: 'utf8' });
  assert.equal(trackedContents.status, 0, trackedContents.stderr);
  assert.match(trackedContents.stdout, /[0-9a-f]{40}/, 'tracked prompt text appears in a committed blob');
  const taskOut = must(run(['send', 'root', '--task', 'saved-canary'], { input: 'explicit task taskcanary9f31' }));
  assert.match(taskOut.stdout, /stub/);
  const taskFiles = readdirSync(join(agents, 'root', 'tasks')).filter((name) => name.includes('saved-canary'));
  assert.equal(taskFiles.length, 1);
  assert.match(readFileSync(join(agents, 'root', 'tasks', taskFiles[0]), 'utf8'), /explicit task taskcanary9f31/);
  const taskIndex = spawnSync('git', ['-C', project, 'ls-files', '--', '.agents/root/tasks'], { encoding: 'utf8' });
  assert.match(taskIndex.stdout, /saved-canary/);
  const taskContents = spawnSync('git', ['-C', project, 'log', '--all', '-S', 'explicit task taskcanary9f31', '--format=%H', '--', '.agents/root/tasks'], { encoding: 'utf8' });
  assert.equal(taskContents.status, 0, taskContents.stderr);
  assert.match(taskContents.stdout, /[0-9a-f]{40}/, 'task canary appears in committed task-file contents');
  must(run(['config', 'set', '--prompt-retention', 'local']));
  const localCount = promptFiles(agents, 'root').length;
  must(run(['send', 'root/child'], { input: 'after mode privacycanary9f31' }));
  assert.ok(promptFiles(agents, 'root').length > localCount);

  // Legacy CLI compatibility maps on to private local retention and off to no retention.
  assert.equal(run(['config', 'set', '--prompt-retention', 'tracked']).status, 0);
  must(run(['config', 'set', '--prompt-retention', 'off']));
  const offBefore = promptFiles(agents, 'root').length;
  must(run(['send', 'root'], { input: 'quiet one' }));
  assert.equal(promptFiles(agents, 'root').length, offBefore);
  assert.match(must(run(['config', 'get'])).stdout, /"prompt_retention": "off"/);
  must(run(['config', 'set', '--prompt-journal', 'on']));
  assert.match(must(run(['config', 'get'])).stdout, /"prompt_retention": "local"/);
  must(run(['config', 'set', '--depth-max', '6']));
  must(run(['config', 'set', '--prompt-journal', 'off']));
  const legacyOff = JSON.parse(must(run(['config', 'get'])).stdout);
  assert.equal(legacyOff.prompt_retention, 'off');
  assert.equal(legacyOff.depth_max, 6, 'legacy alias leaves unrelated settings unchanged');
});

test('invalid prompt retention CLI value is rejected without changing any settings file', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  // The format-7 layout: portable config.ktav, private local.ktav, tracked fence.
  const settingsPaths = ['config.ktav', join('_meta', 'local.ktav'), join('_meta', 'config.json')]
    .map((p) => join(agents, p));
  const before = settingsPaths.map((p) => (existsSync(p) ? readFileSync(p, 'utf8') : null));
  const invalid = run(['config', 'set', '--prompt-retention', 'sometimes']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--prompt-retention takes local, off or tracked/);
  assert.deepEqual(settingsPaths.map((p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)), before,
    'invalid value does not write any settings file');
});

test('a legacy config without prompt retention warns and stays read-only until migrate persists the Ktav layout', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  const configPath = join(agents, '_meta', 'config.json');
  const localKtav = join(agents, '_meta', 'local.ktav');
  // Demote the born format-7 tree to the legacy layout: fence carries the format,
  // the Ktav layers are gone.
  rmSync(join(agents, 'config.ktav'), { force: true });
  rmSync(localKtav, { force: true });
  rmSync(join(agents, '_meta', 'settings-migration'), { recursive: true, force: true });
  writeFileSync(configPath, `${JSON.stringify({ format_version: 6, depth_max: 4 }, null, 2)}\n`);
  const beforeRead = readFileSync(configPath, 'utf8');

  const read = must(run(['config', 'get']));
  assert.equal(JSON.parse(read.stdout).prompt_retention, 'local');
  assert.match(read.stderr, /existing config has no prompt_retention setting; using private local retention/);
  assert.equal(readFileSync(configPath, 'utf8'), beforeRead, 'read maps the legacy shape in memory only');

  // migrate splits the legacy config into the Ktav layout; local stays the default,
  // without persisting it.
  must(run(['migrate']));
  const migrated = must(run(['config', 'get']));
  assert.equal(JSON.parse(migrated.stdout).prompt_retention, 'local');
  assert.doesNotMatch(migrated.stderr, /existing config has no prompt_retention/);

  must(run(['config', 'set', '--prompt-journal', 'off']));
  assert.equal(existsSync(localKtav), true, 'an explicit set persists the private local layer');
  assert.equal(JSON.parse(must(run(['config', 'get'])).stdout).prompt_retention, 'off');
});

test('subtree knowledge reads legacy cell-local prompts alongside private copies without changing legacy files', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['send', 'root'], { input: 'current private copy' }));

  const legacyPath = join(agents, 'root', 'prompts', '2001-01', '01-01', '00-00-00-user-to-root-legacy-copy.md');
  const legacyContent = 'pre-existing legacy prompt copy\n';
  mkdirSync(join(legacyPath, '..'), { recursive: true });
  writeFileSync(legacyPath, legacyContent);

  const knowledge = JSON.parse(must(run(['subtree', 'root', '--knowledge', '--json'])).stdout);
  const prompts = knowledge.nodes[0].prompts;
  assert.equal(prompts.count, 2);
  assert.ok(prompts.last.includes('.agents/root/prompts/2001-01/01-01/00-00-00-user-to-root-legacy-copy.md'));
  assert.ok(prompts.last.some((path) => path.startsWith('.agents/_meta/root/prompt-journal/')));
  assert.equal(readFileSync(legacyPath, 'utf8'), legacyContent, 'legacy content remains untouched');
  assert.equal(existsSync(join(agents, '_meta', 'root', 'prompt-journal', '2001-01', '01-01', '00-00-00-user-to-root-legacy-copy.md')), false,
    'legacy file is not moved into private storage');
});

test('a message from an agent caller is recorded with the agent as sender', () => {
  const { run, agents } = setup();
  must(run(['new', 'root', '--role', 'lead', '--backend', 'stub']));
  must(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']));
  must(run(['send', 'root/child'], { input: 'from the parent', caller: 'root' }));
  const data = readFileSync(promptFiles(agents, 'root/child')[0], 'utf8');
  assert.match(data, /- from: root\n/);
  assert.match(data, /- caller: agent root \(via env\)\n/);
});
