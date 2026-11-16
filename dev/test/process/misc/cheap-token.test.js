// Round 16b P3: the cheap-token option skips the ownProcessStartTime probe
// only for read-only journal mutex sections; journal-writing sections keep
// the full token so stale holders can be tied to a reused pid.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PROCESS_SRC = join(REPO_ROOT, 'skills', 'agent-new', 'assets', 'lib', 'coordination', 'locks-core', 'process.js');
const MUTEX_SRC = join(REPO_ROOT, 'skills', 'agent-new', 'assets', 'lib', 'coordination', 'locks-core', 'mutex.js');
const PROBE_ANCHOR = 'function processStartTimeUncached(pid) {';
const MUTEX_ANCHOR = 'export function withMutexAt(mutexPath, label, fn, { failClosed = false, cheapToken = false } = {}) {';
const PROBE_HOOK = '  try { if (process.env.AT_PROBE_LOG) writeFileSync(process.env.AT_PROBE_LOG, "probe\\n", { flag: "a" }); } catch {}';
const MUTEX_HOOK = '  try { if (process.env.AT_MUTEX_LOG) writeFileSync(process.env.AT_MUTEX_LOG, "mutex " + label + " cheap=" + (cheapToken ? 1 : 0) + "\\n", { flag: "a" }); } catch {}';

function instrumentedEngineCopy() {
  const processSrc = readFileSync(PROCESS_SRC, 'utf8');
  const mutexSrc = readFileSync(MUTEX_SRC, 'utf8');
  assert.ok(processSrc.includes(PROBE_ANCHOR), 'probe anchor drifted — update instrumentation');
  assert.ok(mutexSrc.includes(MUTEX_ANCHOR), 'mutex anchor drifted — update instrumentation');
  const dir = mkdtempSync(join(tmpdir(), 'cheap-token-engine-'));
  const processPath = join(dir, 'process.js');
  const mutexPath = join(dir, 'mutex.js');
  writeFileSync(processPath, processSrc.replace(PROBE_ANCHOR, PROBE_ANCHOR + '\n' + PROBE_HOOK));
  writeFileSync(mutexPath, mutexSrc.replace(MUTEX_ANCHOR, MUTEX_ANCHOR + '\n' + MUTEX_HOOK));
  return { processPath, mutexPath, dir };
}

function sandboxWithEngine(eng) {
  const sb = makeSandbox();
  writeFileSync(join(sb.dir, 'assets', 'lib', 'coordination', 'locks-core', 'process.js'), readFileSync(eng.processPath, 'utf8'));
  writeFileSync(join(sb.dir, 'assets', 'lib', 'coordination', 'locks-core', 'mutex.js'), readFileSync(eng.mutexPath, 'utf8'));
  return sb;
}

const outboxDir = (sb) => join(sb.agentsRoot, '_meta', 'pending-settlements');
const journalMutex = (sb) => join(sb.agentsRoot, '_meta', 'locks', '_cost-journal.mutex');

function plantSidecar(sb, journalId) {
  mkdirSync(outboxDir(sb), { recursive: true });
  writeFileSync(join(outboxDir(sb), `${journalId}.json`), JSON.stringify({
    j: journalId,
    t: new Date().toISOString(),
    pid: 0,
    scope: { call: 'send', address: 'a', session: 'main', parent: null },
    out: { isError: false, result: 'replayed stranded settlement', sessionId: 'stub-replay', costUsd: 0.01, costAvailable: true, cacheReadTokens: 0 },
    outPresent: true,
  }, null, 2) + '\n');
}

function holdJournalMutex(sb) {
  mkdirSync(join(sb.agentsRoot, '_meta', 'locks'), { recursive: true });
  writeFileSync(journalMutex(sb), JSON.stringify({
    started_at: new Date().toISOString(),
    what: 'cost-journal',
    pid: process.pid,
    token: `${process.pid}-1111`,
  }) + '\n');
}

async function cleanup(sb, engineDir) {
  for (let i = 0; i < 5; i++) {
    try {
      sb.cleanup();
      if (engineDir) rmSync(engineDir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const logLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter((l) => l.trim() !== '') : []);

describe('agent-tree runtime cheap journal-mutex token', () => {
  it('the outbox replay pre-check acquires cheap: no start-time probe anywhere in the process', async () => {
    const eng = instrumentedEngineCopy();
    const sb = sandboxWithEngine(eng);
    try {
      plantSidecar(sb, 'stranded-0');
      plantSidecar(sb, 'stranded-1');
      holdJournalMutex(sb);
      const probeLog = join(sb.dir, 'probe.log');
      const mutexLog = join(sb.dir, 'mutex.log');
      const r = runEngine(sb.dir, ['tree'], { env: { AT_MUTEX_WAIT_MS: '1200', AT_PROBE_LOG: probeLog, AT_MUTEX_LOG: mutexLog } });
      assert.equal(r.status, 0, plain(r.stdout + r.stderr));
      const mutexLines = logLines(mutexLog);
      assert.ok(mutexLines.length >= 1, 'the engine must have attempted the journal-mutex acquisition');
      assert.equal(mutexLines[0], 'mutex cost-journal cheap=1', `the replay pre-check must be the first, CHEAP acquisition — got: ${mutexLines.join(' | ')}`);
      assert.deepEqual(logLines(probeLog), [], 'a cheap token must skip the ownProcessStartTime probe entirely (empty tree: the replay is the process\'s only journal section)');
    } finally {
      await cleanup(sb, eng.dir);
    }
  });

  it('a journal-writing admission keeps the FULL token: probe paid, migration marker intact', async () => {
    const eng = instrumentedEngineCopy();
    const sb = sandboxWithEngine(eng);
    try {
      const probeLog = join(sb.dir, 'probe.log');
      const mutexLog = join(sb.dir, 'mutex.log');
      const r = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { env: { AT_PROBE_LOG: probeLog, AT_MUTEX_LOG: mutexLog } });
      assert.equal(r.status, 0, plain(r.stdout + r.stderr));
      const journalAcqs = logLines(mutexLog).filter((l) => l.startsWith('mutex cost-journal'));
      assert.ok(journalAcqs.length >= 1, 'the durable intent must take the journal mutex');
      assert.equal(journalAcqs[0], 'mutex cost-journal cheap=0', 'a journal-writing section must keep the full token');
      assert.ok(logLines(probeLog).length >= 1, 'the full-token section must pay the start-time probe');
      const lines = readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
      assert.equal(lines[0].ev, 'meta', 'the migration marker must be the first journal record');
      assert.equal(typeof lines[0].imports, 'number', 'the marker must be complete (imports count present)');
      assert.ok(lines.some((e) => e.ev === 'intent'), 'the admission\'s durable intent must be recorded');
    } finally {
      await cleanup(sb, eng.dir);
    }
  });
});
