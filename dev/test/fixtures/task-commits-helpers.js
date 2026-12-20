// Shared harness machinery for the dev/test/e2e/git/task-commits-*.test.js files.
// Test-only helpers: never imported by product code, and invisible to test
// discovery because the file name does not end in `.test.js`.
import { spawnSync } from 'node:child_process';

// A scripted git answer may be given as a bare stdout string; normalize it to a
// result object so harnesses can spread it without it exploding into characters.
export const normalizeFixture = (fixture) => (typeof fixture === 'string' ? { stdout: fixture } : fixture);

// CALL-ORDER CONTRACT (mirrors prepareAttempt in git/task-pending.js): BOTH
// `ls-files -s --full-name -z -- :/` calls of a prepare attempt run under
// GIT_INDEX_FILE, so env presence no longer discriminates them. Within one
// installed script the listing calls come in PAIRS: the 1st (odd) call answers
// the CAPTURE fixture (`script.capture` — the index bytes before any
// update-index), the 2nd (even) answers the PREPARED VERIFICATION fixture
// (`script.prepared` — after the per-path update-index mutations); a second
// prepare attempt is the 3rd/4th calls and reuses the SAME pair, so a test
// with several publications in one script pins each phase with a FUNCTION
// fixture (`prepared: () => nextTurn()`), which is invoked per answer.
// Deterministic success answers for the MUTATING plumbing a committed close
// needs; spread PUB into a script to script the whole publication explicitly
// (every other unscripted mutating call FAILS LOUDLY — see LOUD below).
let mk = 0; // mktree id counter; reset by each scripted() install
export const PUB = {
  'hash-object': { status: 0, stdout: 'b'.repeat(40) },
  mktree: () => ({ status: 0, stdout: (++mk).toString(16).padStart(40, '0') }),
  'commit-tree': { status: 0, stdout: 'c'.repeat(40) },
  'update-ref': { status: 0 }, // the CAS publication lands
  'update-index': { status: 0 }, // the per-path prepared-index alignment lands
};
// An UNSCRIPTED mutating plumbing call must never silently succeed (that would
// hide whether the phase under test was actually reached): the answer fails
// the close and NAMES the call, so a test only passes when it scripted (or
// PUB-spread) every mutating call its expected outcome depends on.
const LOUD = (args) => ({ status: 128, stderr: `agent-tree test harness: unscripted mutating git call "${args.join(' ')}" — script it explicitly for this test` });

export function createScriptedGit({ repositoryDeps, realGitCell, proj, onCall = null, delegateUnscripted = false, headDiffFallback = undefined }) {
  return function scripted(script, { topLevel = proj } = {}) {
    mk = 0;
    let listingCalls = 0; // odd = capture, even = prepared verification (see above)
    repositoryDeps.gitCell = (address, args, opts) => {
      if (onCall) onCall(args, opts);
      const listing = args[0] === 'ls-files' && args.includes('--full-name');
      if (listing) listingCalls += 1;
      const verifyHead = args[0] === 'rev-parse' && args.includes('--verify');
      const headDiff = args[0] === 'diff' && args.includes('HEAD');
      const others = args[0] === 'ls-files' && args.includes('--others');
      const mutating = args[0] === 'update-index';
      const plumbing = args[0] === 'hash-object' ? script['hash-object'] ?? LOUD(args)
        : args[0] === 'mktree' ? script.mktree ?? LOUD(args)
        : args[0] === 'commit-tree' ? script['commit-tree'] ?? LOUD(args)
        : args[0] === 'update-ref' ? script['update-ref'] ?? LOUD(args)
        : mutating ? script['update-index'] ?? LOUD(args)
        : args[0] === 'rev-parse' && args.includes('HEAD^{tree}') ? script.headTree ?? { status: 0, stdout: 'a'.repeat(40) } : null;
      const key = args.join(' ');
      const scriptedHit = script[key] !== undefined || script[args[0]] !== undefined;
      // OPT-IN only: a harness over a REAL repository may delegate unscripted
      // prepared-index phase calls (update-index/listing/hash-object) to real
      // git. Fake harnesses must never delegate: their seeded `index` bytes are
      // not a real git index, and delegation would hide unreached phases.
      if (delegateUnscripted && !scriptedHit && (mutating || listing || args[0] === 'hash-object')) {
        return realGitCell(address, args, opts);
      }
      const pairFixture = listingCalls % 2 === 1 ? script.capture : script.prepared;
      const hit = plumbing ?? (listing ? normalizeFixture(pairFixture)
        : args.includes('--ignore-submodules') ? script.stagedBrief // staged-brief pre-check: own key, never the generic diff fallback
        : headDiff ? (script.headDiff !== undefined ? script.headDiff : script.diff ?? headDiffFallback)
        : verifyHead ? (script[key] !== undefined ? script[key] : script.verifyHead) // keyed or named answer
        : others ? script.others
        : script[key] !== undefined ? script[key] : script[args[0]]);
      const defaults = verifyHead ? { status: 0, stdout: `${'1'.repeat(40)}\n` } : others ? { status: 0, stdout: '' }
        : args[0] !== 'rev-parse' ? {} : args.includes('--show-toplevel') ? { stdout: `${topLevel}\n` } : { stdout: `${proj}/.git\n` };
      return { status: 0, stdout: '', stderr: '', ...defaults, ...normalizeFixture(typeof hit === 'function' ? hit(args) : hit) };
    };
  };
}

// ls-tree fixtures that walk HEAD from `rootId` down `prefix + rel`, ending in a
// blob with `blobId` — the capture entry must EQUAL that HEAD entry. Every
// non-leaf segment answers a tree with a fresh 40-hex id ('d', 'e', 'f', ...).
export function makeTreeChain({ rootId, blobId, prefix = [] }) {
  return (rel) => {
    const segs = [...prefix, ...rel.split('/')];
    const out = {};
    let id = rootId;
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      const nid = last ? blobId : String.fromCharCode(100 + i).repeat(40);
      out[`ls-tree -z --full-tree ${id}`] = { status: 0, stdout: `${last ? '100644 blob' : '040000 tree'} ${nid}\t${segs[i]}\0` };
      id = nid;
    }
    return out;
  };
}

// Capture stderr lines only (console.error), restoring the stream afterwards.
export function captureNotes(fn) {
  const notes = [];
  const realError = console.error;
  console.error = (line) => notes.push(String(line));
  try { fn(); } finally { console.error = realError; }
  return notes;
}

// Capture console.log (joined) and console.error (array of lines) around fn.
export function captureIo(fn) {
  const out = [];
  const err = [];
  const l = console.log;
  const e = console.error;
  console.log = (...p) => out.push(p.join(' '));
  console.error = (...p) => err.push(p.join(' '));
  try { fn(); } finally { console.log = l; console.error = e; }
  return { out: out.join('\n'), err };
}

// The owner's git invocation: identity pinned, gpg off (shared across files).
export const ownerGit = (cwd, args) => spawnSync('git',
  ['-c', 'user.name=owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', windowsHide: true });
