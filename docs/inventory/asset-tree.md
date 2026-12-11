# The asset tree

Part of the inventory model; the overview is [`README.md`](README.md).

## The asset tree

The model has many kinds of entity, and a flat sidebar of decks and
collections cannot hold them. What ties them together is **one tree of
assets**, after Unity's Project window. Its open work is in `TODO.md` →
*The asset tree, in the lab*.

**What is an asset.** Anything the DeckLab language defines — collections,
filters, decklists — and everything in this doc: locations (cells, and groups
such as a binder), goals, moves. A friend's binder is an ordinary
location asset. **All Magic is the only special one**: built in, `∞`, never
summed into a collection.

**Any asset can act as a folder** — a lean, not a decision. Every asset has
a parent, so a deck can hold its decklist, goals and moves the way Unity
nests sub-assets, and a pure folder is an asset with no type.

**A folder only organises.** Containing means nothing: a folder sums nothing,
and whether a binder holds a card never depends on which folder it sits in.
That holds for an asset acting as a folder too: **a definition does not refer
to its children**, at least not automatically. A binder holding three sheets
is not their union unless its definition says so — a sum collection's
does, and is nothing else ([`README.md`](README.md) → *Unions*); a deck holding a decklist
is not thereby built from it. References go by path, and renaming or moving
an asset rewrites every reference to it in the same transaction, so a
reference follows its target rather than staying with the old position.
**No identifiers where properties or a path will do** — in the model and
in the library file. Inside the database, asset ids are fine wherever they
make that transaction simpler (store a reference by id, render it as the
current path); a dump writes paths and elides the ids, and a load assigns
fresh ones.

**Siblings have no order.** A hand-made order is a viewing preference, not a
fact about the collection, so the tree stores none: it shows siblings by
name, and a file writes them in a canonical order. A custom order could come
back someday, as a view's. So moving an asset is only ever *into* another,
never *between* two. (An arrangement's piles do keep their order: that is
order inside one asset, and it means something.)

| Unity | Here |
| --- | --- |
| Every asset has a GUID; references go by GUID | a goal names its decklist, a move its locations, by path; renaming or moving rewrites those references in one transaction, so it never breaks a link, with no GUID needed |
| Asset types, a per-type *Create* menu, search by type | `t:deck`, `t:move`, `t:filter`; *Create* offers what fits where you are |
| The Inspector shows whatever is selected | the card panel, generalised to any asset |
| Labels across folders | tags on assets, possibly as an alternative or complement to the tree |

**Naming a set in a query.** Card search extends Scryfall's syntax the way
`cmdr` does: `:ramp` means "in the ω set named `ramp`". A typed name has to
become a reference. Two marks, each answering one question, the way Excel
marks `$`:

- **`&`: does it follow the target?** Without it, **pinned**: it follows
  the set. With it, **by name**: whatever is at that path when the query
  runs.
- **A leading `/`: anchored where?** With it, **rooted**. Without it,
  **relative** to where the query lives, and downward only.

| | The target moves or is renamed | The query's owner moves | The owner is copied | Another set takes the target's old path |
| --- | --- | --- | --- | --- |
| `:/staples/ramp` pinned, rooted | followed: rewritten | unaffected | the copy points at the *original's* set | ignored |
| `:ramp` pinned, relative | followed while it stays below the owner; if it leaves, becomes rooted | still its own | the copy points at *its own* | ignored |
| `:&/staples/ramp` by name, rooted | not followed: means whatever is there | unaffected | same path | picked up |
| `:&ramp` by name, relative | not followed | still its own | the copy's own: a template checklist's `:&ramp` finds each deck's own ramp | picked up |

**Typing a bare name searches.** `:ramp` as typed is looked up by name, then
stored as a pinned reference: relative when the set is below the query's
owner, rooted otherwise. The same tables, for the library file, are in
[`library-format-5.md`](../library-format-5.md) → *References*.

- **Pinned is the default** because most queries become saved state — live
  pools, checklists, deck pools — and saved state should not break when a set
  is renamed. It is also the path rule above. A `cmdr` file pasted in means the
  same, since within one file binding early and binding late agree.
- **Pinning happens as you type.** No set by that name is an error, or an
  offer to create one. Two sets by that name: take the nearest or ask, then
  render enough path to tell them apart. A pinned set later deleted shows as
  broken, like Excel's `#REF!`, rather than matching nothing (*Deleting
  what is referred to*, below).
- **`&` is for what pinning cannot do**: a set that does not exist yet, and
  `cmdr`'s open definitions (`<<`), where several definitions add to one name.
- **The token says which references a rename rewrites**: pinned ones are
  rewritten, `&` ones never are. None needs an identifier.

**Deleting what is referred to.** A derived asset breaks; it does not hold
its source hostage. Deleting an asset turns every pinned reference to it
into a by-name one to the path it had: `base = '/Binders/Red'` becomes
`base = '&/Binders/Red'`.

- **Broken by construction.** A by-name reference to nothing is already
  allowed, and already means *not there*: the file writes it as it is, a
  dump still loads, and the reference keeps saying what it pointed at.
- **Shown broken** wherever it is used: a filtered asset's error instead of
  its wall, *(no longer exists)* in *Checks* and *Builds*.
- **Mended by name.** Something made later at that path is picked up, as
  `&` always does; repointing it pins it again.
- **Which references break:** those saying what an asset is derived from or
  checked against — a filtered asset's `base`, a collection's `checks`, a
  deck's `list`, a `shows`, an arrangement's `of`. **Which still refuse:** a
  decklist's or deck's zones, its own parts, without which it is not
  coherent. Deleting the zone's owner takes the zone with it, as ever.

**Facets: implicit assets.** Some assets come with every asset of a type:
derived, never stored, never made by hand. They are **facets** of their
asset, written as a suffix: `/` is *contains*, `.` is *derived from*.

| Facet | Is |
| --- | --- |
| `MyDeck.arranged.by_mana`, `.by_type`, `.by_colour` | automatic arrangements of a decklist |
| `MyDeck.oracle` | the decklist's oracle projection ([`goals.md`](goals.md) → *Every decklist has an oracle projection*) |
| perhaps `Binder.surplus`, `Wishlist.missing` | derived from goals and contents ([`moves.md`](moves.md) → *Plans*) |

- **The ontology declares them.** Each type says which facets its assets
  have; facet names are identifiers from code (`by_mana`), not user names.
- **A facet holds nothing.** It is not a place in the tree, so nothing sits
  under it. The tree may show an asset's facets, set apart.
- **Facets chain** where the facet's own type declares facets:
  `MyDeck.oracle.arranged.by_type` arranges the oracle projection.
- **Referenced like any asset.** Relative to its owner, a facet starts with
  the dot: a deck's `shows = ".arranged.by_mana"` is its own, and a copied
  deck's is the copy's. A facet never moves or is renamed on its own, so
  pinned and by-name references to one differ only as relative and rooted
  do.
- **Materialise to edit.** A facet cannot be edited; copying it makes an
  ordinary asset that starts as an exact snapshot, as rendering a live pool
  to a literal one does.
- **Never in a library file.** A dump skips facets, so adding one needs no
  new version.

All Magic stays a built-in asset of its own, not a facet.

**Filtered assets.** A search kept on top of another asset: **a base and a
search**, the search being the query and *More filters* as a search view
sets them. Unlike a facet it is stored and made by hand.

- **Two types, by what the base is.** A **query pool** filters a pool, or
  All Magic when it has no base, which is every query pool so far; so *Save
  search* and *Filter asset* on All Magic are one action. A **filtered
  collection** filters a place, a sum or another filtered collection, and
  is a collection: it keeps counts, which a pool has none of.
- **A checklist too, later: a filtered checklist**, its lines kept whole.
  A line is kept when a card matching the search could satisfy it, and
  its bound stands: "at least four Bolts" stays four under `s:m10`
  ([`buckets.md`](buckets.md) → *Querying a bucket that leaves a key
  out*). The goal a view draws is already narrowed this way by the view's
  search. This was first ruled out — does a line of at least four still
  need four? — and the *some* reading answers it: yes, the line is kept or
  dropped, never cut. **Not built** as an asset type; the lab refuses a
  checklist as a base today.
- **The base is a reference**, like a goal's decklist: an id in the
  database, a path in a dump, rewritten when the base moves or is renamed.
  Position means nothing, so a filtered asset moved elsewhere keeps its base.
  A deleted base leaves it broken, not deleted with it (*Deleting what is
  referred to*). **Today** the delete is refused while anything searches
  it.
- **It draws the base, narrowed**, so its grain and counts are the base's:
  a filtered place has counts at printing grain, a filtered pool is
  membership only. A filtered deck is its zones summed, one wall. Drawing
  never changes a set ([`buckets.md`](buckets.md)), and this is drawing.
- **Edits go through to the base.** Its own buttons are the base's, acting
  on the base: a filtered binder is a window onto the binder, a filtered sum
  has none of its own as a sum has none. A card edited out of the filter
  leaves the view, as it would a search.
- **Never a target.** A card sent to it would land in the base and, unless
  it matched, vanish from the view it was sent to. Target the base.
- **Runs locally when the base does.** A filtered All Magic is a query pool
  and goes to Scryfall as one; anything else is the local search of an
  asset, now kept.
- **Made from the tree.** *Filter asset* in an asset's menu makes a child
  with that asset as its base and opens it with an empty search, named
  *Filtered*; *Rename to search* names it after its saved search, as for a
  query pool. A child naming its parent is fine: it is a definition
  referring to its *children* that the folder rule forbids.
- **Rebased from the tree.** With a search open, *Set as base* on a pool
  or collection points it there, its search kept and its type following
  the base; on All Magic it takes the base away. Greyed, with the reason,
  where the base would come back round to it. Its view names its base,
  *search of /Binders/Red*, unless that is All Magic.

**Built:** both types, in the lab schema and the library file; *Filter
asset*; the view, with *Save*, *Revert*, *Save as…* and *Rename to
search*. **Not yet:** a by-name base (`&`) is shown broken rather than
resolved.

**Quoting in paths.** A path segment containing anything special — `.`,
`/`, `&`, `:`, a quote, or a space where the context needs one — is wrapped
in quotes, as Windows quotes a path with spaces; a quote inside a name is
doubled. An unquoted `.` always starts a facet.

```
/Decks/"Atraxa v1.2".arranged.by_mana
/Binders/"St. Louis"/"Trade/Keep"
```

So names can hold any character, and the text alone says what a path
means: reading one never depends on the asset's type. Queries needed a rule
for names with spaces anyway (`:"Atraxa v1.2"`), and it is the one Scryfall
syntax already uses for values (`o:"draw a card"`).

## Sources and targets

How cards reach an asset. **The view you are in is the target; what is
drawn behind it is the source.** A tile's buttons say what should happen to
*this* asset.

This reverses the first design, a target set in the tree (*Set as target*)
with the view as the source. One slot then did two jobs, being written to
and being checked against, and a pool, a checklist by the ontology, could
not be a source at all.

**Behind is two checkboxes**, *Show source* and *Show goal*. Either, both,
or neither:

- **The source** is All Magic (the default), a pool, a place or a sum. A
  checklist can be one too, read as its **support**: every line a `[0, ∞]`
  member, a pool. A source gives membership only. Copies are drawn from a
  place or from All Magic, never from a goal.
- **The goal** is a checklist the view is checked against, and its bounds
  are what count. Both checkboxes on draws their union. It is the
  collection's own, stored — what it `checks`, or the decklist a deck
  builds ([`goals.md`](goals.md) → *A collection checks a checklist*);
  the checkbox only says whether it is drawn, and is disabled where there
  is none.

**Drawn as fg ∪ bg ∪ goal, in sections.** Each card is drawn by which of
the three it is in:

- **Sections, with the goal drawn:** what the goal lists first, held or
  not, under its name and progress; then, past a rule, the rest of fg ∪
  bg. An exact goal's rest is over it, and its heading says so.
- **Dim:** not in the view (fg).
- **`held/asked` badge,** in the warning colour: a card the goal lists and
  the view does not meet, short or over. A met one has its count as ever.
- **`+`:** whether a source (bg) can supply it. In the goal's section, a
  dimmed card with `+` is one to fetch, one without one to buy. With no bg,
  a place's own `+` still adds one.

This replaced an outline on every tile missing the goal: once the goal has
its own section, position says what the outline did, and the badge says
how far off.

**A tile hands over the bucket it stands for**, whole: printing, finish,
attributes, as the source has them. From All Magic or a query pool that is
what the grain says — the card at Cards, the printing at Printings; from an
asset, the line itself. The view never guesses what a tile meant.

| View ↓ / source → | none | All Magic · pool · checklist | place | sum |
| --- | --- | --- | --- | --- |
| checklist, exact, decklist zone | `−` `+` step the line | `+` asks for one more, made at 1 | same | same |
| list pool | `×` | `+` member, `×` not | same | same |
| query pool | none: its members are its query | none | none | none |
| place | `−` `+` correct what it holds | `+` `−`: a move from or to All Magic | `→` `←`: a copy moves | not yet: which place it leaves |
| sum, deck | none | not yet: which place receives it | not yet | not yet |

**Into a goal the source never matters**: nothing is consumed. **Into a
place it must resolve to one place**, or to All Magic — *add and remove
are moves to and from All Magic* ([`moves.md`](moves.md)) — so a pool behind a
place adds as All Magic does. A sum on either side waits on choosing its
place; the detail already lists a sum's copies by place
(`BucketsSection`), which is one way in.

**A button shows only when it has something to do.** `+` needs a source
holding the card, except into a goal or from All Magic; `−` and `←` need
the view to hold it; `→` needs the source to. A place view shows one pair:
`→` `←` while a place is behind it, `−` `+` otherwise, so a correction is
never read as a move. A copy is in one place at a time, so place to place
is never *add*. A step is one; copying a whole line or asset is an action
of its own. A decklist is not a view to fill: its zones are.

### Own and active buttons

The model built first: **active** is set in the tree (*Set as target*), and
a tile's buttons come in **two sets, decided apart**:

- **Its own**, by the viewed asset's type alone: the *none* column above.
  A sum holds nothing of its own, and All Magic and query pools have
  nothing to edit, so they have none.
- **Active's**, by active's type, named and in the accent: a place's bucket
  into a place moves (`→` `←`), anything else steps or toggles. When active
  is the bucket's own asset: none beside an own set, which already acts on
  it; greyed, *Already in <name>*, where there is none — a sum's tile whose
  place is active — so the widget says why instead of vanishing.

So a free view — All Magic, a query pool, a sum — sends to active without
switching views, and a place or checklist can be edited while it does.

All Magic as a view has active's set alone. **Drawn behind an asset, a card
has the two sets the asset's own tiles have**: active's, as it would in All
Magic on its own, and the asset's own where the asset edits itself. Behind a
sum, active's alone. (This replaced *the asset's own alone*, written when a
tile had one set: once active's set is named, a behind card offering it is
no longer ambiguous.)

**Built:** both sets on tiles and in the detail's buckets; *Show source*
(as *Show not in*) for All Magic alone, and *Show goal* for a collection
that `checks` one, in sections, with All Magic behind or not; at Printings,
one section, the badges saying it. **Not yet:** any other source; a sum on
either side of a move — so behind a sum, a lacking card has no `+` and
reads as one to buy, though All Magic could supply it.

**How an asset is drawn**, so a tile can always say which bucket it is:

- **A checklist, a tile per line.** Its lines can overlap — at least four
  Bolts, at least one of them M10 — so a card's total is a number nobody
  asked for ([`goals.md`](goals.md) → *Checking a deck against its decklist*). No grain toggle.
- **A place or a pool, a tile per card.** A place's lines are disjoint, so
  its total means something. A tile standing for one bucket has its
  buttons; one standing for several has them greyed, and the bucket is
  chosen where the card's buckets are listed — the detail, beside the
  wall.

**Changing a bucket is one operation: move n of B to B′.** B loses n, and
is gone at 0; n of B′ join any B′ already there. It covers setting,
changing or clearing a printing, finish or attribute — clearing is how a
guess is taken back — for all of a line or a split of it; and, between
two places, a copy moving. B′ is the same card; a printing must be of it,
and a finish one it comes in. A pool has no counts: its member is B or
B′, whole.

**Attributes start as a fixed set** — condition, signed, altered, note —
declared on first use, so keys do not drift. Language is not one: it is
part of the printing.

