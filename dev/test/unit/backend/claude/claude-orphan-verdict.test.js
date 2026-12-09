// Backend tests for skills/agent-new/assets/backends/claude.js —
// round-16: (1) a CONFIRMED timeout tree-kill must carry the contract's typed
// `orphanPossible: false` verdict with the timeout echoed in configured units
// (before the fix the field was only ever `true`/absent, so every confirmed
// kill wedged the session lock behind a manual `locks release --force` via the
// engine's text fallback); (2) engine-level: the same, end to end — a birth
// whose call is killed by a confirmed 1s timeout must leave the session lock
// cleanly released, no `suspectedOrphan`, no `.orphan-suspected` sidecar;
// (3) error JSON responses must carry cost fields.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox, runEngine } from '../../../helpers/backend-harness.js';

const claudeUrl = new URL('../../../../../skills/agent-new/assets/backends/claude.js', import.meta.url);
const claude = await import(claudeUrl);

const rmQuiet = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows EPERM racing a just-killed child's cwd handle — cleanup must not fail the test */ }
};

const writeSleepingFake = (fakeDir) => {
  writeFileSync(join(fakeDir, 'fake.js'), `setTimeout(() => process.exit(0), 20000);\n`);
  if (process.platform === 'win32') {
    writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0fake.js"\r\n`);
  } else {
    const claudePath = join(fakeDir, 'claude');
    writeFileSync(claudePath, `#!/usr/bin/env node\nsetTimeout(() => process.exit(0), 20000);\n`);
    chmodSync(claudePath, 0o755);
  }
};

describe('agent-tree backends/claude.js: round-16 orphan verdict + error-cost fields', { timeout: 120000 }, () => {
  it('a confirmed timeout tree-kill returns the typed orphanPossible:false verdict with the timeout in configured units', () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-orphan-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    writeSleepingFake(fakeDir);
    const savedPath = process.env.PATH;
    process.env.PATH = fakeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '1s' },
      });
      assert.equal(r.isError, true);
      assert.equal(r.orphanPossible, false, 'THE typed verdict: a confirmed kill must be exactly false, not truthy');
      assert.equal(r.launchFailed, false);
      assert.match(String(r.result), /--backend-opt timeout=1s/);
      assert.doesNotMatch(String(r.result), /\d+-minute call timeout/);
      assert.match(String(r.result), /RAN and then died/);
      assert.match(String(r.result), /ETIMEDOUT/);
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('engine-level: a birth killed by a confirmed timeout releases the session lock cleanly — no suspectedOrphan, no .orphan-suspected sidecar', () => {
    const sb = makeSandbox();
    try {
      // OVERWRITE the harness stub with the REAL backend — this test needs the
      // real timeout tree-kill, not the stub.
      copyFileSync(fileURLToPath(new URL('../../../../../skills/agent-new/assets/backends/claude.js', import.meta.url)),
        join(sb.dir, 'assets', 'backends', 'claude.js'));
      const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-engine-orphan-'));
      writeSleepingFake(fakeDir);
      try {
        const run = runEngine(sb.dir, ['new', 'a', '--role', 'x', '--backend-opt', 'timeout=1s'],
          { stdin: 'brief', env: { PATH: fakeDir + delimiter + process.env.PATH } });
        assert.equal(run.status, 4, 'the birth call must fail (timeout kill)');
        const out = run.stdout + '\n' + run.stderr;
        assert.match(out, /timeout=1s/);
        assert.doesNotMatch(out, /\d+-minute call timeout/);
        const locksDir = join(sb.agentsRoot, '_meta', 'a', 'locks'); // real path: META_ROOT/<address>/locks
        assert.equal(existsSync(join(locksDir, 'main.json')), false,
          'session lock must be RELEASED after a confirmed kill — suspectedOrphan wedging is the bug');
        assert.equal(existsSync(join(locksDir, 'main.json.orphan-suspected')), false,
          'no orphan-suspected sidecar may exist');
        if (existsSync(locksDir)) {
          assert.deepEqual(readdirSync(locksDir).filter((n) => n.includes('orphan-suspected')), []);
        }
      } finally {
        rmQuiet(fakeDir);
      }
    } finally {
      sb.cleanup();
    }
  });

  it('an error JSON response carrying total_cost_usd books costUsd/costAvailable instead of discarding them', () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-errcost-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    writeFileSync(join(fakeDir, 'ok.js'),
      `console.log(JSON.stringify({ is_error: true, result: 'model overloaded', total_cost_usd: 0.25 }));\n`);
    if (process.platform === 'win32') {
      writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0ok.js"\r\n`);
    } else {
      const claudePath = join(fakeDir, 'claude');
      writeFileSync(claudePath, `#!/usr/bin/env node\n` + `console.log(JSON.stringify({ is_error: true, result: 'model overloaded', total_cost_usd: 0.25 }));\n`);
      chmodSync(claudePath, 0o755);
    }
    const savedPath = process.env.PATH;
    process.env.PATH = fakeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
      });
      assert.equal(r.isError, true);
      assert.equal(r.result, 'model overloaded');
      assert.equal(r.costUsd, 0.25);
      assert.equal(r.costAvailable, true);
      assert.equal(r.launchFailed, undefined);
      assert.equal(r.orphanPossible, undefined);
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('an error JSON response without total_cost_usd stays unknown-cost (costUsd 0, costAvailable false)', () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-errnocost-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    writeFileSync(join(fakeDir, 'ok.js'),
      `console.log(JSON.stringify({ is_error: true, result: 'refused by policy' }));\n`);
    if (process.platform === 'win32') {
      writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0ok.js"\r\n`);
    } else {
      const claudePath = join(fakeDir, 'claude');
      writeFileSync(claudePath, `#!/usr/bin/env node\n` + `console.log(JSON.stringify({ is_error: true, result: 'refused by policy' }));\n`);
      chmodSync(claudePath, 0o755);
    }
    const savedPath = process.env.PATH;
    process.env.PATH = fakeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
      });
      assert.equal(r.isError, true);
      assert.equal(r.costUsd, 0);
      assert.equal(r.costAvailable, false);
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });
});
