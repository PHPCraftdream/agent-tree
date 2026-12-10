// A FAKE `codex` executable for backend tests: a script written into a temp folder and put first
// on a controlled PATH. The real Codex binary is never needed by the suite. Behaviour is chosen per
// run by FAKE_CODEX_MODE (see IMPL). Sessions live in <FAKE_CODEX_HOME>/sessions.json, so a resume
// of an unknown id fails before any turn, as the live probe P9 showed.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const IMPL = `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_LOG) {
  fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv: args, cwd: process.cwd() }) + '\\n');
}
const mode = process.env.FAKE_CODEX_MODE || 'ok';
const home = process.env.FAKE_CODEX_HOME || process.cwd();
const store = path.join(home, 'sessions.json');
const load = () => { try { return JSON.parse(fs.readFileSync(store, 'utf8')); } catch { return []; } };
const save = (ids) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(store, JSON.stringify(ids)); };
const emit = (ev) => process.stdout.write(JSON.stringify(ev) + '\\n');
// exec resume|fork: the session id is the argument before the trailing '-' (the adapter order).
const sub = args[0] === 'exec' && (args[1] === 'resume' || args[1] === 'fork') ? args[1] : 'exec';
const resumeId = sub === 'exec' ? null : args[args.length - 2];
if (mode === 'hang') {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(child.pid));
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    if (sub === 'resume' && !load().includes(resumeId)) {
      process.stderr.write('Error: thread/resume: thread/resume failed: no rollout found for thread id ' + resumeId + ' (code -32600)\\n');
      process.exit(1);
    }
    let id;
    if (sub === 'fork') { id = crypto.randomUUID(); const ids = load(); ids.push(id); save(ids); }
    else if (sub === 'resume') id = resumeId;
    else { id = crypto.randomUUID(); const ids = load(); ids.push(id); save(ids); }
    if (mode === 'stop') { process.stderr.write('codex: stop refusal\\n'); process.exit(75); }
    if (mode === 'abnormal') { emit({ type: 'thread.started', thread_id: id }); emit({ type: 'turn.started' }); process.stderr.write('boom\\n'); process.exit(3); }
    if (mode === 'malformed') { process.stdout.write('not json at all\\n'); process.exit(0); }
    emit({ type: 'thread.started', thread_id: id });
    emit({ type: 'turn.started' });
    if (mode === 'failed') { emit({ type: 'turn.failed', error: { message: 'model_not_found' } }); process.exit(1); }
    const text = mode === 'env' ? 'ENV: ' + process.env.FAKE_MARK : 'FAKE: ' + input;
    emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } });
    if (mode !== 'no-usage') {
      emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 7, output_tokens: 3 } });
    }
    process.exit(0);
  });
}
`;

// Writes the fake `codex` (codex.cmd on Windows, an sh script elsewhere) and its implementation
// into `dir`. Returns the folder to put first on PATH and the argv log path.
export function installFakeCodex(dir) {
  mkdirSync(dir, { recursive: true });
  const impl = join(dir, 'fake-codex-impl.cjs');
  writeFileSync(impl, IMPL);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
  } else {
    const shim = join(dir, 'codex');
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
  return { dir, log: join(dir, 'argv.log') };
}

// The environment that makes the fake the first codex the adapter finds. The fake folder goes
// FIRST and the caller's PATH stays after it: the worker spawns through the command shell, which
// needs cmd.exe on PATH (a PATH holding only the fake folder gave ENOENT: spawn cmd.exe).
export function fakeCodexEnv(fake) {
  return { PATH: [fake.dir, process.env.PATH || ''].filter(Boolean).join(delimiter) };
}
