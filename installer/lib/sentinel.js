export const SentinelAgentTree = '<!-- agent-tree:v1 -->';
// Kept for installs created before agent-tree was extracted from cah. This
// marker is accepted only as an ownership signal; install always rewrites the
// manifest with the current marker.
export const LegacyAgentTree = '<!-- cah-agent-tree:v1 -->';

export const SetForAgentTree = {
  current: SentinelAgentTree,
  legacy: [LegacyAgentTree],
};

export const Ownership = Object.freeze({
  missing: 'missing',
  mine: 'mine',
  legacy: 'legacy',
  foreign: 'foreign',
  user: 'user',
});

export function allForClass(set) {
  const out = [];
  if (set.current) out.push(set.current);
  out.push(...set.legacy);
  return out;
}

export function isOurs(content, set) {
  const s = typeof content === 'string' ? content : content.toString();
  return allForClass(set).some((marker) => s.includes(marker));
}

export function classifyContent(present, content, set) {
  if (!present) return Ownership.missing;
  const s = typeof content === 'string' ? content : content.toString();
  for (const marker of set.legacy) {
    if (s.includes(marker)) return Ownership.legacy;
  }
  if (set.current && s.includes(set.current)) return Ownership.mine;
  return Ownership.foreign;
}
