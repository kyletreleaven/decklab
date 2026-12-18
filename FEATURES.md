# DeckLab — what it does today

Shipped and working. For what is planned, see [`TODO.md`](TODO.md); for how to
run it, [`README.md`](README.md).

Commander-first but not Commander-only — though format support is currently
hardcoded to Commander in practice.

---

## Card search

- **All Magic** is the first sidebar entry and the default view. It is the same
  panel as a collection, backed by Scryfall
- Search against Scryfall with **full Scryfall syntax** — `t:creature c:rw mv<=3`
  works, because the query is passed through untouched rather than reinterpreted
- **The same syntax works against your collections**, compiled to SQL locally.
  Terms it cannot compute yet, such as `is:`, say so rather than matching nothing
- **Save a search as a collection**: a static snapshot of the cards that matched
- Tiles carry a `− N +` stepper acting on the current target
- **Search as you type**, debounced, with results retained per panel
- Visual card grid, paged with **Load more**
- **Each panel remembers where you were.** Search, filters, sort, layout and the
  loaded results survive navigating away and back. A toolbar **Clear** resets
  search, facets and scopes, and leaves sort and layout alone
- Every card seen is **cached locally**, so the offline catalogue builds itself
  as you browse
- Card images downloaded to disk and served from there, so a card you have looked
  at renders instantly and works offline

## Card detail panel

- **Operations first**, sticky at the top of the rail — add to deck, add to
  collection, and a `±` stepper — so they stay reachable however far you scroll.
  The stepper adjusts the *shown printing* in whichever deck or collection you
  touched last (a deck's main zone), and is disabled with a hint until you have
  touched one
- **Printings carousel wrapping the card image**: prev/next arrows, a menu
  listing every printing, and a picker narrowing it to the printings in the
  active deck or collection. Labels carry the collector
  number and variant traits (borderless, showcase, etched, promo, foil-only),
  because set name alone made Sol Ring's 30 Secret Lairs look like duplicates
- Details **split by grain** — oracle-level facts (type, cost, text, mana value,
  P/T, identity, legality, EDHREC rank) stay put, while printing-level ones (set,
  collector number, rarity, release, price) follow the carousel
- **Links out to Scryfall**, one per grain: the card name opens every printing,
  the set opens the set, and the collector number opens this exact printing
- **Counts named against a scope**: `2 in Paper` rather than a vague `7 owned`,
  with the wider total shown alongside when copies live elsewhere
- **Hover to preview** any card from any grid or list; the panel updates
  instantly and reverts to your selection when you move away. Choosing a printing
  survives hovering elsewhere and back
- A **flip button for double-faced cards** (transform, MDFC, battles). Split,
  aftermath and meld cards correctly get none
- Official **Scryfall mana symbols**, all 84, bundled for offline use — including
  hybrid, Phyrexian, and twobrid

## Decks

- Create, rename, delete; commander plus the 99; quantities; zones (commander,
  main, side, maybe)
- **Grouped list view** by card type, with per-row quantity steppers, a ★ to
  promote a card to commander, and a ↓ to send it to the maybeboard
- **Piles view** with drag-and-drop between columns, persisted per deck.
  Auto-arrange by type or mana value as a starting point. Deleting a pile returns
  its cards to Unsorted rather than losing them
- **Stats bar**: card count against 100, average mana value, curve, colour
  identity, estimated value
- **Commander rules checks** — singleton, colour identity, banned cards, deck
  size — reported as advisory warnings that never block an edit, because brewing
  passes through illegal states constantly

## Deck builder pool

- Pool above, deck below, with a draggable divider whose ratio persists
- The pool is **All Magic**, paged from Scryfall, with cards not in the active
  collection dimmed. Unchecking **Show not in <collection>** narrows it to the
  collection, read locally. The same filters drive both, compiled to a Scryfall
  query string in one case and SQL in the other
- Tiles carry a `− N +` stepper that adds to or removes from the deck
- **Deck-legal scoping**: format legality and commander colour identity, as two
  independent toggles, so "banned cards in my colours" and "legal cards outside
  them" can both be asked. They follow the active deck, so they work in All
  Magic too, not only under the deck

## Collections

- Multiple collections with kinds (paper, Arena, MTGO, cube, loaned, wishlist)
- **Card wall** and list views
- **Facet filtering** — colour, type, rarity, mana value range, name — pushed
  into SQL rather than filtered in JavaScript, so it scales past tens of
  thousands of rows
- Sort by name, mana value, quantity or price, with an arrow to reverse it. The
  same sorts work in All Magic, except quantity
- One row per printing and finish, with a `×` to drop an entry
- **Decks checked against the active collection**: exact-printing *and*
  any-printing counts, a `3×/2` badge on each card it cannot cover, and a
  missing-card summary. With no active collection, nothing is claimed

## Active slots

- A single most-recent-first list of the decks and collections you have touched
- The active deck and active collection are derived from it, so **opening a deck
  no longer evicts your active collection**, which is what makes adding to a
  collection while deckbuilding work
- The sidebar marks both: a ring for active-of-its-kind, a filled dot for the
  overall most recent (where a bare `+` lands)

## Import and export

- Import from **paste, file, or URL**, all through one parser
- Formats: Arena, MTGO, Moxfield, Archidekt, plain lists, and CSV in the
  Moxfield / ManaBox / Deckbox / Archidekt header dialects
- **Preview before committing**, with matched and unmatched counts; unmatched
  lines are skipped rather than blocking the import
- **Two-pass resolution** — exact printing first (Scryfall id, or set plus
  collector number), then a name fallback, so one stale set code does not silently
  drop a card
- URL import for **Archidekt** via their API
- Export as plain text, Arena format, or CSV — to clipboard or file
- **Moxfield binder workaround** — Moxfield blocks automated fetching, so
  `scripts/moxfield_binder_to_csv.py` plus
  [`docs/importing-moxfield.md`](docs/importing-moxfield.md) cover binders you do
  not own

## Agent API

Early. Design and reasoning in
[`docs/agent-api.md`](docs/agent-api.md).

- **Tools → Agent API** turns on a localhost HTTP API for agents and scripts.
  Off at every launch; enabling listens on `127.0.0.1:47474`
  (`DECKLAB_API_PORT` overrides) and disabling closes the port
- **Bearer token from the menu** — *Copy Token* puts it on the clipboard and
  *New Token* revokes the old one. It is never shown on screen and every
  route requires it
- `GET /decks` — every deck, most recently updated first, as JSON
- `GET /guide` — how to use the API, for an agent with no copy of the repo
  ([`docs/agents/using-the-api.md`](docs/agents/using-the-api.md))
- **Lab routes**, in lab mode only, assets by path as the library file's
  JSON: `GET /lab/tree`, `GET /lab/assets/<path>` (a decklist also as
  text), `PUT /lab/assets/<path>` to create or replace a list pool, a
  query pool with its filters, or a decklist zone by zone (JSON, or text
  with zone headings), or to create a place with its copies (never
  replacing one), `PATCH /lab/assets/<path>` to add to a list pool
  without replacing it (a union, leaving members as they were), and
  `DELETE`, refused while pinned or where copies
  are recorded. A card the store has never had is fetched through the
  app's rate-limited channel, at most 150 a call; one Scryfall does not
  know is refused by name. The open lab redraws after a write
- **`decklab assets tree | get | put | patch | rm`** on the command line: assets as
  files through the API — a decklist out to a `.txt`, edited, back in zone
  by zone ([`docs/cli.md`](docs/cli.md))

## The lab: the new model, in progress

`npm run lab` runs the app on the new model's tables (`lab.db`), seeded from
a library file ([`docs/lab.md`](docs/lab.md)); the model is
[`docs/inventory/README.md`](docs/inventory/README.md). What it does so far:

- **The asset tree** is the sidebar: All Magic first, then folders, places,
  checklists, pools and decklists, shown by name. Right-click for a new
  child, rename, delete (refused while something outside pins it), convert,
  and *Set as target*; drag onto an asset to re-parent
- **A place** shows its cards a tile per card, counting every copy together.
  **A checklist** shows a tile per line, *At least* or *Exactly*, switchable.
  **A decklist** shows its zones, main grouped by type. **A deck** builds a
  decklist (*New deck from this decklist*, *Builds* to switch) and is drawn
  as it: what it holds, what it is missing (dimmed), what is extra
- **A collection** (a *sum*) adds up its children: places, collections
  inside it, and decks by their zones, recursively. A folder inside one
  counts for nothing, so what counts is where you put it. Drawn like a
  place, with search, filters and *Show not in*; each copy says which place
  it is in, and its buttons and editor act on that place
- **Find this card in…**: a dialog of every asset with a count of the card,
  under what its counts say — held in (places), asked for by (checklists),
  listed in (pools) — each count its own row; read from the lab, no
  requests. Given a place, `←` moves one copy into it from any other place
  holding it, its count kept: how a deck's missing slot is filled. Opened
  from the card panel (on a deck's missing card, beside *Missing from*) and
  from any asset tile's right-click.
- **Convert** a place to a checklist and back, refused where a zone must stay
  its kind; a folder to a collection and back
- **List pools** hold cards or printings as members. **Query pools** keep a
  search: *Save as pool* from All Magic, or *New search* in any asset's
  menu, an empty one as its child; then *Save*, *Save as…* and
  *Revert* in the pool; opening one runs it, with the Cards | Printings
  toggle. The search box's text and the *More filters* settings are kept
  apart, so opening one gives the filters back as filters. *Rename to
  search* names the pool after its saved search, as *Save as* would
- **Filtered assets** (*Filter asset* on a pool or collection): a search of
  it kept as its child, opened empty to be typed and saved. A collection's
  keeps its counts and its buttons, editing the collection itself; a
  pool's is a query pool with a base. Chains allowed; a base cannot be
  deleted while searched. *Set as base* in the tree, All Magic's included,
  repoints the open one
- **A collection checks a checklist** (*Checks* in its view, any
  collection, a filtered one included): progress always, as *Goal*;
  *Show goal* draws the wall in sections — what the goal lists first,
  lacking cards dimmed with `+` to add them, then the rest — with
  `held/asked` on a card short or over, All Magic behind or not. Against
  an at-least checklist, what it does not list is not its business
- **All Magic's display printings**: the carousel on an All Magic tile
  chooses how the card is drawn — stored, kept across restarts and in the
  library file (`[all_magic]`), and used by every view for a free bucket of
  the card where nothing closer says
- **Managing printings and binding** (`docs/inventory/buckets.md`):
  - **A source and a target**: the selected tile's display bucket is the
    source, outlined where a tile's bucket *is* it; the carousel shows the
    target, staged — its printing, its **pin** 📌 (bound or free; free in a
    collection dims the art, in a goal keeps the printing as the
    suggestion), and under it finish, condition, signed, altered and note.
    Over the art a slider `⇤ ← 3 │ 1 → ⇥` moves copies between them, **Set**
    committing, **Reset** dropping it all; 🔍 peeks at the source, ⇄ swaps
    them. A move stays in one place, a sum's only where that is
    unambiguous. A hover keeps what is staged; a selection ends it.
  - **From ∞**: All Magic's tile behind a place or checklist selects with
    the source ∞, the target its bucket — select, slide, Set adds any form.
  - Right-click a tile of the source's card, *Target this*, *Target the
    card* (Printings, Full detail), *Target M10* (Full detail): the target,
    never an add.
  - Right-click any tile, *Use M10 146 for All Magic*: the printing every
    free bucket of the card draws, unless it suggests its own.
  - **No pin on a tile**: a collection's free tile is badged *printing not
    recorded*, a goal's has an unlocked lock where the set symbol is.
  - A list pool's carousel has Set and no slider: Set changes the selected
    member to the target (another printing or suggestion), or from ∞ puts
    it in or takes it out, reading `+` or `×`.
  - On All Magic's tile alone the carousel picks the display printing; at
    Printings it does not rotate.
  - The carousel marks the printings the view's search matches (●), and
    *Matching* steps through those alone: decided locally, one request per
    card where the compiler refuses the search.
  - **A tile is one bucket at its grain**: an asset tile's `−`/`+` act on
    what its grain keeps — at Cards the card, unbound; at Printings that
    printing — and `−` takes only that exact bucket, absent once none is
    left.
  - **All Magic behind, a tile adds what it is**: at Cards the card,
    unbound; at Printings that printing, bound. Any other form is selected,
    then the carousel's.
- **Export a checklist for TCGplayer** (*Export…*): Mass Entry text, a
  line per card (`4 Lightning Bolt`) or per printing named
  (`1 Lightning Bolt [M10] 146`), to copy or save. Overlapping lines are
  bought once: at least four Bolts and at least one M10 is four, one of
  them M10, not five (`src/lib/massEntry.ts`)
- **Own and active buttons.** A tile has up to two sets: its asset's own,
  and the target's (*Set as target*), named in the accent. A list pool
  takes the card or printing in or out (`+`, `×`); a checklist or place
  counts it (`−`, `+`); from one place to another, a copy moves (`→`,
  `←`). All Magic, query pools and collections have only the target's, so
  they send without switching views. A tile standing for several buckets
  has its buttons greyed
- **Cards | Printings | Full detail:** a place or a collection drawn a tile
  per card, per printing, or per count — finish, attributes and binding
  apart, so every tile is one count. With All Magic behind, each layer has
  its own grain: the asset's, and All Magic's *Cards | Printings* — at
  Printings over an asset at Cards, the printings it lacks (the gap view).
  Checklists and list pools are always a tile a count; decks, by zone
- **Searching an asset:** places, checklists and pools have the search bar
  and filters, answered locally with no requests. A line with no printing
  recorded never matches a printing-level term like `s:` or `r:`, either
  way. A place, collection, checklist or list pool can show **All Magic
  behind it** (*Show not in …*): its own tiles where it has them, the rest
  of All Magic dimmed, each with the asset's own `+`. A checklist or pool
  stays a tile per line at either grain

## Under the hood

- **Request scheduler** with two lanes over one rate-limited pipe. Interactive
  work (hover, click, search) preempts background work, and the interactive lane
  *evicts* rather than queueing — a stream of hovers collapses to the newest, so
  no debounce is needed and nothing is made to wait on a timer. Background work
  is FIFO and never evicted, because import chunks each carry distinct cards
- **Printings cached for a week**, in memory *and* on disk. The disk stamp is
  what stops a restart refetching print runs it already holds
- Versioned SQL migrations, applied on startup
- Dark theme (there is no light theme)
- All data in one SQLite file under
  `~/Library/Application Support/dev.treleaven.decklab/`
- **83 unit tests** over the parser, serialisers, deck analysis, filter
  translation and the scheduler; **25 Scryfall contract tests** run on demand as
  executable documentation of the API behaviour we depend on
- `npm run tauri build` produces a **7.5 MB DMG**

---

## Known limitations

- Unsigned and Apple Silicon only, so Gatekeeper blocks it on other machines
- Format support is Commander in practice; `decks.format` exists but little reads
  it
- All Magic needs the network. Collections are searchable offline with full
  query syntax, but the cache of every card you have seen is not searchable as
  a whole
- No undo/redo, deck tabs, or folders
- The agent API needs the app open, and times out once the app has been in
  the background a while ([`bugs/003`](bugs/003-agent-api-times-out-when-backgrounded.md),
  fix applied, not yet confirmed)
- Tests cover pure logic, and the query compiler's SQL runs against a real
  database (`npm run test:sql`). The rest of the SQL layer (`collections.ts`,
  `decks.ts`) and the React components are not tested
