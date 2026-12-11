# Local query language — implementation plan

DeckLab accepts Scryfall's search syntax. Against **All Magic** the string is
passed straight through to Scryfall, who parse their own language better than we
ever will. Against a **local collection** we have to interpret it ourselves —
that is what this document plans.

**Status: built and wired in.** `src/lib/query/` implements lex → parse →
compile behind `compileQuery()`. `collectionItems()` compiles the same string
All Magic sends to Scryfall, and a failure raises `QueryError`, which the pool
shows in its status line while keeping the previous results on screen.

---

## Why local at all

The same box has to mean the same thing wherever it appears. Today it does not:
`PoolPanel` sends free text to Scryfall for the Universe source but compiles it
to `c.name LIKE '%…%'` for a collection, so typing `t:creature` at a collection
silently returns nothing. Merging card search into the collection view makes that
inconsistency the centrepiece rather than a corner.

Facets are **not** part of this. They stay an independent filter AND-ed with the
query, which avoids having to match a facet against a term buried in an arbitrary
boolean expression:

```
effective  =  parse(queryText)  AND  facets  AND  deckScope
```

---

## Grammar

Confirmed against the live API and pinned by contract tests in
`src/lib/scryfall.contract.test.ts`:

```
expr  := or
or    := and ( ("or" | "OR") and )*
and   := unary ( ("and" | "AND")? unary )*    -- juxtaposition is AND
unary := "-" unary | atom
atom  := "(" expr ")" | term
term  := field op value | bareword
op    := ":" | "=" | "!=" | "<" | "<=" | ">" | ">="
```

Verified behaviours:

| Query | Result |
| --- | --- |
| `c:r t:creature` | 4,369 — juxtaposition is AND |
| `(c:r or c:w) t:creature` | 8,338 — strictly more, so the grouping binds |
| `t:land and mv>3` | 31 — explicit `and` works |
| `-t:creature c:r` | 2,704 — `-` negates |
| `t:creature (c:r or (c:w and mv<=2))` | 5,592 — nesting works |

The OR case returning *more* than the AND case is the assertion that actually
proves parentheses group, rather than merely proving the query parses.

---

## Files

```
src/lib/query/
  lex.ts        string  → tokens      quoted phrases, operators, parens, '-'
  parse.ts      tokens  → AST
  compile.ts    AST     → { sql, params }   a WHERE fragment
  index.ts      public surface: compileQuery(), plus the stage APIs
```

Split three ways because each stage is independently testable, and because
failures at each stage want different messages: a lexer error is "unclosed
quote", a parser error is "missing )", a compiler error is "`is:` is not
supported here".

---

## Field mapping

Every field in v1 hits a column that already exists on `cards`.

**Level** says whose property a field is. A *card* field is the same on
every printing of the card; a *printing* field can differ between them.
Against a bucket with no printing, the design asks the whole search of
each printing that fills it, then takes *some* for a pattern (a checklist's
line) and *all* for a record (a copy whose printing went unrecorded)
([`inventory/buckets.md`](inventory/buckets.md) → *Querying a bucket that
leaves a key out*). **Today** the compiler still works term by term: its
`unknownPrinting` option wraps a printing-field term, `CASE WHEN <unknown>
THEN NULL ELSE <term> END`, so it matches neither way.

| Term | Column | Level | Notes |
| --- | --- | --- | --- |
| bareword, `name:` | `name` | card | `LIKE %v%` |
| `t:` | `type_line` | card | `LIKE` |
| `o:` | `oracle_text` | card | `LIKE`; honour quoted phrases |
| `c:` | `colors` | card | see colour operators |
| `id:` | `color_identity` | card | see colour operators |
| `mv:` `cmc:` | `cmc` | card | numeric compare, REAL column |
| `pow:` `tou:` `loy:` | `power` `toughness` `loyalty` | card | TEXT — see gotcha |
| `r:` | `rarity` | printing | ranked, so `r>=rare` includes mythic (alphabetically `mythic` < `rare`). A card's rarity differs between sets |
| `s:` `set:` `e:` | `set_code` | printing | equality, lowercase |
| `f:` | `legalities` | card | `json_extract(legalities, '$.' \|\| ?) IN ('legal','restricted')` — already done for pool scoping |
| `kw:` | `keywords` | card | JSON array |
| `layout:` | `layout` | card | equality |
| `a:` | raw payload | printing | `json_extract(data, '$.artist')` |
| `ft:` | raw payload | printing | `json_extract(data, '$.flavor_text')` |
| `game:` | `digital` | printing | `game:paper` only — the column cannot tell Arena from MTGO, so the rest raise rather than guess |
| `in:` | `oracle_id IN` the set's `set_code` rows | card | `in:<set>` only; rarity, game and language values refused by name. See *Considering: `in:` locally* |
| `is:` | — | — | **unsupported in v1**; structured error naming the term. Each `is:` will need its level when it lands |

### Colour operators

The subtle part, since Scryfall's operators genuinely differ from one another.
The semantics behind this table — what the two fields mean, why the empty
selection is asymmetric, and which colour searches Scryfall supports that this
compiler does not — are in
[`colour-filtering.md`](colour-filtering.md).

| Query | Means | Compiles to |
| --- | --- | --- |
| `c:rw` `c>=rw` | *at least* R and W | contains R AND contains W |
| `c=rw` | exactly | contains R, contains W, **and** `LENGTH(colors) = 2` |
| `c<=rw` | at most — the Commander identity rule | no letter outside the set |
| `c>rw` | strict superset | contains both, and not exactly two |
| `c:c` / `c:m` | colourless / multicolour | `LENGTH = 0` / `LENGTH > 1` |
| `c>=2` `c=1` | a colour *count*, not a colour | `LENGTH(colors) >= 2` |

**Nothing depends on stored colour order.** Colours happen to be stored
WUBRG-canonical (`"WR"`, not `"RW"`), but expressing equality as *contains each,
and has exactly N* keeps the SQL correct regardless — one fewer invariant the
compiler relies on. Verified: both forms return the same 79 cards.

Values are deduped **before** the count is taken, so `c=rr` is mono-red
(`LENGTH = 1`) rather than a two-colour set containing red.

Accept letters (`rw`), `c` for colourless, `m` for multicolour, and full names
(`red`). Guild and shard names (`azorius`, `bant`) are out of scope for v1.

### Gotcha: `digital` means "not in paper"

`game:paper` compiles to `digital = 0`, which is correct but not for the reason
the column name suggests. `digital` does **not** mean "exists in a digital
game" — it means *this printing is not available in paper*.

Across a 350-printing sample drawn without any digital-related term, 201
printings were on MTGO or Arena **and** paper, and every one was `digital = 0`:

```
digital=False  games=mtgo,paper        138
digital=False  games=paper              92
digital=False  games=arena,mtgo,paper   63
digital=True   games=arena              41
digital=True   games=mtgo               15
digital=False  games=arena,paper         1
```

The invariant `digital == ('paper' not in games)` held without exception, so
`digital = 0` is exactly `game:paper` and not an approximation of it. Confirmed
against the API from the other direction too: `game:paper` and `not:digital`
return the same rows at both grains — 32,732 cards, 97,648 printings.

Two consequences:

- The column is per **printing**, which is the grain a collection holds. An
  Arena-only printing drops out while the paper printing of the same card
  stays — the right answer for a collection, and the reason this is not
  something to "fix" into oracle grain.
- One boolean cannot separate Arena from MTGO, so `game:arena` and `game:mtgo`
  raise a structured error rather than answering with `digital = 1`, which would
  be a guess dressed as a result. The `games` array that *would* answer them
  lives in the `data` JSON.

Prefer the positive spelling in emitted queries: `game:paper` says what is
wanted, `not:digital` says what is not, and they select the same rows.

### Gotcha: power and toughness are TEXT

They hold `*`, `1+*`, `∞`. SQLite's `CAST('*' AS INTEGER)` is `0`, so a naive
`pow<=1` would match every `*` creature. Guard with a numeric check before
comparing, and test it explicitly — this is the kind of bug that looks like
correct output.

### Safety

Every value is parameterised, never interpolated. The compiler returns
`{ sql, params }` for exactly this reason. Field *names* are chosen from a fixed
map, so they never come from user input either.

### Errors are returned, not thrown

`compileQuery()` returns an error rather than throwing. Search runs on every
keystroke, so half-typed input is the normal case, not a failure. A test walks
every prefix of a realistic query to prove none of it explodes.
`unsupportedTerms()` lists terms such as `is:` without throwing.

---

## Testing

All of the below are implemented and passing.

| Stage | Cases |
| --- | --- |
| Lexer | quoted phrases, operators *inside* quotes, negation, bare parens, unclosed quote |
| Parser | precedence (`or` looser than `and`), nesting, `-` applied to a group, trailing operator |
| Compiler | golden `{sql, params}` per field, all four colour operators, the P/T numeric guard |
| Integration | run generated SQL against the live database — unit tests only prove we emit the string we *intended* |

That last row matters. Everything above is string comparison; only the
integration pass proves the SQL is valid and selects what it should.

---

## Out of scope for v1

- **`is:`** — deferred deliberately. It still works against All Magic, where the
  string passes through. Locally it should report *"`is:` is not supported here
  yet"* rather than matching nothing. The eventual design is **cached hidden
  collections**: resolve `is:fetchland` from Scryfall once, cache the card set,
  then treat it as a local membership test. That generalises to any predicate we
  cannot compute — but it makes the predicate **async on cold cache**, which no
  other local predicate is, and that asymmetry is better paid once the rest of
  the language has settled.
- **Regex terms** (`o:/…/`) — SQLite has no `REGEXP` without registering a
  function in Rust. Post-filtering in JS would work on a bounded result set.
- **Guild and shard colour names.**
- **Result modifiers** `unique:` / `order:` / `direction:` — not predicates at
  all; they belong with sorting and paging.

**Candidate stretch:** price comparisons (`usd>5`) are easy via
`json_extract(prices, '$.usd')` and need no new storage.

## Considering: a line's printing state

Not built. A suggested printing never matches
([`inventory/buckets.md`](inventory/buckets.md) → *Suggested printings*), so today a
suggested line is searched as printing not recorded: `e:fic` misses a
line whose suggestion is FIC. Two DeckLab terms would make suggestions
findable without breaking that rule. Both are about a **line**, not a
card, so they work only where lines are searched — asset views, locally —
and are refused against All Magic:

- **`printing:bound`**, **`printing:suggested`**, **`printing:none`**:
  which of the three states the line's printing is in.
- **`art:fic`**, **`art:fic/263`**: lines *drawn* as that set or
  printing, bound or suggested. It names what is shown, not what is asked
  for, so it cannot be mistaken for `e:`.

`printing:suggested -art:fic` would then find what *Suggest from set → FIC*
did not reach. New keys rather than `is:suggested`, since `is:` is
unsupported locally and means card properties when it lands.

## Considering: `in:` locally

`in:<set>` is built (see *Trigger* below); the rest is design.

**The model: a sparse set × card matrix.** `cards` is that matrix — each
printing is a cell. A cached cell proves itself; an absent cell proves
nothing unless its **row** (the set) or its **column** (the card) is known
complete. So completeness lives in two margin tables, and both are needed
because both axes grow:

| Margin | Says | Grows when | Table |
| --- | --- | --- | --- |
| row | every printing in this set is cached | the set gains printings — promos, spoiler season, open sets | per-set stamp, proposed |
| column | every printing of this card is cached | the card is reprinted in a new set | `oracle_fetches`, exists |

A new set adds a row and lengthens the columns of every card it reprints,
so it stales column stamps but not old row stamps — hence a TTL on each.
Which margin to fill is chosen per query, by cost: a row for `in:<set>`
over a large local set, columns for a small one, columns only for
`in:<rarity>` and `in:<game>` (properties of cells, not of a row), and
refusal when neither is cheap. Everything below is a case of this.

**What it means.** Scryfall's `in:lea` finds cards *ever printed* in LEA,
whatever printing a line holds. It is the card-level form of a printing
field: `in:<set>` beside `e:`, `in:<rarity>` beside `r:`, `in:<game>` beside
`game:`. So it is a **card**-level field and does not take the
`unknownPrinting` wrap: a bucket with no printing can answer it. A card is
in many `in:` sets at once — every set, rarity and game it was printed in.

**Why the obvious SQL is wrong.** `EXISTS (… x.oracle_id = c.oracle_id AND
x.set_code = ?)` sees only the printings in the cache, which holds what we
have met, not every printing. A card would match only if we happened to
cache its LEA printing — output that looks correct and is not.

**Who answers.** Grain follows the stream, and so does `in:`:

| Searching | Answered by |
| --- | --- |
| All Magic, a live pool (a saved All Magic search) | Scryfall, as today; the smart cache below, later |
| a local set — bucket, collection, literal pool | the card cache, as follows |

### Locally, from the card cache

Two caches, by size of the answer. **The goal is to match Scryfall**, so
neither invents a rule Scryfall might not share.

- **`in:<set>` — the set's printings.** `printingsInSet()` already walks
  `e:<set> unique=prints` for *Suggest from set*, keeping the cards in the
  store but remembering completeness only in memory. Persist a stamp per
  set, and once LEA is stamped the term is `c.oracle_id IN (SELECT
  oracle_id FROM cards WHERE set_code = 'lea')` — two-valued, so `-in:lea`
  is safe and it composes in any local expression. One cache, two uses.
  `e:` and `in:` share Scryfall's default flags, so the walk's cards should
  be exactly Scryfall's `in:` members; the contract test checks it.
  **Open sets are refused locally**: anything over `SET_PAGES_AT_MOST`
  (The List, Secret Lair) gets a structured error, as `game:arena` does,
  and stays Scryfall's to answer through All Magic or a live pool.
**First cut: `in:<set>` only.** `in:<rarity>`, `in:<game>` and
`in:<language>` are refused locally with a structured error, as `game:arena`
is, and stay Scryfall's through All Magic. The compiler must still
*recognise* those values, so `in:rare` is refused by name rather than looked
up as a set code. The design for later:

- **`in:<rarity>`, `in:<game>` — the card's print run.** These lists are
  far too big to cache (`in:rare` is tens of thousands of cards). Answer
  from the card's side instead: a stamped print run (`oracle_fetches`)
  answers every rarity and game for that card at once, from `rarity` and
  `games` in the `data` JSON. Cost is bounded by the local set being
  searched, not by Magic. Until a card's run is stamped, answer from the
  printings already known and refine as runs arrive, as a checklist's
  price does (`ensurePrintRuns`, "≤" until done). A known rare printing
  proves `in:rare`; only a miss is provisional. `-in:rare` is the costly
  direction: proving *never* needs every passing card's full run. Extras
  and variations should not change a card's rarities or games; a contract
  test on a sample confirms it.

**Staleness.** A set's members change only when that set gains printings —
promos, spoiler season (the open sets are refused anyway). On expiry (a
week, like print runs), fetch **page 1** of `e:<set>` and compare
`total_cards` with the cached printing count: equal re-stamps, different
refills. One request, and it measures
exactly what is cached, so `/sets` is still never fetched. **If Scryfall
cannot be reached** — offline, or paused on a 429 — keep the old stamp and
keep answering; retry on the next use, never block the query.

**Contract test**, one small set: the distinct cards of `e:<set>` equal
Scryfall's `in:<set>`, and page-1 `total_cards` equals the walk's length.
Run once, with `-t`, requests counted first.

**Trigger: using `in:<set>` fetches its row.** Search runs on every
keystroke, so `in:l`, `in:le` must not each fetch:

- fetch after typing settles, not per keystroke — `PoolPanel` debounces
  typing; an asset view does not, and leans on the next two;
- remember a 404 as *no such set* for the session — a typo costs one
  request, once;
- an open set costs one request: `printingsInSet` refuses after page 1, and
  that refusal is remembered too.

**Built** (`set_fetches` in the card store, `printingsInSet`, `fillInSets`,
the `in` branch of `compile.ts`). The query **waits** for the fill rather
than answering provisionally and refining: a set is at most four pages, once
ever, so waiting was simpler than a second render. The SQL is the same
either way — `c.oracle_id IN (SELECT … WHERE set_code = ?)` over stored
printings — so a fill that fails (offline, 429) answers from what is stored.
The CLI never fills: it answers from what is stored.

**Recognised values.** Rarities, games and languages are finite lists, so
the compiler matches them by name and refuses them; anything else is a set
code. Language codes are set-code-shaped, so the contract tests check them
against Scryfall's set codes for collisions. One-letter rarities need no
check: a single letter is not set-code-shaped, so it never fetches.

### Later: a smart cache for Scryfall-backed searches

The `in:<set>` list is one case of something general: a small search **Q**
whose complete results are cached. Any expression that **implies Q** —
every card it matches is in Q — equals *Q and itself*, so it can be served
locally from Q's results, provided the rest compiles locally. It need not be
written as *Q and X*: `(in:lea t:goblin) or (in:lea t:elf)` factors to
`in:lea (t:goblin or t:elf)`.

- **Implication, practically:** distribute to an OR of AND-groups; every
  group must contain Q, or a term known to imply it (`e:lea` ⇒ `in:lea`).
  Negation never helps: `-in:lea` cannot come from Q's results.
- **A live pool can be a Q**, if small enough: `:ramp t:creature` served
  from the cached members of `:ramp`.
- **"Small enough"** is a page budget, chosen by counting requests on real
  searches.
- **This reverses a rule:** [`card-fetching.md`](card-fetching.md) says
  search results are never served from the store, because results move.
  Each Q needs the same stamp and `total_cards` check as a set.

Build `in:<set>` first; generalise once it has proven itself.
