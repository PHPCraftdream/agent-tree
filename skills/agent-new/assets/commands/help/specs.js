// `--help` data. Flag lists come from COMMAND_FLAGS: an allowed flag not written in `forms` is
// appended as optional. In `forms` everything outside [ ] is required.

export const HIDDEN_FLAGS = new Set(['run-detached']);

// Placeholder of each flag's value; '' marks a switch.
export const FLAG_VALUES = {
  'agents-root': '<tree>', apply: '', area: '<area>', attempt: '<id>', backend: '<name>',
  'backend-opt': 'key=value', base: '<ref>', blockers: '<list>', boundaries: '"a;b"', budget: '<usd|off>',
  'cell-commits': '<current|task|off>', check: '', checkpoint: '<sha256>', ci: '<passed|failed|absent>',
  claim: '<token>', competencies: '"a;b"', confirm: '<file>@<sha256>', 'confirm-root': '<path>', cost: '<usd>',
  criteria: '<list>', cursor: '<cursor>', decisions: '<list>', 'depends-on': '<list>', depth: '<n>',
  'depth-max': '<n>', detach: '', done: '<list>', 'dry-run': '', effort: '<level>', 'expected-revision': '<sha256|null>',
  'fanout-max': '<n>', field: '<field>', force: '', from: '<address>', goal: '<text>', handoff: '<operation-id>',
  'hand-worker': '<alias>', id: '<doc-id>', json: '', key: '<name>', kind: '<kind>', knowledge: '<doc-id>@<sha256>',
  limit: '<n>', lines: '<n>', links: '<list>', memory: '', model: '<name>', n: '<n>', name: '<alias>',
  'next-step': '<text>', 'no-knowledge': '<reason>', notes: '<path,...>', 'on-conflict': '<fail|skip>',
  operation: '<uuid>', overview: '<text>', owner: '', owners: '<list>', peer: '<address>', plan: '<sha256>',
  policy: 'key=value', portable: '<fields>', 'prompt-journal': '<on|off>', 'prompt-retention': '<local|off|tracked>',
  reason: '<text>', resolve: '<path>=<skip|path>', resume: '', role: '<text>', rollback: '', session: '<name>',
  slug: '<slug>', source: '<doc-id>', sources: '<list>', status: '<status>', 'superseded-by': '<doc-id|null>',
  'take-over': '<epoch>', target: '<doc-id>', task: '<slug>', 'task-file': '<name-or-path>',
  'task-resume': '<name-or-slug>', 'task-var': 'key=value', timeout: '<seconds>', title: '<text>', to: '<address>',
  topic: '<text>', track: '<path>', 'unknown-accepted': '', value: '<value>', verification: '<text>',
  verified: '<json>',
};

const MESSAGE = 'the message (required).';
const OUTPUT = '[--output-format json-v2]';

export const HELP = {
  new: {
    purpose: 'Create a node of the tree (owner only, paid).', forms: ['<address>'],
    example: 'new backend --role "HTTP API"',
  },
  send: {
    purpose: 'Send a message or a brief to a node (paid).', forms: ['<address>'],
    stdin: 'the message (required, except with --task-file, which needs empty stdin).',
    example: 'send backend --task fix-login',
  },
  up: { purpose: 'Forward a message to the parent of a node (paid unless it is a root).', forms: ['<address>'], stdin: MESSAGE },
  relay: {
    purpose: 'Ask a child or contact of a node and feed the answer back (paid).',
    forms: ['<address> --to <child-or-contact>'], stdin: 'the question (required).',
  },
  delegate: {
    purpose: 'Hand work or a new area below the caller.',
    subs: {
      task: {
        purpose: 'Give a brief to a node below the caller (paid).', forms: ['<address> --task <slug>'],
        stdin: 'the brief body (required).', example: 'delegate task backend/api --task add-paging',
      },
      area: {
        purpose: 'Ask for a new node below the caller; creates nothing, exit 5 = pending (agent only).',
        forms: ['<address> --role <text>',
          '<address> --handoff --operation <uuid> --topic <text> --overview <text> --boundaries "a;b" --notes <path,...> [--role <text>]'],
        stdin: 'the first task, with --handoff only.', example: 'delegate area backend/search --role "search index"',
      },
    },
  },
  area: {
    purpose: 'Decide pending area requests, hand off and return areas.',
    subs: {
      list: { purpose: 'List pending area requests.', forms: ['[address]'] },
      approve: {
        purpose: 'Approve a request: the node is created (paid).', forms: ['<address>'],
        notes: 'A handoff reservation also needs --handoff <operation-id>.',
      },
      refuse: { purpose: 'Refuse a request.', forms: ['<address> --reason <text>'] },
      handoff: {
        purpose: 'Inspect or decide a knowledge handoff.',
        forms: ['diagnose [address] [--json]', 'status <operation-id>', 'accept|reject|finalize <operation-id> [--reason <text>]'],
        notes: 'The --json flag is accepted for "diagnose" only.',
      },
      return: {
        purpose: 'Return a specialist\'s notes to the parent (no model call).',
        forms: [
          'preview <address> --notes <path,...> [--to <address>] [--topic <text>] [--on-conflict <fail|skip>] [--resolve <path>=<skip|path>] [--json]',
          'request <address> --operation <uuid> --notes <path,...> [--to <address>] [--topic <text>] [--on-conflict <fail|skip>] [--resolve <path>=<skip|path>] [--json]',
          'status|accept|reject|resume|rollback <operation-id> [--reason <text>] [--json]',
        ],
      },
    },
  },
  specialist: {
    purpose: 'Find who is responsible for an area.',
    subs: { search: { purpose: 'Search node profiles; wakes nobody.', forms: ['<area>'] } },
  },
  tree: { purpose: 'Show the tree or a subtree.', forms: ['[address]'] },
  subtree: { purpose: 'Show a node and its descendants.', forms: ['[address]'] },
  status: { purpose: 'Show passport, sessions and recent dialog of a node.', forms: ['<address>'] },
  log: { purpose: 'Read the exchanges of a node (--n 0 = all).', forms: ['<address>'] },
  cost: {
    purpose: 'Show and reconcile recorded cost.',
    subs: {
      '': { purpose: 'Recorded cost and unknown-cost warnings.', forms: ['[address]'] },
      unresolved: { purpose: 'Cost records still to reconcile.', forms: ['[address]'] },
      acknowledge: { purpose: 'Reconcile one record.', forms: ['<journal-id> (--cost <usd> | --unknown-accepted)'] },
    },
  },
  config: {
    purpose: 'Read or set tree-wide limits and policy.',
    subs: {
      get: { purpose: 'Show the settings.', forms: [''] },
      set: {
        purpose: 'Change settings; give at least one flag (owner only).', forms: [''],
        example: 'config set --fanout-max 8',
      },
    },
  },
  contacts: {
    purpose: 'Directional contact aliases between nodes.',
    subs: {
      add: { purpose: 'Add a contact (owner only).', forms: ['<address> --name <alias> --peer <address>'] },
      remove: { purpose: 'Remove a contact (owner only).', forms: ['<address> --name <alias>'] },
      list: { purpose: 'List contacts.', forms: ['[address]'] },
    },
  },
  'request-limit': {
    purpose: 'Record a request for a higher limit.',
    forms: ['<address> --field <depth_max|fanout_max|budget_usd> --value <value>'],
  },
  limits: {
    purpose: 'Apply limit changes.',
    subs: {
      approve: {
        purpose: 'Apply a limit change (owner only).',
        forms: ['<address> --field <depth_max|fanout_max|budget_usd> --value <value>'],
      },
    },
  },
  locks: {
    purpose: 'Inspect and clear locks.',
    subs: {
      list: { purpose: 'Busy, stale and suspected-orphan locks.', forms: ['[address]'] },
      release: { purpose: 'Delete a lock once its holder is gone.', forms: ['<address> <session> --force'] },
      'clear-git-orphan': { purpose: 'Clear a git-suspected-orphan flag.', forms: ['<address> --force'] },
    },
  },
  retire: { purpose: 'Make a node unwakeable; memory is kept.', forms: ['<address>'] },
  compact: { purpose: 'Condense the charter and start a fresh session (paid).', forms: ['<address>'] },
  session: {
    purpose: 'Named sessions of a node.',
    subs: {
      list: { purpose: 'List sessions.', forms: ['[address]'] },
      new: {
        purpose: 'Make a named session (may call the backend).', forms: ['<address> <name>'],
        example: 'session new backend fresh --memory', values: { from: '<session>' },
      },
      close: { purpose: 'Close a session; history is kept.', forms: ['<address> <name>'] },
    },
  },
  task: {
    purpose: 'Task briefs of a node.',
    subs: {
      list: { purpose: 'Open and closed briefs.', forms: ['[address]'] },
      open: {
        purpose: 'Write a brief without waking the node.', forms: ['<address> --slug <slug>'],
        stdin: 'the brief body (required).', example: 'task open backend --slug fix-login',
      },
      resolve: { purpose: 'Resolve a reference to one open brief.', forms: ['<address> <slug-or-name>'] },
      done: {
        purpose: 'Accept and close a task (the delegator or the owner).',
        forms: ['<address> <brief> --checkpoint <sha256> --verification <text> --ci <passed|failed|absent> (--knowledge <doc-id>@<sha256> | --no-knowledge <reason>)'],
        stdin: 'the verification report (required).',
        notes: '--checkpoint is the current revision of the node\'s checkpoint.md (see "checkpoint save"). --knowledge and --confirm may repeat.',
        example: 'task done backend fix-login --checkpoint <sha256> --verification "tests read" --ci absent --no-knowledge "typo only"',
      },
      update: {
        purpose: 'Set goal, status, next step and links of an open brief.', forms: ['<address> <brief>'],
        example: 'task update backend fix-login --status in_progress --next-step "add the test"',
        values: { status: '<planned|in_progress|blocked|handoff|review>' },
      },
    },
  },
  checkpoint: {
    purpose: 'Save the state of an area.',
    subs: {
      save: {
        purpose: 'Write checkpoint.md of an area; the owner must pass --area.', forms: [''],
        example: 'checkpoint save --area backend --goal "paging" --next-step "write the test"',
      },
    },
  },
  recovery: {
    purpose: 'Take over unfinished work.',
    subs: {
      show: { purpose: 'Read-only summary of a node for a new leader.', forms: ['<address>'], example: 'recovery show backend' },
      claim: { purpose: 'Take control of a brief, or of the checkpoint without <brief>.', forms: ['<address> [<brief>]'] },
      release: { purpose: 'Hand control back.', forms: ['<address> [<brief>] --claim <token>'] },
    },
  },
  runs: {
    purpose: 'Recorded and detached backend calls.',
    subs: {
      '': { purpose: 'Recorded calls and outcomes.', forms: ['[address]'], flags: ['n', 'json'] },
      wait: { purpose: 'Wait for a detached call; exit 10 = still running.', forms: ['<run-id>'], flags: ['timeout', 'json'] },
      result: { purpose: 'Read an ended detached call without waiting.', forms: ['<run-id>'], flags: ['json'] },
      cancel: { purpose: 'Stop a detached call.', forms: ['<run-id>'], flags: ['json'] },
    },
  },
  move: {
    purpose: 'Move a subtree of nodes.',
    subs: {
      preview: { purpose: 'Show what a move would change.', forms: ['<src-address> [new-parent-address]'] },
      apply: { purpose: 'Move the subtree (owner only).', forms: ['<src-address> [new-parent-address]'] },
      rollback: { purpose: 'Undo an unfinished move (owner only).', forms: ['<src-address>'] },
    },
  },
  events: {
    purpose: 'Read the safe-event journal.', forms: ['[address] --output-format json-v2'],
  },
  migrate: { purpose: 'Upgrade the tree format (owner only).', forms: ['[--portable <fields>]', '--check [--portable <fields>]', '--rollback'] },
  index: {
    purpose: 'Derived local index of memory documents (owner only).',
    subs: {
      sync: { purpose: 'Publish changes to the index.', forms: [OUTPUT] },
      rebuild: { purpose: 'Rebuild the index from scratch.', forms: [OUTPUT] },
    },
  },
  integrity: {
    purpose: 'Check and repair memory documents against the index (owner only).',
    subs: {
      check: { purpose: 'Read-only findings.', forms: [''] },
      repair: { purpose: 'Preview a repair, or apply it with --confirm <plan-id>.', forms: ['[--confirm <plan-id>]'] },
    },
  },
  doctor: { purpose: 'Read-only memory health summary (owner only).', forms: [''] },
  knowledge: {
    purpose: 'Knowledge documents.',
    subs: {
      impact: { purpose: 'Which notes a change touches (owner only).', forms: ['--base <ref>'] },
      save: {
        purpose: 'Create or update a document by stable id.', forms: ['--id <doc-id>'],
        stdin: 'the markdown body (required to create; empty keeps the old body).',
        example: 'knowledge save --area backend --id <doc-id> --key retries',
      },
      link: { purpose: 'Link one document to another.', forms: ['--source <doc-id> --target <doc-id>'] },
      archive: { purpose: 'Mark a document superseded.', forms: ['--id <doc-id> --superseded-by <doc-id>'] },
      move: {
        purpose: 'Move one note between areas.',
        forms: [
          'preview --id <doc-id> --to <area> [--area <area>]',
          'apply --id <doc-id> --to <area> --plan <sha256> [--area <area>]',
          'resume|rollback --operation <uuid>',
        ],
      },
    },
  },
  decision: {
    purpose: 'Decision records.',
    subs: {
      record: {
        purpose: 'Record a new decision (create only).', forms: ['--id <doc-id> --key <name>'],
        stdin: 'the decision body (required).', example: 'decision record --area backend --id <doc-id> --key retry-policy',
      },
    },
  },
  mcp: { purpose: 'Run the optional stdio MCP server (started by a harness).', forms: [''] },
  profile: {
    purpose: 'Portable node profiles (owner only).',
    subs: {
      export: { purpose: 'Propose or write portable profiles.', forms: ['--agents-root <tree> [--apply --confirm-root <path>]'] },
      restore: { purpose: 'Restore local passports from profiles.', forms: ['--agents-root <tree> (--check | --apply --confirm-root <path>)'] },
      configure: {
        purpose: 'Activate a restored profile locally.',
        forms: ['<address> --backend <name> --model <name> --depth-max <n> --fanout-max <n> --budget <usd>'],
      },
      update: { purpose: 'Set the search fields of a profile.', forms: ['<address> --competencies "a;b" --boundaries "a;b"'] },
    },
  },
};
