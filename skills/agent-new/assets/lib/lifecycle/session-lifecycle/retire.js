// `retire` command shell: address validation, output and exit codes live here;
// the durable lifecycle transition itself is the shared retireCell primitive.
import { die, args } from '../../foundation/state.js';
import { readMeta } from '../../coordination/meta.js';
import { CellLifecycleBusyError, retireCell, setCellRetireDeps } from './cell-retire.js';

export function setRetireDeps({ updatePassport, commit } = {}) {
  setCellRetireDeps({ updatePassport, commit });
}

export function cmdRetire() {
  const address = args._[0];
  if (!address) die('Usage: retire <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  try {
    retireCell(address, { what: 'retire' });
  } catch (error) {
    if (error instanceof CellLifecycleBusyError) die(error.message, 7);
    throw error;
  }
  console.log(`${address} is now retired — cannot be woken, memory and logs remain readable.`);
}
