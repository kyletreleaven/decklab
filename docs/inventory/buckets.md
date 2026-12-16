# Buckets

Part of the inventory model; the overview is [`README.md`](README.md).

## Buckets

A **bucket** is:

- **an oracle card**: required. Oracle is the minimum grain.
- **printing**: first-class, a value or `absent`
- **finish**: first-class, a value or `absent`. It can be known when the
  printing is not: *a foil Sol Ring, printing unknown*.
- **user attributes**: key-value pairs, sparse, `absent` when not given
- **a suggested printing**: a value or `absent`, never beside a printing,
  and **only in a goal** — a checklist, decklist or pool; a collection's
  bucket has none. How the copies asked for are drawn, and the one
  attribute that **never matches**: every order and comparison below
  ignores it. See *Suggested printings*.

A bucket is a **value**, a description, not a stored thing of its own. The
same bucket can appear in many locations.

**`absent`** is either a missing key or a special assignable value; which is
an implementation detail. What matters is that it is one value, and that it
is never SQL `NULL` in a unique key, because SQL treats `NULL`s as distinct
there. That is the trap the mixed-grain design works around with
`COALESCE(card_id, '')`. *Known not to be signed* is a real value
(`signed=no`), not `absent`.

**Grain is per card.** Every bucket of one card shares the same set of
attributes in play, while different cards can have different sets: Sol Ring
tracked by printing and finish, Island by nothing at all. Values within that
set can still be `absent`, so 2 × *Sol Ring, printing absent* and 1 × *Sol
Ring, C21, foil* share one grain and differ only in what is known.

**Sparse.** An attribute that is `absent` in every bucket of a set can be left
out of the set entirely. A binder that never records `signed` carries no
`signed` anywhere, a view shows only the attributes its buckets use, and a new
attribute needs no migration. A bucket's identity is its card plus its
non-`absent` assignments, which needs a canonical form (sorted keys, say).

### Residual and population

Coarse and fine buckets coexist, and the fine count also counts toward the
coarse one. So a bucket has two counts:

- **Residual**, stored: copies known *exactly this much* about. Each copy is
  in one bucket, the finest description known for it.
- **Population**, derived: copies known *at least this much* about.
  `absent` sits above every value of its attribute, so `r ≤ b` when, for
  every attribute, `b` is `absent` or `r` matches it, and
  `population(b) = Σ residual(r) for r ≤ b`.

| Bucket | Residual | Population |
| --- | --- | --- |
| *Sol Ring* (all absent) | 2 | 3: those 2 and the C21 foil |
| *Sol Ring, C21* | 0 | 1 |
| *Sol Ring, C21, foil* | 1 | 1 |
| *Sol Ring, C21, foil, near mint* | 0 | 0: the foil's condition is not known to be near mint |

The order is implication, the same order as refining goals. The algebra doc's
`Sum(ToOracle(known, sum), unsorted)` is this at two grains.

**It is SQL.** Residuals are a table with a count column. A population is
`SUM(count) WHERE` each of the bucket's non-`absent` attributes matches.
Every population at once is what `GROUP BY ROLLUP` or `CUBE` computes, with
`absent` playing the rolled-up "all", but SQLite has neither: write it as one
`GROUP BY` per grain joined with `UNION ALL`, or sum residuals in TypeScript.
In practice a view needs one or two grains (oracle, and printing), not every
combination.

**Learning more moves a copy to a finer bucket** in the same location: 2 ×
*Sol Ring, printing absent* becomes 1 × absent + 1 × C21. Populations of the
coarser buckets do not change. This is the "promote copies from unsorted"
item in `TODO.md`.

### Where is it: a population per place

A bucket is an **atomic ω set** (see *Card sets* below): the cards its
description could be. So "where is this card" generalises from one card to
any filter `f`, asked of every place:

- **The count is containment.** A copy counts when its bucket lies wholly
  inside `f`: `Σ residual(r) for r ⊆ f`, which is the population when `f`
  is a bucket. Honest at the grain asked: for *C21 foil Sol Ring*, a bulk
  box's two Sol Rings of unknown printing count 0, as the near-mint row
  above does.
- **The count is the result**, shown first, for the query as asked.
- **Everything else is a hint, never added in**, and only when `f` refines
  one card (a bucket under a single oracle). The card's copies that fell
  outside `f`, partitioned into their residual buckets, listing only the
  buckets that hold any: "also here: C21 × 1, printing not recorded × 2".
  A query spanning many cards gets no hint. That covers copies known to be
  another printing and copies that *might* match (their bucket overlaps `f`
  without lying inside it); the second kind is also a to-do list for
  sorting, since learning more is what settles them.
- **The places shown** are those with a non-zero count (and, if the hint is
  on, those with only a hint, marked as such).

`f` can be one card, a pattern, a query, a pool (`:ramp`) or a decklist,
which makes journey D's "what to pull, by place" the same question as
journey F's "where is it".

### Two readings of `absent`

In a **location**, a bucket is a *description* and `absent` reads as
**unknown**: printing not recorded. In a **goal**, a bucket is a *pattern*
and `absent` reads as **any**: any printing will do. A bucket is always used
one way or the other, so the readings never mix, and one bucket type serves
both.

- **A goal cannot ask for a card *of unknown printing*.** There is no way to
  say it: in a goal, `absent` only means any.
- The UI labels by context: "printing not recorded" in a location, "any
  printing" in a goal.
- Two distinct values, `unknown` and `unconstrained`, were considered. They
  make the readings explicit but split the bucket into two types, for no
  guarantee the context does not already give.

### Suggested printings

A goal's bucket can carry a **suggested printing**: how the copies it asks
for are drawn, and nothing more. It is part of the bucket, so two buckets
can differ only in it, but it never matches: residuals and populations,
containment, what satisfies a goal all read a bucket *without* its
suggestion, its **match**. So a printing on a line is one of two things:

| | in a goal | in a collection |
| --- | --- | --- |
| **the bucket's printing** | binding: only it will do | recorded: known to be it |
| **a suggestion** | any printing will do, preferably drawn as this | — none |

**Only goals suggest.** In a goal a free line is a *pattern*, and a
suggestion is a preference: mixed ones are coherent — *4 Bolt, any
printing, two drawn as M10 and two as 2X2* — since nothing is claimed
about copies. In a collection a free line is a *record*, copies whose
printing nobody wrote down, and a suggestion there could only be a guess
about them or decoration: if you know which printing they are, bind them;
if not, any art is made up, and two guesses about indistinguishable copies
say nothing. So a collection's free line is drawn by the layers below
(*Managing printings and binding*), All Magic's last.

Three states per goal line, then: printing absent, suggested, or the
bucket's; two per collection line. Most decklists name a printing on every
line, and most of those printings are arbitrary (whatever the deckbuilding
site chose): as suggestions they keep the familiar art and leave the goal
honest. A collection import naming printings it cannot vouch for is an
*unverified binding* — where the record came from, not how to draw it —
and is modelled as such if it is ever needed, never as a suggestion.

- **A column of its own**, `shown_id`, in the key with the rest of the
  bucket, so the key is still the bucket. `printing_id` keeps one
  meaning, the bucket's printing, and SQL that does the algebra simply
  never reads `shown_id`. A line sets one or the other, never both
  (a `CHECK`).
- **Several per match where there are copies to draw.** A decklist's ten
  Islands can be five lines of 2, five arts. What a goal asks is summed by
  match, so those five ask for 10 Islands, any art. A pool has no copies
  to split: at most one suggestion per match.
- **The stepper acts on the tile's display bucket** (*A tile is one
  bucket at its grain*), so a free tile's `+` adds a free count with no
  suggestion. A suggested bucket is reached as the carousel's target,
  unpinned (*The carousel as the count's editor*).
- **Drawing at a coarser grain** — a deck's Islands as one tile — takes
  any of the match's suggestions.
- **Per line, in storage.** One decklist can mix all three states: imported
  loosely, then two cards bound for their art.
- **A finish, once given, is the bucket's**, never a suggestion: no one
  marks a foil by accident. **It makes the printing the bucket's too**,
  since a foil marked in an export is almost always *that* foil, the one
  picked on the site.
- **Import reads it that way**, unless the import's *Force printings* box
  is checked, which makes every printing given the bucket's. The box is an
  import choice and is not stored.
- **Into a collection, a suggested printing has nowhere to go.** Which
  way it reads there — bound, or dropped to *printing not recorded* — is
  **not yet decided**, and is the *Import stops fabricating printings*
  question in `TODO.md`. Never stored as a suggestion.
- **Suggestions already in collections** — left by the pin's old bound to
  free — are dropped on migration: the line is drawn by the layers below,
  and lines of one match that differed only in suggestion merge.

**In text**, a `!` or `?` straight after the printing says how to read it,
overriding the default; a finish, `*F*` or `*E*`, comes after that:

| | finish absent | finish given |
| --- | --- | --- |
| **printing suggested** | `1 Sol Ring (C21) 263` | `1 Sol Ring (C21) 263 ? *F*`: any foil Sol Ring, drawn as the C21 |
| **printing the bucket's** | `1 Sol Ring (C21) 263 !` | `1 Sol Ring (C21) 263 *F*` |

- **The common format is the suggested default**, so other sites'
  exports read as they mean, and only two cells need a marker.
- **Redundant markers are accepted** (`(C21) 263 ?`, `(C21) 263 ! *F*`),
  and so is a marker after the finish. Our text writes the shortest form,
  marker before the finish.
- **With no printing**, `?` is accepted, as *any printing* already;
  `!` is refused, since it names a printing the line does not give.
  `1 Sol Ring *F*` is any foil Sol Ring, nothing suggested.
- **An export without markings** is an option, for another site: the
  standard form, which reads back with the defaults, so a `!` without a
  finish and a `?` with one are lost.
- **A suggested printing without the finish asked for** (`? *F*` on a
  printing never made in foil) is drawn as it is, and the stand-in says it
  does not match; the line is not refused. As the bucket's it is refused:
  it names a card that does not exist.

A pattern is the simplest filter: attribute equalities joined by *and*, with
`absent` as a wildcard. General queries — Scryfall syntax, inequalities,
*or* — are filters with richer predicates, and a pattern is the narrow case.

### Rendering an `absent` printing or finish

The printing drawn is a display choice, never stored, and **not decided**.
A suggested printing (above) *is* stored, on a goal's line, and comes
first. Factors that could go into it:

- a printing the bucket's goal names (a refined decklist)
- the most common known printing of this card in the same collection
- a per-card preference ("my art for Sol Ring")
- a default: Scryfall's own default printing, or the newest
- the newest cached printing, which always exists
- for finish: nonfoil if the printing has it, otherwise its first finish

How it is configured is just as open: anything from a hardcoded rule set, to
rules scoped per project or per asset, to **rulesets as assets** of their
own. So implement for flexibility: one place resolves a stand-in, given the
bucket and its context, and whatever configures it can change behind it.

**The lean: printing selectors, layered.** A **selector** is an asset type
that maps a bucket to a printing, or abstains. Selectors stack, and the
first that answers wins:

- **Scryfall's pick is the bottom layer**, built in as All Magic is, and
  always answers, so a tile always has something to show.
- **Layers above it** are a list (*my art for Sol Ring: the C21 foil*), a
  rule (*newest*, *oldest*, *prefer foil*), or contextual (*the most common
  printing among my copies in this place*).
- **Display only.** A selector never changes a bucket.

```toml
[[asset]]
path = '/Preferences/my art'
type = "selector"
over = '/Preferences/newest'      # the layer below; left out, Scryfall's pick
cards = [ { card = "Sol Ring", set = "c21", number = "263" } ]
```

How a view finds its selector is open. The lean is an **active selector**,
chosen in the UI as the active collection is, and later an **explicit
reference** for an asset that wants its own (`printings = '/Preferences/my
art'`, as a deck says `shows`). *Not* by the folder a selector sits in:
that would make containment mean something, which [`asset-tree.md`](asset-tree.md) → *The asset tree* rules
out. Until selectors exist, the resolver is the chain with Scryfall's layer
alone.

Whatever the rule, the tile must say it is a stand-in, so it is not read as
a known printing. This is the same question as the *active printing* in
`TODO.md` (bug 002), seen from storage.

### Managing printings and binding

**Built**, all of it below:

- All Magic's display printings: stored (`all_magic_shown`, and `[all_magic]` in
  the library file), set by the carousel on an All Magic tile, the last
  display layer of every view (`allMagicLayer`, `src/lib/standIn.ts`).
- On an asset's tile: the preview, in the carousel alone, and the pin; **Set** and **Reset** sit
  over the carousel's art while it previews.
- On All Magic's tile: the carousel not rotating at Printings. No pin:
  bound or free is which tile you add from (below).
- *Matching*, and the marks.

Where the build differs from the first design: a free add carries **no**
suggestion (below), and *Matching* is a choice in the carousel's existing
*which printings* row rather than a checkbox of its own.

Two things about a tile, kept apart:

- **Its display printing**: which printing is drawn. Display only.
- **Its binding**: whether the bucket *is* a printing — **bound** — or the
  card, any printing — **free**. A goal's free line may store a **suggested
  printing**, display only (*Suggested printings*); a collection's never does.

**The display printing, resolved in layers**, the first that answers
winning:

1. a bound line's own printing;
2. a goal's free line's suggested printing — a decklist's, say;
3. selectors, when they exist;
4. **All Magic's display printing** for the card.

All Magic has no counts, so nothing to suggest on: what it keeps is a
**display printing** per card, the fallback every asset reaches last — a
layer, not a suggestion. Left unset, it is Scryfall's pick, so Scryfall's
stops being a layer of its own. Stored — in the lab, in the dump — not in
app state.

**The carousel manages only the display printing**, of the selected tile —
whose tile it is decides, not the view, so All Magic's tiles behind an
asset act as All Magic's. It never moves the selection. On an All Magic
tile at Cards, choosing a printing sets All Magic's display printing for
the card, freely. On an All Magic tile at Printings it does not rotate: the
tile *is* that printing, and there is nothing to choose.

**Which printings it rotates through**: all of the card's, those the
view's search matches marked (●). **Matching**, beside *All printings* in
the carousel's row of choices, narrows it to the marked. Both are decided **locally**
([`principles.md`](../principles.md) → *Decide locally first*): the
carousel's printings are in the store once fetched, and the search is
asked of each by the local compiler. Where it refuses a term, one request
answers it — `oracleid:<card> (<search>) unique=prints`, per card selected,
through `scheduledFetch` — and the marks wait for it. All, by default,
because at Cards the choice sets the card's
display printing everywhere, not for this search alone.

On an asset's tile the carousel **previews**: it shows the target, the
tile keeping its own, and nothing is stored until **Set**, which commits
the move into it (*The carousel as the count's editor*). Set has no
binding rule of its own: the target says what the copies become — bound if
it is a printing, free if it is the card, suggested if it is a goal's free
bucket showing one. The carousel usually rotates through printings, so Set
usually binds, but only because that is where the target usually is.
**Reset** navigates the carousel back to the tile's printing — what the
layers above resolve it to — ending the preview; nothing is stored.

*Built differently*: Set acts on the selected count by its kind — a goal's
free line stores the suggestion; a collection's free line, or a bound
line, takes the printing (*these copies are M10*), merging into a line of
that printing if there is one.

**The pin carries binding**, on an asset's tile:

- It says the line is bound, and toggles it: free
  to bound binds to the printing drawn. Bound to free, in a goal, keeps the
  printing as the suggestion; in a collection drops it — *I do not know
  which printing these are* — and the line is drawn by the layers below. A tile of several counts has it wherever they share a
  binding, and toggles them all — always, at Printings and Full detail,
  where a printing's tile is all bound and a card's free tile all free; at
  Cards only when they agree. Not one transaction: a refusal stops, saying
  how many changed, and a second click finishes.
- It is a shortcut for a move, as `+` and `−` are: all of each bucket
  projecting into the tile, to that bucket with its binding inverted —
  bound and free in a collection, bound and suggested in a goal. Unlike
  `−`, not only the tile's own bucket.

**Defaults by asset type**: a place binds, since a copy you hold is some
printing; a checklist or pool is free, since a wishlist means *any Bolt*.
To keep the wall quiet, **a pin marks the exception**: it is drawn only
where a line differs from its type's default — a free line in a place, a
bound one in a checklist — and otherwise on hover.

**Designed, to replace the above: the tile has no pin.** Binding is the
carousel's pin (*The carousel as the count's editor*): select, pin, Set.
That gives up the one click on the tile, and rebinding every bucket of a
tile at once, done instead bucket by bucket. **A first answer, open to
reversal** once used: the tile's pin would come back as the shortcut above. Without
the pin, **the tile shows its binding by look**, bound drawn plain:

| free tile | look |
| --- | --- |
| a collection's | the stand-in look, badged *printing not recorded* |
| a goal's, suggested or not | an **unlocked lock** over the art, where the set symbol is usually drawn: *any printing* — quiet, since most of a decklist is free |
| All Magic's any-printing tile | the stand-in look, badged *any printing* |

The lock's spot is where the set symbol sits on the modern frame; on
other frames it misses, and that is accepted, to start.

**A tile is one bucket at its grain; its stepper acts on that bucket.**
Built, but for All Magic's own right-click menu (*The rest of Find*, in
`TODO.md`): at Printings alone, without an asset in front, it has no way yet
to add the card free. Its **display bucket** (`Tile.bucket`) is what the grain keeps of its counts:

| grain | display bucket | `+` adds |
| --- | --- | --- |
| Cards | the card, free | the card, unbound |
| Printings, a printing | that printing, bound, no finish or attributes | that printing, bound |
| Printings, the free tile | the card, free | the card, unbound |
| Full detail | the count itself | to it |

- **An asset's tile** acts on its display bucket even when several counts
  project into it — fifteen copies over five printings drawn as one Cards
  tile are *the card*. **`−` takes only from that exact bucket** until it
  holds none, then is absent: a Cards tile removes unbound copies, never a
  bound one; an M10 tile of NM and LP removes bare M10, and the LP goes at
  Full detail. (This settles what `−` takes beside a bound and a free
  count.)
- **All Magic's tiles are not projections** of an asset's counts: All
  Magic is a pool and a place at once — as a pool, every card a member, any
  printing; as a place, every printing held, bound, without end — and its
  tiles are candidates, drawn at Cards or Printings **only where the
  destination lacks their bucket** (*Drawing an asset against All Magic*).
  Where it has it, the asset's tile is drawn instead, and its stepper adds
  more. So every tile has a `+`, and every add is in place: the new tile
  takes the slot of the one added from.
- **The other binding, from the right-click menu**: it sets the carousel's
  **target** to the **bare** bucket — no finish, no attributes — and the
  slider makes the move (*The carousel as the count's editor*). It never
  adds. By grain:

  | grain | menu |
  | --- | --- |
  | Cards | nothing: add a printing from Printings, or the card panel's `+` |
  | Printings | *Target the card* |
  | Full detail | *Target the card*, *Target M10* |

  *Built differently*: the items add the bare bucket — *Add as card*, *Add
  as printing* — and where the destination already has it become *Select
  card* / *Select printing*, selecting that bucket's tile.
- **No pin and no mode on All Magic's tile.** Bound or free is which tile
  you add from. (It had a pin, built: whether `+` added the printing shown
  or the card. It goes.)
- **A free add carries no suggestion**, into a goal too: the tile is drawn
  in All Magic's display printing, the layer the new count falls back to
  anyway, so storing it would only freeze it and split the card's counts
  by a suggestion nobody chose for the asset.
- **By match**: a destination has a bucket when it has its match, a
  suggestion never counting.

The card panel's `− n +` keep adding the carousel's printing, bound, to
the target.

**The carousel as the count's editor.** The editor is built; the model it
is described in here — a source and a target — is designed, not built
(*The source and the target*, in `TODO.md`). Where the build differs, the
end of this part says how.

The view holds **two buckets as state**, both of the **view's asset** (in
a sum, of one of its places — below):

- **The target**: what the carousel always shows — any bucket, including
  those no tile draws: a free one, a finish, attributes. **Only the
  target**: the source is the outlined tile, and two controls reach it —
  **peek** (a spyglass) draws the source in the carousel while hovered;
  **swap** exchanges source and target, the outline moving with the
  source. Both absent or greyed when the source is ∞, which cannot be
  drawn or targeted.
- **Layout, to start, as built**: Set and Reset over the art while it
  previews, the slider under it; the carousel's pin in the art's top
  corner, where the tile's was; peek and swap beside the slider's left
  number, the source's. To tweak once seen.
- **The source**: where copies come from. Unset, it is **∞** — an endless
  supply of **every** bucket, and the only source outside the asset. Not
  All Magic: as a place, All Magic holds every printing without end, but
  no finish or attributes (*LP*), and nothing free; ∞ holds those too.

A bucket the asset does not hold is simply **zero**. Every change to a
count is one operation: **move n copies from the source to the target**.

- **The slider** moves them, either way, between the source, left, and the
  target, right — `⇤ ← 3 │ 1 → ⇥`: all left, one left, one right, all
  right — and stops when the side giving is empty (∞ never is). Fewer than
  all is a **split**, by printing, finish or attributes alike (*two of
  these four are LP*). No arrows where there is nothing to split: one copy,
  and none in the target already.
- **The slider stages; Set commits**, one `moveLines` of the difference,
  whichever way. `+`, `−` and the pin commit at once.
- **It never moves between places**: that is *Find this card in…*'s.

**A move is scoped to one place, unambiguously**, or it is not offered.
In a place's view that is given. In a sum it allows two cases:

| source | target |
| --- | --- |
| a bucket in one place | a bucket in that place, or in none |
| ∞ | a bucket in one place |

So every count the carousel shows is that place's, never the sum's total.
Anything else — a source in several places, a target held elsewhere too,
a form the sum does not hold yet from ∞ — is done in the place's own view.
`+` and `−` on a tile of one place are the cases above.

**The source is the selection**:

- **A tile is outlined when its display bucket *is* the source** — equal,
  not merely holding it. A source no tile of the view draws (bound M10, at
  Cards) outlines nothing; the state is unchanged, so back at Printings it
  is outlined again.
- **The source is exactly one bucket**, so the slider moves only that
  bucket, never others projected into its tile — the same rule as `−`.
- **Source and target are one card**, unless the source is ∞. Selecting a
  tile sets both to its bucket — a move of nothing; changing the target
  then moves it alone.
- **Selecting All Magic's tile**, behind an asset, sets the source to ∞
  and the target to its bucket: the asset is the foreground, whose buckets
  are sources; All Magic the background, whose tiles are only ever the
  asset's zeros. So adding another form is select, slide, Set.
- **All Magic alone**, no asset in front, has no source, slider or Set:
  nothing to move between. Its carousel picks the display printing.

**Gestures set the target; they never add**:

- **Printing**: rotate.
- **Binding**: the **carousel's pin**, so the target has two axes —
  rotating picks the printing, the pin the binding. Unpinned in a goal,
  the printing is the suggestion: in a goal **a suggestion is part of the
  bucket** (*any Bolt, shown as M10*), never with a bound printing.
  Unpinned in a collection there is no printing to keep: the carousel still
  rotates, the art **dimmed** to say the choice will not be recorded, and
  pinning lights it.
- **Finish and attributes**: controls beside it — finish, condition,
  signed, and the rest of the fixed set (*Attributes*). None for All
  Magic's tile alone: those describe copies, not printings.
- **Right-click**, on any tile of the source's card, one verb for every
  item:
  - **Target this** — the tile's bucket (was *Set as carousel target*);
  - **Target the card** — the bare card, free; at Printings and Full
    detail;
  - **Target M10** — the bare printing; at Full detail.

  None on another card's tile, source and target being one card; an item
  is absent or greyed, saying why, where it would be the target already,
  or another place.

**The split**:

- **The split and the target are independent**: changing the target keeps
  the split, and moving the split keeps the target.
- **A target already held starts from the split as it is**: the source's
  count left, the target's right — `3 │ 1` for three unrecorded and one
  M10 LP — and the arrows rebalance either way, `←` moving copies back out
  of the target.
- **The split is the number crossing, one for the whole staged edit** —
  not two totals, nor one a target. Staged *2 cross*, a new target reads
  `2 │ 2` of four and one holding one already `2 │ 3`; Set moves 2 into
  whichever is staged. Untouched, it defaults by the target: all for a new
  one, so rotating and pressing Set moves the whole count; none for an
  existing one, so Set does nothing by accident, disabled until the arrows
  move. Touched, it is kept across targets, clamped to what each allows.
  A first answer, to revisit once it is seen.
- **Reset** drops everything staged, the split included.

**A pool** is the same model with every bucket holding at most one: its
source is always ∞, its target a member, in or out. The slider is the
pool tile's own single button, `+` when out and `×` when in, committing at
once: staging one yes or no for Set would be ceremony. So the carousel can still turn to a
bucket no tile draws and include it. A first answer, to iterate.

**The source and target are the view's, not the carousel's.** Hovering
another tile shows its card in the panel, read-only, with no Set, Reset or
arrows, and loses nothing: back on the selected card, the carousel opens
on the target, the split as left. Only a new selection, Set or Reset ends
it (bug 014 was the carousel keeping it alone).

*Built differently*:

- The staged edit lives with the **selected count**, not a source bucket:
  a tile of several counts cannot be edited, and *Set as carousel target*
  is refused where no single count is selected.
- The source is never ∞: All Magic's tiles add through `+` alone, and
  right-click adds (*A tile is one bucket at its grain*).
- No carousel pin: binding is the tile's pin, and Set's rules by kind
  (*Managing printings and binding*).
- Selection outlines a tile holding the selected counts, not one whose
  bucket equals the source.

A split by printing alone can also be done at Printings: `+` on the
printing's candidate, `−` on the card's free tile. A split by finish or
attributes cannot, All Magic having no *LP* to add; it needs the transfer.

**The top of the card panel goes** (done: removed). Its list of the card's
counts in the asset (`BucketsSection`) did four jobs, each now elsewhere:

| Job | Now |
| --- | --- |
| a count's printing, bound or free | the carousel's Set, and the pin |
| its finish and attributes, and splits | the carousel's editor and its transfer |
| a tile of several counts | the **Full detail** grain, a tile a count, so every tile is one count to edit; at a coarser grain such a tile's editor is disabled, saying so |
| where else the card is (`FindSection`, for a deck's missing card; removed) | **Find this card in…**, a dialog |

**Find this card in…** (built, but for All Magic's tiles and the goal's
button): every asset holding the card or asking for it, its counts in each,
and *move here* from any of them into the asset open — a place, the tile's
own; opened elsewhere, the dialog only finds. Sums are not listed (their
places are), nor query pools (a search to run, not a row to read). Opened from the card panel, from any tile's right-click —
All Magic's too: it asks for every card, so any card is one to find — and
as a button on a goal's lacking tile, its main use. It
generalises `FindSection`, which offers one collection at a time and only
for a card a deck lacks. It is where copies move **between places** — a
physical move, where the carousel's editor only corrects the record of
copies that stay put; the two are kept apart, though `moveLines` does both.

### Drawing a pattern at printing grain

**Grain in a view is only a way of drawing a set.** Toggling it changes no
bucket and stores nothing. A pattern — a pool or a checklist, where a key
left out means *any* — can mix grains: some lines name a printing, some
only the card. Holdings, where left out means *not recorded*, mix grains
the same way, and project the same way; only the label differs (*Two
readings of `absent`*).

**A view's grain is a ceiling, not a target.** Each bucket projects *down*
to it, never up: keys finer than the grain are dropped, and a bucket
already coarser stays as it is, its missing key shown as missing. Rows are
the distinct results, counts added. Nothing is invented or expanded.

| View | Drops | "Sol Ring", no printing named |
| --- | --- | --- |
| **Cards** | printing, finish, attributes | one row with every other Sol Ring line |
| **Printings** | finish, attributes | its own row: *Sol Ring, any printing* |

So at printing grain, "Sol Ring, any" and "Sol Ring, C21" are two rows:
slightly redundant, true to the lines. Listing every printing an "any" row
could be would be a separate action, not the view, and may cost a request
per card whose printings the store lacks. **Full detail**, a third value
that drops nothing and shows buckets as written — a tile a count — is for
later, and is what makes every tile editable (*Managing printings and
binding* → *The top of the card panel goes*).

**One toggle, three values** (built): *Cards | Printings | Full
detail*, a chain, each splitting the last — by printing, then by finish,
attributes and binding. A place or a sum takes all three. Built narrower
than first designed: a checklist or a list pool stays a tile a count, no
toggle — its counts overlap, and a card's total says nothing — and a deck
is drawn by zone. **All Magic goes
down to Printings, no further**: finish, attributes and binding describe
copies, and it has none. So with All Magic behind, Full detail draws it at
Printings and the asset's copies a tile a count — several counts of one
printing, an NM and an LP, taking its candidate's place together. Free counts are placed
as at Printings. The asset view and the pool panel drawing All Magic behind
have a toolbar each (bug 013): the toggle is kept once, retained as the
search should be, and read by both.

**All Magic holds ∞ in every bucket at both grains**: ∞ of "Sol Ring" and ∞
of each printing. Each printing projects into its card, and ∞ onto ∞, so
either view draws the same set. By the ceiling rule its printing view
includes one *any printing* row per card beside the printings — and that row
is useful: adding it to a pattern adds a card-only line, where adding a
printing's row adds that printing.

**Built:** the All Magic view's *Cards | Printings* toggle, which asks
Scryfall for one row per printing (`unique=prints`). **Not yet:** the *any
printing* rows. Scryfall returns printings only, so they would be drawn
client-side, one per card; sorted by name a card's printings arrive together
and its row can lead them, but under another sort they scatter, and where
the row goes is open. Where else to offer the toggle, or not, is open too:
query pools and the deck builder's pool are candidates.

**Under a search, Cards draws a printing that matched.** Scryfall answers
`unique=cards` with *some* printing satisfying the search
(`scryfall.contract.test.ts` → *draws a unique=cards row as a printing
that matched the search*): `s:m10` draws Bolt as its M10 printing. It is a
display printing like any other (*Managing printings and binding*), and
the candidate is still the card. A third mode, **Matches**, made that
printing the candidate — one printing a card, chosen by the search, a
selection rather than a grain — and was built and removed: binding is
better chosen at add time, by which tile you add from, than by a mode.

### Drawing an asset against All Magic

An asset's view can draw All Magic behind it, as a collection's view does
in the current app (*Show not in <asset>*). It is one set, drawn by the
rules above, not two sources merged:

1. **Union** All Magic's buckets, as the search narrows them, with the
   asset's.
2. **Project** to the view's grain.
3. **Evict** All Magic wherever the asset has presence: its tile takes All
   Magic's place, in All Magic's order. Everything else is All Magic,
   dimmed.
4. **Draw** by the asset's own display rules ([`asset-tree.md`](asset-tree.md) → *Sources and targets*).

**Candidates.** What All Magic draws — a card or a printing, by the toggle —
is a **candidate**: something you might add, as a deck's pool is its
candidates ([`cmdr.md`](../cmdr.md) → *Candidate and decision*). The rule is
the same in every mode: **a copy that fits a candidate takes its place;**
**a candidate nothing fits is drawn as All Magic's, dimmed.** Only *fits*
changes:

| Grain | A candidate is | A copy fits it when |
| --- | --- | --- |
| **Cards** | a card, no printing | it is that card |
| **Printings** | a printing | it is recorded at that printing |
| **Printings**, with an asset in front | also the card, **any printing**: its own tile | it records no printing |

**No *Show beside*.** It was built — a candidate kept after the asset's
copies of it, to add a different bucket of a card already held — and
removed: a tile is drawn only where the destination lacks its bucket, and
the asset's tile hosts every add, so a candidate beside it had nothing to
offer.

**The any-printing tile.** At Printings, with an asset in front, All Magic
draws each card a tile of its own besides its printings: the card, any
printing — the pool side of All Magic, its `+` adding the card free
(*Adding from All Magic*). An asset's free line has presence there, not on a
printing: it takes that tile's place, and the card's printings stay All
Magic's, each still something to add.

- **Where:** at the head of the card's printings, the first of them drawn —
  fixed once drawn, so paging never moves it. Under a sort other than name
  a card's printings scatter, and it heads the first.
- **Only with an asset in front.** Its one job is to add the card free; All
  Magic alone at Printings has no candidate to evict and draws no such
  tile, so a card of one printing is not drawn twice.
- **Drawn when one of the card's printings is.** Whether *the card, any
  printing* matches a printing's search — `e:m10` — is the some-and-all
  question in `TODO.md`, and this does not wait on it.
- **It looks like what it is**: drawn in All Magic's display printing, but
  marked as any printing, one stand-in style with an asset's free tile.
- **Dimmed** by the same set difference as every tile, at the card's free
  bucket.

**The grain is the behind's, not the asset's.** A checklist's lines can
overlap — at least four Bolts, at least one of them M10 — and so can a list
pool's members, so they are never added up: each stays its own tile, and
the grain says only which of All Magic's tiles it evicts. At Cards, every
line of a card takes the card's place, together; at Printings, each takes
its printing's, or the *any printing* row.

**Off, the asset alone, and nothing is requested.** All Magic is paged from
Scryfall only when it is drawn. The search is then answered locally: every
card an asset holds is in the card store, with Scryfall's data. Searching
with All Magic drawn goes to Scryfall, and an asset's tile appears wherever
its card does.

### Querying a bucket that leaves a key out

A bucket that leaves a key out — no printing, no finish — stands for every
printing and finish that fills it. A search is asked of each of those, as
of a fully specified bucket, and the answers are then combined by **what
the bucket is**:

- **A pattern reads as *some*.** A checklist's line, a pool's member: it
  matches when **some** printing filling it matches — *could a card
  matching this search satisfy the line?* "At least four Bolts, any
  printing" is kept for `s:m10`, an M10 Bolt existing, its four unchanged;
  "a Bolt, 2X2" is not.
- **A record reads as *all*.** A copy in a place, whose printing went
  unrecorded: it matches when **every** printing it might be matches —
  *does holding it guarantee it is in the search?* An unrecorded Bolt is
  not in `s:m10`, it might be another; it is in `-s:mh3`, no Bolt being
  from MH3.
- **A fully specified bucket** has one printing, and the two agree. A
  card-level term agrees across a card's printings, and is answered as for
  any.

The two are duals, and they differ only where something is left out: a
goal leaves it open on purpose, a record leaves it unknown.

**All Magic** holds every pattern, partial ones too, and every fully
specified bucket. Read as *some*, a partial pattern matches only through a
printing it holds, which All Magic holds as well, so the partial ones change
nothing: at Printings each tile is one printing, and at Cards a card is in
the search when some printing is, which is Scryfall's own projection. A
search of All Magic is therefore Scryfall's answer, as it is today.

**Per printing, then quantified, never term by term.** The whole search is
asked of each printing the bucket might be before *some* or *all* is taken. Asking
each term on its own gets disjunctions wrong. An unrecorded Black Lotus is
in `s:lea or s:leb or s:2ed`: every printing it could be satisfies the
search, though none of the three terms holds of all of them.

**Sometimes, the card's whole print run.** The printings the store holds
often settle it: for *all*, one that fails is enough; for *some*, one that
matches. Only when they do not is the rest of the run needed — for
records, mostly a negated search (`-s:mh3` passes nearly every printing);
for patterns, mostly a positive one. A card's run is complete once stamped
(`oracle_fetches`), the same completeness as `in:`
([`query-language.md`](../query-language.md) → *`in:` locally*); until
then the answer is over what is known, and the rest is fetched as prices
are (`ensurePrintRuns`), counted first.

**The gotcha: `s:` in a collection takes only copies recorded there.** An
unrecorded Bolt is not in `s:m10`; it might be any of Bolt's printings.
To find what *might* be from M10, use `in:m10`, a card-level term (*printed
in M10*), which takes the unrecorded Bolt. But it also takes a Bolt
recorded as M11, so *might be* exactly is `s:m10 or (is:unrecorded
in:m10)`. `is:unrecorded` does not exist yet. And the exception: a card
whose **only** printing is in M10 is in `s:m10` unrecorded, since that is
the only printing it can be. It is also the case where `s:` needs the run:
without it, the store cannot know that printing is the only one.

The gotcha is the collection searched alone. **With All Magic behind, at
Printings, `s:m10` finds exactly what might be from M10**: Scryfall streams
M10's printings, a copy recorded there sits on its printing, an unrecorded
Bolt leads its card's first row — the M10 Bolt — and a Bolt recorded as M11
is absent, its printing not in the stream (*Drawing a pattern at printing
grain*). At Cards it is looser: every line of a card takes the card's place
together, so the M11 Bolt comes along — the cards in M10, not the copies
that might be.

Not the stand-in: the printing a tile is drawn with is Scryfall's choice
(*Rendering an `absent` printing or finish*), display only, and testing it
would answer a question about a printing nobody named.

**This replaces three-valued logic**, which made a printing-level term on
an unrecorded copy unknown (SQL's `NULL`) and matched it neither way: `s:m10`
and `-s:m10` both missed an unrecorded Bolt. The *all* reading answers what
that could not — `-s:mh3` does hold — and the *some* reading gives goals the
open reading they need. **Today** the local search still works term by term
with `NULL` (`unknownPrinting` in `src/lib/query/compile.ts`) for records,
and judges a checklist's line by the printing it is drawn with. The finish
and user attributes follow the same two readings when queries reach them
(*Attributes*). Which fields are printing-level is listed in
[`query-language.md`](../query-language.md) → *Field mapping*.

## Attributes

Signed by the artist, graded, altered, misprinted: distinctions finer than a
printing. Rather than a grain of individual copies, an **attribute system**.

- **First-class attributes are only what Scryfall understands**, because they
  are what queries are built from: the **printing** (one Scryfall card object,
  fixing set, collector number and language) and the **finish** (one of that
  printing's `finishes`). These are also exactly what can be pushed down to
  Scryfall; user attributes are evaluated locally, the same split as `cmdr`'s
  local and Scryfall terms.
- **User attributes** are user-defined, probably at project scope, and
  **typed**, with conveniences per type: text, number, yes/no, a list of
  choices, and **condition**, a built-in type with the standard ordered levels
  (M, NM, LP, MP, HP, DMG). A new project can start with one attribute named
  `condition` of that type.
- **`condition` is demoted** from a column in today's unique key to a user
  attribute. Today's `'NM'` is mostly a default (schema, `importer.ts`,
  `addCard`), so it maps to `absent`; other values were stated and are kept.
- **No uniqueness is enforced.** A unique copy is a bucket of one, made by a
  user attribute such as a certificate number; keeping it to one copy is the
  user's job, and All Magic's `∞` (below) never gives way.
- **An attribute is not a tag.** A tag such as `ramp` is *total*: every card
  is in it or not, so untagged means no, and it can be evaluated over All
  Magic. That makes it a named ω set (below), at printing grain or coarser. An
  attribute is *partial*: `absent` means unknown, not no, and it describes
  copies, so it has nothing to say about a card nobody holds. The test: if not
  knowing must mean no, it is a tag; if it must mean unknown, an attribute.
- *Considered and set aside:* attributes with an enforced singleton-per-value
  arity, and **identified cards** as a built-in copy grain (in effect one
  first-class singleton `copy_id`). Either buys guarantees, such as a move
  history per copy, at the cost of special logic everywhere cards are counted
  or listed. Revisit if collectors need it.

