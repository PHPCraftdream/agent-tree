// The nodes a prompt passes through: the tree path from sender to recipient, both ends included.
// `from` null is the owner, which sits outside the tree, so the path starts at the top-level node.
// Two top-level nodes with no common ancestor: up from the sender to its top node, then down to the recipient.
export function treePath(from, to) {
  const b = to.split('/');
  const a = from ? from.split('/') : [];
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common++;
  const up = [];
  for (let k = a.length; k > common; k--) up.push(a.slice(0, k).join('/'));
  const shared = common > 0 ? [a.slice(0, common).join('/')] : [];
  const down = [];
  for (let k = common + 1; k <= b.length; k++) down.push(b.slice(0, k).join('/'));
  return [...up, ...shared, ...down];
}
