// `migrate` — upgrade the on-disk tree format. `--check` only reads.
// Node locks are never taken over: a live one refuses the whole run (exit 7).
import { args, die } from '../foundation/state.js';
import { withConfigMutex } from '../coordination/locks-core.js';
import {
  ENGINE_FORMAT_VERSION, readTreeFormat, migrationPlan, runMigrationStep, treeAddresses, newerTreeMessage,
} from '../coordination/format.js';
import { lockEntriesReadOnly } from './locks-display.js';

// A row is live when it is not stale, or when it is a suspected-orphan lock
// (stale is false there too). The cell-level git-suspected-orphan marker is
// stale:true but still means a process may be mutating the cell's files.
export function liveNodeLocks(addresses) {
  const live = [];
  for (const address of addresses) {
    // Read-only: a refused migrate must leave every file where it was.
    for (const row of lockEntriesReadOnly(address)) {
      if (!row.stale || row.gitOrphanSuspected) live.push(`${address} ${row.session} (${row.status})`);
    }
  }
  return live;
}

// Under the tree-wide config mutex: a concurrent `config set` or another
// migrate waits here. Session locks are not taken, so a session that starts
// during the run is not blocked; the steps touch no session state.
export function applyMigration() {
  const before = readTreeFormat();
  if (before > ENGINE_FORMAT_VERSION) die(newerTreeMessage(before), 1);
  if (before === ENGINE_FORMAT_VERSION) return { from: before, to: before, steps: [] };
  return withConfigMutex(() => {
    const from = readTreeFormat();
    if (from > ENGINE_FORMAT_VERSION) die(newerTreeMessage(from), 1);
    const steps = migrationPlan(from);
    if (!steps.length) return { from, to: from, steps };
    const addresses = treeAddresses();
    const live = liveNodeLocks(addresses);
    if (live.length) {
      die(`Refused: node lock(s) are live — migrating now could change state under a running session: ${live.join('; ')}. `
        + 'Wait for them to finish (`locks list` shows them), then run migrate again.', 7);
    }
    for (const step of steps) runMigrationStep(step, addresses);
    return { from, to: ENGINE_FORMAT_VERSION, steps };
  });
}

export function cmdMigrate() {
  if (args.check === true) {
    const tree = readTreeFormat();
    console.log(`tree format: ${tree}`);
    console.log(`engine format: ${ENGINE_FORMAT_VERSION}`);
    if (tree > ENGINE_FORMAT_VERSION) die(newerTreeMessage(tree), 1);
    if (tree === ENGINE_FORMAT_VERSION) {
      console.log('up to date: no migration needed');
      return;
    }
    const names = migrationPlan(tree).map((step) => step.name).join('; ');
    die(`migration needed: run "migrate" (${names})`, 1);
  }
  const result = applyMigration();
  if (!result.steps.length) {
    console.log(`tree format is ${result.to} (engine ${ENGINE_FORMAT_VERSION}): nothing to migrate`);
    return;
  }
  console.log(`migrated tree format ${result.from} -> ${result.to}: ${result.steps.map((step) => step.name).join('; ')}`);
}
