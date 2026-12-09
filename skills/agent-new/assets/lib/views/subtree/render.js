// Text rendering for `subtree`: one status line per node, the knowledge digest under it.
const INDENT = '  ';

export function statusLine(node) {
  const cost = `$${node.cost_usd.toFixed(4)}${node.unknown_cost_calls > 0 ? '+?' : ''}`;
  const busy = node.busy_label ? ` ${node.busy_label}` : '';
  return `${INDENT.repeat(node.depth)}${node.address} (${node.role ?? 'no role'})  `
    + `[${node.state}, ${cost}, ${node.calls} calls, ${node.sessions} sessions, ${node.open_briefs} open briefs, `
    + `${node.pending_limit_requests} pending limit requests${node.pending_area_requests ? `, ${node.pending_area_requests} pending area requests` : ''}, `
    + `last used ${node.last_used ?? 'never'}]${busy}`;
}

// Charter head, note digests and open briefs under one node (knowledge mode only).
export function digestLines(node, { lines }) {
  const out = [];
  const pad = INDENT.repeat(node.depth + 1);
  if (node.charter) {
    const c = node.charter;
    out.push(`${pad}charter ${c.path} (${c.shown_lines} of ${c.total_lines} lines):`);
    for (const line of c.lines) out.push(`${pad}| ${line}`);
    if (c.truncated) out.push(`${pad}| ... ${c.total_lines - c.shown_lines} more lines (--lines N to show more; cap ${lines})`);
  }
  for (const note of node.notes || []) out.push(`${pad}note ${note.path} (${note.size} bytes): ${note.summary}`);
  if (node.open_tasks && node.open_tasks.briefs.length) out.push(`${pad}open briefs: ${node.open_tasks.briefs.join(', ')}`);
  if (node.prompts) {
    const last = node.prompts.last.length ? `; last: ${node.prompts.last.join(', ')}` : '';
    out.push(`${pad}prompts: ${node.prompts.count} recorded${last}`);
  }
  return out;
}

// `doc` is the command's document (see command.js); returns the text lines.
export function renderText(doc) {
  if (doc.nodes.length === 0) return ['(no agents yet)'];
  return doc.nodes.flatMap((node) => [
    statusLine(node),
    ...(doc.knowledge ? digestLines(node, { lines: doc.lines }) : []),
  ]);
}
