// `subtree [<address>] [--depth N] [--knowledge] [--lines N] [--json]`: structure, status and
// (with --knowledge) the knowledge of a subtree. Read-only: no backend call, no write.
import { args, die, resolveCaller } from '../../foundation/state.js';
import { readMeta } from '../../coordination/meta.js';
import { jsonRequested, emitJson } from '../json.js';
import { resolveSubtreeStart } from './scope.js';
import { collectNodes, nodeFacts, journalFigures, allAddresses } from './nodes.js';
import { readKnowledge } from './knowledge.js';
import { renderText } from './render.js';

export const DEFAULT_LINES = 40;

// A value flag takes a whole number; a bare `--depth` or a non-number is refused.
function wholeNumberFlag(name, value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) die(`--${name} requires a whole number: --${name} <N>`, 1);
  return Number(value);
}

// A bare switch, like --json: a value means it was typed before the address.
function switchFlag(name, value) {
  if (value === undefined) return false;
  if (value !== true) die(`--${name} takes no value: put it after the address, e.g. \`subtree <address> --${name}\`.`, 1);
  return true;
}

// `caller` is injectable for tests; the dispatcher passes the one it resolved.
export function cmdSubtree({ caller = resolveCaller() } = {}) {
  const json = jsonRequested(args);
  const knowledge = switchFlag('knowledge', args.knowledge);
  const depthMax = wholeNumberFlag('depth', args.depth, null);
  const lines = wholeNumberFlag('lines', args.lines, DEFAULT_LINES);
  const { start } = resolveSubtreeStart(args._[0] ?? null, caller);
  if (start && !readMeta(start)) die(`Agent "${start}" not found.`, 3);

  const figures = journalFigures();
  const live = allAddresses();
  const nodes = collectNodes(start, depthMax).map(({ address, depth }) => {
    const node = nodeFacts(address, depth, figures, live);
    if (knowledge) Object.assign(node, readKnowledge(address, lines));
    return node;
  });
  const doc = {
    start, depth_max: depthMax, knowledge, lines: knowledge ? lines : null,
    journal_degraded: figures.degraded, nodes,
  };
  if (json) { emitJson(doc); return doc; }
  for (const line of renderText(doc)) console.log(line);
  return doc;
}
