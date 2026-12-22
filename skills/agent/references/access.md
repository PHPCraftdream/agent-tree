# Who may run what

Who may run what. The engine decides the caller (`lib/foundation/state/caller.js`):
`AGENT_TREE_CALLER` in the environment if set, else a working directory inside an
existing cell, else the owner (the user or the harness). Under tree policy
`agent_engine=allow` an agent is told to run the engine itself, with
`AGENT_TREE_ENGINE`, `AGENT_TREE_PROJECT`, `AGENT_TREE_ADDRESS` and
`AGENT_TREE_CALLER` set. An agent is refused with exit 1: `new` (an agent asks for a
node with `delegate area` instead; this covers the `--budget`, `--depth-max` and
`--fanout-max` flags too), `config set`,
`limits approve`, `migrate` (not `migrate --check`), `index sync`,
`index rebuild` (`index` is local-only: it never calls a backend or a model),
`integrity`, `doctor`, and `knowledge impact` (`integrity check|repair`, `doctor`
and `knowledge impact` are the portable-memory commands; they never call a
backend or a model). The other knowledge/decision commands — `knowledge save`,
`knowledge link`, `knowledge archive`, `knowledge move` and `decision record` —
are NOT owner-only: a specialist may run them for its own area and the tree
owner for any area, and the knowledge module itself enforces that authority
(see the module-authority note at the end).
`locks release`,
`locks clear-git-orphan`, `cost acknowledge`, `contacts add`, `contacts remove`, and any `--policy`.

Node reach: an agent is refused with exit 1, before the node is read, when it names a
node outside its reach (the message names the rule). The owner is never restricted.
- Strict descendants only, never its own node: `send`, `relay` (the asked node, and
  the contact if `--to` names one), `delegate task`, `delegate area` (a direct child only),
  `area approve`, `area refuse` (the caller must also be the requester's direct parent),
  `task open`, `task done`, `task resolve`, `retire`. `task open|done|resolve` on its
  own node stays refused: the owner or the parent verifies the work and closes the brief. The
  executor saves a checkpoint and reports the closing data to them.
- Its own node or a descendant: `session new`, `session close`, `session list`,
  `compact`, `task list`, `task update`, `recovery show`, `recovery claim`, `recovery release` (an
  area checkpoint is claimed only by the area itself or the owner).
- Its own node only: `up`, `request-limit`, and `area list` (no address: its own requests
  and its direct children's). An agent forwards its own message to its parent and asks
  for its own limits.
- A detached run (`runs wait`, `runs result`): the run's starter may read it, and so may
  an agent above a strict descendant the run ran on; the owner any run. The refusal is the usual reach message.
- Its own node or a descendant, refused with the `subtree` message ("is outside your
  subtree"): `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`,
  `contacts list`. Without an address, `tree`, `runs`, `cost`, `cost unresolved`,
  `locks list` and `contacts list` cover the agent's own subtree.
- `task list` and `session list` need an address for an agent.

`subtree` has the same rule. Not confined: `config get` (tree-wide defaults, no node)
and `migrate --check` (format only). Some commands enforce their scope inside their own
module rather than through this shared reach gate: `area return` checks preview against the
caller's subtree, restricts `request` to the specialist itself, `accept`/`reject` to the
direct parent (or the tree owner), and `status`/`resume`/`rollback` to the operation's two
parties or the owner. The same applies to `knowledge save|link|archive`,
`knowledge move` and `decision record`: authority is enforced inside the
knowledge module (a specialist defaults `--area` to its own address and any
other area refuses `forbidden`; for `knowledge move` the source area comes
from `--area` and the destination and every incoming-link area are checked per
real discovered area — a specialist may write only its own area, not its
descendants, and the tree owner must name `--area`),
so no reach-table row is needed for them; `knowledge impact` stays owner-only.
`task update` names the target cell directly (reach: the agent's own node or a
descendant, the owner any node); the shared service re-checks the same
own/descendant rule before any lock or read and uses the trusted caller
context (`{ owner, agent, worktree }`, with `agent: null` only for the tree
owner) as the document metadata owner — never the target address and never the
raw brief reference. `checkpoint save` follows the knowledge module area
authority (a specialist defaults `--area` to its own area; the owner must
pass `--area`).

This is a guard rail against accidents, not a security boundary: an agent with a
shell can still edit files, and leaving its cell with `cd` makes the engine see
the owner.
