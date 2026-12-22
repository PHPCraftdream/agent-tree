# Prompt journal

Every prompt sent to a node through `send`, `up`, `relay` or `delegate task`, every
area request and decision (`delegate area`, `area approve`, `area refuse`; kinds
`area_request` and `area_decision`), and every ASK_SIBLING question the engine routes
through `up`, is written to disk before the backend runs. A decision is written into
the requester's copies, so the requester learns the outcome from its own cell.
Each node on the tree path from sender to recipient gets its own copy at
`.agents/_meta/<address>/prompt-journal/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` by default (local
mode; `.` for `/`; `user` for the owner). Thus root `prompts` stores its passport at
`_meta/prompts/passport.json` and copies below `_meta/prompts/prompt-journal/`; root
`_prompt-journal` remains a valid address with its passport at
`.agents/_meta/_prompt-journal/passport.json`. The header gives kind, sender, chain,
session, time with UTC offset, caller and, for a task brief, the brief file. Answers
are not journaled. A copy that cannot be written is a stderr warning; the message
still goes.

Prompts are not committed in local mode; `tracked` explicitly writes raw text and
revealing file names into Git. On a format-7 tree private retention lives in ignored
`.agents/_meta/local.ktav`; the project `.gitignore` ignores `.agents/_meta/*` while
keeping the tracked fence `!.agents/_meta/config.json` committable. Legacy `config set
--prompt-journal on|off` remains accepted with a warning; `on` maps to `local`, never
tracked. Legacy config is mapped in memory on read and written back only by a subsequent
explicit `config set` after migration. Existing prompt copies/history remain unchanged; no prompt files
are moved, deleted or rewritten. Explicit saved task briefs and reports remain in tracked
`tasks/` by contract and may independently contain raw prompt text.
