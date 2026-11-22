# The agent API

An agent should be able to do what the app does — search the card cache, read
and edit decks and collections, import and export — without driving the UI.
That means an API, and a `decklab` CLI over it, on the same data and the same
logic rather than a second implementation of it. What is left to build is in
[`TODO.md`](../TODO.md) → *Backend factoring and a companion CLI*.

## One owner, not two clients

The CLI does not open the database or call Scryfall itself. Exactly one process
owns the SQLite file and the `scheduledFetch` queue, and the app's UI and the
CLI are both clients of it. The CLI is `decklab assets` ([`cli.md`](cli.md)),
in the same executable as the library tool — whose `dump` and `convert`
read a database file directly, under the dump/load exception in
[`principles.md`](principles.md), and never write. That single decision
settles the hard parts:

- **Rate limit.** CLI traffic goes through the same queue — on the
  `background` lane for now, and a lane of its own, ranked last, if it is
  ever seen to hold up the UI (`TODO.md`). One pipe, one 429 pause, one client as far as Scryfall can
  tell. Two processes each with their own queue would be two clients,
  whatever their spacing.
- **UI freshness.** Every write goes through the owner, so the owner can tell
  the UI exactly when something changed, rather than a coarse "the file
  changed" from polling `PRAGMA data_version`. It still has to *tell* it —
  see below.
- **Concurrent writes and migrations.** Moot: one connection, one migration
  runner.

## Where the owner lives

1. **The app is the owner.** Rust listens on a localhost port and forwards
   each request to the webview, whose TypeScript runs it with the existing
   `src/lib/` and replies. No new runtime. Cost: the app has to be open.
2. **A headless TypeScript backend.** A Node or Bun process (Tauri sidecar,
   Node SEA or `bun --compile`) owns the database and the queue; the webview
   talks to it over HTTP and gets change events pushed back. Works with the
   app closed. Costs a bundled runtime, an adapter seam in `src/lib/`,
   migrations moving out of `tauri-plugin-sql`, and the webview becoming a
   client of its own backend.

**We are on (1).** (1) is a strict subset of the work of (2): the routes,
token check and CLI are the same either way, so starting with (1) loses
nothing if (2) is wanted later.

Why not Rust for the backend: the logic is TypeScript, per the stack note in
`TODO.md`. A Rust backend would mean porting `compileQuery`, `decklist.ts` and
the collection model.

### The seams (2) would have to cut

Tauri reaches `src/lib/` through exactly three places. Under (1) they stay;
under (2) each takes its implementation from a runtime module set at startup.

| Seam | Where |
|---|---|
| SQLite | `db.ts` (`@tauri-apps/plugin-sql`) |
| HTTP | `scryfall.ts`, `urlimport.ts` (`@tauri-apps/plugin-http`) |
| Image cache | `images.ts` (`invoke("cache_card_image")`) |

Dialogs, clipboard and opener are component-side and stay there.

### (1) is half standard, half not

A desktop app serving a localhost API behind a token the user hands over is
well-worn: Jupyter, AnkiConnect, Obsidian's Local REST API. The unusual part is
the hop inside. A typical Tauri app keeps its logic in Rust, the webview calls
Rust and never the reverse, and an HTTP server would call those Rust functions
directly. Ours lives in the webview, so the server has to call *into* it and
wait for an answer, which Tauri has nothing built in for. It is assembled by
hand: an event out, `invoke` back, a table of pending requests keyed by id.

### Staying on (1) rather than moving to (2)

| | |
|---|---|
| ✅ No bundled runtime | The app stays small; a bundled Node or Bun is very roughly 50–100 MB (unmeasured). |
| ✅ No per-platform sidecar builds | Nothing added to `build-macos.sh` or `build-linux.md`, no re-signing a Node binary after injection. |
| ✅ No process to babysit | No starting, stopping, crash detection or port handoff between processes. |
| ✅ Migrations stay put | `tauri-plugin-sql` keeps running them. |
| ✅ SQLite driver untouched | (2) rules out `better-sqlite3` (native addon, awkward to bundle) in favour of `node:sqlite` or Bun's. |
| ❌ The app must be open | The CLI has no API to talk to otherwise. The one thing only (2) fixes. |
| ❌ The hand-built bridge | Request/reply over events, with timeouts, is ours to get right. |
| ❌ Background webview throttling | **Confirmed**: a backgrounded app eventually times out. See [`bugs/003`](../bugs/003-agent-api-times-out-when-backgrounded.md). |
| ❌ Dev reloads | A request in flight during a webview reload times out rather than being served. |

**UI freshness is not free under either option.** It looks free under (1),
since API writes run in the same process as the UI, but `bump()` is a React
callback in `App.tsx` that components call *after* a write; the mutation
helpers in `decks.ts` and `collections.ts` do not signal. An API write updates
the database and leaves the screen stale. This is the `bump()` trap in
`TODO.md` → *Known debt*.

Move to (2) when the closed-app case is actually wanted, or if throttling
cannot be fixed from inside the app.

## How (1) is built

```
curl ──HTTP──▶ Rust (axum, src-tauri/src/api.rs)
                 │  emit "api-request" {id, method, url, headers, body}
                 ▼
               webview (src/api/bridge.ts)
                 │  new Request(...) → app.fetch() — Hono, src/api/app.ts
                 ▼
               invoke("api_reply", {id, reply}) ──▶ Rust ──HTTP──▶ curl
```

Rust holds the listener and nothing else; what the API *does* is decided in
`src/api/`, so it moves with the TypeScript under (2). A request waits 10s for
the webview, then gets a 504.

### Hono for the router

Express, Koa and Fastify are built on Node's `http` objects, so they cannot run
in a webview that never sees a connection. Python has WSGI/ASGI as a standard
interface between server and framework; Node's older frameworks predate any
equivalent. The equivalent arrived later as the Fetch API's
`Request`/`Response`, and Hono is built on it: the webview builds a `Request`
from Rust's event, calls `app.fetch(request)`, and sends the `Response` back.

The same app runs on Node or Bun under (2) unchanged, which is the main reason.
Also available: typed routes, Zod validation, an OpenAPI spec via
`@hono/zod-openapi` that an agent can read to discover the API, a typed client
(`hc`) the CLI can use, and GraphQL as middleware.

REST rather than GraphQL to start: a handful of resources and one client we
write. GraphQL can be added beside REST at `/graphql`, resolvers calling the
same functions, if cross-resource queries are wanted — but check first whether
the card-set algebra (Campaign 3) already answers them.

### Access: off by default, token from the menu

Tools → Agent API holds *Enable Agent API*, a status line with the port,
*Copy Token* and *New Token*.

- **Off at every launch, nothing remembered.** Nothing listens until the user
  enables it, so the security-conscious do nothing. Enabling binds
  `127.0.0.1:47474` (`DECKLAB_API_PORT` overrides) with a fresh token;
  disabling closes the port, and requests in flight get a 503.
- **The token never appears on screen.** Copying is the only way to get it,
  so screen sharing cannot leak it. New Token revokes the old one.
- **The token check lives in Hono middleware**, not Rust, so it moves with
  the routes. It asks Rust for the token on every request, so a rotation
  takes effect at once, and `null` (API off) lets nothing in.
- **Every route checks it, unknown ones included.** A web page can send
  requests to `127.0.0.1` but never sees the token, so a route that skipped
  the check would be one a page could use. That is also why a `Host` check is
  not needed: DNS rebinding lets a page *read* localhost replies, but it still
  has no token to send.

**The menu.** On macOS the menu is Tauri's default plus Tools, inserted before
Window. Starting from the default matters: replacing it would lose Edit, and
with it ⌘C/⌘V in text fields. Tauri sets no menu on other platforms, and text
editing works without one there, so the in-window menu bar holds only Tools.
That branch has not been compiled on Linux yet.

## Lab routes

For an agent designing a deck with you — `cmdr`'s, say — to work on the
lab's assets beside you. **Lab mode only**: under `npm run lab` the routes
read and write `lab.db`; otherwise they answer 404. Built a step at a time:
reading first, then pools, then decklists and deleting.

- **Assets by path, as in the library file.** No ids: a path is what a
  person and an agent both say (`inventory/README.md` → *The asset tree*).
  A URL's segments are the path's names, percent-encoded, with no quoting.
- **The library format, as JSON.** An asset is the object `readLab` gives
  and [`library-format-5.md`](library-format-5.md) describes: one format,
  read and written, with no second schema to drift.
- **Scryfall only through the app's channel.** A card is resolved from the
  card store — by name, oracle id, or set and number — and one the store
  has never had is fetched as an import fetches it: `resolveIdentifiers`,
  through the scheduler's background lane, 75 to a `/cards/collection`
  request, each name or printing once however many lines give it. **At most
  150 a call**, so one call is at most a few requests; more is refused
  before anything is sent. What Scryfall does not know either is refused by
  name, nothing written; Scryfall not answering is a `503`, never retried.
  A card given only by oracle id is not fetched.
- **A write tells the app.** The routes call back after each write, and the
  app reads the tree and any open view again, so the screen is never stale.

### Each route is a named query

Not GraphQL, but shaped as if it were: each route is one fixed query, and its
parameters are that query's variables. Moving to GraphQL later is then
mechanical — each route becomes a persisted query — and until then the rule
is a test for any new parameter:

- **A parameter filters, or switches a field on; it never reshapes.** The
  result's shape is the query's; a parameter only narrows it (`cards`) or
  includes a field (`by_place`, as GraphQL's `@include(if: $by_place)`).
- **Parameters are typed, nullable variables.** A list where a list makes
  sense; a missing parameter is the variable's default, never a different
  query.
- **The path is a variable too**, in the URL only for readability.

**A definition is local; contents are derived.** `/lab/assets/<path>` is
what an asset *is*, as the library file holds it: a place's or list pool's
members, a query pool's query, a sum's type and nothing more. What it
*holds* is another query, over assets that resolve to cards. Only contents
take filters, and only definitions are written.

### Contents, one route per kind

What an agent building a deck from a collection needs: `/lab/assets/my
cards` answers `{"type": "sum"}`, so without a contents route it walks the
tree and adds the places up itself — the sum computed twice, once outside
the app.

Contents differ by kind, so each kind gets its own route rather than one
route whose answer changes shape with the asset:

| Route | For | Variables | Answers |
| --- | --- | --- | --- |
| `GET /lab/collections/<path>` — built | place, sum, deck | `path`; `cards`, optional and repeated (`?cards=Sol%20Ring&cards=…`); `by_place`, `true` or `false` (default) | each card and its count; with `by_place`, the count in each place, by full path |
| `GET /lab/pools/<path>` — not built | list pool, query pool | `path`; `cards`, optional | each member, no counts — with `cards`, which of those are members |

Any other type at the path is a `400`.

- **Collections count copies**, so adding up the places below a sum is
  right, and `by_place` answers *where*: a card in a built deck is in the
  collection but not free for a new one.
- **Pools hold membership only**: no counts, and no places to break them
  down by. A list pool's contents are its definition; a query pool's are its
  query evaluated over the card store, refused until the app can.
- **Goals wait.** Checklists and decklists count what is wanted, not copies:
  two checklists each wanting a Sol Ring might want one or two. Whether goals
  get a route of their own, or join one of these, is decided when that is.

A sum is added up by `sumPlaces`, the app's own: its children that are
collections, a child sum by its own, so a folder's places and a checklist's
lines count for nothing. A name in `cards` the card store has never had is
refused by name, never fetched — no copy of it can be recorded.

The variables are the query's bind parameters, in `collectionAt`
(`src/api/lab.ts`): the path resolved to an id, the names to oracle ids
through the card store — a separate database — and `by_place` the one
field it includes.

| Route | |
| --- | --- |
| `GET /guide` | how to use the API, for an agent: [`agents/using-the-api.md`](agents/using-the-api.md), bundled, so it matches the running app. Any mode |
| `GET /lab/tree` | every asset: name, path, type, a query pool's query and filters, children |
| `GET /lab/assets/<path>` | one asset, as the library file's object |
| `GET /lab/assets/<path>` with `Accept: text/plain` | a decklist as text, zone by zone, the way `PUT` takes it |
| `GET /lab/collections/<path>` | what a place, sum or deck holds: each card and its count; `?cards=` (repeated) narrows it, `?by_place=true` says where. Anything else at the path is a `400` |
| `PUT /lab/assets/<path>` | create or replace a **pool** — a list pool's members (`cards`), a query pool's `query` and `filters` — or a **decklist**, zone by zone; or create a **place** with its copies, never replacing one (see [*A new place*](#a-new-place)). Missing folders above it are made. A different type at the path is refused (409) |
| `PATCH /lab/assets/<path>` | change what is there, never replace it: `{ "add": [cards] }` adds to a list pool. See [*PATCH*](#patch) |
| `DELETE /lab/assets/<path>` | delete an asset and what is below it, as the tree does: refused (409) while something outside pins it, and where copies are recorded below it — those are the user's to drop |

A list pool's members can also be sent as text: `PUT` with `Content-Type:
text/plain` and a decklist — one card per line, counts ignored, `(SET) 123`
pinning a printing — parsed as an import is.

**A decklist** is written zone by zone: each zone the body names is made
exactly its lines (a line kept keeps its `added` date), and a zone it does
not name is left alone. As JSON, `{ type: "decklist", format?, zones: {
commander, main, side, maybe } }`, a line a card's keys plus `qty`; as text,
with `Commander`, `Deck`, `Sideboard` and `Maybeboard` headings, an empty
heading emptying its zone. Text says which by what is at the path, and
`?type=decklist` where nothing is yet (otherwise a list pool). The
maybeboard is not a zone but the decklist's `maybe` checklist, made where
missing. A zone is written only where it is the decklist's own — its
inline child, named after it; one shared with another decklist is refused
(409), to be changed in the app.

```bash
TOKEN=…   # Tools → Agent API → Copy Token
curl -s -H "Authorization: Bearer $TOKEN" localhost:47474/lab/tree
curl -s -H "Authorization: Bearer $TOKEN" localhost:47474/lab/assets/Decks/Golbez
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: text/plain" \
  --data-binary $'1 Sol Ring\n1 Arcane Signet (C21) 263' localhost:47474/lab/assets/Pools/Golbez/ramp
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"query pool","query":"o:proliferate id<=ub"}' localhost:47474/lab/assets/Pools/Golbez/proliferate
```

A `PUT` answers `201` with `{ "created": true, "members": n }` for a new
pool (`"zones": { "main": n, … }`, counts summed, for a decklist), `200`
for a replaced one; a `DELETE`, `204`. A refusal is `{ "error": … }`, with
`400` for a bad body or a card no one knows, `409` for another type at the
path or something in the way, `503` when Scryfall did not answer.

### A new place

`PUT` with `{ "type": "place", "cards": [{ "card": "Sol Ring", "qty": 2 }] }`,
each line a card's keys plus `qty` (default 1), or text with `?type=place`,
whose counts are copies. Answers `201 {"created": true, "copies": n}`.

**Only ever a new place:** anything at the path, a place included, is `409`.
A place is a record of copies that exist, and a replace would drop every copy
the body leaves out — the read-merge-replace race of a pool, but losing
cards rather than wishes. Changing a place that exists waits on `PATCH`'s
`atLeast` and `atMost`.

### PATCH

**Prevents:** a merge done as read, merge, `PUT`. Between the read and the
write the user's edits are lost, and the client must send back every line it
did not mean to change exactly as stored — a text round trip turns a
suggested printing into a pinned one. And a place cannot be `PUT` over at
all.

A separate verb rather than `PUT ?merge=`: a dropped flag would turn a merge
into a replace. The body names its operations, so more are a key each, never
a new route. Every operation is **idempotent** — a bound, not a delta — so a
retry is always safe: `+1` applied twice is wrong copies in a binder.

| Operation | On | Built | Does |
| --- | --- | --- | --- |
| `add` | list pool | ✅ | union: a new card becomes a member; one already a member is left as it is, suggestion and `added` date both |
| `remove` | list pool | ⬜ | difference |
| `atLeast` | place | ⬜ | each card raised to at least its `qty`; none lowered, none not named touched |
| `atMost` | place | ⬜ | each card lowered to at most its `qty`, `0` removing it. Takes copies off a place's record, so it wants more care than the rest |

A card in two opposite operations of one patch is to be refused: the order
they would apply in is not obvious.

**A line is a pattern** (to build with `remove`): `{ "card": "Sol Ring" }`
matches every member that is Sol Ring, any printing or finish, and `{ "set",
"number" }` only one pinned there — a key left out means *any*, as
everywhere else. An exact-member reading would leave a pinned Sol Ring behind
after "no more Sol Ring".

**`strict`, in the body, default `false`** (to build with `remove`). By
default a patch is set arithmetic: removing a card that is not a member, or
adding one that is, changes nothing and is reported — `absent`, `present` in
the answer — so the same patch twice is the patch once. With `"strict": true`
either is refused (`400`, naming the cards) and nothing is written: for a
caller that believes it knows exactly what is there. In the body, not the
query string, so it cannot be dropped apart from the operations it governs.
A name no one knows is refused either way: a typo must not pass for absent. Nothing is made — the asset must exist,
and `PUT` makes a pool — and every card is settled before the first write,
as for a `PUT`. Answers `200` with `{ "added": n, "members": n }`; the app
redraws only when something was added. Text (`Content-Type: text/plain`) is
cards to `add`, read as a list pool `PUT` reads them: the verb already says
nothing is replaced, so text has no other meaning to compete with.

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"add":[{"card":"Sol Ring"}]}' "localhost:47474/lab/assets/Pools/ramp"
```
