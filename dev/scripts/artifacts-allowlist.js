// Explicit exceptions for artifacts.js. Every entry needs a reason; keep the list short.
// The Windows system directory is exempt everywhere in the check, not listed here:
// the taskkill fallback and its process fixtures use that same path on every install.

// npm run names that are not package.json scripts, per file.
export const NPM_SCRIPTS = [
  { file: 'dev/docs/design/plan-agent-tree.md', script: 'gen:docs', reason: 'historical design note; no such script in this package' },
];

// Lines (matched by a fragment unique to that line) whose drive or path text is not a machine path.
export const PRIVATE_PATH_LINES = [
  { file: 'dev/test/unit/backend/claude/claude-units.test.js', text: "quoteArg('C:", reason: 'synthetic quoteArg fixture with a trailing backslash' },
  { file: 'dev/test/unit/backend/claude/claude-units.test.js', text: 'sameAbsPath(', reason: 'synthetic case-insensitive path comparison' },
  { file: 'dev/test/unit/backend/claude/claude-units.test.js', text: 'buildWorkerSrcForTests(', reason: 'synthetic fixed taskkill path, forward-slash rewrite' },
  { file: 'dev/test/unit/backend/claude/claude-units.test.js', text: 'the fixed path must appear forward-slashed', reason: 'assertion message of the same fixture' },
  { file: 'dev/docs/design/test-plan-agent-tree.md', text: 'work&echo>marker.txt', reason: 'illustrative injection sample in a historical note' },
  { file: 'dev/docs/design/test-plan-agent-tree.md', text: 'передаваемый вместе со следующим аргументом', reason: 'generic example path in a historical note' },
  { file: 'skills/agent-new/assets/backends/shared/argv.js', text: 'reproduced with a bare', reason: 'generic example path in a code comment' },
];
