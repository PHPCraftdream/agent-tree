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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, isAbsolute, relative as pathRelative, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeSandbox, runEngine, readStubCalls } from '../../helpers/backend-harness.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// The implementations live in foundation/git/repository.js, not a facade.
const ENGINE_SRC = join(REPO_ROOT, 'skills', 'agent-new', 'assets', 'lib', 'foundation', 'git', 'repository.js');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const RECORDER_STUB = `// test recorder stub: logs the addDir / agentsRootAbs the engine hands the backend
import { appendFileSync } from 'node:fs';

export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];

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
      const gi = readFileSync(join(sb.dir, '.gitignore'), 'utf8');
      assert.ok(gi.includes('.agents/**/.git/'), `.gitignore must contain the dotted .git pattern:\n${gi}`);
      assert.ok(gi.includes('.agents/_meta/**/locks/'), `.gitignore must contain the dotted locks pattern:\n${gi}`);
      assert.doesNotMatch(gi, /^agents\//m, '.gitignore must NOT contain the missing-dot "agents/" pattern');

      // End-to-end: git itself must ignore the nested cell repo via the pattern.
      assert.equal(spawnSync('git', ['init'], { cwd: sb.dir, windowsHide: true }).status, 0);
      // The pattern ends in '/' (directory only): git can only match it against a path that is a directory.
      // The cell has no .git of its own now, so create the directory the pattern is meant for.
      mkdirSync(join(sb.dir, '.agents', 'a', '.git'), { recursive: true });
      const chk = spawnSync('git', ['check-ignore', '.agents/a/.git'], { cwd: sb.dir, encoding: 'utf8', windowsHide: true });
      assert.equal(chk.status, 0, `git check-ignore .agents/a/.git failed: ${chk.stderr}`);
    } finally {
      sb.cleanup();
    }
  });

  it('reserved root-level service names are refused as addresses', () => {
    const sb = makeSandbox();
    try {
      for (const name of ['config.json', 'cost-journal.jsonl', 'root_orphan_ledger.json', 'preamble.md']) {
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
});
