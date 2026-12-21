// Runtime tests for --cwd resolution, reserved _meta service-file addresses,
// and atomic .gitignore writes:
//   1. a relative --cwd (`.`) must resolve to an absolute projectDir — the
//      backend's --add-dir and the AGENTS_ROOT glob must both be absolute, and
//      the generated project .gitignore must match the real dotted root;
//   2. first address segments colliding with engine service files directly
//      under _meta/ are refused before any billed backend call;
//   3. (static) all .gitignore writes go through the atomic helper.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, isAbsolute, relative as pathRelative, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeSandbox, runEngine, readStubCalls } from '../../helpers/backend-harness.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// The implementations live in foundation/git/repository.js, not a facade.
const ENGINE_SRC = join(REPO_ROOT, 'skills', 'agent-new', 'assets', 'lib', 'foundation', 'git', 'repository.js');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// Every path under `root` with its type and (for files) content, sorted; proves a diagnosis left the tree untouched.
function snapshot(root) {
  const rows = [];
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { rows.push(`d:${rel}`); walk(full, rel); }
      else rows.push(`f:${rel}:${readFileSync(full, 'utf8')}`);
    }
  };
  walk(root);
  return rows;
}

const RECORDER_STUB = `// test recorder stub: logs the addDir / agentsRootAbs the engine hands the backend
import { appendFileSync } from 'node:fs';

export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push'];

export function call(opts) {
  const log = process.env.AT_STUB_LOG;
  if (log) try { appendFileSync(log, JSON.stringify({ ev: 'start', addDir: opts.addDir, agentsRootAbs: opts.agentsRootAbs }) + '\\n'); } catch {}
  return { isError: false, result: 'STUB-OK', sessionId: 'stub-1', costUsd: 0.01, costAvailable: true, cacheReadTokens: 0 };
}
`;

describe('agent-tree runtime: --cwd resolution, gitignore, reserved root names', () => {
  it('--cwd . resolves to an absolute projectDir: --add-dir and the _meta deny glob are absolute, and the generated .gitignore matches the real dotted agents root', () => {
    const sb = makeSandbox();
    try {
      // Replace the harness stub with one that records the path arguments.
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), RECORDER_STUB);
      const stubLog = join(sb.dir, 'stub-calls.jsonl');

      // NO --agents-root: AGENTS_ROOT must derive from the (relative) --cwd.
      const r = spawnSync(process.execPath, [join(sb.dir, 'assets', 'agent-tree.js'), 'new', 'a', '--role', 'r', '--cwd', '.'], {
        cwd: sb.dir,
        encoding: 'utf8',
        input: 'brief',
        windowsHide: true,
        env: { ...process.env, AT_STUB_LOG: stubLog },
      });
      assert.equal(r.status, 0, plain(r.stderr));

      const calls = readFileSync(stubLog, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
      assert.equal(calls.length, 1, 'exactly one backend call expected');
      const rec = calls[0];

      // --add-dir must be absolute and point at the sandbox (project) dir.
      assert.equal(isAbsolute(rec.addDir), true, `addDir must be absolute, got: ${rec.addDir}`);
      assert.equal(pathRelative(pathResolve(sb.dir), pathResolve(rec.addDir)), '', 'addDir must resolve to the sandbox dir');

      // agentsRootAbs (glob form) must be absolute and end in /.agents.
      const globAgentsRoot = String(rec.agentsRootAbs).replace(/\\/g, '/');
      assert.equal(isAbsolute(globAgentsRoot), true, `agentsRootAbs must be absolute, got: ${rec.agentsRootAbs}`);
      assert.ok(globAgentsRoot.endsWith('/.agents'), `agentsRootAbs must end with /.agents, got: ${globAgentsRoot}`);

      // Generated project .gitignore: real dotted patterns, no missing-dot pattern.
      // Format 7: the tracked/ignored split is `_meta/*` + `!_meta/config.json`
      // (the fence stays committable; the private layer does not).
      const gi = readFileSync(join(sb.dir, '.gitignore'), 'utf8');
      assert.ok(gi.includes('.agents/**/.git/'), `.gitignore must contain the dotted .git pattern:\n${gi}`);
      assert.ok(gi.includes('.agents/_meta/*'), `.gitignore must contain the dotted _meta glob:\n${gi}`);
      assert.ok(gi.includes('!.agents/_meta/config.json'), `.gitignore must keep the fence committable:\n${gi}`);
      assert.ok(gi.includes('.agents/_meta/**/locks/'), `.gitignore must contain the dotted locks pattern:\n${gi}`);
      assert.doesNotMatch(gi, /^agents\//m, '.gitignore must NOT contain the missing-dot "agents/" pattern');
      assert.doesNotMatch(gi, /^\.agents\/_meta\/$/m, 'a format-7 tree must NOT ignore the whole _meta directory');

      // End-to-end: git itself must ignore the nested cell repo via the pattern.
      assert.equal(spawnSync('git', ['init'], { cwd: sb.dir, windowsHide: true }).status, 0);
      // The pattern ends in '/' (directory only): git can only match it against a path that is a directory.
      // The cell has no .git of its own now, so create the directory the pattern is meant for.
      mkdirSync(join(sb.dir, '.agents', 'a', '.git'), { recursive: true });
      const chk = spawnSync('git', ['check-ignore', '.agents/a/.git'], { cwd: sb.dir, encoding: 'utf8', windowsHide: true });
      assert.equal(chk.status, 0, `git check-ignore .agents/a/.git failed: ${chk.stderr}`);
      // The tracked/ignored split, proven through git: the private local layer is ignored,
      // the format fence is not.
      mkdirSync(join(sb.dir, '.agents', '_meta'), { recursive: true });
      writeFileSync(join(sb.dir, '.agents', '_meta', 'local.ktav'), 'prompt_retention: local\n');
      writeFileSync(join(sb.dir, '.agents', '_meta', 'config.json'), '{"format_version":7}\n');
      assert.equal(spawnSync('git', ['check-ignore', '.agents/_meta/local.ktav'], { cwd: sb.dir, encoding: 'utf8', windowsHide: true }).status, 0,
        'the private local.ktav must be ignored');
      assert.equal(spawnSync('git', ['check-ignore', '.agents/_meta/config.json'], { cwd: sb.dir, encoding: 'utf8', windowsHide: true }).status, 1,
        'the tracked format fence must NOT be ignored');
    } finally {
      sb.cleanup();
    }
  });

  it('reserved root-level service names are refused as addresses', () => {
    const sb = makeSandbox();
    try {
      for (const name of ['config.json', 'config.ktav', 'local.ktav', 'cost-journal.jsonl', 'root_orphan_ledger.json', 'preamble.md']) {
        const r = runEngine(sb.dir, ['new', name, '--role', 'r'], { stdin: 'brief' });
        assert.equal(r.status, 1, `${name}: expected exit 1, got ${r.status}; stderr: ${plain(r.stderr)}`);
        assert.match(plain(r.stderr), /reserved/, `${name}: stderr must say "reserved"`);
      }
      const starts = readStubCalls(sb.dir).filter((x) => x.ev === 'start').length;
      assert.equal(starts, 0, 'refusals must happen before any billed backend call');

      // Positive control: a NESTED segment with the same name is fine
      // (parent cell must exist first, per the engine's own rule).
      const parent = runEngine(sb.dir, ['new', 'x', '--role', 'r'], { stdin: 'brief' });
      assert.equal(parent.status, 0, plain(parent.stderr));
      const ok = runEngine(sb.dir, ['new', 'x/config.json', '--role', 'r'], { stdin: 'brief' });
      assert.equal(ok.status, 0, plain(ok.stderr));
      assert.ok(existsSync(join(sb.agentsRoot, 'x', 'config.json')), 'nested cell directory x/config.json must exist');
      // The new Ktav reserved child name is refused as a cell address, before any call.
      const ktavRefused = runEngine(sb.dir, ['new', 'x/agent.ktav', '--role', 'r'], { stdin: 'brief' });
      assert.equal(ktavRefused.status, 1, plain(ktavRefused.stderr));
      assert.match(plain(ktavRefused.stderr), /reserved/i);
      assert.equal(existsSync(join(sb.agentsRoot, '_meta', 'x', 'agent.ktav', 'passport.json')), false);
    } finally {
      sb.cleanup();
    }
  });

  it('.gitignore writes are atomic-shaped (no writeFileSync left in ensureProjectGitignore/initCellGit)', () => {
    const src = readFileSync(ENGINE_SRC, 'utf8');
    // The end marker matches either a bare '\nfunction ' or an exported
    // '\nexport function ' — every function in repository.js past ensureProjectGitignore
    // is exported since the module split, so a bare-only search would run off
    // the end of the file and never find a next-function boundary.
    const fnSrc = (startMarker) => {
      const i = src.indexOf(startMarker);
      assert.ok(i !== -1, `marker not found: ${startMarker}`);
      const searchFrom = i + startMarker.length;
      const jBare = src.indexOf('\nfunction ', searchFrom);
      const jExported = src.indexOf('\nexport function ', searchFrom);
      const candidates = [jBare, jExported].filter((x) => x !== -1);
      assert.ok(candidates.length > 0, `end marker not found after ${startMarker}`);
      return src.slice(i, Math.min(...candidates));
    };
    const ensure = fnSrc('function ensureProjectGitignore');
    const cellIgnore = fnSrc('function ensureCellGitignore');
    for (const [name, fnSrcText] of [['ensureProjectGitignore', ensure], ['ensureCellGitignore', cellIgnore]]) {
      assert.ok(!fnSrcText.includes('writeFileSync('), `${name} must not use plain writeFileSync`);
      assert.ok(fnSrcText.includes('writeJsonAtomic('), `${name} must write via writeJsonAtomic`);
    }
  });

  it('populated parent-cell reserved paths refuse new, delegate area and legacy area approve before writes or backend calls', () => {
    const sb = makeSandbox();
    try {
      const made = runEngine(sb.dir, ['new', 'backend', '--role', 'lead'], { stdin: 'brief' });
      assert.equal(made.status, 0, plain(made.stderr));
      const parentCell = join(sb.agentsRoot, 'backend');
      mkdirSync(join(parentCell, 'notes'), { recursive: true });
      writeFileSync(join(parentCell, 'notes', 'keep.md'), 'notes memory');
      mkdirSync(join(parentCell, 'tasks'), { recursive: true });
      writeFileSync(join(parentCell, 'tasks', 'open.md'), 'open brief');
      mkdirSync(join(parentCell, 'prompts'), { recursive: true });
      writeFileSync(join(parentCell, 'prompts', 'copy.md'), 'prompt copy');
      writeFileSync(join(parentCell, 'preamble.md'), 'Rule');
      writeFileSync(join(parentCell, 'node.json'), '{}');
      mkdirSync(join(parentCell, '.git'), { recursive: true });
      const startsBefore = readStubCalls(sb.dir).filter((x) => x.ev === 'start').length;
      const passportPath = join(sb.agentsRoot, '_meta', 'backend', 'passport.json');

      for (const name of ['notes', 'TASKS', 'Prompts', 'Charter.MD', 'PREAMBLE.md', 'node.json', '.GIT', '.gitignore']) {
        const refused = runEngine(sb.dir, ['new', `backend/${name}`, '--role', 'x'], { stdin: 'brief' });
        assert.equal(refused.status, 1, `${name}: ${plain(refused.stderr)}`);
        assert.match(plain(refused.stderr), /reserved|collides/i, name);
        assert.equal(existsSync(join(sb.agentsRoot, '_meta', 'backend', name, 'passport.json')), false, name);
      }
      assert.equal(readStubCalls(sb.dir).filter((x) => x.ev === 'start').length, startsBefore, 'new refused before billing');
      assert.equal(JSON.parse(readFileSync(passportPath, 'utf8')).children.length, 0);

      const asked = runEngine(sb.dir, ['delegate', 'area', 'backend/notes', '--role', 'x'], {
        env: { AGENT_TREE_CALLER: 'backend' },
      });
      assert.equal(asked.status, 1, plain(asked.stderr));
      assert.match(plain(asked.stderr), /reserved|collides/i);
      assert.equal(JSON.parse(readFileSync(passportPath, 'utf8')).pending_requests.length, 0, 'delegate area recorded nothing');

      const meta = JSON.parse(readFileSync(passportPath, 'utf8'));
      meta.pending_requests = [{
        kind: 'area', address: 'backend/notes', role: 'legacy', model: 'claude-haiku-4-5', effort: 'low',
        source: null, reason: 'legacy pending', time: '2026-12-09T00:00:00.000Z', requester: 'backend',
        backend: 'claude', backend_opts: {},
      }];
      writeFileSync(passportPath, JSON.stringify(meta, null, 2) + '\n');
      const before = snapshot(sb.agentsRoot);
      const approved = runEngine(sb.dir, ['area', 'approve', 'backend/notes']);
      assert.equal(approved.status, 1, plain(approved.stderr));
      assert.match(plain(approved.stderr), /reserved|collides/i);
      assert.equal(JSON.parse(readFileSync(passportPath, 'utf8')).pending_requests.length, 1, 'legacy request stays pending');
      assert.equal(existsSync(join(sb.agentsRoot, '_meta', 'backend', 'notes', 'passport.json')), false);
      assert.equal(readStubCalls(sb.dir).filter((x) => x.ev === 'start').length, startsBefore, 'no backend invoked');
      assert.equal(readFileSync(join(parentCell, 'notes', 'keep.md'), 'utf8'), 'notes memory');
      assert.deepEqual(snapshot(sb.agentsRoot), before, 'refusal writes nothing');
    } finally {
      sb.cleanup();
    }
  });

  it('safe reserved child names are still allowed as root names; root .git and case aliases are refused', () => {
    const sb = makeSandbox();
    try {
      for (const name of ['notes', 'tasks', 'prompts', 'charter.md', 'node.json', '.gitignore']) {
        const made = runEngine(sb.dir, ['new', name, '--role', 'root'], { stdin: 'brief' });
        assert.equal(made.status, 0, `${name}: ${plain(made.stderr)}`);
        assert.ok(existsSync(join(sb.agentsRoot, name, 'charter.md')), `${name} root cell exists`);
      }
      const starts = readStubCalls(sb.dir).filter((x) => x.ev === 'start').length;
      // The engine's existing _meta/config.json is the physical service fixture;
      // never create a case-alias directory beside it.
      for (const name of ['.git', '.GIT', 'CONFIG.JSON', '_META']) {
        const refused = runEngine(sb.dir, ['new', name, '--role', 'root'], { stdin: 'brief' });
        assert.equal(refused.status, 1, `${name}: ${plain(refused.stderr)}`);
        assert.match(plain(refused.stderr), /reserved/i, name);
      }
      assert.equal(readStubCalls(sb.dir).filter((x) => x.ev === 'start').length, starts, 'root refusals happen before billing');
    } finally {
      sb.cleanup();
    }
  });

  it('diagnoses pre-existing collisions read-only and keeps unaffected nodes readable', () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'backend', '--role', 'lead'], { stdin: 'brief' }).status, 0);
      assert.equal(runEngine(sb.dir, ['new', 'backend/worker', '--role', 'worker'], { stdin: 'brief' }).status, 0);
      const parentCell = join(sb.agentsRoot, 'backend');
      writeFileSync(join(parentCell, 'notes', 'memory.md'), 'parent notes stay');
      const legacyDir = join(sb.agentsRoot, '_meta', 'backend', 'notes');
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, 'passport.json'), JSON.stringify({
        address: 'backend/notes', role: 'legacy notes', parent: 'backend', children: [], contacts: [],
        pending_requests: [], state: 'live', limits: {}, born: '2026-12-01T00:00:00.000Z',
        ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 },
        sessions: { main: {
          id: 'legacy-session', title: 'main', backend: 'claude', created: '2026-12-01T00:00:00.000Z',
          last_used: '2026-12-01T00:00:00.000Z', calls: 0, cost_usd: 0, unknown_cost_calls: 0,
          last_cache_read_tokens: 0, failed_calls: 0, history: [], state: 'open',
        } },
      }, null, 2) + '\n');
      const before = snapshot(sb.agentsRoot);
      const checked = runEngine(sb.dir, ['migrate', '--check']);
      assert.equal(checked.status, 1, plain(checked.stderr));
      assert.match(plain(checked.stdout), /child-name collision: node "backend\/notes".*reserved path "backend\/notes"/);
      assert.match(plain(checked.stderr), /child-name collision\(s\) found: 1/);
      assert.deepEqual(snapshot(sb.agentsRoot), before, 'diagnosis mutated or renamed nothing');
      assert.equal(readFileSync(join(parentCell, 'notes', 'memory.md'), 'utf8'), 'parent notes stay');

      const listed = runEngine(sb.dir, ['tree']);
      assert.equal(listed.status, 0, plain(listed.stderr));
      assert.match(listed.stdout, /backend\/notes/);
      assert.match(listed.stdout, /backend\/worker/);
      assert.equal(runEngine(sb.dir, ['status', 'backend/worker']).status, 0, 'unaffected node stays readable');
      assert.equal(runEngine(sb.dir, ['status', 'backend/notes']).status, 0, 'legacy node stays readable');
    } finally {
      sb.cleanup();
    }
  });

  it('legacy POSIX case-sensitive root-name cells stay readable and are diagnosed read-only', { skip: process.platform === 'win32' ? 'case aliases cannot coexist on Windows' : false }, () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'baseline', '--role', 'lead'], { stdin: 'brief' }).status, 0);
      for (const address of ['CONFIG.JSON', '_META', '.GIT']) {
        const metaDir = join(sb.agentsRoot, '_meta', address);
        mkdirSync(metaDir, { recursive: true });
        writeFileSync(join(metaDir, 'passport.json'), JSON.stringify({
          address, role: `legacy ${address}`, parent: null, children: [], contacts: [],
          pending_requests: [], state: 'live', limits: {}, born: '2026-12-01T00:00:00.000Z',
          ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 },
          sessions: { main: {
            id: `legacy-${address}`, title: 'main', backend: 'claude', created: '2026-12-01T00:00:00.000Z',
            last_used: '2026-12-01T00:00:00.000Z', calls: 0, cost_usd: 0, unknown_cost_calls: 0,
            last_cache_read_tokens: 0, failed_calls: 0, history: [], state: 'open',
          } },
        }, null, 2) + '\n');
        mkdirSync(join(sb.agentsRoot, address), { recursive: true });
        writeFileSync(join(sb.agentsRoot, address, 'charter.md'), `# ${address}\n`);
      }
      const before = snapshot(sb.agentsRoot);
      const checked = runEngine(sb.dir, ['migrate', '--check']);
      assert.equal(checked.status, 1, plain(checked.stderr));
      for (const address of ['CONFIG.JSON', '_META', '.GIT']) {
        assert.ok(plain(checked.stdout).includes(`root-name collision: node "${address}"`), plain(checked.stdout));
      }
      assert.match(plain(checked.stderr), /path-name collision\(s\) found: 3/);
      assert.deepEqual(snapshot(sb.agentsRoot), before, 'diagnosis mutated or renamed nothing');

      const listed = runEngine(sb.dir, ['tree']);
      assert.equal(listed.status, 0, plain(listed.stderr));
      for (const address of ['CONFIG.JSON', '_META', '.GIT']) {
        assert.ok(plain(listed.stdout).includes(address), plain(listed.stdout));
        assert.equal(runEngine(sb.dir, ['status', address]).status, 0, `${address} stays readable`);
      }
    } finally {
      sb.cleanup();
    }
  });
});
