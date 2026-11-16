// Quoting is defensive, not stylistic: user-supplied values reach argv (role
// text, reasons) and may contain any script or language.
//
// ALWAYS quote — never conditionally on a regex allowlist of "characters that
// need it": the old allowlist missed bare & | ; < > ^, and cmd.exe parses a
// bare `&` as a command separator BEFORE any quoting logic downstream sees it
// (reproduced: an attacker-controlled second command ran). Once inside a
// quoted token those metacharacters are inert on cmd.exe; on POSIX only SINGLE
// quotes give the same guarantee (double quotes still expand $VAR/(...)).
// Standard MS argv-quoting algorithm (matches CommandLineToArgvW's de-quoting,
// which node.exe parses its own argv with): a run of N backslashes becomes 2N
// right before the closing quote (2N+1 before an embedded literal quote),
// because a trailing backslash would otherwise escape/swallow the closing
// quote and merge argv entries — reproduced with a bare `D:\some\path\`.
function quoteArgWin32(a) {
  let out = '"';
  let i = 0;
  while (i < a.length) {
    let slashes = 0;
    while (i < a.length && a[i] === '\\') { slashes++; i++; }
    if (i === a.length) {
      out += '\\'.repeat(slashes * 2);
    } else if (a[i] === '"') {
      out += '\\'.repeat(slashes * 2 + 1) + '"';
      i++;
    } else {
      out += '\\'.repeat(slashes) + a[i];
      i++;
    }
  }
  return out + '"';
}

function quoteArg(a, platform = process.platform) {
  // cmd.exe expands %VAR% during its own parsing, even inside double quotes;
  // doubling the sign is reliable only in .bat bodies, not on a one-off
  // `cmd /c` line. POSIX gives % no special meaning — hence win32-only refusal.
  if (platform === 'win32' && a.includes('%')) {
    throw new Error(`claude backend: arg contains "%", which cmd.exe expands even inside quotes and which we cannot reliably escape — rephrase without a literal percent sign. Arg: ${JSON.stringify(a)}`);
  }
  if (platform === 'win32') return quoteArgWin32(a);
  // POSIX: the standard '\'' trick — the only way to embed a literal '
  // inside a single-quoted string; single quotes are inert to backslashes too.
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

// Guards a bug found in testing: an embedded newline breaks cmd.exe's parsing
// under shell:true, so flags after the \n (notably --resume) never reach claude
// and the call quietly starts a FRESH session instead of failing (dev/docs/design/plan-agent-tree.md §9.3).
function assertSingleLineArgs(claudeArgs) {
  for (const a of claudeArgs) {
    if (typeof a === 'string' && a.includes('\n')) {
      throw new Error(`claude backend: an arg contains a newline — this breaks --resume under shell:true (see dev/docs/design/plan-agent-tree.md §9.3, §17.2, §19). Arg: ${JSON.stringify(a)}`);
    }
  }
}

// Atomics.wait is a real sync sleep on Node's main thread (no child process,
// no dependency). Exported: tests call it with 0.
export function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Windows paths are case-insensitive; compare two ALREADY-RESOLVED absolute
// paths accordingly.
function sameAbsPath(a, b, platform = process.platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export { assertSingleLineArgs, quoteArg, sameAbsPath };
