// A FAKE `rush` executable for backend tests: a script written into a temp folder, put
// first on a controlled PATH. The real rush binary is never needed by the suite.
// Behaviour is chosen per run by FAKE_RUSH_MODE (see IMPL) and the session store is a
// sessions.json inside the --data-dir, so continuity (a known id resumes; an unknown id
// from another store is "Session not found") is modelled the way the live probes showed it.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const IMPL = `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
if (process.env.FAKE_RUSH_LOG) fs.appendFileSync(process.env.FAKE_RUSH_LOG, JSON.stringify(args) + '\\n');
const dataDir = val('--data-dir') || path.join(process.cwd(), '.rush');
const store = path.join(dataDir, 'sessions.json');
const load = () => { try { return JSON.parse(fs.readFileSync(store, 'utf8')); } catch { return []; } };
const save = (ids) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(store, JSON.stringify(ids)); };
const mode = process.env.FAKE_RUSH_MODE || 'ok';
const sub = args[0] === 'sessions' ? 'sessions ' + args[1] : args[0] === 'models' ? 'models ' + args[1] : args[0];
if (sub === 'models efforts') {
  // Read-only resolution, as rush models efforts prints it: the resolved line ends in provider/model.
  const spec = args[2];
  const known = {
    'hl': 'Haiku (top, 1M) - local-cli/cli-claude-haiku-5-5',
    'hs': 'Sol 6.2 - local-cli/cli-codex-gpt-6-2-sol',
    'glm5_3_flash-low': 'GLM 5.3 flash (atom: glm5_3_flash) \\u2014 zai/glm-5.3-flash',
  };
  if (process.env.FAKE_RUSH_MODELS === 'fail') { process.stderr.write('ERROR resolver unavailable\\n'); process.exit(1); }
  const line = known[spec] || (spec && spec.includes('/') ? spec + ' \\u2014 ' + spec : null);
  if (!line) { process.stderr.write('"' + spec + '" is not a recognized atom, short code, or provider/model\\n'); process.exit(1); }
  process.stdout.write(line + '\\nPROVIDER SEMANTICS:\\n  fake\\n'); process.exit(0);
}
if (sub === 'sessions show') {
  const id = args[2];
  if (load().includes(id)) { process.stdout.write(JSON.stringify({ id }) + '\\n'); process.exit(0); }
  process.stderr.write('Session not found: ' + id + '.\\n'); process.exit(1);
}
if (sub === 'sessions fork') {
  const src = args[2]; const id = val('--session'); const ids = load();
  if (!ids.includes(src)) { process.stderr.write('Session not found: ' + src + '.\\n'); process.exit(1); }
  ids.push(id); save(ids); process.stdout.write(id + '\\n'); process.exit(0);
}
if (sub !== 'run') { process.stderr.write('fake rush: unknown command ' + sub + '\\n'); process.exit(2); }
if (mode === 'stop') { process.stderr.write('rush: stop refusal\\n'); process.exit(75); }
if (mode === 'hang') {
  // A grandchild the tree kill must reach: its pid goes to FAKE_RUSH_PIDFILE.
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_RUSH_PIDFILE, String(child.pid));
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    const sid = val('--session');
    const ids = load();
    if (!ids.includes(sid)) { ids.push(sid); save(ids); }
    const cost = process.env.FAKE_RUSH_COST === undefined ? 0 : Number(process.env.FAKE_RUSH_COST);
    const usage = { delta_tokens: 10, session: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 7, cost_usd: 0 } };
    if (process.env.FAKE_RUSH_COST !== 'absent') usage.delta_cost_usd = cost;
    const env = { session_id: sid, exit_reason: 'end_turn', final_text: 'FAKE: ' + input, tool_calls: [], usage };
    if (mode === 'env') env.final_text = 'ENV: ' + process.env.FAKE_MARK;
    if (mode === 'timeout') { env.exit_reason = 'timeout'; env.error = 'run timeout exceeded (source: --timeout)'; env.final_text = ''; process.stdout.write(JSON.stringify(env)); process.exit(1); }
    if (mode === 'unfinished') { env.exit_reason = 'awaiting_answer'; env.final_text = 'Which file?'; }
    if (mode === 'abnormal') { process.stderr.write('boom\\n'); process.exit(3); }
    if (mode === 'malformed') { process.stdout.write('not json at all'); process.exit(0); }
    if (mode === 'no-session-id') delete env.session_id;
    process.stdout.write(JSON.stringify(env));
    process.exit(0);
  });
}
`;

// Writes the fake `rush` (rush.cmd on Windows, an sh script elsewhere) and its
// implementation into `dir`. Returns the folder to put first on PATH and the log path.
export function installFakeRush(dir) {
  mkdirSync(dir, { recursive: true });
  const impl = join(dir, 'fake-rush-impl.cjs');
  writeFileSync(impl, IMPL);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'rush.cmd'), `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
  } else {
    const shim = join(dir, 'rush');
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
  return { dir, log: join(dir, 'argv.log') };
}

// The environment that makes the fake the first rush the adapter finds. The fake folder goes
// FIRST and the caller's PATH stays after it: the worker spawns through the command shell
// (shell:true), which needs cmd.exe on PATH when ComSpec is not visible to the worker thread
// (a PATH holding only the fake folder gave ENOENT: spawn cmd.exe).
export function fakeRushEnv(fake) {
  return { PATH: [fake.dir, process.env.PATH || ''].filter(Boolean).join(delimiter) };
}
