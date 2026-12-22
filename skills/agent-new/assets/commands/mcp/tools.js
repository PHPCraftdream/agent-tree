// MCP tool table: each entry maps one tool onto an existing CLI command, so a new
// tool is a new entry. Argument names are the CLI flag names with "_" for "-".
import { MARKDOWN_KINDS } from '../../markdown/index.js';
import { cmdDecisionRecord, cmdKnowledgeMove, cmdKnowledgeWrite } from '../../lib/coordination/meta/knowledge-write/index.js';
import { cmdTask } from '../../lib/views/display/tasks.js';
import { cmdCheckpointSave, cmdTaskUpdate } from '../../lib/work/tasks/command.js';
import { TASK_STATUSES } from '../../lib/work/tasks/record.js';
import { cmdRecovery } from '../../lib/work/tasks/recovery/command.js';

function isStrings(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

// Each type: JSON schema, argument check, and the CLI flag text of an accepted value.
const text = (description, extra = {}) => ({
  schema: { type: 'string', ...extra, description },
  accepts: (value) => typeof value === 'string',
  encode: (value) => value,
});
const nullable = (description) => ({
  schema: { type: ['string', 'null'], description },
  accepts: (value) => value === null || typeof value === 'string',
  encode: (value) => value ?? 'null',
});
const list = (description) => ({
  schema: { type: 'array', items: { type: 'string' }, description },
  accepts: isStrings,
  encode: (value) => JSON.stringify(value),
});
const object = (description) => ({
  schema: { type: ['object', 'null'], description },
  accepts: (value) => typeof value === 'object' && !Array.isArray(value),
  encode: (value) => JSON.stringify(value),
});
const integer = (description) => ({
  schema: { type: 'integer', description },
  accepts: Number.isInteger,
  encode: String,
});

export const FIELDS = Object.freeze({
  area: text('Area address. The tree owner must name it; an agent defaults to its own area.'),
  address: text('Node address of the task.'),
  brief: text('Brief file name, or an unambiguous part of it.'),
  goal: text('Goal.'),
  done: list('What is done.'),
  decisions: list('Decisions taken.'),
  blockers: list('Blockers.'),
  verification: text('How the result was verified.'),
  next_step: text('Next step.'),
  criteria: list('Acceptance criteria.'),
  depends_on: list('Document ids of the tasks this one depends on.'),
  status: text('Task status.', { enum: [...TASK_STATUSES] }),
  links: list('Stable document ids of related knowledge.'),
  attempt: text('Attempt id (lowercase), "main" when omitted.'),
  id: text('Stable document id: doc-<uuid>.'),
  key: text('Document file key.'),
  kind: text('Document kind, needed to create a document.', { enum: [...MARKDOWN_KINDS] }),
  expected_revision: nullable('SHA-256 of the current document content; null for a new document.'),
  sources: list('Sources of the knowledge.'),
  superseded_by: nullable('Document id that replaces this one, or null.'),
  verified: object('Verification record, or null.'),
  source: text('Document id that gets the link.'),
  target: text('Document id to link to.'),
  body: text('Markdown body without a metadata block.'),
  to: text('Destination area address.'),
  plan: text('Plan id returned by knowledge_move_preview.'),
  operation: text('Operation id of an unfinished move.'),
  report: text('Verification report of the closer.'),
  checkpoint: text('Current revision (SHA-256) of the area checkpoint.md.'),
  ci: text('CI result; "failed" is refused.', { enum: ['passed', 'failed', 'absent'] }),
  knowledge: list('Changed knowledge documents as <doc-id>@<sha256>.'),
  no_knowledge: text('Why no knowledge changed, instead of knowledge.'),
  confirm: list('Tree owner only, under cell_commits=task: <cell-relative path>@<sha256> of files to commit.'),
  claim: text('Claim token from recovery_claim; required once the target has been claimed.'),
  take_over: integer('Epoch of the held claim to take over, as observed.'),
});

const MOVE = { command: 'knowledge', verb: 'move', dep: 'cmdKnowledgeMove', run: cmdKnowledgeMove };
const RECOVERY = { command: 'recovery', dep: 'cmdRecovery', run: cmdRecovery };

// `operands` follow the verb (and `action`); `stdin` names the argument that takes the
// place of stdin; `argv`: the command reads its flags from argv, where a flag repeats;
// `claimText`: the command's claim text is returned as a text block.
export const TOOLS = Object.freeze([
  {
    name: 'checkpoint_save', command: 'checkpoint', verb: 'save', prefix: 'checkpoint_save',
    dep: 'cmdCheckpointSave', run: cmdCheckpointSave,
    description: 'Save the checkpoint of an area (CLI: checkpoint save).',
    fields: ['area', 'goal', 'done', 'decisions', 'blockers', 'verification', 'next_step', 'links', 'attempt', 'claim'],
  },
  {
    name: 'task_update', command: 'task', verb: 'update', prefix: 'task_update',
    dep: 'cmdTaskUpdate', run: cmdTaskUpdate,
    description: 'Update an open task brief (CLI: task update).',
    fields: ['address', 'brief', 'goal', 'criteria', 'depends_on', 'status', 'next_step', 'links', 'attempt', 'claim'],
    operands: ['address', 'brief'], required: ['address', 'brief'],
  },
  {
    name: 'knowledge_save', command: 'knowledge', verb: 'save', prefix: 'knowledge',
    dep: 'cmdKnowledgeWrite', run: cmdKnowledgeWrite,
    description: 'Create or update a knowledge document by stable id (CLI: knowledge save).',
    fields: ['area', 'id', 'key', 'kind', 'expected_revision', 'links', 'sources', 'superseded_by', 'verified', 'body'],
    required: ['id'], stdin: 'body',
  },
  {
    name: 'knowledge_link', command: 'knowledge', verb: 'link', prefix: 'knowledge',
    dep: 'cmdKnowledgeWrite', run: cmdKnowledgeWrite,
    description: 'Link one knowledge document to another (CLI: knowledge link).',
    fields: ['area', 'source', 'target', 'expected_revision'],
    required: ['source', 'target'],
  },
  {
    name: 'knowledge_archive', command: 'knowledge', verb: 'archive', prefix: 'knowledge',
    dep: 'cmdKnowledgeWrite', run: cmdKnowledgeWrite,
    description: 'Mark a knowledge document as superseded (CLI: knowledge archive).',
    fields: ['area', 'id', 'superseded_by', 'expected_revision'],
    required: ['id', 'superseded_by'],
  },
  {
    name: 'decision_record', command: 'decision', verb: 'record', prefix: 'decision',
    dep: 'cmdDecisionRecord', run: cmdDecisionRecord,
    description: 'Record a new decision (CLI: decision record).',
    fields: ['area', 'id', 'key', 'links', 'sources', 'superseded_by', 'verified', 'body'],
    required: ['id', 'key'], stdin: 'body',
  },
  {
    ...MOVE, name: 'knowledge_move_preview', action: 'preview',
    description: 'Plan the move of one note to another area without writing (CLI: knowledge move preview).',
    fields: ['area', 'id', 'to'], required: ['id', 'to'],
  },
  {
    ...MOVE, name: 'knowledge_move_apply', action: 'apply',
    description: 'Apply a previewed move by its plan id (CLI: knowledge move apply).',
    fields: ['area', 'id', 'to', 'plan'], required: ['id', 'to', 'plan'],
  },
  {
    ...MOVE, name: 'knowledge_move_resume', action: 'resume',
    description: 'Continue an unfinished move (CLI: knowledge move resume).',
    fields: ['operation'], required: ['operation'],
  },
  {
    ...MOVE, name: 'knowledge_move_rollback', action: 'rollback',
    description: 'Roll back an unfinished move (CLI: knowledge move rollback).',
    fields: ['operation'], required: ['operation'],
  },
  {
    name: 'task_done', command: 'task', verb: 'done', dep: 'cmdTask', run: cmdTask,
    description: 'Accept and close a task; needs knowledge or no_knowledge (CLI: task done, report on stdin).',
    fields: ['address', 'brief', 'report', 'checkpoint', 'verification', 'ci', 'knowledge', 'no_knowledge', 'claim', 'confirm'],
    operands: ['address', 'brief'], required: ['address', 'brief', 'report', 'checkpoint', 'verification', 'ci'],
    stdin: 'report', argv: true,
  },
  {
    ...RECOVERY, name: 'recovery_show', verb: 'show',
    description: 'Summarize a node for a new leader without taking control (CLI: recovery show).',
    fields: ['address'], operands: ['address'], required: ['address'],
  },
  {
    ...RECOVERY, name: 'recovery_claim', verb: 'claim',
    description: 'Take control of a task brief, or of the area checkpoint without brief. The claim token is returned once, in a text block (CLI: recovery claim).',
    fields: ['address', 'brief', 'attempt', 'take_over'], operands: ['address', 'brief'], required: ['address'],
    claimText: true,
  },
  {
    ...RECOVERY, name: 'recovery_release', verb: 'release',
    description: 'Hand control back (CLI: recovery release).',
    fields: ['address', 'brief', 'claim'], operands: ['address', 'brief'], required: ['address', 'claim'],
  },
]);

export function toolListing() {
  return TOOLS.map(({ name, description, fields, required = [] }) => ({
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(fields.map((field) => [field, FIELDS[field].schema])),
      required,
      additionalProperties: false,
    },
  }));
}
