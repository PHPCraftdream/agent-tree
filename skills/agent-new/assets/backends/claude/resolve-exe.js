import { findExecutable } from '../shared/resolve-exe.js';

// The `claude` lookup (backends/README.md item 4): the launchFailed classification
// happens here, before any spawn. See shared/resolve-exe.js for the PATH rules.
// The agent's own Bash produces `is not recognized` + 9009 on real turns, so a
// post-hoc stderr match would misclassify calls that DID run.
export function findClaudeExecutable(opts = {}) {
  return findExecutable('claude', opts);
}
