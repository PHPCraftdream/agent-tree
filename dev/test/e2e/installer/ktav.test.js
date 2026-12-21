import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, tempRoot } from '../../helpers/installer/fixtures.js';
import { install } from '../../../../installer/lib/installer.js';
import { bundledSource } from '../../../../installer/lib/source.js';
import { Scope } from '../../../../installer/lib/scope.js';

const SAMPLE = [
  '## sample',
  'port: 8080',
  'targets.storagehost.address: old',
  'note: (',
  '    first',
  '    second',
  ')',
  'big: 9007199254740993',
  '',
].join('\n');

function runInstalledCopy(modulePath, samplePath) {
  const script = [
    "const { readFileSync } = await import('node:fs');",
    'try { globalThis.WebAssembly = undefined; } catch {}',
    "try { globalThis.fetch = () => { throw new Error('network access is forbidden'); }; } catch {}",
    "try { process.dlopen = () => { throw new Error('native addon loading is forbidden'); }; } catch {}",
    `const api = await import(${JSON.stringify(pathToFileURL(modulePath).href)});`,
    `const source = readFileSync(${JSON.stringify(samplePath)}, 'utf8');`,
    'const parsed = api.parseKtav(source);',
    "const edited = api.setKtavValue(source, ['port'], 9090);",
    `api.updateKtavFile(${JSON.stringify(samplePath)}, ['port'], 9090);`,
    'console.log(JSON.stringify({',
    '  port: parsed.port,',
    '  address: parsed.targets.storagehost.address,',
    '  note: parsed.note,',
    '  big: String(parsed.big),',
    '  bigType: typeof parsed.big,',
    `  formatted: api.formatKtav(${JSON.stringify('## c\n\n\n\na: 1\n')}),`,
    "  serialized: api.serializeKtav({ ok: true }),",
    '  edited,',
    `  reread: readFileSync(${JSON.stringify(samplePath)}, 'utf8'),`,
    '}));',
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dirname(samplePath),
    encoding: 'utf8',
  });
}

test('installed, copied and frozen skill copies read and write Ktav without node_modules', (t) => {
  const installedRoot = tempRoot(t, 'ktav-installed-');
  const installResult = install(bundledSource(), new Scope({ cwd: installedRoot }));
  assert.deepEqual(installResult.skipped, []);
  assert.ok(installResult.written >= 2);

  const copiedRoot = tempRoot(t, 'ktav-copied-');
  cpSync(join(ROOT, 'skills', 'agent-new'), join(copiedRoot, 'agent-new'), { recursive: true });

  const frozenRoot = tempRoot(t, 'ktav-frozen-');
  cpSync(join(ROOT, 'skills'), join(frozenRoot, 'skills'), { recursive: true });

  const modes = [
    ['installed', installedRoot, join(installedRoot, '.claude', 'skills', 'agent-new', 'assets', 'ktav', 'index.js')],
    ['copied-skill', copiedRoot, join(copiedRoot, 'agent-new', 'assets', 'ktav', 'index.js')],
    ['frozen-engine', frozenRoot, join(frozenRoot, 'skills', 'agent-new', 'assets', 'ktav', 'index.js')],
  ];
  for (const [name, base, modulePath] of modes) {
    assert.equal(existsSync(join(base, 'node_modules')), false, `${name}: unexpected node_modules`);
    const vendor = join(dirname(modulePath), 'vendor', 'ktav-0.9.0');
    for (const required of ['pure.js', 'LICENSE-MIT', 'LICENSE-APACHE', 'PROVENANCE.json']) {
      assert.ok(existsSync(join(vendor, required)), `${name}: missing ${required}`);
    }
    const samplePath = join(base, 'sample.ktav');
    writeFileSync(samplePath, SAMPLE);
    const result = runInstalledCopy(modulePath, samplePath);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.port, 8080);
    assert.equal(out.address, 'old');
    assert.equal(out.note, 'first\nsecond');
    assert.equal(out.big, '9007199254740993');
    assert.equal(out.bigType, 'bigint');
    assert.ok(out.formatted.includes('## c'));
    assert.equal(out.formatted.includes('\n\n\n'), false);
    assert.equal(out.serialized, 'ok: true\n');
    assert.ok(out.edited.includes('## sample'));
    assert.equal(out.reread, SAMPLE.replace('port: 8080', 'port: 9090'));
  }
});
