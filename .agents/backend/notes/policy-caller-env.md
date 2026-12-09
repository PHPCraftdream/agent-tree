# Policy, caller identity and agent environment: how they fit

Conclusion: three separate inputs meet in one admission path. Policy says what a node may do with the engine and push. Caller identity says who is asking an engine command. The agent environment is the only way a spawned agent learns who it is, and it exists only when policy allows the engine.

## Flow
1. Policy resolves per key: own passport override, then nearest ancestor passport, then tree default (`_meta/config.json`, defaults deny, deny, reactive). Parsing in state/policy.js; resolution in meta/impl.js.
2. admitCallPolicy runs before any lock or journal intent. A non-default key the backend does not list in `policyKeys` is refused (exit 1, nothing billed). agent_engine=allow also needs `envKeys` naming all four AGENT_TREE_* variables.
3. The engine builds the system prompt (backend-call/prompt.js) with the initiative and engine-call text, so every backend sees the same policy text. The adapter only drops its own engine/push denies per key.
4. Only when agent_engine=allow: agent-env.js builds AGENT_TREE_ENGINE (module-relative entry path), AGENT_TREE_PROJECT, AGENT_TREE_ADDRESS, AGENT_TREE_CALLER. The Claude adapter merges them over process.env, and passes the spawn `env` option only when set. Under default policy the spawn, argv and prompt are byte-for-byte unchanged.
5. A spawned agent that runs an engine command has its caller resolved by state/caller.js (`resolveCaller`): AGENT_TREE_CALLER if set (invalid or nonexistent exits 1, never falls back to owner), else cwd inside a cell (deepest wins), else owner.
6. dispatchCommand checks the caller against one owner-only list (new, config set, limits approve, migrate except --check, locks release, locks clear-git-orphan, cost acknowledge, any --policy).

## Consequences
- Policy decides capability; caller decides which commands are allowed. They are guard rails, not a security boundary: an agent can still use Bash, and `cd` out of a cell makes it the owner.
- `new` is owner-only for agents as a whole, so no agent can birth nodes with its own policy.
- Env contract is a backend contract: a backend without `envKeys` naming all four variables is refused under agent_engine=allow.
