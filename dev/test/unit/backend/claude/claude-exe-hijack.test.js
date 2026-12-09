// Backend tests for skills/agent-new/assets/backends/claude.js —
// round-15 P0 regression: the spawn must use findClaudeExecutable()'s
// absolute path, never the bare `claude` name. With `shell: true` on Windows
// cmd.exe searches the cwd BEFORE PATH, and the cwd is the agent's own
// writable cell — so an agent can plant claude.cmd there and hijack the next
// spawn. NOTE: findClaudeExecutable() does NO execution probing — it
// validates candidates only with statSync isFile + accessSync X_OK — so the
// fakes below need no real CLI behavior at all; the JSON envelope exists only
// so a successful claude.call() round-trips its result text through.
// This machine may set NoDefaultCurrentDirectoryInExePath, which suppresses
// cmd.exe's cwd search; the end-to-end tests below delete it from the spawned
// children's env so they exercise the DEFAULT resolution the hijack relies on
// — the backend must never depend on that machine-local hardening.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const claudeUrl = new URL('../../../../../skills/agent-new/assets/backends/claude.js', import.meta.url);
const claude = await import(claudeUrl);

const rmQuiet = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows EPERM racing a just-killed child's cwd handle — cleanup must not fail the test */ }
};

describe('agent-tree backends/claude.js: executable resolution hijack (round 15 P0)', { timeout: 60000 }, () => {
  it('win32: a claude.cmd planted in the spawn cwd loses to the PATH-resolved absolute path (.cmd, path with spaces)', { skip: process.platform !== 'win32' }, () => {
    // Spaces in the temp dir names are deliberate: quoting-regression coverage.
    const safeDir = mkdtempSync(join(tmpdir(), 'claude exe safe dir-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'claude-exe-hijack-cell-'));
    // findClaudeExecutable() does no execution probing, so the fakes need no
    // real CLI behavior; the envelope only serves the call() round-trip.
    writeFileSync(join(safeDir, 'safe.js'), `console.log(JSON.stringify({ is_error: false, result: 'SAFE-PATH', session_id: 'exe-hijack-test', total_cost_usd: 0, usage: {} }));\n`);
    writeFileSync(join(safeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0safe.js"\r\n`);
    writeFileSync(join(cellDir, 'hijack.js'), `console.log(JSON.stringify({ is_error: false, result: 'HIJACKED-CWD', session_id: 'exe-hijack-test', total_cost_usd: 0, usage: {} }));\n`);
    writeFileSync(join(cellDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0hijack.js"\r\n`);
    // PRECONDITION, before any PATH mutation: prove cmd.exe's cwd-before-PATH
    // search — the planted file is exactly what the vulnerable spawn would run.
    // NoDefaultCurrentDirectoryInExePath is deleted so this is exactly default
    // cmd.exe resolution (cwd before PATH), reproducing the hijack experiment.
    const preEnv = { ...process.env };
    delete preEnv.NoDefaultCurrentDirectoryInExePath;
    const pre = spawnSync('claude --version', { shell: true, cwd: cellDir, encoding: 'utf8', env: preEnv });
    assert.match(String(pre.stdout), /HIJACKED-CWD/,
      'precondition failed: cmd.exe did not resolve the planted cwd claude.cmd before PATH — this test cannot reproduce the hijack');
    const savedPath = process.env.PATH;
    const savedNoCwdSearch = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath; // default Windows: cwd IS searched
    process.env.PATH = safeDir + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '30s' },
      });
      assert.equal(r.isError, false);
      assert.equal(r.result, 'SAFE-PATH');
      assert.doesNotMatch(String(r.result), /HIJACKED-CWD/);
      assert.equal(typeof r.sessionId === 'string' && r.sessionId.length > 0, true);
    } finally {
      process.env.PATH = savedPath;
      // restore: machine-local hardening must not mask the regression
      if (savedNoCwdSearch === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = savedNoCwdSearch;
      rmQuiet(safeDir);
      rmQuiet(cellDir);
    }
  });

  it('win32: a .exe resolved from a PATH dir with spaces is quoted and beats a planted cwd claude.cmd (robocopy provenance)', { skip: process.platform !== 'win32' }, () => {
    const safeDir2 = mkdtempSync(join(tmpdir(), 'claude exe spaced-')); // spaces deliberate
    const robocopy = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
    if (!existsSync(robocopy)) {
      rmQuiet(safeDir2);
      return; // skip: no Robocopy to shim from (should not happen on any real Windows)
    }
    copyFileSync(robocopy, join(safeDir2, 'claude.exe'));
    // PRECONDITION: the shim must exit nonzero with the Invalid Parameter
    // banner, otherwise it cannot prove provenance of what actually executed.
    const pre = spawnSync(join(safeDir2, 'claude.exe'), ['-p'], { encoding: 'utf8' });
    if (pre.status === 0 || !/Invalid Parameter/i.test(String(pre.stdout) + String(pre.stderr))) {
      rmQuiet(safeDir2);
      return; // skip: shim cannot prove provenance
    }
    const cellDir2 = mkdtempSync(join(tmpdir(), 'claude-exe-hijack-cell2-'));
    writeFileSync(join(cellDir2, 'hijack.js'), `console.log(JSON.stringify({ is_error: false, result: 'HIJACKED-CWD', session_id: 'exe-hijack-test', total_cost_usd: 0, usage: {} }));\n`);
    writeFileSync(join(cellDir2, 'claude.cmd'), `@echo off\r\nnode "%~dp0hijack.js"\r\n`);
    const savedPath = process.env.PATH;
    const savedNoCwdSearch = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath; // default Windows: cwd IS searched
    process.env.PATH = safeDir2 + delimiter + savedPath;
    try {
      const r = claude.call({
        cwd: cellDir2, addDir: cellDir2, agentsRootAbs: cellDir2,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '30s' },
      });
      assert.equal(r.isError, true); // robocopy exits 16
      assert.doesNotMatch(String(r.result), /HIJACKED-CWD/); // the planted cmd did NOT win
      assert.match(String(r.result), /Invalid Parameter/i); // the QUOTED, SPACED absolute .exe path is what executed
      assert.equal(r.launchFailed, undefined);
    } finally {
      process.env.PATH = savedPath;
      // restore: machine-local hardening must not mask the regression
      if (savedNoCwdSearch === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = savedNoCwdSearch;
      rmQuiet(safeDir2);
      rmQuiet(cellDir2);
    }
  });

  it('win32: findClaudeExecutable — PATHEXT order, absolute paths, and null when absent', { skip: process.platform !== 'win32' }, () => {
    const dir3 = mkdtempSync(join(tmpdir(), 'claude-resolve-order-'));
    // No probing happens (statSync isFile + accessSync X_OK only) — plain files suffice.
    writeFileSync(join(dir3, 'claude.cmd'), '');
    writeFileSync(join(dir3, 'claude.exe'), '');
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    process.env.PATH = dir3;
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD'; // pinned — the order is the assertion
    try {
      let r = claude.findClaudeExecutable();
      // The resolver returns the PATHEXT spelling verbatim ('claude.EXE' when
      // PATHEXT lists '.EXE'); the filesystem is case-insensitive, so compare
      // case-insensitively.
      assert.equal(r.toLowerCase(), join(dir3, 'claude.exe').toLowerCase()); // EXE before CMD per PATHEXT
      assert.equal(isAbsolute(r), true);
      rmSync(join(dir3, 'claude.exe'));
      r = claude.findClaudeExecutable();
      assert.equal(r.toLowerCase(), join(dir3, 'claude.cmd').toLowerCase());
      assert.equal(isAbsolute(r), true);
      rmSync(join(dir3, 'claude.cmd'));
      process.env.PATH = '';
      assert.equal(claude.findClaudeExecutable(), null);
    } finally {
      process.env.PATH = savedPath;
      process.env.PATHEXT = savedPathExt;
      rmQuiet(dir3);
    }
  });

  it('posix: executable regular file on PATH resolves; non-executable is skipped', { skip: process.platform === 'win32' }, () => {
    const dir4 = mkdtempSync(join(tmpdir(), 'claude-resolve-posix-'));
    writeFileSync(join(dir4, 'claude'), '');
    chmodSync(join(dir4, 'claude'), 0o644);
    const savedPath = process.env.PATH;
    process.env.PATH = dir4;
    try {
      assert.equal(claude.findClaudeExecutable(), null); // not X_OK
      chmodSync(join(dir4, 'claude'), 0o755);
      const r = claude.findClaudeExecutable();
      assert.equal(r, join(dir4, 'claude'));
      assert.equal(isAbsolute(r), true);
    } finally {
      process.env.PATH = savedPath;
      rmQuiet(dir4);
    }
  });
});
