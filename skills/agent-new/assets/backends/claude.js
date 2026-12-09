// backends/claude.js — reference backend: native Claude Code CLI. The contract
// it implements, and the checklist every backend (this one included) must pass
// empirically, are in backends/README.md.
//
// permissionModel 'path-scoped': the only shipped backend able to grant
// Write/Edit on one named file (charter.md) while denying the same tools on its
// sibling in the same directory. dev/docs/design/plan-agent-tree.md §19 records why coarser classes are a real
// capability gap for this engine, not a cosmetic one.
//
// The REAL permission model, measured with two otherwise-identical `claude -p`
// calls: with `--allowedTools` ALONE the agent reports it cannot run Bash; the
// same list plus any single `--disallowedTools` entry, and Bash runs. Once any
// deny exists, the allowlist stops being restrictive — everything not denied is
// available. An earlier header called the denies defense-in-depth over a
// restrictive allowlist; that was wrong, and the deny flag is what opened Bash.
//
// What actually holds:
//   (i)  `cwd` IS the cell — only charter.md and notes/ live there, and
//        Write/Edit are anchored to that view. This directory boundary is the
//        primary guarantee, and the one portable across backends.
//   (ii) The `_meta` denies close the one lateral leak: dialog.md and the
//        passport live outside cwd and --add-dir, and Read is granted unscoped
//        (it must reach real project files), so without them an absolute-path
//        Read could reach them. Verified.
//   (iii) Bash IS available, intentionally — agents need it to build, test and
//        record their work (a production node ran `cargo build`, inspected
//        mtimes, read lock output).
//
// The Bash denies below are accident guard rails, NOT a security boundary —
// best-effort text patterns against a free-form command line. The authoritative
// rules live in the system prompt, which agent-tree.js owns.
//
// Supervision internals are split across ./claude/ modules (opts, argv quoting,
// exe resolution, the embedded worker source, the watchdog loop, and call);
// this file is only the entry the backend registry loads. backends/claude/
// exists because the registry treats every top-level backends/*.js as a
// separate backend.

export { validateOpts, timeoutMs } from './claude/opts.js';
export { findClaudeExecutable } from './claude/resolve-exe.js';
export { buildWorkerSrcForTests } from './claude/worker-src.js';
export { runViaWorkerForTests } from './claude/run-via-worker.js';
export { call } from './claude/call.js';
export const name = 'claude';
export const permissionModel = 'path-scoped';
// Tree policy keys this adapter honors: the deny list (call.js) for agent_engine and
// agent_push; initiative reaches the agent through the engine's systemPrompt, which
// this adapter appends verbatim. Undeclared non-default keys are refused at admission.
export const policyKeys = ['agent_engine', 'agent_push', 'initiative'];
// Environment this adapter passes to the spawned claude process (call()'s env,
// agent_engine=allow only): the four AGENT_TREE_* names the engine builds.
export const envKeys = ['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER'];
