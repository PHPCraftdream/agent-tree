// Git publication tests for knowledge-move/git.js (§9, #92 chunk 5A): path
// authorization, reconstruction of already-handled areas, root binding,
// cell_commits policy, guards, ignore/staged plumbing, byte verification and
// every commitTaskSnapshot outcome. Real temp fs, fake git plumbing;
// knowledgeMoveGitDeps is saved and restored per test.
import test from 'node:test';
import assert from 'node:assert/strict';

import { Buffer } from 'node:buffer';

import { publishMoveGit, reconstructMoveGit } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js';
import {
  expectMoveError, headEntry, ID_A, OP_ID, otherBlob, sha, tmpRoot, withGitDeps, writeFile,
} from './fixtures.js';

const OFF_REASON = 'cell_commits=off';
const PARTIAL_REASON = 'some areas were left uncommitted';
const TASK_REASON = 'cell_commits=task: knowledge move leaves files uncommitted for task close or manual commit';
const UNBOUND_REASON = 'agents root is not the bound project tree; git publication refused';
const GUARD_REASON = 'git publication is skipped by repository guards';
const IGNORED_REASON = 'changed paths are hidden by .gitignore';
const STAGED_REASON = 'the git index already holds staged changes for a publication path';
const REWRITE_REASON = 'recorded move content is no longer on disk; refresh and retry';
const REMOVE_REASON = 'recorded move target is no longer absent on disk; refresh and retry';
const READ_REASON = 'git publication target could not be read';
const SERIALIZE_REASON = 'git publication could not be serialized';
const REFUSED_REASON = 'git refused the publication';
const FAILED_REASON = 'git publication failed';

const NEW_CONTENT = 'new note body\n';
const Y_CONTENT = 'y body\n';
const NAV_CONTENT = '# index\n';

function change(path, area, action, contentHash) {
  return { path, area, action, content_hash: contentHash };
}

function record(id, changes) {
  return { id, operation_id: OP_ID, changes };
}

function standardChanges() {
  return [
    change('.agents/alpha/notes/y.md', 'alpha', 'update', sha(Y_CONTENT)),
    change('.agents/alpha/index.md', 'alpha', 'navigation', sha(NAV_CONTENT)),
    change('.agents/alpha/notes/x.md', 'alpha', 'delete', null),
    change('.agents/beta/notes/x.md', 'beta', 'create', sha(NEW_CONTENT)),
  ];
}

function writeStandardFiles(root) {
  writeFile(root, 'alpha/notes/y.md', Y_CONTENT);
  writeFile(root, 'alpha/index.md', NAV_CONTENT);
  writeFile(root, 'beta/notes/x.md', NEW_CONTENT);
}

// run(): temp agents root with real fs reads, fake git plumbing and a
// pass-through withGitMutex; repositoryDeps overrides merge per-key.
function run(t, overrides, fn) {
  const root = tmpRoot(t);
  const { repositoryDeps: repoOverrides, ...rest } = overrides;
  const deps = {
    boundAgentsRoot: root,
    samePath: (a, b) => a === b,
    cellCommitsMode: () => 'current',
    taskCommitGuards: () => null,
    commitSnapshot: () => ({ result: 'committed' }),
    hashBlob: otherBlob,
    repositoryDeps: {
      gitCell: (area, args) => (args[0] === 'ls-tree' ? headEntry(args)
        : { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '', stderr: '' }),
      withGitMutex: (task) => task(),
      ...repoOverrides,
    },
    ...rest,
  };
  return withGitDeps(deps, () => fn(root, deps));
}

test('publishMoveGit forbids changes outside their operation area', (t) => {
  run(t, {}, (root) => {
    expectMoveError(() => publishMoveGit(root, '.agents', record(ID_A, [
      change('.agents/gamma/notes/x.md', 'alpha', 'create', sha('x')),
    ]), {}), 'forbidden');
    expectMoveError(() => publishMoveGit(root, '.agents', record(ID_A, [
      change(42, 'alpha', 'create', sha('x')),
    ]), {}), 'forbidden');
  });
});

test('publishMoveGit reports not_needed for records without changes', (t) => {
  run(t, {}, (root) => {
    assert.deepEqual(publishMoveGit(root, '.agents', record(ID_A, []), {}), {
      policy: null, status: 'not_needed', reason: null, committed: [], areas: [],
    });
  });
});

test('publishMoveGit commits verified changes across areas in order', (t) => {
  run(t, {}, (root) => {
    writeStandardFiles(root);
    const calls = [];
    const result = withGitDeps({
      commitSnapshot: (area, message, entries, options) => {
        calls.push({ area, message, entries, options });
        return { result: 'committed' };
      },
    }, () => publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}));
    assert.deepEqual(result, {
      policy: 'current',
      status: 'committed',
      reason: null,
      committed: [
        '.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md',
        '.agents/beta/notes/x.md',
      ],
      areas: [{ area: 'alpha', outcome: 'committed' }, { area: 'beta', outcome: 'committed' }],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].message, `knowledge move: ${ID_A} (operation ${OP_ID}, area alpha)`);
    assert.deepEqual(calls[0].options, { fnName: 'publishMoveGit' });
    assert.deepEqual(
      calls[0].entries.map((entry) => entry.path),
      ['notes/y.md', 'index.md', 'notes/x.md'],
    );
    assert.deepEqual(calls[0].entries[2], { path: 'notes/x.md', remove: true });
    assert.equal(Buffer.isBuffer(calls[0].entries[0].blob), true);
    assert.equal(calls[0].entries[0].mode, null);
    assert.equal(calls[0].entries[0].blob.toString('utf8'), Y_CONTENT);
    assert.deepEqual(calls[1].entries.map((entry) => entry.path), ['notes/x.md']);
  });
});

test('publishMoveGit reconstructs fully handled operations without new commits', (t) => {
  run(t, {}, (root) => {
    const rec = record(ID_A, standardChanges());
    assert.deepEqual(publishMoveGit(root, '.agents', rec, { alpha: 'committed', beta: 'committed' }), {
      policy: 'current', status: 'committed', reason: null,
      committed: ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md', '.agents/beta/notes/x.md'],
      areas: [],
    });
    assert.deepEqual(publishMoveGit(root, '.agents', rec, { alpha: 'deferred', beta: 'deferred' }), {
      policy: 'task', status: 'deferred', reason: TASK_REASON,
      committed: [], areas: [],
    });
    assert.deepEqual(publishMoveGit(root, '.agents', rec, { alpha: 'skipped', beta: 'skipped' }), {
      policy: 'off', status: 'skipped', reason: OFF_REASON, committed: [], areas: [],
    });
    assert.deepEqual(publishMoveGit(root, '.agents', rec, { alpha: 'committed', beta: 'deferred' }), {
      policy: 'current', status: 'partial', reason: PARTIAL_REASON,
      committed: ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md'],
      areas: [],
    });
  });
});

test('publishMoveGit refuses unbound agents roots without touching git', (t) => {
  run(t, { samePath: () => false }, (root) => {
    assert.deepEqual(publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}), {
      policy: null,
      status: 'failed',
      reason: UNBOUND_REASON,
      committed: [],
      areas: [{ area: 'alpha', outcome: 'failed' }, { area: 'beta', outcome: 'failed' }],
    });
  });
});

test('publishMoveGit skips or defers remaining areas under non-current commit policies', (t) => {
  run(t, { cellCommitsMode: () => 'off' }, (root) => {
    assert.deepEqual(publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}), {
      policy: 'off', status: 'skipped', reason: OFF_REASON, committed: [],
      areas: [{ area: 'alpha', outcome: 'skipped' }, { area: 'beta', outcome: 'skipped' }],
    });
    const mixed = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), { alpha: 'committed' });
    assert.equal(mixed.status, 'partial');
    assert.equal(mixed.reason, OFF_REASON);
    assert.deepEqual(mixed.committed, ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md']);
    assert.deepEqual(mixed.areas, [{ area: 'beta', outcome: 'skipped' }]);
  });
  run(t, { cellCommitsMode: () => 'task' }, (root) => {
    assert.deepEqual(publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}), {
      policy: 'task', status: 'deferred', reason: TASK_REASON, committed: [],
      areas: [{ area: 'alpha', outcome: 'deferred' }, { area: 'beta', outcome: 'deferred' }],
    });
    const mixed = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), { alpha: 'committed' });
    assert.equal(mixed.status, 'partial');
    assert.equal(mixed.reason, TASK_REASON);
    assert.deepEqual(mixed.areas, [{ area: 'beta', outcome: 'deferred' }]);
  });
});

test('publishMoveGit maps verification failures to failed and conflict outcomes', (t) => {
  run(t, { readTextFile: () => { throw new Error('nope'); } }, (root) => {
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, READ_REASON);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'failed' }]);
    assert.deepEqual(result.committed, []);
  });
  run(t, {}, (root) => {
    writeStandardFiles(root);
    writeFile(root, 'alpha/notes/x.md', 'still here\n');
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, REMOVE_REASON);
  });
  run(t, {}, (root) => {
    writeFile(root, 'alpha/notes/y.md', Y_CONTENT);
    writeFile(root, 'alpha/index.md', NAV_CONTENT);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, REWRITE_REASON);
  });
  run(t, {}, (root) => {
    writeFile(root, 'alpha/notes/y.md', 'tampered\n');
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, REWRITE_REASON);
  });
});

test('publishMoveGit skips the rest when repository guards trigger', (t) => {
  run(t, { taskCommitGuards: (area) => (area === 'beta' ? 'guard' : null) }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.deepEqual(result, {
      policy: 'current', status: 'partial', reason: GUARD_REASON,
      committed: ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md'],
      areas: [{ area: 'alpha', outcome: 'committed' }, { area: 'beta', outcome: 'skipped' }],
    });
  });
  run(t, { taskCommitGuards: () => 'guard' }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, GUARD_REASON);
    assert.deepEqual(result.committed, []);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'skipped' }, { area: 'beta', outcome: 'skipped' }]);
  });
});

test('publishMoveGit treats ignored paths as skipped and plumbing failures as failed', (t) => {
  run(t, { repositoryDeps: { gitCell: () => ({ status: 0, stdout: '', stderr: '' }) } }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, IGNORED_REASON);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'skipped' }, { area: 'beta', outcome: 'skipped' }]);
  });
  run(t, { repositoryDeps: { gitCell: () => ({ status: 2, stdout: '', stderr: '' }) } }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'git check-ignore failed (status=2)');
  });
});

test('publishMoveGit conflicts on staged paths and fails on diff plumbing errors', (t) => {
  run(t, { repositoryDeps: { gitCell: (area, args) => ({ status: args[0] === 'check-ignore' ? 1 : 1, stdout: '', stderr: '' }) } }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, STAGED_REASON);
  });
  run(t, { repositoryDeps: { gitCell: (area, args) => ({ status: args[0] === 'check-ignore' ? 1 : 2, stdout: '', stderr: '' }) } }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'git diff --cached failed (status=2)');
  });
});

test('publishMoveGit maps every commit outcome', (t) => {
  const outcomes = [
    [{ result: 'failed', refused: true }, 'conflict', REFUSED_REASON],
    [{ result: 'failed' }, 'failed', FAILED_REASON],
    [null, 'failed', FAILED_REASON],
    [42, 'failed', FAILED_REASON],
    [{}, 'failed', FAILED_REASON],
  ];
  for (const [value, status, reason] of outcomes) {
    run(t, { commitSnapshot: () => value }, (root) => {
      writeStandardFiles(root);
      const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
      assert.equal(result.status, status, String(reason));
      assert.equal(result.reason, reason);
    });
  }
  run(t, {
    commitSnapshot: () => { throw new Error('boom'); },
  }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, FAILED_REASON);
  });
});

test('publishMoveGit keeps committed areas when a later area conflicts or fails', (t) => {
  run(t, {
    commitSnapshot: (() => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1 ? { result: 'committed' } : { result: 'failed', refused: true };
      };
    })(),
  }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, REFUSED_REASON);
    assert.deepEqual(result.committed, ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md']);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'committed' }, { area: 'beta', outcome: 'conflict' }]);
  });
  run(t, {
    commitSnapshot: (() => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1 ? { result: 'committed' } : { result: 'failed' };
      };
    })(),
  }, (root) => {
    writeStandardFiles(root);
    const result = publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {});
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, FAILED_REASON);
    assert.deepEqual(result.committed, ['.agents/alpha/notes/y.md', '.agents/alpha/index.md', '.agents/alpha/notes/x.md']);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'committed' }, { area: 'beta', outcome: 'failed' }]);
  });
});

test('publishMoveGit fails all remaining areas when serialization fails', (t) => {
  run(t, { repositoryDeps: { withGitMutex: () => { throw new Error('lock'); } } }, (root) => {
    writeStandardFiles(root);
    assert.deepEqual(publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}), {
      policy: 'current',
      status: 'failed',
      reason: SERIALIZE_REASON,
      committed: [],
      areas: [{ area: 'alpha', outcome: 'failed' }, { area: 'beta', outcome: 'failed' }],
    });
  });
});

test('publishMoveGit passes git plumbing the literal cell paths', (t) => {
  run(t, {}, (root) => {
    writeStandardFiles(root);
    const seen = [];
    withGitDeps({
      repositoryDeps: {
        gitCell: (area, args) => {
          seen.push([area, ...args]);
          return { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '', stderr: '' };
        },
        withGitMutex: (task) => task(),
      },
    }, () => publishMoveGit(root, '.agents', record(ID_A, standardChanges()), {}));
    assert.ok(seen.some((args) => args[0] === 'alpha' && args[1] === 'check-ignore' && args[4] === 'notes/y.md'));
    assert.ok(seen.some((args) => args[0] === 'alpha' && args[1] === 'diff' && args[5] === ':(literal)notes/y.md'));
    assert.ok(seen.some((args) => args[0] === 'beta' && args[1] === 'check-ignore' && args[4] === 'notes/x.md'));
  });
});

// HEAD without the draft source: `absent` names the areas where it is missing.
function withoutDraft(absent, seen = []) {
  return {
    repositoryDeps: {
      gitCell: (area, args) => {
        seen.push([area, ...args]);
        if (args[0] === 'ls-tree') {
          return args.at(-1) === 'notes/x.md' && absent.includes(area) ? { status: 0, stdout: '' } : headEntry(args);
        }
        return { status: args[0] === 'check-ignore' ? 1 : 0, stdout: '' };
      },
      withGitMutex: (task) => task(),
    },
  };
}

const DRAFT_REMOVAL = change('.agents/alpha/notes/x.md', 'alpha', 'delete', null);
const DRAFT_CREATE = change('.agents/beta/notes/x.md', 'beta', 'create', sha(NEW_CONTENT));

test('an area with nothing to commit is settled without a commit and never counts as partial', (t) => {
  run(t, {}, (root) => {
    writeStandardFiles(root);
    const commits = [];
    const deps = { ...withoutDraft(['alpha']), commitSnapshot: (area) => { commits.push(area); return { result: 'committed' }; } };
    const rec = record(ID_A, [DRAFT_CREATE, DRAFT_REMOVAL]);
    const result = withGitDeps(deps, () => publishMoveGit(root, '.agents', rec, {}));
    assert.deepEqual(commits, ['beta']);
    assert.equal(result.status, 'committed');
    assert.deepEqual(result.committed, ['.agents/beta/notes/x.md']);
    assert.deepEqual(result.areas, [{ area: 'alpha', outcome: 'unchanged' }, { area: 'beta', outcome: 'committed' }]);
    const guarded = withGitDeps({ ...deps, taskCommitGuards: () => 'guard' }, () => publishMoveGit(root, '.agents', rec, {}));
    assert.equal(guarded.status, 'skipped', 'the idle area is not what the guard left out');
    const alone = withGitDeps(deps, () => publishMoveGit(root, '.agents', record(ID_A, [DRAFT_REMOVAL]), {}));
    assert.deepEqual(alone, {
      policy: 'current', status: 'not_needed', reason: null, committed: [], areas: [{ area: 'alpha', outcome: 'unchanged' }],
    });
    assert.equal(reconstructMoveGit('.agents', rec, { alpha: 'unchanged', beta: 'committed' }).status, 'committed');
    assert.equal(reconstructMoveGit('.agents', rec, { alpha: 'unchanged', beta: 'unchanged' }).status, 'not_needed');
    assert.equal(reconstructMoveGit('.agents', rec, { alpha: 'unchanged', beta: 'skipped' }).status, 'skipped');
  });
});

test('a mixed area commits only the paths that differ from HEAD', (t) => {
  run(t, {}, (root) => {
    writeStandardFiles(root);
    const entries = [];
    const seen = [];
    const intents = [];
    const deps = {
      ...withoutDraft(['alpha'], seen),
      commitSnapshot: (area, message, list) => { entries.push(list.map((entry) => entry.path)); return { result: 'committed' }; },
    };
    const rec = record(ID_A, standardChanges().slice(0, 3));
    const ledger = { attempted: [], omitted: [], intent: (area, omitted) => intents.push(omitted), committed: () => {} };
    const result = withGitDeps(deps, () => publishMoveGit(root, '.agents', rec, {}, ledger));
    const published = ['.agents/alpha/notes/y.md', '.agents/alpha/index.md'];
    assert.deepEqual(entries, [['notes/y.md', 'index.md']]);
    assert.deepEqual(intents, [['.agents/alpha/notes/x.md']]);
    assert.deepEqual(result.committed, published);
    assert.equal(seen.some((args) => args[1] === 'check-ignore' && args.at(-1) === 'notes/x.md'), false);
    assert.deepEqual(reconstructMoveGit('.agents', rec, { alpha: 'committed' }, intents[0]).committed, published);
  });
});

test('a write HEAD already holds is left out, a staged never-committed removal still conflicts', (t) => {
  run(t, {}, (root) => {
    writeStandardFiles(root);
    const same = withGitDeps({ hashBlob: () => '0'.repeat(40) }, () =>
      publishMoveGit(root, '.agents', record(ID_A, [DRAFT_CREATE]), {}));
    assert.equal(same.status, 'not_needed');
    const staged = withoutDraft(['alpha']);
    const probe = staged.repositoryDeps.gitCell;
    staged.repositoryDeps.gitCell = (area, args) => (args[0] === 'diff' ? { status: 1 } : probe(area, args));
    const result = withGitDeps(staged, () => publishMoveGit(root, '.agents', record(ID_A, [DRAFT_REMOVAL]), {}));
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, STAGED_REASON);
  });
});
