// Git publication tests for knowledge-write/git.js (§8, #90): input
// normalization, root binding, pending intent (read/merge/persist/clear),
// byte verification, cell_commits policy, guards, ignore/staged checks,
// every commitTaskSnapshot outcome and withGitMutex serialization — real
// temp fs, fake git plumbing. knowledgeGitDeps is saved and restored per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { publishGitChanges } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/git.js';
import {
  publishTextFile as realPublishTextFile,
  readTextFile as realReadTextFile,
} from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';
import {
  ID_A, ID_B, sha, tmpRoot, areaDir, writeFile, readFile, expectPubError, knowledgeGitDeps,
} from './fixtures.js';

const PENDING_REL = '_meta/knowledge-publication-pending.json';
const HEX = 'a'.repeat(64);

function withGitDeps(overrides, fn) {
  const saved = { ...knowledgeGitDeps };
  Object.assign(knowledgeGitDeps, overrides);
  try { return fn(); } finally { Object.assign(knowledgeGitDeps, saved); }
}

function mustNot(label) {
  return () => { throw new Error(label); };
}

// run(): temp agents root with a coord area bound as the agents root, real fs helpers,
// fake git plumbing with a pass-through withGitMutex; repositoryDeps overrides merge per-key.
function run(t, overrides, fn) {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const { repositoryDeps: repoOverrides, ...rest } = overrides;
  const deps = {
    boundAgentsRoot: root,
    cellCommitsMode: () => 'current',
    taskCommitGuards: () => null,
    commitSnapshot: () => ({ result: 'committed' }),
    repositoryDeps: {
      gitCell: (address, args) => ({ status: args[0] === 'check-ignore' ? 1 : 0, stdout: '', stderr: '' }),
      withGitMutex: (fn) => fn(),
      ...repoOverrides,
    },
    ...rest,
  };
  return withGitDeps(deps, () => fn(root));
}

function pub(root, entries, message = 'msg', documentPath = '.agents/coord/notes/a.md') {
  return publishGitChanges(root, 'coord', '.agents', 'save', ID_A, documentPath, entries, message);
}

function createFile(root, rel, content) {
  writeFile(root, `coord/${rel}`, content);
  return { path: `.agents/coord/${rel}`, contentHash: sha(content) };
}

function pendingRaw(root) { return readFile(root, PENDING_REL); }
function pendingState(root) { return JSON.parse(pendingRaw(root)); }
function writePending(root, entries) {
  writeFile(root, PENDING_REL, `${JSON.stringify({ version: 1, entries })}\n`);
}

test('publishGitChanges rejects non-array and malformed entries without touching anything', () => {
  const cases = [
    { entries: null, code: 'invalid_request' },
    { entries: 42, code: 'invalid_request' },
    { entries: 'x', code: 'invalid_request' },
    { entries: [null], code: 'invalid_request' },
    { entries: [[]], code: 'invalid_request' },
    { entries: [42], code: 'invalid_request' },
    { entries: [{ path: '.agents/coord/notes/a.md' }], code: 'invalid_request' },
    { entries: [{ path: '.agents/coord/notes/a.md', contentHash: 'zz' }], code: 'invalid_request' },
    { entries: [{ contentHash: HEX }], code: 'invalid_request' },
    { entries: [{ path: 42, contentHash: HEX }], code: 'invalid_request' },
  ];
  for (const { entries, code } of cases) {
    expectPubError(() => pub('unused-root', entries), code);
  }
});

test('documentPath and input entries must be area paths inside the operation document', (t) => {
  run(t, {}, (root) => {
    for (const bad of ['.agents/other/notes/a.md', '.agents/coord/_meta/x.md', '.agents/coord/', '.agents/coordx/notes/a.md', 42]) {
      expectPubError(() => publishGitChanges(root, 'coord', '.agents', 'save', ID_A, bad, [], 'msg'), 'forbidden');
    }
    expectPubError(() => pub(root, [{ path: '.agents/coord/notes/other.md', contentHash: HEX }]), 'forbidden');
  });
});

test('non-area, too-short and _meta input paths are forbidden', () => {
  for (const path of ['.agents/other/x.md', '.agents/coord/', '.agents/coordx/a.md', '.agents/coord/_meta/s.md']) {
    expectPubError(() => pub('unused-root', [{ path, contentHash: HEX }]), 'forbidden');
  }
});

test('publishGitChanges refuses when the agents root is not the bound project tree', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  withGitDeps({
    boundAgentsRoot: root,
    samePath: () => false,
    readTextFile: mustNot('pending state must not be read'),
    cellCommitsMode: mustNot('policy must not be consulted'),
    commitSnapshot: mustNot('commit must not run'),
    repositoryDeps: { gitCell: mustNot('git must not run'), withGitMutex: mustNot('mutex must not run') },
  }, () => {
    assert.deepEqual(pub('other-root', []), {
      policy: null,
      status: 'failed',
      reason: 'agents root is not the bound project tree; git publication refused',
      committed: [],
    });
  });
  assert.equal(existsSync(`${root}/${PENDING_REL}`), false, 'no pending file written');
});

test('unreadable, corrupt or malformed pending state fails the publication', (t) => {
  run(t, { readTextFile: () => { throw new Error('read boom'); } }, (root) => {
    assert.equal(pub(root, []).reason, 'pending publication state is invalid');
  });
  const shapes = ['{bad', '{"version":2,"entries":[]}', '{"version":1,"entries":[{"area":"coord"}]}'];
  for (const shape of shapes) {
    run(t, {}, (root) => {
      writeFile(root, PENDING_REL, shape);
      assert.deepEqual(pub(root, []), { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] });
    });
  }
});

test('a pending entry with an out-of-area path refuses; other keys and empty grids are not_needed', (t) => {
  run(t, {}, (root) => {
    writePending(root, [{ area: 'coord', operation: 'save', id: ID_A, files: [{ path: '.agents/other/x.md', contentHash: HEX }] }]);
    assert.deepEqual(pub(root, []), { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] });
  });
  run(t, { cellCommitsMode: mustNot('policy must not be consulted') }, (root) => {
    // pending entry for another key never blocks this publication
    writePending(root, [{ area: 'coord', operation: 'save', id: ID_B, files: [{ path: '.agents/coord/notes/a.md', contentHash: HEX }] }]);
    assert.deepEqual(pub(root, []), { policy: null, status: 'not_needed', reason: null, committed: [] });
    // a matching key with an empty merged grid is not_needed too
    writePending(root, [{ area: 'coord', operation: 'save', id: ID_A, files: [] }]);
    assert.deepEqual(pub(root, []), { policy: null, status: 'not_needed', reason: null, committed: [] });
  });
});

test('a planted pending entry with a disallowed path fails before any git work', (t) => {
  const cases = [
    // inside the area but outside the operation document paths
    ['.agents/coord/notes/other.md', 'other'],
    ['.agents/coord/sub/notes/x.md', 'sub'], // nested below a foreign directory
    ['.agents/coord/_meta/state.json', 'state'], // private _meta path
  ];
  for (const [path, content] of cases) {
    run(t, {
      commitSnapshot: mustNot('commit must not run'),
      repositoryDeps: { gitCell: mustNot('git must not run') },
    }, (root) => {
      writeFile(root, path.slice('.agents/'.length), content);
      writePending(root, [{
        area: 'coord', operation: 'save', id: ID_A,
        files: [{ path, contentHash: sha(content) }],
      }]);
      assert.deepEqual(pub(root, []), { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] });
    });
  }
});

test('cell_commits=off and cell_commits=task short-circuit before the mutex without git calls', (t) => {
  for (const policy of ['off', 'task']) {
    run(t, {
      cellCommitsMode: () => policy,
      commitSnapshot: mustNot('commit must not run'),
      repositoryDeps: { gitCell: mustNot('git must not run'), withGitMutex: mustNot('mutex must not run') },
    }, (root) => {
      const result = pub(root, [createFile(root, 'notes/a.md', '# A\n')]);
      assert.equal(result.policy, policy);
      assert.equal(result.status, policy === 'off' ? 'skipped' : 'deferred');
      assert.ok(result.reason.includes(`cell_commits=${policy}`));
      assert.deepEqual(result.committed, []);
      assert.equal(existsSync(`${root}/${PENDING_REL}`), false, 'no pending file written');
    });
  }
});

test('a pending write failure fails before any git or verification work', (t) => {
  run(t, { publishTextFile: mustNot('pending write refused') }, (root) => {
    const entry = createFile(root, 'notes/a.md', '# A\n');
    assert.deepEqual(pub(root, [entry]), { policy: 'current', status: 'failed', reason: 'pending publication state could not be updated', committed: [] });
  });
});

// Regression: mergedFiles rebuilt via normalizeFile carry real cellPaths
// for git plumbing while `committed` reports repoPaths.
test('verified bytes commit with real cellPaths and repoPath committed list', (t) => {
  const gitCalls = [];
  const commits = [];
  run(t, {
    repositoryDeps: {
      gitCell: (address, args) => {
        gitCalls.push({ address, args });
        return { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '', stderr: '' };
      },
    },
    commitSnapshot: (area, message, files, opts) => {
      commits.push({ area, message, files, opts });
      return { result: 'committed' };
    },
  }, (root) => {
    const a = createFile(root, 'notes/a.md', '# A\n');
    const nav = createFile(root, 'index.md', 'nav\n');
    const result = pub(root, [a, nav], 'knowledge save: x');
    assert.deepEqual(result, { policy: 'current', status: 'committed', reason: null, committed: [a.path, nav.path] });
    assert.deepEqual(commits, [{
      area: 'coord',
      message: 'knowledge save: x',
      files: [
        { path: 'notes/a.md', blob: Buffer.from('# A\n', 'utf8'), mode: null },
        { path: 'index.md', blob: Buffer.from('nav\n', 'utf8'), mode: null },
      ],
      opts: { fnName: 'publishGitChanges' },
    }]);
    assert.deepEqual(gitCalls.map((call) => call.args), [
      ['check-ignore', '-q', '--', 'notes/a.md'],
      ['check-ignore', '-q', '--', 'index.md'],
      ['diff', '--cached', '--quiet', '--', ':(literal)notes/a.md'],
      ['diff', '--cached', '--quiet', '--', ':(literal)index.md'],
    ]);
    assert.ok(gitCalls.every((call) => call.address === 'coord'));
    assert.deepEqual(pendingState(root).entries, [], 'pending cleared after the commit');
  });
});

test('verification failures conflict without guards, ignore checks or commits', (t) => {
  const scenarios = [
    { setup: () => null, entries: [{ path: '.agents/coord/notes/missing.md', contentHash: HEX }] },
    { setup: (root) => createFile(root, 'notes/a.md', '# A\n'), entries: [{ path: '.agents/coord/notes/a.md', contentHash: sha('# B\n') }] },
    {
      setup: (root) => createFile(root, 'notes/a.md', '# A\n'),
      entries: [{ path: '.agents/coord/notes/a.md', contentHash: sha('# A\n') }],
      readTextFile: (rootArg, segments, what) => {
        if (segments.includes('knowledge-publication-pending.json')) return realReadTextFile(rootArg, segments, what);
        throw new Error('target read boom');
      },
    },
  ];
  for (const scenario of scenarios) {
    run(t, {
      taskCommitGuards: mustNot('guards must not be consulted'),
      commitSnapshot: mustNot('commit must not run'),
      repositoryDeps: { gitCell: mustNot('git must not run') },
      ...(scenario.readTextFile ? { readTextFile: scenario.readTextFile } : {}),
    }, (root) => {
      scenario.setup?.(root);
      const expectedHash = scenario.entries[0].contentHash;
      const result = pub(root, scenario.entries, 'msg', scenario.entries[0].path);
      assert.equal(result.status, 'conflict');
      assert.equal(result.reason, 'recorded publication content is no longer on disk; refresh and retry');
      assert.deepEqual(result.committed, []);
      const pending = pendingState(root);
      assert.deepEqual(pending.entries[0].files, [{ path: scenario.entries[0].path, contentHash: expectedHash }]);
    });
  }
});

test('repository guards skip the publication and never leak the guard reason', (t) => {
  run(t, {
    taskCommitGuards: () => ({ result: 'skipped', reason: 'SECRET /abs/path' }),
    commitSnapshot: mustNot('commit must not run'),
    repositoryDeps: { gitCell: mustNot('git must not run') },
  }, (root) => {
    const entry = createFile(root, 'notes/a.md', '# A\n');
    const result = pub(root, [entry]);
    assert.equal(result.policy, 'current');
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'git publication is skipped by repository guards');
    assert.deepEqual(result.committed, []);
    assert.ok(!JSON.stringify(result).includes('SECRET /abs/path'));
    assert.equal(pendingState(root).entries.length, 1, 'pending entry remains');
  });
});

test('check-ignore and staged-diff outcomes map to skipped, failed or conflict', (t) => {
  const scenarios = [
    { ignore: 0, diff: null, status: 'skipped', reason: 'changed paths are hidden by .gitignore' },
    { ignore: 2, diff: null, status: 'failed', reason: 'git check-ignore failed (status=2)' },
    { ignore: 1, diff: 1, status: 'conflict', reason: 'the git index already holds staged changes for a publication path' },
    { ignore: 1, diff: 2, status: 'failed', reason: 'git diff --cached failed (status=2)' },
  ];
  for (const scenario of scenarios) {
    run(t, {
      commitSnapshot: mustNot('commit must not run'),
      repositoryDeps: {
        gitCell: (address, args) => {
          assert.equal(address, 'coord');
          if (args[0] === 'check-ignore') {
            assert.deepEqual(args, ['check-ignore', '-q', '--', 'notes/a.md']);
            return { status: scenario.ignore, stdout: '', stderr: '' };
          }
          assert.deepEqual(args, ['diff', '--cached', '--quiet', '--', ':(literal)notes/a.md']);
          return { status: scenario.diff, stdout: '', stderr: '' };
        },
      },
    }, (root) => {
      const entry = createFile(root, 'notes/a.md', '# A\n');
      const result = pub(root, [entry]);
      assert.equal(result.status, scenario.status);
      assert.equal(result.reason, scenario.reason);
      assert.deepEqual(result.committed, []);
      assert.equal(pendingState(root).entries.length, 1, 'pending entry remains on failure');
    });
  }
});

test('commitSnapshot outcomes map to conflict, failed or committed-with-reason', (t) => {
  const scenarios = [
    { outcome: { result: 'failed', refused: true, reason: 'SECRET stderr path' }, status: 'conflict', reason: 'git refused the publication' },
    { outcome: { result: 'failed', reason: 'SECRET stderr path' }, status: 'failed', reason: 'git publication failed' },
    { outcome: null, status: 'failed', reason: 'git publication failed' },
    { outcome: 42, status: 'failed', reason: 'git publication failed' },
    { throws: true, status: 'failed', reason: 'git publication failed' },
    { outcome: { result: 'committed', unaligned: true }, status: 'committed', reason: 'git commit was published but the git index was not aligned' },
  ];
  for (const scenario of scenarios) {
    const commitSnapshot = scenario.throws
      ? () => { throw new Error('SECRET commit boom'); }
      : () => scenario.outcome;
    run(t, { commitSnapshot }, (root) => {
      const entry = createFile(root, 'notes/a.md', '# A\n');
      const result = pub(root, [{ path: entry.path, contentHash: entry.contentHash }]);
      assert.equal(result.status, scenario.status);
      assert.equal(result.reason, scenario.reason);
      assert.ok(!JSON.stringify(result).includes('SECRET'));
      if (scenario.status === 'committed') {
        assert.deepEqual(result.committed, [entry.path]);
        assert.deepEqual(pendingState(root).entries, [], 'pending cleared even when unaligned');
      } else {
        assert.deepEqual(result.committed, []);
      }
    });
  }
});

test('a pending clear failure still reports the commit with an honest reason', (t) => {
  let calls = 0;
  run(t, {
    publishTextFile: (...args) => {
      calls += 1;
      if (calls === 1) return realPublishTextFile(...args);
      throw new Error('clear boom'); // the second write is the pending clear
    },
  }, (root) => {
    const a = createFile(root, 'notes/a.md', '# A\n');
    const nav = createFile(root, 'index.md', 'nav\n');
    const result = pub(root, [a, nav]);
    assert.equal(result.status, 'committed');
    assert.equal(result.reason, 'git commit was published but the pending publication state could not be cleared');
    assert.deepEqual(result.committed, [a.path, nav.path]);
    assert.equal(calls, 2);
  });
});

test('a failed commit stores a pending intent that a later call merges and clears', (t) => {
  let calls = 0;
  let lastCommit = null;
  run(t, {
    commitSnapshot: (area, message, files, opts) => {
      calls += 1;
      if (calls === 1) return { result: 'failed', reason: 'not now' };
      lastCommit = { area, message, files, opts };
      return { result: 'committed' };
    },
  }, (root) => {
    const a = createFile(root, 'notes/a.md', '# A\n');
    const nav = createFile(root, 'index.md', 'nav\n');
    assert.equal(pub(root, [a, nav]).status, 'failed');
    assert.deepEqual(pendingState(root).entries, [{
      area: 'coord', operation: 'save', id: ID_A,
      files: [{ path: a.path, contentHash: a.contentHash }, { path: nav.path, contentHash: nav.contentHash }],
    }]);
    // positive retry: pending holding exactly the document + nav paths is
    // accepted (valid hashes, files on disk) and committed
    const retried = pub(root, [], 'retry msg');
    assert.deepEqual(retried, { policy: 'current', status: 'committed', reason: null, committed: [a.path, nav.path] });
    assert.deepEqual(lastCommit.files, [
      { path: 'notes/a.md', blob: Buffer.from('# A\n', 'utf8'), mode: null },
      { path: 'index.md', blob: Buffer.from('nav\n', 'utf8'), mode: null },
    ]);
    assert.deepEqual(lastCommit.opts, { fnName: 'publishGitChanges' });
    assert.deepEqual(pendingState(root).entries, [], 'pending cleared after the retry');
  });
});

test('an overlay merge updates the document and nav paths in place and commits', (t) => {
  let lastFiles = null;
  run(t, {
    commitSnapshot: (area, message, files) => {
      lastFiles = files;
      return { result: 'committed' };
    },
  }, (root) => {
    const oldA = createFile(root, 'notes/a.md', '# old a\n');
    const nav = createFile(root, 'index.md', 'nav\n');
    writePending(root, [{
      area: 'coord', operation: 'save', id: ID_A, files: [oldA, nav],
    }]);
    const newA = '# new a\n';
    const newNav = 'nav2\n';
    writeFile(root, 'coord/notes/a.md', newA);
    writeFile(root, 'coord/index.md', newNav);
    const result = pub(root, [
      { path: oldA.path, contentHash: sha(newA) },
      { path: nav.path, contentHash: sha(newNav) },
    ]);
    assert.deepEqual(result, {
      policy: 'current', status: 'committed', reason: null,
      committed: [oldA.path, nav.path],
    });
    assert.deepEqual(lastFiles, [
      { path: 'notes/a.md', blob: Buffer.from(newA, 'utf8'), mode: null },
      { path: 'index.md', blob: Buffer.from(newNav, 'utf8'), mode: null },
    ]);
    assert.deepEqual(pendingState(root).entries, []);
  });
});

test('a committed entry is removed from the pending file, other records are preserved', (t) => {
  run(t, {}, (root) => {
    const other = createFile(root, 'notes/other.md', 'other\n');
    writePending(root, [
      { area: 'coord', operation: 'save', id: ID_B, files: [{ path: other.path, contentHash: other.contentHash }] },
    ]);
    const a = createFile(root, 'notes/a.md', '# A\n');
    const result = pub(root, [a]);
    assert.deepEqual(result, { policy: 'current', status: 'committed', reason: null, committed: [a.path] });
    assert.deepEqual(pendingState(root).entries, [{ area: 'coord', operation: 'save', id: ID_B, files: [{ path: other.path, contentHash: other.contentHash }] }]);
  });
});

test('withGitMutex serializes the current-policy critical section exactly once', (t) => {
  const events = [];
  run(t, {
    publishTextFile: (...args) => {
      // first write creates the pending file (expectedRevision null); the clear after the commit updates it, inside the mutex hold
      events.push(args[3] && args[3].expectedRevision ? 'pending-clear' : 'pending-write');
      return realPublishTextFile(...args);
    },
    repositoryDeps: {
      gitCell: (address, args) => {
        events.push(`git:${args[0]}`);
        return { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '', stderr: '' };
      },
      withGitMutex: (fn) => {
        events.push('mutex:enter');
        const result = fn();
        events.push('mutex:exit');
        return result;
      },
    },
    commitSnapshot: (area, message, files, opts) => {
      events.push('commit');
      return { result: 'committed' };
    },
  }, (root) => {
    const a = createFile(root, 'notes/a.md', '# A\n');
    const nav = createFile(root, 'index.md', 'nav\n');
    assert.equal(pub(root, [a, nav]).status, 'committed');
    // two git calls per file: checkIgnored and checkStaged each loop over both entries
    assert.deepEqual(events, ['mutex:enter', 'pending-write', 'git:check-ignore', 'git:check-ignore', 'git:diff', 'git:diff', 'commit', 'pending-clear', 'mutex:exit']);
  });
});

test('withGitMutex is never entered for pre-mutex outcomes', (t) => {
  run(t, {
    cellCommitsMode: mustNot('policy must not be consulted'),
    repositoryDeps: { gitCell: mustNot('git must not run'), withGitMutex: mustNot('mutex must not run') },
  }, (root) => {
    // empty grid (no pending entry), root refusal and invalid pending state
    // all fail before the mutex is entered
    assert.equal(pub(root, []).status, 'not_needed');
    withGitDeps({ samePath: () => false }, () => {
      assert.equal(pub('other-root', []).reason, 'agents root is not the bound project tree; git publication refused');
    });
    writePending(root, [{ area: 'coord', operation: 'save', id: ID_A, files: [{ path: '.agents/other/x.md', contentHash: HEX }] }]);
    assert.deepEqual(pub(root, []), { policy: null, status: 'failed', reason: 'pending publication state is invalid', committed: [] });
  });
});

test('a withGitMutex throw fails the publication without any git work', (t) => {
  run(t, {
    commitSnapshot: mustNot('commit must not run'),
    repositoryDeps: { gitCell: mustNot('git must not run'), withGitMutex: () => { throw new Error('mutex boom'); } },
  }, (root) => {
    const entry = createFile(root, 'notes/a.md', '# A\n');
    assert.deepEqual(pub(root, [entry]), { policy: 'current', status: 'failed', reason: 'git publication could not be serialized', committed: [] });
    assert.equal(existsSync(`${root}/${PENDING_REL}`), false, 'no pending file written');
  });
});
