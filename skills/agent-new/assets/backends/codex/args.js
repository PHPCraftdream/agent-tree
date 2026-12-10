// codex argv builders. Every value is one argv element (the message goes on stdin, `-`).
// Verified options: `codex exec --help`, `codex exec resume --help`, `codex exec fork --help`
// (codex-cli 0.163.0). `resume` and `fork` have no -C/-s/--add-dir: every setting that
// matters for the sandbox travels as a per-run `-c key=value`, identically for all three.
import { quoteArg } from '../shared/argv.js';

// Efforts the model catalog lists (`codex debug models`); a model supports a subset.
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// `-c` values are parsed as TOML; JSON string syntax is valid TOML basic-string syntax.
const toml = (value) => JSON.stringify(value);

// The sandbox is always workspace-write: read-only refuses every shell and file change
// (probe P3), and danger-full-access is the bypass the adapter never uses.
// developer_instructions is passed RAW, not as a TOML string: the TOML delimiters would add
// quote characters that cmd.exe counts, and an unbalanced quote state turned `<name>` in the
// prompt into a redirect (reproduced). A value that is not valid TOML is taken literally by codex
// (`codex exec --help`, -c), and call.js refuses a prompt that could parse as TOML.
export function overrides({ systemPrompt, effort, networkAccess }) {
  return [
    '-c', `sandbox_mode=${toml('workspace-write')}`,
    '-c', `sandbox_workspace_write.network_access=${networkAccess ? 'true' : 'false'}`,
    '-c', `model_reasoning_effort=${toml(effort)}`,
    '-c', `developer_instructions=${systemPrompt}`,
  ];
}

// --skip-git-repo-check: the cell sits in the project repository, but a project that is not a
// git repository must still run (the engine, not codex, decides what git work happens).
export function execArgs({ cwd, model, effort, systemPrompt, networkAccess }) {
  return ['exec', '--json', '--skip-git-repo-check', '-m', model, ...overrides({ systemPrompt, effort, networkAccess }), '-C', cwd, '-'];
}

export function resumeArgs({ model, effort, systemPrompt, networkAccess, sessionId, fork }) {
  const sub = fork ? 'fork' : 'resume';
  return ['exec', sub, '--json', '--skip-git-repo-check', '-m', model, ...overrides({ systemPrompt, effort, networkAccess }), sessionId, '-'];
}

// One command line for the shared worker (shell: true): the resolved executable, then every
// argument quoted by the shared helper.
export function commandLine(exe, args, platform = process.platform) {
  return [quoteArg(exe, platform), ...args.map((a) => quoteArg(a, platform))].join(' ');
}
