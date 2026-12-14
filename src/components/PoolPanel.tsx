import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  collectionItems,
  collectionOracleIds,
  QueryError,
  UNIVERSE_NAME,
} from "../lib/collections";
import {
  countActiveFilters,
  splitSearch,
  withinQuery,
  toScryfallQuery,
  type CardFilter,
} from "../lib/filters";
import { SearchKeeper, type KeepSearch } from "./SearchKeeper";

export type { KeptSearch } from "./SearchKeeper";
import { fromArray, fromPages, take } from "../lib/merge";
import { retained, useRetained } from "../lib/panelState";
import { isDimmed } from "../lib/dimming";
import { fetchSignature } from "../lib/poolFetch";
import { MAX_CARDS } from "../lib/saveSearch";
import { stepperCase, STEPPER_CONTROLS } from "../lib/stepper";
import { isSuperseded } from "../lib/scheduler";
import {
  availableSorts,
  DEFAULT_SORT,
  direction,
  remoteSort,
  type SortKey,
} from "../lib/sort";
import * as scryfall from "../lib/scryfall";
import type { Card, CollectionItem, QuantityKind } from "../lib/types";
import type { Bucket } from "../lib/assets";

/** One toggleable contextual constraint, e.g. format legality or colour identity. */
export interface Scope {
  key: string;
  label: React.ReactNode;
  title: string;
  filter: CardFilter;
}
import { CardFilters, type FilterGroup } from "./CardFilters";
import { CardImage } from "./CardImage";
import { ManaCost } from "./ManaCost";

/**
 * One rendered row, at oracle grain (a card) or printing grain (a held item).
 * The grain follows the stream, not a setting — see `rows`.
 */
/** The derived half of a panel's retained slot — never the only copy of anything. */
interface PoolResults {
  rows: Row[];
  shown: number;
  total: number;
  exhausted: boolean;
  /** What these results answer. Refetch unless the question is unchanged. */
  signature: string;
}

/**
 * What a row's `±` acts on. One shape across all cases so a caller can ask
 * `step.inc` without the branch it came from changing the answer's type —
 * binary rows have no stepper, only removal.
 */
interface Stepper {
  name: string;
  dec: (() => void) | null;
  inc: (() => void) | null;
  drop: (() => void) | null;
  /** Whether the wall shows the drop, or leaves it to the list. */
  dropOnWall: boolean;
  /** What the set's destination holds of the card: disables `−` at none. */
  held: number;
  /** Drawn as the lab's active asset's set, named. */
  active: boolean;
}

/**
 * Where a pool's cards go, and how many are already there.
 *
 * A deck pool's destination is that deck *by construction* — it exists to fill
 * it — while the standalone search sends cards to the current target, which
 * may be a deck or a collection. Either way the panel does not care which kind
 * it is; it only adds, removes and counts.
 */
export interface PoolDestination {
  name: string;
  /** Copies held, keyed by printing id. */
  quantities: Record<string, number>;
  /** Binary destinations take members, not copies — see `docs/card-set-types.md`. */
  quantityKind?: QuantityKind;
  /**
   * For a destination holding buckets rather than printings — a lab pool:
   * what it holds of a tile's bucket. Present, it answers in place of
   * `quantities`.
   */
  heldAt?: (bucket: Bucket) => number;
  /**
   * `bucket` is what the tile stands for, which the source decides — here,
   * by the grain it is drawn at. A bucket destination acts on it; one
   * keyed by printing goes by `card`.
   */
  add: (card: Card, bucket: Bucket) => void;
  remove: (card: Card, bucket: Bucket) => void;
  /** The lab's active asset: its buttons drawn as active's, named. */
  active?: boolean;
  /**
   * Whether `+` adds a printing by default, the pin's starting state: a
   * place binds, a checklist or pool does not (`bindsByDefault`).
   */
  bindsByDefault?: boolean;
}

/**
 * A drawn card. `item` rows come from a collection and carry its entry — the
 * quantity and finish; `card` rows come from Scryfall and carry neither.
 *
 * No provenance field: only one set is ever drawn, so every entry row belongs
 * to it.
 */
/**
 * How All Magic is drawn (docs/inventory/buckets.md → *Drawing a pattern at
 * printing grain*): a candidate a card, or a candidate a printing.
 */
export type Grain = "cards" | "printings";
/**
 * The grain a view draws at, shared by an asset's view and the pool panel
 * drawing All Magic behind it: *Full detail* splits further than All Magic can
 * — finish, attributes and binding describe copies — so All Magic draws it at
 * Printings, and the asset's copies a tile a count.
 */
export type ViewGrain = Grain | "full";

type Row =
  | { kind: "card"; key: string; card: Card }
  | { kind: "item"; key: string; card: Card; item: CollectionItem };

/** How many cards a page shows, so the union pages at a steady rhythm. */
const PAGE = 175;

/**
 * Scryfall rejects an empty `q`, but "everything" is a perfectly good pool to
 * open on — browsing beats an empty grid, and it is no more traffic than the
 * deck pool already spends, since `f:commander` excludes almost nothing.
 */
const EVERYTHING = "*";

/**
 * The candidate-card pool for the deck builder.
 *
 * One panel, two sources: Scryfall (the whole game) or a local collection (what
 * you own). The same filter model drives both — translated to a Scryfall query
 * string in one case and to a SQL predicate in the other — so switching source
 * keeps your filters rather than resetting them.
 */
export function PoolPanel({
  selectedId,
  onSelect,
  onHoverCard,
  stateKey,
  poolToggle = null,
  destination,
  active = null,
  source,
  lit = null,
  narrowable = false,
  scopes = [],
  refreshKey = 0,
  manage = null,
  onSaveSearch,
  queryPool,
  within,
  searchOf,
  initialFilter = {},
  activePrintings = {},
  compact = false,
  grainToggle = false,
  behind,
  onSearched,
}: {
  selectedId: string | null;
  /**
   * A tile chosen. `fixed`: it is one printing of All Magic, at Printings —
   * the carousel does not rotate on it (docs/inventory/buckets.md →
   * *Managing printings and binding*).
   */
  onSelect: (card: Card, how?: { fixed?: boolean }) => void;
  /** The search as it changes, the whole of it: for the carousel's marks. */
  onSearched?: (query: string) => void;
  /** Previews a card in the detail panel without changing the selection. */
  onHoverCard?: (card: Card | null) => void;
  /** Where this pool's cards go, and how many are already there. */
  destination: PoolDestination | null;
  /**
   * A second, independent set of buttons: the lab's active asset, drawn
   * named beside `destination`'s, as an asset view's own tiles draw theirs
   * (docs/inventory/asset-tree.md → *Sources and targets*). For All Magic
   * behind an asset, where `destination` is the asset's own. Absent, one set.
   */
  active?: PoolDestination | null;
  /**
   * What this pane draws. Exactly one set — never a union.
   *
   * All Magic contains every collection, so "All Magic with the rest dimmed" is
   * still a single source. That is what keeps this panel free of merging, row
   * provenance and membership spread across sources; see
   * `docs/two-designs.md`.
   *
   * `quantityKind` decides whether a collection's rows carry counts at all. A
   * binary set — a saved search — answers membership, so quantities, totals and
   * the stepper would each be an ownership claim it never made.
   */
  source:
    | { kind: "universe" }
    | { kind: "collection"; id: string; name: string; quantityKind?: QuantityKind };
  /**
   * Contextual constraints, each independently toggleable. Separate rather than
   * bundled because a single "deck-legal" switch can only reach two corners of a
   * 2x2 — you could never ask for banned cards inside your colours, nor legal
   * ones outside them when weighing a splash.
   */
  scopes?: Scope[];
  /**
   * Bumped on every mutation. Only the *local* queries depend on it — the
   * Scryfall side must not re-fetch just because you added a card.
   */
  refreshKey?: number;
  /**
   * Show/hide the pool attached to this view. Rendered in the manage header,
   * so it only exists where there is a container to fill.
   */
  poolToggle?: { on: boolean; onToggle: () => void } | null;
  /**
   * Identity of this panel for retained state — `"universe"`, `"deck:<id>"`,
   * `"collection:<id>"`. Two panels sharing a key share their place.
   */
  stateKey: string;
  /**
   * Which cards stay lit. Everything else recedes.
   *
   * `null` means light everything — a collection viewed on its own has nothing
   * to contrast against, and All Magic held against your collection is a
   * browsing view, not a judgement about the universe.
   */
  lit?: { id: string; name: string } | null;
  /**
   * Offer a toggle narrowing the drawn set to `lit`.
   *
   * The deck-building pool has it — you build decks from cards you own. The
   * collection-building pool does not: you are *recording* what you own, so All
   * Magic is the only sensible source.
   */
  narrowable?: boolean;
  /**
   * Editing the foreground, when it is a collection you own rather than a
   * search result or All Magic.
   *
   * Separate from `foreground` because identity and editability are different
   * questions: the deck-attached pool has a foreground it must not offer to
   * rename. Capability by absence, like `destination`.
   */
  manage?: {
    /**
     * Item-level edits, which only exist at printing grain. Separate from
     * `destination` because they address a *specific* row — this foil, this
     * printing — where the stepper addresses a card.
     */
    onSetItemQuantity: (item: CollectionItem, quantity: number) => void;
    onRemoveItem: (item: CollectionItem) => void;
    onRename: (name: string) => void;
    onDelete: () => void;
    onImport: () => void;
    onExport: () => void;
  } | null;
  /**
   * Keep the current search as a static collection. Absent where there is no
   * search to keep — a collection view is already a collection.
   */
  onSaveSearch?: (filter: CardFilter, sort: SortKey, flipped: boolean) => void;
  /** Keeping the search as a query pool, in the lab (`SearchKeeper`). */
  queryPool?: KeepSearch;
  /**
   * A filtered asset's bases' searches, conjoined: what the panel searches
   * within, and never part of what it keeps.
   */
  within?: string;
  /** A query pool's base's path, when it has one: shown above the search. */
  searchOf?: string[];
  /** The search a panel starts with, before any is retained: a query pool's own. */
  initialFilter?: CardFilter;
  /**
   * The printing each card currently stands for, by oracle id — chosen in the
   * card panel. Consulted only at oracle grain: a printing-grain row already
   * *is* a specific printing, so substituting would be a lie about what you
   * hold.
   */
  activePrintings?: Record<string, Card>;
  /**
   * Strip the browsing chrome — layout toggle and totals — and stay a card wall.
   *
   * Set for the pool under a deck, which is a candidate strip in one half of a
   * split pane rather than a place you browse. A list view trades away the thing
   * that strip is for (seeing many cards at once) for detail the card panel
   * already gives, and a totals row there is either dashes or a subtotal of
   * somebody else's collection.
   */
  compact?: boolean;
  /**
   * Offer a Cards | Printings toggle while All Magic is drawn: one tile per
   * card, or per printing. Only a view — the set is the same. Given where it
   * is wanted (the All Magic view); absent, the panel draws cards.
   */
  grainToggle?: boolean;
  /**
   * An asset drawn with All Magic behind it: its own tiles take All Magic's
   * place wherever it has presence, the rest dimmed (docs/inventory/buckets.md →
   * *Drawing an asset against All Magic*). `tilesAt` keys them by what they
   * evict: an oracle id at Cards; `oracle|printing` at Printings, and
   * `oracle|` for a line naming no printing, drawn leading its card.
   */
  behind?: Behind;
}) {
  const [filter, setFilter] = useRetained<CardFilter>(stateKey, "filter", initialFilter);
  const [showFilters, setShowFilters] = useRetained(stateKey, "showFilters", false);
  const [scopesOff, setScopesOff] = useRetained<Set<string>>(stateKey, "scopesOff", () => new Set());
  /**
   * Whether cards outside the active collection appear, shadowed.
   *
   * Not "unowned": a card sitting in your Cube while Paper is active is owned,
   * just not *here*. The distinction matters now that scope is one named
   * collection rather than a vague aggregate.
   */
  // Viewing a collection means showing *that collection*, so the universe is
  // off by default there and on everywhere else. Initial state only: the panel
  // is remounted per view, so switching collections re-derives it rather than
  // carrying your last toggle across.
  const [narrowToLit, setNarrowToLit] = useRetained(
    stateKey,
    "narrowToLit",
    !manage,
  );
  // The sort chosen, shared with the asset's own view: one this stream cannot
  // do is drawn as the default, and kept for the view that can.
  const [chosenSort, setSort] = useRetained<SortKey>(stateKey, "sort", DEFAULT_SORT);
  /** Inverts the sort's useful default rather than forcing ascending. */
  const [sortFlipped, setSortFlipped] = useRetained(stateKey, "sortFlipped", false);
  const [layout, setLayout] = useRetained<"wall" | "list">(stateKey, "layout", "wall");
  const [chosenGrain, setGrain] = useRetained<ViewGrain>(stateKey, "grain", "cards");
  // Show beside: All Magic's candidate drawn after the asset's copies, not
  // evicted by them (docs/inventory/buckets.md → *Candidates*).
  const [beside, setBeside] = useRetained<boolean>(stateKey, "beside", false);
  /** What this pane is showing, by name. */
  const sourceName = source.kind === "collection" ? source.name : UNIVERSE_NAME;

  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(sourceName);

  // Follow a rename made elsewhere, and reset a half-typed draft on navigation.
  useEffect(() => {
    setDraftName(sourceName);
    setEditingName(false);
  }, [sourceName]);

  function commitName() {
    setEditingName(false);
    const next = draftName.trim();
    if (next && next !== sourceName) manage?.onRename(next);
    else setDraftName(sourceName);
  }

  /**
   * The local branch's rows *as items*, not as cards.
   *
   * Quantity and finish are dropped when mapping to `Card`, and totals need
   * both — est. value has to pick `usd_foil` over `usd` for a foil copy. Only
   * ever populated in collection-only mode; the universe has no such thing.
   */
  /**
   * Results are seeded as one blob rather than field by field: a page of cards
   * with someone else's `nextPage` would page into the wrong stream, so they
   * are only ever restored together with the signature they were fetched for.
   */
  const cached = useRef(retained(stateKey) as Partial<PoolResults>);

  // Rows with the grain they were fetched at, one value: a switch of grain
  // draws the old rows until the new land, and must know what they are (bug 016).
  const [fetched, setFetched] = useState<{ rows: Row[]; grain: Grain }>(() => ({
    rows: cached.current.rows ?? [],
    grain: (retained(stateKey).grain as ViewGrain | undefined) === "cards" || !retained(stateKey).grain ? "cards" : "printings",
  }));
  const rows = fetched.rows;
  const [shown, setShown] = useState(() => cached.current.shown ?? PAGE);
  const [total, setTotal] = useState(() => cached.current.total ?? 0);
  const [exhausted, setExhausted] = useState(() => cached.current.exhausted ?? false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Guards against a slow early request landing after a later one. */
  const requestId = useRef(0);

  /** The filter last fetched for, to tell typing from every other change. */
  const lastFilter = useRef<string | undefined>(undefined);

  /**
   * The stream still being drawn from, for `loadMore`.
   *
   * A ref because it is not renderable state, and because a generator cannot be
   * retained — restoring a panel gives back rows but no stream.
   */
  const pending = useRef<AsyncGenerator<Row> | null>(null);

  const activeScopes = useMemo(
    () => scopes.filter((s) => !scopesOff.has(s.key)),
    [scopes, scopesOff],
  );

  // Scopes AND onto the filter exactly like facets do; each sets its own keys,
  // so a shallow merge is enough.
  const effective = useMemo<CardFilter>(
    () => activeScopes.reduce<CardFilter>((acc, s) => ({ ...acc, ...s.filter }), filter),
    [filter, activeScopes],
  );
  /** The search as a query pool keeps it: the panel's own, never `within`. */
  const kept = useMemo(() => splitSearch(effective), [JSON.stringify(effective)]);
  // What is searched: within the bases' searches, when filtered.
  const searched = useMemo<CardFilter>(
    () => (within ? { ...effective, query: withinQuery(within, effective.query ?? "") } : effective),
    [effective, within],
  );
  const effectiveKey = JSON.stringify(searched);
  // Told to the asset in front, which narrows its goal alike.
  const onSearch = behind?.onSearch;
  useEffect(() => {
    const q = toScryfallQuery(searched).trim();
    onSearch?.(q);
    onSearched?.(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveKey, onSearch, onSearched]);
  /**
   * Oracle ids in the lit set — everything else recedes.
   *
   * One source of truth for "do I have this", and reloaded on every mutation.
   * These are two cheap local queries against a set that is never the drawn
   * one, so nothing re-pages.
   */
  const [inCollection, setInCollection] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!lit) {
      setInCollection(new Set());
      return;
    }
    collectionOracleIds([lit.id]).then(setInCollection);
  }, [lit?.id, refreshKey]);

  /**
   * Narrow the drawn set to the lit collection.
   *
   * Only offered where it makes sense — a deck pool builds from what you own, a
   * collection pool records what you own — and only possible when there is a
   * lit set to narrow to.
   */
  const canNarrow = narrowable && !!lit;
  const showNotIn = canNarrow && !narrowToLit;
  const drawn: "universe" | "collection" =
    canNarrow && narrowToLit ? "collection" : source.kind;

  /**
   * Which sorts are offerable, and the one drawn.
   *
   * Keyed on whether a Scryfall stream is involved, not on which source is
   * "selected": the constraint is that every stream in the answer must be able
   * to produce the ordering. A sort chosen that it cannot is drawn as the
   * default, never overwritten: it is shared, and another view may do it.
   */
  const sorts = useMemo(() => availableSorts(drawn === "universe"), [drawn]);
  const sort = sorts.some((s) => s.key === chosenSort) ? chosenSort : DEFAULT_SORT;

  /** The collection to read locally, when that is what is drawn. */
  const localSourceId =
    drawn === "collection"
      ? source.kind === "collection"
        ? source.id
        : lit?.id
      : undefined;


  /** Whose counts the rows carry, and whether they mean anything. */
  const drawnKind: QuantityKind =
    drawn === "collection" && source.kind === "collection"
      ? (source.quantityKind ?? "natural")
      : "natural";
  const counts =
    drawn === "universe"
      ? destination?.quantityKind !== "binary"
      : drawnKind !== "binary";

  // Printings only where offered, and only of All Magic: a local list is
  // already at printing grain.
  const offersGrain = grainToggle && drawn === "universe";
  // Full detail only with an asset in front that splits so far; All Magic draws it at Printings.
  const viewGrain: ViewGrain = !offersGrain
    ? "cards"
    : chosenGrain === "full" && !behind?.offersFull
      ? "printings"
      : chosenGrain;
  const grain: Grain = viewGrain === "full" ? "printings" : viewGrain;
  const inFront = useMemo(() => behind?.tilesAt(viewGrain), [behind, viewGrain]);
  /** The asset in front's goal, when drawn. */
  const goal = behind?.goal?.shown && behind.goal.name ? behind.goal : null;
  /** What the goal asks of a card the asset in front lacks: its badge, `0/n`. */
  const lacks = (oracleId: string) => goal?.need(oracleId);
  // Cards whose leading tiles are drawn, this render.
  const led = new Set<string>();

  // Also the fetch effect's only dependency — see `fetchSignature`.
  const signature = fetchSignature({
    drawn,
    localSourceId,
    effectiveKey,
    grain,
    sort,
    sortFlipped,
    refreshKey,
  });

  // The current sort's remote spelling.
  const scryfallSort = remoteSort(sort, sortFlipped);

  /**
   * Results restored from the slot are already the answer to this question, so
   * the first run after a remount is skipped. Consumed once: any later change
   * of signature is a real question and must fetch.
   */
  const restored = useRef(cached.current.signature);

  useEffect(() => {
    if (restored.current !== undefined) {
      const reusable = restored.current === signature;
      restored.current = undefined;
      if (reusable) return;
    }

    const id = ++requestId.current;

    const run = async () => {
      setLoading(true);
      setError(null);
      try {
        // Exactly one set is drawn, so there is nothing to merge. All Magic
        // contains every collection, which is why "All Magic with the rest
        // dimmed" is still a single source — see `docs/two-designs.md`.
        let stream: AsyncGenerator<Row>;
        let known: number | null = null;

        if (drawn === "collection") {
          const items = await collectionItems(
            localSourceId!,
            searched,
            sort,
            sortFlipped,
          );
          if (requestId.current !== id) return;
          known = items.length;
          stream = fromArray(
            items.map((item): Row => ({
              kind: "item",
              key: item.id,
              card: item.card,
              item,
            })),
          );
        } else {
          const query = toScryfallQuery(searched) || EVERYTHING;
          stream = fromPages(async (page) => {
            const result = await scryfall.search(
              query,
              page,
              scryfallSort,
              grain === "printings" ? "prints" : "cards",
            );
            // Scryfall knows its own total; a local list knows its length.
            if (page === 1) known = result.totalCards;
            return {
              items: result.cards.map(
                (card): Row => ({
                  kind: "card",
                  key: grain === "printings" ? card.id : card.oracleId,
                  card,
                }),
              ),
              next: result.nextPage,
            };
          });
        }

        pending.current = stream;

        // A local list refetches after every write, so take as much as is on
        // screen: a grid that snapped back to one page would lose your place.
        const want = drawn === "collection" ? Math.max(shown, PAGE) : PAGE;
        const first = await take(stream, want);
        if (requestId.current !== id) return;

        setFetched({ rows: first, grain });
        setExhausted(first.length < want);
        setTotal(known ?? first.length);
      } catch (err) {
        if (requestId.current !== id) return;
        if (isSuperseded(err)) return;

        // A half-typed query is the normal case, not a failure, so keep the
        // previous results on screen rather than blanking the grid — which
        // would be indistinguishable from "nothing matched".
        if (!(err instanceof QueryError)) {
          setFetched({ rows: [], grain });
          setTotal(0);
          setExhausted(true);
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (requestId.current === id) setLoading(false);
      }
    };

    // Debounce typing, and only typing. A write, a sort or a toggle is one
    // deliberate act, and waiting on it reads as lag (bugs/001).
    const typing = lastFilter.current !== effectiveKey;
    lastFilter.current = effectiveKey;
    const timer = setTimeout(run, typing ? 350 : 0);
    return () => clearTimeout(timer);
    // Everything the query reads is folded into `signature`, including when a
    // write should re-run it.
  }, [signature]);

  /**
   * One page of the merged stream at a time, so the rhythm is the same whether
   * the rows came from disk, the network, or both.
   *
   * The active printing is substituted here rather than when fetching, so
   * picking one in the card panel re-renders instead of re-querying. Oracle
   * grain only: a printing-grain row already *is* a specific printing, and
   * swapping it would misreport what is held.
   */
  const visible = useMemo(
    () =>
      // Rows of printings drawn at Cards until the refetch lands: a card each,
      // its first printing, never a printing a tile (bug 016).
      (grain === "cards" && fetched.grain === "printings" ? firstOfEachCard(rows) : rows).slice(0, shown).map((row) =>
        // At printing grain a row *is* a printing: nothing to substitute.
        row.kind === "card" && grain === "cards" && activePrintings[row.card.oracleId]
          ? { ...row, card: activePrintings[row.card.oracleId] }
          : row,
      ),
    [fetched, shown, activePrintings, grain],
  );
  const hasMore = shown < rows.length || !exhausted;

  /**
   * What the wall draws, in sections when the goal is drawn at card grain:
   * what it lists first, held or not, then — past a rule — the rest of All
   * Magic without them. At printing grain a row is a printing, and the goal
   * asks of cards: one section, the badges saying it.
   */
  const wallSections: { key: string; heading?: ReactNode; rule?: boolean; rows: typeof visible }[] = (() => {
    if (!goal || grain !== "cards") return [{ key: "all", rows: visible }];
    const listed = new Set(goal.cards.map((c) => c.oracleId));
    return [
      {
        key: "goal",
        heading: (
          <h2 className="asset-zone">
            {goal.name}
            <span className="asset-zone-count">{goal.tally}</span>
          </h2>
        ),
        rows: goal.cards.map((card): Row => ({ kind: "card", key: `goal:${card.oracleId}`, card })),
      },
      {
        key: "rest",
        rule: true,
        heading: <h2 className="asset-zone">Not on {goal.name}</h2>,
        rows: visible.filter((row) => !listed.has(row.card.oracleId)),
      },
    ];
  })();

  /**
   * Cards / unique / estimated value.
   *
   * `null` whenever a Scryfall stream is in the answer, and shown as `—` rather
   * than as a number. The universe has no quantities to sum, and its "unique"
   * is the total match count, not what happens to be loaded — printing a running
   * subtotal of the page in hand would look like a fact about the search.
   */
  const totals = useMemo(() => {
    if (drawn === "universe") return null;
    // Membership has no copies to count and no value to sum — only how many
    // cards matched. Reporting "1,750 cards, $4,000" of a search would be an
    // ownership claim it never made.
    if (!counts) return { cards: null, unique: rows.length, value: null };
    let cards = 0;
    let value = 0;
    let unique = 0;
    for (const row of rows) {
      if (row.kind !== "item") continue;
      unique++;
      cards += row.item.quantity;
      const price = Number.parseFloat(
        (row.item.finish === "foil"
          ? row.card.prices.usd_foil
          : row.card.prices.usd) ?? "",
      );
      if (Number.isFinite(price)) value += price * row.item.quantity;
    }
    return { cards, unique, value };
  }, [drawn, counts, rows]);

  /**
   * What a row's `±` acts on, which depends on its grain.
   *
   * A printing-grain row addresses one *entry* — this printing, this finish —
   * so it edits that entry's quantity directly. Routing it through the
   * card-grained destination would let a `−` on your foil decrement the nonfoil
   * copy instead, since the two share a printing id.
   */
  /**
   * The edits a row offers, and the handlers behind them.
   *
   * The *decision* lives in `stepper.ts` where it can be tabulated and tested —
   * three inputs interact and I got it wrong repeatedly by inspection. This
   * only binds handlers to the case it returns.
   */
  /**
   * The edits a card offers, and the handlers behind them.
   *
   * The decision lives in `stepper.ts`, on two inputs: the destination's kind
   * and whether the card is already in it. Everything here is binding handlers
   * — which differ by row, since an entry can be adjusted by its own id where a
   * card has to go through the destination.
   */
  /**
   * The edits a card offers, and the handlers behind them.
   *
   * The decision lives in `stepper.ts`, on two inputs: the destination's kind
   * and whether the card is already in it. Everything here is binding handlers.
   */
  /**
   * The pin on an All Magic tile at Cards: whether `+` adds the printing
   * drawn, bound, or the card, free (docs/inventory/buckets.md → *Managing
   * printings and binding*). Starts at the destination's default, a card's
   * click overriding it; view state, kept while the panel is.
   */
  const [pins, setPins] = useState<Record<string, boolean>>({});
  const pinDefault = !!(destination ?? active)?.bindsByDefault;
  const offersPin = grain === "cards" && !!(destination?.heldAt ?? active?.heldAt);
  const pinned = (oracleId: string) => pins[oracleId] ?? pinDefault;

  /**
   * The bucket a tile stands for: at Cards grain the card, any printing — or,
   * pinned, the printing drawn; at Printings grain that printing. The
   * source's to say, not the destination's. Free adds no suggestion: the
   * card is drawn as All Magic suggests anyway.
   */
  const bucketOf = (card: Card): Bucket =>
    grain === "printings" || (offersPin && pinned(card.oracleId))
      ? { oracleId: card.oracleId, printingId: card.id }
      : { oracleId: card.oracleId };

  /** What a destination holds of a tile: by bucket where it says, else by printing. */
  const heldIn = (card: Card, dest: PoolDestination | null = destination) =>
    dest?.heldAt?.(bucketOf(card)) ?? dest?.quantities[card.id] ?? 0;

  function stepperFor(row: Row, dest: PoolDestination | null): Stepper | null {
    if (!dest) return null;
    // From the destination, which App refreshes on every write — never from the
    // row, whose entry is frozen at fetch time and would keep claiming to be
    // held after a removal.
    const held = heldIn(row.card, dest);
    const kind = dest.quantityKind ?? "natural";

    const which = stepperCase({ destinationKind: kind, inDestination: held });
    if (which === "none") return null;

    const controls = STEPPER_CONTROLS[which];
    // Editable as an entry only when this pane presents the collection it
    // belongs to; otherwise the card goes through the destination.
    const entry = dest === destination && row.kind === "item" && manage && held > 0 ? row.item : null;

    return {
      name: dest.name,
      held,
      active: !!dest.active,
      dropOnWall: controls.dropOnWall,
      dec: !controls.dec
        ? null
        : entry
          ? () => manage!.onSetItemQuantity(entry, entry.quantity - 1)
          : () => dest.remove(row.card, bucketOf(row.card)),
      inc: !controls.inc ? null : () => dest.add(row.card, bucketOf(row.card)),
      drop: !controls.drop
        ? null
        : entry
          ? () => manage!.onRemoveItem(entry)
          : () => dest.remove(row.card, bucketOf(row.card)),
    };
  }

  /**
   * A row's sets of buttons: the `active` prop's first, named and counted —
   * the tile's badge is the destination's — then the destination's own.
   */
  const steppersFor = (row: Row): (Stepper & { beside: boolean })[] =>
    [
      { s: stepperFor(row, active), beside: true },
      { s: stepperFor(row, destination), beside: false },
    ]
      .filter(({ s }) => !!s && !!(s.dec || s.inc || s.drop))
      .map(({ s, beside }) => ({ ...s!, beside }));

  async function loadMore() {
    const next = shown + PAGE;
    setShown(next);

    // Only reach for the stream once what is already loaded runs out.
    const stream = pending.current;
    if (next <= rows.length || !stream || exhausted) return;

    setLoading(true);
    try {
      const more = await take(stream, PAGE);
      setFetched((prev) => ({ ...prev, rows: [...prev.rows, ...more] }));
      if (more.length < PAGE) setExhausted(true);
    } catch (err) {
      if (isSuperseded(err)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  /**
   * Contextual *constraints*, expressed as toggle groups for the filter bar.
   * They belong beside the facets because they narrow the same way: AND-ed onto
   * whatever has been searched for. Purely visual switches do not go here.
   */
  const groups = useMemo<FilterGroup[]>(() => {
    const out: FilterGroup[] = [];

    if (scopes.length) {
      out.push({
        label: "Deck",
        toggles: scopes.map((scope) => ({
          key: scope.key,
          label: scope.label,
          title: scope.title,
          on: !scopesOff.has(scope.key),
          onChange: (on) =>
            setScopesOff((prev) => {
              const next = new Set(prev);
              if (on) next.delete(scope.key);
              else next.add(scope.key);
              return next;
            }),
        })),
      });
    }

    return out;
  }, [scopes, scopesOff]);

  // Counts what is *narrowing* the list: active facets and enabled scopes. The
  // outside toggle is deliberately absent — it is a view control, not a filter.
  const activeFilters = countActiveFilters(filter) + activeScopes.length;

  /**
   * Whether anything has been narrowed away from the defaults.
   *
   * Includes the query text, which `countActiveFilters` does not count — and
   * which is precisely the state that survives navigation without leaving a
   * mark on the badge. Now that panels remember where you were, a filter set
   * ten minutes ago in another view needs a way back.
   */
  const narrowed =
    (filter.query ?? "").trim().length > 0 ||
    countActiveFilters(filter) > 0 ||
    scopesOff.size > 0;

  function clearFilters() {
    // Filters only. Sort and layout are view preferences, and resetting them
    // here would make one control quietly do two jobs.
    setFilter({});
    setScopesOff(new Set());
  }

  return (
    <div className="pool">
      {/* A query pool of a pool: which, as a filtered collection's view says it. */}
      {searchOf && (
        <div className="toolbar">
          <h1>{queryPool?.name}</h1>
          <span className="asset-view-path">search of /{searchOf.join("/")}</span>
        </div>
      )}
      {manage && (
        <div className="toolbar">
          {editingName ? (
            <input
              className="search-input"
              value={draftName}
              autoFocus
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitName();
                if (e.key === "Escape") {
                  setDraftName(sourceName);
                  setEditingName(false);
                }
              }}
            />
          ) : (
            <h1
              onDoubleClick={() => setEditingName(true)}
              title="Double-click to rename"
            >
              {sourceName}
            </h1>
          )}
          <span className="spacer" />

          {poolToggle && (
            <button
              className={poolToggle.on ? "primary" : ""}
              onClick={poolToggle.onToggle}
              title={
                poolToggle.on
                  ? "Hide the candidate-card pool"
                  : `Open a pool of candidate cards above ${sourceName}`
              }
            >
              {poolToggle.on ? "Hide pool" : "＋ Add cards"}
            </button>
          )}

          <button className="ghost" onClick={manage.onImport}>
            Import
          </button>
          <button className="ghost" onClick={manage.onExport}>
            Export
          </button>
          <button className="ghost" onClick={() => setEditingName(true)}>
            Rename
          </button>
          <button className="ghost" onClick={manage.onDelete}>
            Delete
          </button>
        </div>
      )}

      <div className="toolbar toolbar-search">
        <input
          className="search-input"
          // The same syntax either way now: passed to Scryfall for the
          // universe, compiled to SQL for a collection.
          placeholder={"Search — t:creature c:r mv<=3"}
          // WebKit's autocorrect mangles card names and query syntax. Off
          // until there is a suggester that knows the card pool.
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          value={filter.query ?? ""}
          onChange={(e) => setFilter({ ...filter, query: e.target.value })}
        />

        <button
          className={showFilters || activeFilters ? "primary" : ""}
          onClick={() => setShowFilters((v) => !v)}
          title="Extra constraints, combined with whatever you have searched for"
        >
          More filters{activeFilters ? ` (${activeFilters})` : ""}
        </button>

        {/* Shadowed or absent — the same axis as the dimming, so it lives in
            the open rather than behind "More filters" with the constraints
            that join with the search query. */}
        {queryPool && (
          <SearchKeeper
            keep={queryPool}
            kept={kept}
            onRevert={(saved) => setFilter({ query: saved.query, ...saved.filters })}
          />
        )}

        {onSaveSearch && (
          // Title on the wrapper, not the button: a disabled control dispatches
          // no mouse events, so its own tooltip never appears — which is
          // exactly when the explanation is worth reading.
          <span
            className="hint-wrap"
            title={
              rows.length === 0
                ? "Nothing to save"
                : total > MAX_CARDS
                  ? `${total.toLocaleString()} cards is more than one save should fetch (limit ${MAX_CARDS.toLocaleString()}) — narrow the search first`
                  : "Keep these results as a static collection"
            }
          >
            <button
              className="ghost"
              onClick={() => onSaveSearch(effective, sort, sortFlipped)}
              disabled={rows.length === 0 || total > MAX_CARDS}
            >
              Save search…
            </button>
          </span>
        )}

        {/* Always present, disabled when there is nothing to clear: a control
            that appears and disappears shifts the toolbar under the pointer,
            and its absence is a worse signal than its greyed presence. */}
        <span
          className="hint-wrap"
          title={narrowed ? "Clear the search and all filters" : "Nothing to clear"}
        >
          <button className="ghost" onClick={clearFilters} disabled={!narrowed}>
            Clear
          </button>
        </span>
      </div>

      {/* Two rows: what you are searching for, then how it is drawn — so the
          search keeps the width, however many view controls there are. */}
      <div className="toolbar toolbar-view">
        {offersGrain && (
          <div className="segmented">
            <button
              className={grain === "cards" ? "on" : ""}
              onClick={() => setGrain("cards")}
              title="One tile per card"
            >
              Cards
            </button>
            <button
              className={viewGrain === "printings" ? "on" : ""}
              onClick={() => setGrain("printings")}
              title="One tile per printing"
            >
              Printings
            </button>
            {behind?.offersFull && (
              <button
                className={viewGrain === "full" ? "on" : ""}
                onClick={() => setGrain("full")}
                title="All Magic a tile per printing; your copies a tile per count — finish, attributes and binding apart"
              >
                Full detail
              </button>
            )}
          </div>
        )}

        {!compact && (
          <div className="segmented">
            <button
              className={layout === "wall" ? "on" : ""}
              onClick={() => setLayout("wall")}
              title="Card wall"
            >
              Wall
            </button>
            <button
              className={layout === "list" ? "on" : ""}
              onClick={() => setLayout("list")}
              title="List"
            >
              List
            </button>
          </div>
        )}

        {behind && (
          <label className="toggle" title={`Draw ${behind.name} alone`}>
            <input type="checkbox" checked onChange={behind.onHide} />
            Show not in {behind.name}
          </label>
        )}
        {behind?.goal && (
          <label
            className="toggle"
            title={
              behind.goal.name
                ? `Draw ${behind.goal.name} against ${behind.name}: what it lists first, then the rest`
                : "No goal to draw: choose one in Checks"
            }
          >
            <input
              type="checkbox"
              checked={behind.goal.shown && !!behind.goal.name}
              disabled={!behind.goal.name}
              onChange={(e) => behind.goal!.onShown(e.target.checked)}
            />
            Show goal
          </label>
        )}
        {behind && (
          <label
            className="toggle"
            title={`Keep All Magic's card beside ${behind.name}'s copies of it, so another printing can be added`}
          >
            <input type="checkbox" checked={beside} onChange={(e) => setBeside(e.target.checked)} />
            Show beside
          </label>
        )}

        {/* Narrows the drawn set to what you own. Offered by the deck pool,
            where you build from your cards; not by the collection pool, where
            you are recording them and All Magic is the only source. */}
        {canNarrow && (
          <label
            className="toggle"
            title={`Also draw cards not in ${lit!.name}, dimmed`}
          >
            <input
              type="checkbox"
              checked={!narrowToLit}
              onChange={(e) => setNarrowToLit(!e.target.checked)}
            />
            Show not in {lit!.name}
          </label>
        )}

        <label className="toggle" title="Order the pool">
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            {sorts.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
          {/* Arrow shows the direction it is *in*, not the one clicking gives —
              a control that displays its own outcome reads as a prediction. */}
          <button
            className="ghost"
            onClick={() => setSortFlipped((f) => !f)}
            title={`${direction(sort, sortFlipped) === "asc" ? "Ascending" : "Descending"} — click to reverse`}
          >
            {direction(sort, sortFlipped) === "asc" ? "↑" : "↓"}
          </button>
        </label>

        <span className="hint">
          {loading
            ? "Searching…"
            : rows.length
              ? `${visible.length} of ${total || rows.length}`
              : ""}
        </span>
      </div>

      {/* Only when the numbers are true. Against the universe they are not:
          there are no quantities to sum, and the match count is already in the
          toolbar hint — a row of dashes would be chrome pretending to be data. */}
      {totals && !compact && (
        <div className="stats">
          {/* Omitted rather than zeroed for a binary set: a blank says "this
              set does not answer that", where 0 would answer it wrongly. */}
          {totals.cards !== null && (
            <div className="stat">
              <span className="label">Cards</span>
              <span className="value">{totals.cards}</span>
            </div>
          )}
          <div className="stat">
            <span className="label">Unique</span>
            <span className="value">{totals.unique}</span>
          </div>
          {totals.value !== null && (
            <div className="stat">
              <span className="label">Est. value</span>
              <span className="value">${totals.value.toFixed(2)}</span>
            </div>
          )}
        </div>
      )}

      {showFilters && (
        <CardFilters filter={filter} onChange={setFilter} groups={groups} />
      )}

      {error && <div className="status error">{error}</div>}

      <div className="scroll">
        {visible.length === 0 && !loading && (
          <div className="empty">Nothing matches.</div>
        )}

        {layout === "wall" ? (
        <>
        {wallSections.map((sec) => (
        <div key={sec.key} className={sec.rule ? "goal-rule" : undefined}>
        {sec.heading}
        <div className="card-grid">
          {sec.rows.flatMap((row) => {
            const card = row.card;
            // An asset drawn in front: its tiles take All Magic's place wherever
            // it has presence (docs/inventory/buckets.md → *Drawing an asset against All
            // Magic*). At Printings, a line naming no printing leads its card.
            const lead: ReactNode[] = [];
            if (inFront) {
              if (grain === "cards") {
                const own = inFront.get(card.oracleId);
                // Show beside: the copies, then All Magic's candidate after them.
                if (own && !beside) return own;
                if (own) lead.push(...own);
              } else {
                if (!led.has(card.oracleId)) {
                  led.add(card.oracleId);
                  lead.push(...(inFront.get(`${card.oracleId}|`) ?? []));
                }
                const own = inFront.get(`${card.oracleId}|${card.id}`);
                if (own && !beside) return [...lead, ...own];
                if (own) lead.push(...own);
              }
            }
            const dimmed = behind ? true : isDimmed(card.oracleId, lit ? inCollection : null, showNotIn);
            // At printing grain the count is what you hold in *this* row; at
            // oracle grain it is what the destination holds of that card.
            // The entry's own count, since `quantities` sums a printing's
            // finishes and would show a foil and a nonfoil the same total. But
            // suppressed once the destination no longer holds it, so a removed
            // card drops its badge without the list being refetched.
            const count = heldIn(card);
            const steps = steppersFor(row);
            // Double-click adds through the own set where there is one.
            const step = steps[steps.length - 1];
            return [
              ...lead,
              <div
                key={row.key}
                className={[
                  "card-tile",
                  selectedId === card.id ? "selected" : "",
                  // Arena's convention: cards outside the active collection
                  // stay visible but recede.
                  dimmed ? "dim" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => onSelect(card, { fixed: grain === "printings" })}
                onMouseEnter={() => onHoverCard?.(card)}
                onMouseLeave={() => onHoverCard?.(null)}
                onDoubleClick={() => step?.inc?.()}
                title={[
                  card.name,
                  dimmed && `not in ${behind?.name ?? lit!.name}`,
                  dimmed && lacks(card.oracleId) !== undefined && `${goal!.name} asks for ${lacks(card.oracleId)}; none here`,
                  // Double-click adds, which is otherwise undiscoverable — and
                  // where it lands is exactly the thing that differs between
                  // this grid and the card panel.
                  step?.inc && `double-click to add to ${step.name}`,
                ]
                  .filter(Boolean)
                  .join(" — ")}
              >
                <CardImage card={card} size="small" />
                {/* Whichever of the three exist. A counted destination offers
                    `− +`; a binary one offers `×` on a member and `+` on a
                    non-member, since membership has no states between. */}
                {steps.length > 0 && (
                  <span
                    className="tile-controls"
                    onClick={(e) => e.stopPropagation()}
                  >
                  {offersPin && (
                    <button
                      className={`tile-pin ${pinned(card.oracleId) ? "bound" : "free"}`}
                      title={
                        pinned(card.oracleId)
                          ? `+ adds ${card.setCode.toUpperCase()} ${card.collectorNumber}: click to add any printing`
                          : "+ adds the card, any printing: click to add the printing shown"
                      }
                      onClick={() => setPins((p) => ({ ...p, [card.oracleId]: !pinned(card.oracleId) }))}
                    >
                      📌
                    </button>
                  )}
                  {steps.map((s) => (
                  <span key={s.beside ? "beside" : "own"} className={s.active ? "tile-set tile-active" : "tile-set"}>
                    {s.active && (
                      <span className="target-name" title={s.name}>{s.name}</span>
                    )}
                    {/* Its own count: the tile's badge is the destination's. */}
                    {s.beside && active?.quantityKind !== "binary" && (
                      <span className="target-count" title={`${s.held} in ${s.name}`}>
                        {s.held}
                      </span>
                    )}
                    {s.dec && (
                      <button
                        title={`Remove one from ${s.name}`}
                        onClick={s.dec}
                        disabled={!s.held}
                      >
                        −
                      </button>
                    )}
                    {s.inc && (
                      <button title={`Add to ${s.name}`} onClick={s.inc}>
                        +
                      </button>
                    )}
                    {/* Only where it is the *only* edit. Alongside a stepper
                        this is a shortcut for stepping to zero, and the wall is
                        too dense to carry a third button for that — the list
                        offers it there instead. */}
                    {s.drop && s.dropOnWall && (
                      <button
                        title={`Remove from ${s.name}`}
                        onClick={s.drop}
                      >
                        ×
                      </button>
                    )}
                  </span>
                  ))}
                  </span>
                )}
                {/* How many are already in the destination — distinct from the
                    dimming, which is about the active collection. */}
                {counts && count > 0 && <span className="qty-badge">{count}×</span>}
                {/* The goal drawn: a card it asks for and the asset lacks. */}
                {dimmed && lacks(card.oracleId) !== undefined && (
                  <span className="qty-badge goal-unmet">0/{lacks(card.oracleId)}</span>
                )}
                {row.kind === "item" && row.item.finish !== "nonfoil" && (
                  <span className="finish-badge">{row.item.finish}</span>
                )}
              </div>,
            ];
          })}
        </div>
        </div>
        ))}
        </>
        ) : (
          // In sections as the wall is: a heading, and a rule before the rest.
          wallSections.flatMap((sec) => [
            ...(sec.heading ? [<div key={`head:${sec.key}`} className={sec.rule ? "goal-rule" : undefined}>{sec.heading}</div>] : []),
            ...sec.rows.map((row) => {
            const card = row.card;
            const dimmed = behind
              ? !behind.present.has(card.oracleId)
              : isDimmed(card.oracleId, lit ? inCollection : null, showNotIn);
            // The entry's own count, since `quantities` sums a printing's
            // finishes and would show a foil and a nonfoil the same total. But
            // suppressed once the destination no longer holds it, so a removed
            // card drops its badge without the list being refetched.
            const count = heldIn(card);
            const steps = steppersFor(row);
            const step = steps[steps.length - 1];
            return (
              <div
                key={row.key}
                className={[
                  "row",
                  selectedId === card.id ? "selected" : "",
                  dimmed ? "dim" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => onSelect(card, { fixed: grain === "printings" })}
                onMouseEnter={() => onHoverCard?.(card)}
                onMouseLeave={() => onHoverCard?.(null)}
                onDoubleClick={() => step?.inc?.()}
              >
                {/* Blank rather than 0× when the destination holds none: a
                    zero would read as a quantity you own. */}
                <span className="qty">
                  {counts && count > 0 ? `${count}×` : ""}
                </span>
                <span className="name">{card.name}</span>
                <span className="meta">
                  {card.setCode.toUpperCase()}
                  {row.kind === "item" && row.item.finish !== "nonfoil"
                    ? ` · ${row.item.finish}`
                    : ""}
                </span>
                <ManaCost cost={card.manaCost} />
                {steps.map((s) => (
                  <span
                    key={s.beside ? "beside" : "own"}
                    className={s.beside ? "controls tile-active" : "controls"}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {s.beside && (
                      <span className="target-name" title={s.name}>
                        {s.name}
                        {active?.quantityKind !== "binary" && ` ${s.held}`}
                      </span>
                    )}
                    {s.dec && (
                      <button
                        title={`Remove one from ${s.name}`}
                        onClick={s.dec}
                        disabled={!s.held}
                      >
                        −
                      </button>
                    )}
                    {s.inc && (
                      <button title={`Add to ${s.name}`} onClick={s.inc}>
                        +
                      </button>
                    )}
                    {/* Removes the row outright rather than stepping to zero:
                        for a counted entry that is "drop this printing", and
                        for a member of a binary set it is the only edit. */}
                    {s.drop && (
                      <button
                        title={`Remove from ${s.name}`}
                        onClick={s.drop}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>
            );
          })])
        )}

        {hasMore && (
          <div style={{ padding: "12px 0", textAlign: "center" }}>
            <button onClick={loadMore} disabled={loading}>
              {loading ? "Loading…" : "Load more"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** An asset drawn in front of All Magic: see `PoolPanel`'s `behind`. */
export interface Behind {
  name: string;
  /** Oracle ids it has presence on. */
  present: Set<string>;
  /** Its tiles keyed as the grain draws them: by card, or by `card|printing` — at Full detail, several a key. */
  tilesAt: (grain: ViewGrain) => Map<string, ReactNode[]>;
  /** It splits further than printings: *Full detail* is offered. */
  offersFull?: boolean;
  /** Back to the asset alone. */
  onHide: () => void;
  /**
   * The search as it changes, the whole of it: the asset in front checks its
   * goal against what is searched here, as it would against its own.
   */
  onSearch?: (query: string) => void;
  /**
   * The asset's goal, where it has one to have: *Show goal* here as on its
   * own wall, and, drawn, a tile it lacks — dimmed, the goal asking for it —
   * outlined. Its own tiles in front outline themselves.
   */
  goal?: {
    /** Null when it checks nothing yet: the checkbox shown, disabled. */
    name: string | null;
    shown: boolean;
    onShown: (on: boolean) => void;
    /** What the goal asks of this card; undefined when it does not list it. */
    need: (oracleId: string) => number | undefined;
    /** Its progress, for its heading: `held / asked`. */
    tally: string;
    /**
     * The cards it lists, searched, a card each: drawn first, then the
     * stream without them (docs/inventory/asset-tree.md → *Sources and
     * targets*).
     */
    cards: Card[];
  };
}

/** The first row of each card, in order: printings' rows drawn a card each. */
function firstOfEachCard(rows: Row[]): Row[] {
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(row.card.oracleId) && !!seen.add(row.card.oracleId));
}
