// Runtime tests: money admission precedes the message thunk in wake() — a
// budget refusal must leave NO task brief written/appended on disk, and the
// refused call must not strand a bogus entry in the cost journal. Real engine
// + stub backend; every test owns a sandbox and cleans it up.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine, readStubCalls } from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function startCalls(sb) {
  return readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;
}

function readJournal(sb) {
  return readFileSync(join(sb.agentsRoot, '_meta', 'cost-journal.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

// Birth + one successful send (each $0.01 per the stub) against a $0.02 cap:
// the cap is exactly exhausted after the send, so any further call is refused.
function exhaustBudget(sb, addr) {
  assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.02']).status, 0);
  const birth = runEngine(sb.dir, ['new', addr, '--role', 'r'], { stdin: 'brief' });
  assert.equal(birth.status, 0, plain(birth.stderr));
  const send = runEngine(sb.dir, ['send', addr], { stdin: 'round one' });
  assert.equal(send.status, 0, plain(send.stderr));
}

describe('agent-tree runtime: admission order (money before thunk)', () => {
  it('budget refusal writes NO task brief: send --task leaves no phantom file', () => {
    const sb = makeSandbox();
    try {
      exhaustBudget(sb, 'a');
      const before = startCalls(sb);

      const refused = runEngine(sb.dir, ['send', 'a', '--task', 'phantom'], { stdin: 'a brief that must never land' });
      assert.equal(refused.status, 2, plain(refused.stderr));
      assert.match(plain(refused.stderr), /exhausted/);

      const tasksDir = join(sb.agentsRoot, 'a', 'tasks');
      assert.ok(
        !existsSync(tasksDir) || !readdirSync(tasksDir).some((f) => f.includes('phantom')),
        'no phantom brief file may exist after a budget refusal',
      );
      assert.equal(startCalls(sb), before, 'refused call must not reach the backend');
    } finally {
      sb.cleanup();
    }
  });

  it('budget refusal does NOT append a follow-up to a durable brief (--task-resume)', () => {
    const sb = makeSandbox();
    try {
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));

      // Successful dispatch creates the brief on disk.
      const ok = runEngine(sb.dir, ['send', 'a', '--task', 'alpha'], { stdin: 'do the thing' });
      assert.equal(ok.status, 0, plain(ok.stderr));
      const tasksDir = join(sb.agentsRoot, 'a', 'tasks');
      const name = readdirSync(tasksDir).find((f) => f.includes('alpha'));
      assert.ok(name, 'brief file missing after successful send --task');
      const briefPath = join(tasksDir, name);
      const bytesBefore = readFileSync(briefPath);

      // Now exhaust the budget exactly.
      assert.equal(runEngine(sb.dir, ['config', 'set', '--budget', '0.02']).status, 0);
      const refused = runEngine(sb.dir, ['send', 'a', '--task-resume', 'alpha'], { stdin: 'undelivered follow-up' });
      assert.equal(refused.status, 2, plain(refused.stderr));
      assert.match(plain(refused.stderr), /exhausted/);

      assert.ok(readFileSync(briefPath).equals(bytesBefore), 'brief file must be byte-identical after refusal');
    } finally {
      sb.cleanup();
    }
  });

  it('a refused call leaves the journal fully paired — no bogus intent or settlement', () => {
    const sb = makeSandbox();
    try {
      exhaustBudget(sb, 'a');
      const refused = runEngine(sb.dir, ['send', 'a', '--task', 'phantom'], { stdin: 'refused' });
      assert.equal(refused.status, 2, plain(refused.stderr));

      const records = readJournal(sb);
      const intents = records.filter((r) => r.ev === 'intent');
      const settles = records.filter((r) => r.ev === 'settle');
      // birth + the one successful send only; the refused call commits neither.
      assert.equal(intents.length, 2, `intents: ${JSON.stringify(intents)}`);
      assert.equal(settles.length, 2, `settles: ${JSON.stringify(settles)}`);
      for (const i of intents) {
        const s = settles.find((r) => r.j === i.j);
        assert.ok(s, `unpaired intent in journal: ${i.j}`);
        assert.equal(s.outcome, 'ok');
      }
    } finally {
      sb.cleanup();
    }
  });
});
