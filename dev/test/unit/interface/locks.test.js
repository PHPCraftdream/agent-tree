import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sandbox = mkdtempSync(join(tmpdir(), 'agent-tree-lock-display-'));
process.argv = [process.execPath, 'unit', 'status', '--agents-root', sandbox];
const { metaDir } = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const { busyLabel, lockEntries, sessionBusyLabel, sessionLockLive } = await import('../../../../skills/agent-new/assets/lib/views/locks-display.js');
test.after(() => rmSync(sandbox, { recursive: true, force: true }));

test('lock display reports a live session consistently', () => {
  const address = `interface-lock-${process.pid}`;
  const base = metaDir(address);
  const lockDir = join(base, 'locks');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'main.json'), JSON.stringify({
    call: 'send', started_at: new Date().toISOString(), token: null,
  }));
  try {
    const entries = lockEntries(address);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'live');
    assert.equal(sessionLockLive(address, 'main'), true);
    assert.match(busyLabel(address), /send\/main/);
    assert.match(sessionBusyLabel(address, 'main'), /busy: send/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
