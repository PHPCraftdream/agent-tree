import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkCommandTable, checkDeadLinks, checkDispatcherDocumented, checkHelp, checkKtavVendor, checkNpmScripts,
  checkPrivatePaths,
  checkProse, checkSkillRegistry, checkTreeFormat, checkUsageMessage, directoriesOf, formatFinding, isBrief,
  SKILL_MAX_BYTES, readTracked, reportArtifacts, runArtifactChecks,
} from '../../../scripts/artifacts.js';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const lines = (findings) => findings.map((item) => item.line);
// Fixture text that would match the private-path rule is assembled at run time, so this file stays clean.
const drivePath = ['C', ':', '\\', 'dev', '\\', 'work'].join('');
const homePath = ['/', 'home', '/', 'alice', '/work'].join('');
const systemPath = ['C', ':', '\\', 'Windows', '\\', 'System32'].join('');

test('the repository has no artifact findings', () => {
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(reportArtifacts(repoRoot, logger), 0, messages.join('\n'));
});

test('a missing required artifact is a finding, not a crash', () => {
  const findings = runArtifactChecks('/unused', { files: ['README.md'], read: () => '' });
  assert.ok(findings.some((item) => item.message === 'required artifact is not tracked'));
});

test('command table rejects unknown commands, subcommands and flags', () => {
  const text = [
    '| Command | Purpose / input |',
    '| --- | --- |',
    '| `tree [address]` | a |',
    '| `bogus <address>` | b |',
    '| `cost unresolved [--json]` | c |',
    '| `cost nope` | d |',
    '| `status <address> --nope x` | e |',
    '',
    '| Exit | Meaning |',
    '| `1` | not a command row |',
  ].join('\n');
  const findings = checkCommandTable('a.md', text, {
    commands: ['tree', 'status', 'cost'],
    commandFlags: { tree: [], status: [], cost: { '': [], unresolved: ['json'] } },
    globalFlags: ['cwd'],
  });
  assert.deepEqual(lines(findings), [4, 6, 7]);
  assert.match(formatFinding(findings[0]), /^a\.md:4: table lists "bogus"/);
});

test('command table with a --cwd global flag and escaped pipes is accepted', () => {
  const text = [
    '| Command | Purpose / input |',
    '| --- | --- |',
    '| `config set [--budget N\\|off] [--cwd x]` | a |',
  ].join('\n');
  const findings = checkCommandTable('a.md', text, {
    commands: ['config'], commandFlags: { config: { set: ['budget'] } }, globalFlags: ['cwd'],
  });
  assert.deepEqual(findings, []);
});

test('dead links: missing targets and out-of-range line anchors, code spans ignored', () => {
  const files = ['docs/a.md', 'src/x.js'];
  const text = [
    '[ok](../src/x.js#L2-L10) [web](https://example.com) [top](#top) [dir](../src)',
    '[bad](../src/x.js#L9-L11)',
    '[gone](missing.md)',
    '`[code](missing.md)`',
    '[ref]: ../src/x.js#L0',
  ].join('\n');
  const findings = checkDeadLinks('docs/a.md', text, {
    tracked: new Set(files), dirs: directoriesOf(files), lineCount: () => 10,
  });
  assert.deepEqual(lines(findings), [2, 3, 5]);
});

test('npm references must name a package.json script unless allowlisted', () => {
  const text = 'Run `npm run test:unit`, then npm test.\nnpm run missing:one.\nnpm run gen:docs\nnpm run <name>';
  const findings = checkNpmScripts('a.md', text, ['test', 'test:unit'], [{ file: 'a.md', script: 'gen:docs', reason: 'x' }]);
  assert.deepEqual(findings.map((item) => [item.line, item.message]), [[2, 'npm script "missing:one" is not defined in package.json']]);
});

test('private paths: drive and user-home paths are findings; system folder, URLs and allowlisted lines are not', () => {
  const text = [
    `see ${drivePath}`,
    `see ${homePath}`,
    `see ${systemPath} and https://example.com/Users/name`,
    `fixture ${drivePath}`,
  ].join('\n');
  assert.deepEqual(lines(checkPrivatePaths('a.md', text, [])), [1, 2, 4]);
  assert.deepEqual(lines(checkPrivatePaths('a.md', text, [{ file: 'a.md', text: 'fixture', reason: 'x' }])), [1, 2]);
  assert.deepEqual(lines(checkPrivatePaths('a.md', `see ${drivePath}`, [{ file: 'b.md', text: 'see', reason: 'x' }])), [1]);
  assert.deepEqual(checkPrivatePaths('a.md', `see ${drivePath}`, [{ file: 'a.md', text: 'see', reason: 'x' }]), []);
});

test('tree format: steps are contiguous from 0, one format each, and reach the engine version', () => {
  const formatSource = 'export const MIGRATION_STEPS = [];\nexport const ENGINE_FORMAT_VERSION = 3;';
  const check = (steps, engineVersion = 3, changelogText = 'format_version') => checkTreeFormat({
    steps, engineVersion, formatSource, changelogText,
  }).map((item) => item.message);
  assert.deepEqual(check([{ from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 3 }]), []);
  assert.deepEqual(check([{ from: 2, to: 3 }, { from: 0, to: 1 }, { from: 1, to: 2 }]), []);
  assert.deepEqual(check([{ from: 0, to: 1 }, { from: 2, to: 3 }]), [
    'migration step 2->3 does not continue from format 1',
  ]);
  assert.deepEqual(check([{ from: 1, to: 2 }]), [
    'the first migration step starts at format 1, not 0',
    'ENGINE_FORMAT_VERSION is 3 but the highest migration step reaches 2',
  ]);
  assert.deepEqual(check([{ from: 0, to: 2 }], 2), ['migration step 0->2 must advance exactly one format']);
  assert.deepEqual(check([{ from: 0, to: 1 }]), ['ENGINE_FORMAT_VERSION is 3 but the highest migration step reaches 1']);
  assert.deepEqual(check([{ from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 3 }], 3, 'nothing'),
    ['the changelog does not mention format_version']);
  assert.deepEqual(check([]), ['MIGRATION_STEPS is empty']);
});

test('the unknown-command usage message lists exactly the switch commands, once each', () => {
  const switchText = (usage) => ["switch (c) {", "  case 'a': return 1;", "  case 'b': return 2;", `  default: return die('${usage}', 1);`, '}'].join('\n');
  const messages = (usage) => checkUsageMessage('d.js', switchText(usage), ['a', 'b']).map((item) => [item.line, item.message]);
  assert.deepEqual(messages('Commands: a, b'), []);
  assert.deepEqual(messages('Commands: a'), [[4, 'usage message omits b']]);
  assert.deepEqual(messages('Commands: a, b, c'), [[4, 'usage message lists c, which the switch does not handle']]);
  assert.deepEqual(messages('Commands: a, a, b'), [[4, 'usage message repeats a']]);
  assert.deepEqual(checkUsageMessage('d.js', 'switch () {}', ['a']).map((item) => item.message),
    ['no "Commands: ..." usage message found']);
});

test('every dispatcher command must be documented in the reference or a SKILL.md', () => {
  const skills = [{ file: 's.md', text: 'node "<ENGINE>" tree --cwd "<PROJECT>"' }];
  const dispatcher = "switch (c) {\n  case 'tree': return 1;\n  case 'new': return 2;\n}";
  const findings = checkDispatcherDocumented(['tree', 'new'], skills, 'dispatch.js', dispatcher);
  assert.deepEqual(findings.map((item) => [item.file, item.line]), [['dispatch.js', 3]]);
});

test('--help must cover the dispatcher and name only accepted flags', () => {
  const leaf = (forms, extra = {}) => ({ purpose: 'p', forms: [forms], ...extra });
  const commandFlags = { tree: ['json'], task: { list: [], done: ['ci'] }, runs: ['n', 'timeout'] };
  const ctx = { commandFlags, globalFlags: ['cwd'] };
  const good = {
    tree: leaf('[address] --cwd <project>'),
    task: { purpose: 'p', subs: { list: leaf(''), done: leaf('--ci <x>') } },
    runs: { purpose: 'p', subs: { '': leaf('', { flags: ['n'] }), wait: leaf('', { flags: ['timeout'] }) } },
    mcp: leaf(''),
  };
  assert.deepEqual(checkHelp('h.js', ['tree', 'task', 'runs', 'mcp'], { help: good, ...ctx }), []);

  const bad = {
    tree: leaf('--nope', { notes: 'use --json', example: 'tree --gone' }),
    task: { purpose: 'p', subs: { list: leaf(''), extra: leaf('') } },
    runs: { purpose: 'p', subs: { '': leaf('', { flags: ['ghost'] }) } },
    ghost: leaf(''),
  };
  assert.deepEqual(checkHelp('h.js', ['tree', 'task', 'runs', 'new'], { help: bad, ...ctx }).map((item) => item.message), [
    'command "new" has no --help entry',
    '--help of "tree" names --nope, which the dispatcher does not accept there',
    '--help of "tree" names --gone, which the dispatcher does not accept there',
    '"task done" has no --help entry',
    '--help describes "task extra", which the dispatcher does not implement',
    'no "runs" --help entry shows --n',
    'no "runs" --help entry shows --timeout',
    '--help of "runs" lists --ghost, which the dispatcher does not accept there',
    '--help describes "ghost", which the dispatcher does not implement',
  ]);
});

test('agent memory: a brief skips prose rules, a note or charter keeps them, private paths apply to all', () => {
  const brief = '.agents/a/tasks/2026-01-01-0000-x.md';
  const note = '.agents/a/notes/n.md';
  const charter = '.agents/a/charter.md';
  const prose = 'Run `npm run nope` then see [gone](missing.md)';
  const texts = {
    [brief]: `${prose}\nsee ${drivePath}`,
    [note]: prose,
    [charter]: '[gone](missing.md)',
  };
  const found = runArtifactChecks('/unused', { files: Object.keys(texts), read: (file) => texts[file] })
    .filter((item) => item.file.startsWith('.agents/'))
    .map((item) => `${item.file}:${item.line}`);
  assert.deepEqual(found, [`${charter}:1`, `${note}:1`, `${note}:1`, `${brief}:2`]);
});

test('agent memory: task briefs are the tasks/ files under .agents, a charter never is', () => {
  assert.equal(isBrief('.agents/tests/tasks/2026-12-09-1140-check-artifacts.md'), true);
  assert.equal(isBrief('.agents/backend/tasks/2026-12-09-1224-tree-policy.md'), true);
  assert.equal(isBrief('.agents/backend/tasks/done/2026-12-09-1224-tree-policy.md'), true);
  assert.equal(isBrief('.agents/tests/charter.md'), false);
  assert.equal(isBrief('.agents/tests/notes/promote.md'), false);
  assert.equal(isBrief('.agents/tasks/charter.md'), false);
  assert.equal(isBrief('skills/x/tasks/README.md'), false);
});

test('prose rules: a brief is exempt, the same text in a note is a finding', () => {
  const ctx = { tracked: new Set(), dirs: new Set(), lineCount: () => 0, scripts: ['test'], npmAllowed: [] };
  const text = 'npm run nope, [x](missing.md)';
  assert.deepEqual(checkProse('.agents/a/tasks/b.md', text, ctx), []);
  assert.deepEqual(checkProse('.agents/a/notes/b.md', text, ctx).map((item) => item.line), [1, 1]);
});

test('installer skill list matches the skill folders and their ownership marker', () => {
  const marker = '<!-- agent-tree:v1 -->';
  const sourceText = 'export const ALL_SKILLS = [];';
  const skills = [{ file: 'skills/a/SKILL.md', text: `body\n${marker}` }, { file: 'skills/c/SKILL.md', text: 'n'.repeat(SKILL_MAX_BYTES + 1) }];
  const messages = checkSkillRegistry({ skills, allSkills: ['a', 'b'], marker, sourceText }).map((item) => item.message);
  assert.deepEqual(messages, [
    'ALL_SKILLS [a, b] does not match the skills/ folders [a, c]',
    'missing the installer ownership marker from installer/lib/sentinel.js',
    'SKILL.md is 8193 bytes (limit 8192): move details to references/',
  ]);
});

test('reportArtifacts logs each finding and a count line, and returns 1', () => {
  const errors = [];
  const logs = [];
  const code = reportArtifacts('/unused', { log: (line) => logs.push(line), error: (line) => errors.push(line) },
    { files: ['README.md'], read: () => '' });
  assert.equal(code, 1);
  assert.deepEqual(logs, []);
  assert.ok(errors.includes('dev/docs/CHANGELOG.md:1: required artifact is not tracked'), errors.join('\n'));
  assert.equal(errors.at(-1), `${errors.length - 1} artifact finding(s)`);
});

test('readTracked normalizes a CRLF checkout to LF so the line rules see the same text on Windows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-crlf-'));
  try {
    writeFileSync(join(dir, 'a.md'), 'one\r\ntwo\r\n');
    assert.equal(readTracked(dir, 'a.md'), 'one\ntwo\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const KTAV_VENDOR = 'skills/agent-new/assets/ktav/vendor/ktav-0.9.0';
const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const KTAV_JS = 'export const value = 1;\n';
const KTAV_TRAILER = `/${'/'}# sourceMappingURL=pure.js.map`;
const KTAV_LICENSE = 'license text\n';

function validKtavManifest() {
  return {
    package: '@ktav-lang/ktav',
    version: '0.9.0',
    entry: '@ktav-lang/ktav/pure',
    license: 'MIT OR Apache-2.0',
    repository: 'https://github.com/ktav-lang/js',
    tarball: 'https://registry.npmjs.org/@ktav-lang%2Fktav/-/ktav-0.9.0.tgz',
    tarballSha256: 'a'.repeat(64),
    tarballSha512Integrity: 'sha512-AAAA==',
    hash: 'sha256 of LF-normalized UTF-8 bytes',
    shippedTransform: 'strip trailing sourceMappingURL line',
    files: { 'pure.js': hashOf(KTAV_JS) },
    upstreamFiles: { 'pure.js': hashOf(KTAV_JS + KTAV_TRAILER) },
    licenses: { 'LICENSE-MIT': hashOf(KTAV_LICENSE), 'LICENSE-APACHE': hashOf(KTAV_LICENSE) },
  };
}

function runKtavVendorCheck({ manifest = validKtavManifest(), text = {} } = {}) {
  const files = {
    [`${KTAV_VENDOR}/PROVENANCE.json`]: typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    [`${KTAV_VENDOR}/pure.js`]: KTAV_JS,
    [`${KTAV_VENDOR}/LICENSE-MIT`]: KTAV_LICENSE,
    [`${KTAV_VENDOR}/LICENSE-APACHE`]: KTAV_LICENSE,
    ...text,
  };
  const tracked = new Set(Object.keys(files));
  const findings = [];
  const required = (file) => {
    if (!tracked.has(file)) {
      findings.push({ file, line: 1, message: 'required artifact is not tracked' });
      return '';
    }
    return files[file];
  };
  return [...findings, ...checkKtavVendor({ tracked, required })];
}

test('Ktav vendor provenance accepts a complete manifest and rejects each invariant break', () => {
  assert.deepEqual(runKtavVendorCheck(), []);
  assert.deepEqual(checkKtavVendor({ tracked: new Set(), required: () => '' }), []);
  assert.match(runKtavVendorCheck({ manifest: '{' })[0].message, /not valid JSON/);
  assert.match(
    runKtavVendorCheck({ manifest: { ...validKtavManifest(), version: '0.9.1' } })[0].message,
    /must pin/,
  );
  assert.match(
    runKtavVendorCheck({ manifest: { ...validKtavManifest(), files: null } })
      .map((item) => item.message).join(' '),
    /runtime files/,
  );
  assert.match(
    runKtavVendorCheck({ manifest: { ...validKtavManifest(), licenses: [] } })
      .map((item) => item.message).join(' '),
    /license files/,
  );
  const badLicenses = {
    ...validKtavManifest(),
    licenses: { 'LICENSE-MIT': hashOf(KTAV_LICENSE), OTHER: hashOf(KTAV_LICENSE) },
  };
  assert.ok(runKtavVendorCheck({
    manifest: badLicenses,
    text: { [`${KTAV_VENDOR}/OTHER`]: KTAV_LICENSE },
  }).some((item) => /exactly LICENSE-APACHE and LICENSE-MIT/.test(item.message)));
  const badHash = { ...validKtavManifest(), files: { 'pure.js': hashOf('other') } };
  assert.ok(runKtavVendorCheck({ manifest: badHash })
    .some((item) => /sha256 does not match/.test(item.message)));
  assert.match(
    runKtavVendorCheck({ manifest: { ...validKtavManifest(), upstreamFiles: null } })
      .map((item) => item.message).join(' '),
    /upstream sha256 of every vendored runtime file/,
  );
  const missingUpstream = { ...validKtavManifest(), upstreamFiles: { 'pure.js': 'nope' } };
  assert.ok(runKtavVendorCheck({ manifest: missingUpstream })
    .some((item) => /missing a pinned upstream sha256/.test(item.message)));
  const badUpstream = {
    ...validKtavManifest(),
    upstreamFiles: { 'pure.js': hashOf('other') },
  };
  assert.ok(runKtavVendorCheck({ manifest: badUpstream })
    .some((item) => /restoring the stripped sourceMappingURL line/.test(item.message)));
  const dirtyJs = `${KTAV_JS}${KTAV_TRAILER}`;
  const dirtyManifest = {
    ...validKtavManifest(),
    files: { 'pure.js': hashOf(dirtyJs) },
    upstreamFiles: { 'pure.js': hashOf(dirtyJs + KTAV_TRAILER) },
  };
  assert.ok(runKtavVendorCheck({
    manifest: dirtyManifest,
    text: { [`${KTAV_VENDOR}/pure.js`]: dirtyJs },
  }).some((item) => /must not contain a sourceMappingURL reference/.test(item.message)));
  const imports = 'import "node:fs";\nimport "./missing.js";\n';
  const importManifest = {
    ...validKtavManifest(),
    files: { 'pure.js': hashOf(imports) },
    upstreamFiles: { 'pure.js': hashOf(imports + KTAV_TRAILER) },
  };
  const importMessages = runKtavVendorCheck({
    manifest: importManifest,
    text: { [`${KTAV_VENDOR}/pure.js`]: imports },
  }).map((item) => item.message);
  assert.ok(importMessages.some((message) => /outside the vendored pure library/.test(message)));
  assert.ok(importMessages.some((message) => /imports missing vendored file/.test(message)));
  const extraMessages = runKtavVendorCheck({
    text: { [`${KTAV_VENDOR}/extra.js`]: 'x' },
  }).map((item) => item.message);
  assert.ok(extraMessages.includes('unexpected file in the vendored Ktav directory'));
});
