// Preload for one engine process: its ISO clock reads one minute later, as when a minute
// boundary falls between the CLI call and the MCP call of a parity pair.
const { toISOString } = Date.prototype;
Date.prototype.toISOString = function later() {
  return toISOString.call(new Date(this.getTime() + 60_000));
};
