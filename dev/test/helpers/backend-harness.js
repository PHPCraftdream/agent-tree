// Shared test harness for runtime tests that spawn the real agent-tree.js engine
// (skills/agent-new/assets/agent-tree.js) as a child process against a
// STUB backend inside a throwaway temp sandbox. The real assets tree is never
// modified.
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ASSETS_SRC = join(REPO_ROOT, 'skills', 'agent-new', 'assets');

const STUB_SOURCE = `// <sandbox>/assets/backends/claude.js — STUB. Never calls the real claude CLI, never networks.
import { appendFileSync } from 'node:fs';

export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push'];

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

let n = 0;
export function call({ resumeSessionId, message }) {
  message = String(message ?? '');
  const log = process.env.AT_STUB_LOG;
  const rec = (ev) => { if (log) try { appendFileSync(log, JSON.stringify({ ev, t: new Date().toISOString(), resume: !!resumeSessionId, preview: message.slice(0, 100) }) + '\\n'); } catch {} };
  n++;
  rec('start');
  const m = /SLOWCALL:(\\d+)/.exec(message);
  const slowMs = m ? Number(m[1]) : (process.env.AT_STUB_SLOW_MS ? Number(process.env.AT_STUB_SLOW_MS) : 0);
  if (slowMs > 0) sleepSync(slowMs);
  if (message.includes('FORCE_FAIL') || process.env.AT_STUB_FAIL === '1') {
    rec('end');
    return { isError: true, result: 'STUB forced failure (test): ' + message.slice(0, 80) };
  }
  // no ^ anchor: the engine may prepend an envelope header (e.g. "[from: ... -> to: ...]")
  // before the marker, so match from the LAST ASKREPLY: to the end
  const ask = /ASKREPLY:([\\s\\S]+)$/.exec(message);  // simulate a model reply verbatim
  const result = ask ? ask[1] : 'STUB-OK: ' + message.slice(0, 200);
  rec('end');
  return { isError: false, result, sessionId: 'stub-' + process.pid + '-' + n, costUsd: 0.01, costAvailable: true, cacheReadTokens: 100 };
}
`;

// A detached engine child can still be exiting while its sandbox is removed; Windows then answers EBUSY or
// EPERM. Retry for up to half a minute instead of failing the test on a race that is not the test's subject.
/** Remove a tree; retries EBUSY/EPERM/ENOTEMPTY for up to 30 s (an exiting child may still hold it). */
export function removeSandbox(dir) {
  const busy = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 100 || !busy.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }
}

// gitRepo: the sandbox root becomes a git repository, the project repo the cells
// commit into (shared git). Off by default: most tests need no commits.
export function makeSandbox({ gitRepo = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tree-sandbox-'));
  const sandbox = {
    dir,
    agentsRoot: join(dir, '.agents'),
    engine: join(dir, 'assets', 'agent-tree.js'),
    stubLog: join(dir, 'stub-calls.jsonl'),
    cleanup: () => removeSandbox(dir),
  };
  try {
    cpSync(ASSETS_SRC, join(dir, 'assets'), { recursive: true });
    const stubPath = join(dir, 'assets', 'backends', 'claude.js');
    writeFileSync(stubPath, STUB_SOURCE);
    // Deliberate-break verification hook: replace the engine copy with a caller-supplied variant.
    if (process.env.AT_HARNESS_ENGINE_SRC) {
      copyFileSync(process.env.AT_HARNESS_ENGINE_SRC, sandbox.engine);
    }
    // SELF-CHECK: the stub must be valid ESM with the required exports, and the engine must exist.
    const stubWritten = readFileSync(stubPath, 'utf8');
    if (!stubWritten.includes('export const name') || !stubWritten.includes('export function call')) {
      throw new Error('stub backend self-check failed: missing required exports in ' + stubPath);
    }
    if (!existsSync(sandbox.engine)) {
      throw new Error('engine copy missing: ' + sandbox.engine);
    }
    if (gitRepo) {
      const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8', windowsHide: true });
      if (init.status !== 0) throw new Error('git init of the sandbox failed: ' + init.stderr);
    }
  } catch (err) {
    sandbox.cleanup();
    throw err;
  }
  return sandbox;
}

function engineArgv(sandboxDir, args) {
  return [join(sandboxDir, 'assets', 'agent-tree.js'), ...args, '--agents-root', join(sandboxDir, '.agents')];
}

function engineEnv(sandboxDir, env) {
  return {
    ...process.env,
    AT_STUB_LOG: join(sandboxDir, 'stub-calls.jsonl'),
    ...env,
  };
}

export function runEngine(sandboxDir, args, { stdin, env } = {}) {
  const r = spawnSync(process.execPath, engineArgv(sandboxDir, args), {
    encoding: 'utf8',
    input: stdin ?? '',
    cwd: sandboxDir,
    windowsHide: true,
    env: engineEnv(sandboxDir, env),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// Stop detached runs this test still owns (owner cancel verifies the run's own recorded
// pid/fingerprint in production and refuses unknown/lost/terminal runs), then remove the
// sandbox. Returns short failure codes; never throws, so callers can keep a primary error.
export function cleanupSandbox(sb, runIds = []) {
  const failures = [];
  for (const runId of new Set(runIds)) {
    if (!runId) continue;
    let result;
    try { result = runEngine(sb.dir, ['runs', 'cancel', runId]); }
    catch { failures.push('cancel-error'); continue; }
    if (![0, 3, 4, 11].includes(result.status)) failures.push(`cancel-${result.status}`);
  }
  try { sb.cleanup(); }
  catch (error) { failures.push(`remove-${error && error.code ? error.code : 'error'}`); }
  return failures;
}

export function runEngineAsync(sandboxDir, args, { stdin, env } = {}) {
  const child = spawn(process.execPath, engineArgv(sandboxDir, args), {
    cwd: sandboxDir,
    windowsHide: true,
    env: engineEnv(sandboxDir, env),
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (c) => stdout.push(c));
  child.stderr.on('data', (c) => stderr.push(c));
  if (stdin != null) {
    child.stdin.write(stdin);
  }
  child.stdin.end();
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        status: code,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
      });
    });
  });
  return { child, done };
}

export function readStubCalls(sandboxDir) {
  const logPath = join(sandboxDir, 'stub-calls.jsonl');
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

export function passportFromStatus(run) {
  const markers = ['\nliveness:', '\n--- tail of dialog.md ---'];
  let text = run.stdout;
  let cut = -1;
  for (const m of markers) {
    const i = text.indexOf(m);
    if (i !== -1 && (cut === -1 || i < cut)) cut = i;
  }
  if (cut !== -1) text = text.slice(0, cut);
  return JSON.parse(text);
}

export function statusPassport(sandboxDir, address) {
  return passportFromStatus(runEngine(sandboxDir, ['status', address]));
}

export function sessionListJson(sandboxDir, address) {
  return JSON.parse(runEngine(sandboxDir, ['session', 'list', address, '--json']).stdout).sessions;
}
