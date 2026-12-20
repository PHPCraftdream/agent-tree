// A turn's cell commit subject uses the prompt journal's clock: local date and
// time with seconds and the UTC offset (`turn N [session]: YYYY-MM-DD HH:MM:SS+HH:MM`).
// Real git in a sandbox, stub backend.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';

const SUBJECT = /^turn \d+ \[[^\]]+\]: (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})([+-])(\d{2}):(\d{2})$/;

describe('turn commit subject uses local time with offset', { timeout: 120000 }, () => {
  it('matches the journal clock and the local offset', () => {
    const sb = makeSandbox({ gitRepo: true });
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      // Prompts stay local by default, so a turn needs a tracked cell change to commit.
      mkdirSync(join(sb.agentsRoot, 'a', 'notes'), { recursive: true });
      writeFileSync(join(sb.agentsRoot, 'a', 'notes', 'turn.md'), 'turn note\n');
      const before = Date.now();
      const sent = runEngine(sb.dir, ['send', 'a'], { stdin: 'hello' });
      assert.equal(sent.status, 0, sent.stderr);
      const after = Date.now();

      const log = spawnSync('git', ['-C', sb.dir, 'log', '-1', '--format=%s'], { encoding: 'utf8', windowsHide: true });
      assert.equal(log.status, 0, log.stderr);
      const subject = log.stdout.trim();
      const m = subject.match(SUBJECT);
      assert.ok(m, `subject is not "turn N [session]: local date time offset": ${subject}`);

      const [, y, mo, d, h, mi, s, sign, oh, om] = m;
      const offsetMinutes = (sign === '+' ? 1 : -1) * (Number(oh) * 60 + Number(om));
      assert.equal(offsetMinutes + 0, -new Date(before).getTimezoneOffset() + 0, 'offset must be the local one');

      // The clock is local: read back as local time it falls inside the send window (seconds granularity).
      const local = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
      assert.ok(local >= Math.floor(before / 1000) * 1000 - 1000 && local <= after + 1000,
        `commit time ${subject} is outside the send window`);
    } finally {
      sb.cleanup();
    }
  });
});
