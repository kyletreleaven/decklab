# Design principles

Rules the design keeps to everywhere, each with the reason it exists.

## One way in

**Every operation goes through the domain layer**: the functions in
`src/lib/` that add a card, rename a deck, move a card to a pile. The UI, the
agent API and the CLI are all clients of those same functions. None writes
tables itself, and none has a private copy of a rule. An operation a client
cannot reach yet is a missing function or route, not a reason to go around
the layer.

Why: one implementation of each rule, so the UI and an agent can never
disagree about what an operation does. It is the same reasoning as
[`agent-api.md`](agent-api.md) → *One owner, not two clients*, applied to
logic rather than to the database file.

**The one exception is a schema's dump and load** (`src/lib/library/`).
They are backup and restore, and must put rows back exactly as they were:
timestamps, defaults, and rows the domain functions would merge. So they
live with their schema, as a triplet, not with the operations
([`lab.md`](lab.md) → *The library file*).

## A choice of one is shown, not offered

**A combo box with a single option is disabled.** It still shows its
value, so the reader sees what will be used, but it does not invite a
click that can change nothing. The pull sheet's source menu is the first:
a card found in one bucket shows that bucket greyed out, and ← still pulls
from it.

Why: an enabled control says "you can choose here". When there is nothing
to choose, that is a small lie, and a reader who opens it to find one item
has spent a click learning nothing. Disabled, the control answers the
question at a glance. Applied as controls are touched, not in one sweep.

## Decide locally first

**Answer from the card store before asking Scryfall.** Every card an asset
holds is in the store, with Scryfall's data, and the local compiler answers
most searches over it (`src/lib/query/`). **Where the store cannot decide**
— a term the compiler refuses, a print run not yet complete — **a request
is fine**: through `scheduledFetch`, and only for what the store could not
answer, never in place of a local answer that would do.

Why: a local answer is instant, works offline, and costs Scryfall nothing,
a free service whose requests are its cost (`CLAUDE.md` → *Rate limits*).
Asking it first, for exactness or simplicity, grows requests with use where
a local answer does not; asking it for the rest is what it is for. First applied to the card panel's *Matching only* toggle
([`inventory/buckets.md`](inventory/buckets.md) → *Managing printings and
binding*).
