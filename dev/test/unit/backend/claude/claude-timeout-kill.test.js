// Backend tests for skills/agent-new/assets/backends/claude.js:
// (1) a call timeout must kill the WHOLE process tree (Windows: taskkill /T /F;
//     POSIX: detached process-group SIGKILL) — not just the direct cmd.exe/sh
//     child. The harness spawns a fake `claude` that detaches a grandchild
//     which would write a marker file 2.5s after ITS OWN start; if the tree
//     kill works, the grandchild is dead before it can write. The 4s wait and
//     the 1s timeout dominate this test's runtime — that cost is the point.
// (2) a missing `claude` binary is classified launchFailed BEFORE any spawn —
//     the resolver reads PATH directly, so the same call with an emptied PATH
//     must return launchFailed: true, not a "ran and died" turn.
// (3) regression guard: a normal completion through the new worker-based spawn
//     still parses the JSON envelope end to end.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const claudeUrl = new URL('../../../../../skills/agent-new/assets/backends/claude.js', import.meta.url);
const claude = await import(claudeUrl);

const rmQuiet = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows EPERM racing a just-killed child's cwd handle — cleanup must not fail the test */ }
};

const FAKE_BODY = (grandchildPath, markerPath) =>
  `const { spawn } = require('node:child_process');\n`
  + `spawn(${JSON.stringify('node ' + JSON.stringify(grandchildPath) + ' ' + JSON.stringify(markerPath))}, { shell: true });\n`
  + `setInterval(() => {}, 1000);\n`;

describe('agent-tree backends/claude.js: timeout tree-kill and launchFailed classification', { timeout: 60000 }, () => {
  it('call timeout kills the whole process tree, not just the shell', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    const grandchildPath = join(fakeDir, 'grandchild.js');
    const markerPath = join(fakeDir, 'marker.txt');
    writeFileSync(grandchildPath,
      `setTimeout(() => require('node:fs').writeFileSync(process.argv[2], 'x'), 2500);\n`);
    const fakePath = join(fakeDir, 'fake.js');
    writeFileSync(fakePath, FAKE_BODY(grandchildPath, markerPath));
    if (process.platform === 'win32') {
      writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0fake.js"\r\n`);
    } else {
      const claudePath = join(fakeDir, 'claude');
      writeFileSync(claudePath, '#!/usr/bin/env node\n' + FAKE_BODY(grandchildPath, markerPath));
      chmodSync(claudePath, 0o755);
    }
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT; // remembered, not changed
    process.env.PATH = fakeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '1s' },
      });
      assert.equal(r.isError, true);
      assert.match(String(r.result), /RAN and then died/);
      assert.ok(!r.launchFailed, 'a timeout kill RAN — launchFailed must NOT be set');

      // The grandchild would write its marker 2.5s after its own start; a
      // whole-tree kill means it never gets to. The 4s wait gives any
      // not-killed grandchild ample time to prove the kill failed.
      await new Promise((resolve) => setTimeout(resolve, 4000));
      assert.equal(existsSync(markerPath), false,
        'grandchild survived the timeout kill — the tree was NOT killed');
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('missing claude binary is launchFailed, not a ran-and-died turn', () => {
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    try {
      const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
      try {
        const r = claude.call({
          cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
          model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
          backendOpts: { timeout: '1s' },
        });
        assert.equal(r.launchFailed, true, 'must be the launchFailed FIELD, not just isError');
        assert.equal(r.isError, true);
        assert.match(String(r.result).toLowerCase(), /not found/);
      } finally {
        rmQuiet(cellDir);
      }
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('normal completion still parses the JSON envelope end to end', () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-ok-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    writeFileSync(join(fakeDir, 'ok.js'),
      `console.log(JSON.stringify({ result: 'ok', session_id: 'smoke-1', total_cost_usd: 0.5, usage: { cache_read_input_tokens: 10 } }));\n`);
    if (process.platform === 'win32') {
      writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0ok.js"\r\n`);
    } else {
      const claudePath = join(fakeDir, 'claude');
      writeFileSync(claudePath,
        `#!/usr/bin/env node\n`
        + `console.log(JSON.stringify({ result: 'ok', session_id: 'smoke-1', total_cost_usd: 0.5, usage: { cache_read_input_tokens: 10 } }));\n`);
      chmodSync(claudePath, 0o755);
    }
    const savedPath = process.env.PATH;
    process.env.PATH = fakeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
      });
      assert.equal(r.isError, false);
      assert.equal(r.sessionId, 'smoke-1');
      assert.equal(r.costUsd, 0.5);
      assert.equal(r.costAvailable, true);
      assert.equal(r.cacheReadTokens, 10);
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });
});
