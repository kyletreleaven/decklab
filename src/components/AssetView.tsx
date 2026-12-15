import { ask } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ContextMenu } from "./ContextMenu";
import { holdsSelected, type Count } from "../lib/selection";
import {
  builtContents,
  checkedContents,
  missesGoal,
  type Checked,
  deckContents,
  deckList,
  bucketKey,
  lineContents,
  memberContents,
  sumContents,
  changePrintings,
  decklistCards,
  stepTarget,
  suggestPrintingsOf,
  TARGETABLE,
  type PrintingChange,
  type AssetNode,
  type Bucket,
  bindsByDefault,
  rebound,
  type BuiltZone,
  type ZoneContents,
  type DeckList,
  type HeldBucket,
  type Tile,
  type TileGrain,
} from "../lib/assets";
import { QueryError } from "../lib/collections";
import { countActiveFilters, splitSearch, toScryfallQuery, withinQuery, type CardFilter } from "../lib/filters";
import { SearchKeeper, type KeepSearch } from "./SearchKeeper";
import { useRetained } from "../lib/panelState";
import { availableSorts, comparator, DEFAULT_SORT, direction, type SortKey } from "../lib/sort";
import { CardFilters } from "./CardFilters";
import type { Behind, ViewGrain } from "./PoolPanel";
import { cardStore, execute, select } from "../lib/db";
import { isA, type AssetType } from "../lib/ontology";
import type { Card } from "../lib/types";
import { CATEGORY_ORDER, categoryOf } from "../lib/deckstats";
import { CardImage } from "./CardImage";
import { PullSheet } from "./PullSheet";
import { plainestPrintings } from "../lib/printings";
import { ensurePrintRuns, fillInSets, printingsInSet } from "../lib/scryfall";
import { minimumPrice, storedPricing, type AskedLine, type MinimumPrice } from "../lib/price";
import { LAB_CHANGED } from "../api/bridge";
import { massEntry, type AskedPattern } from "../lib/massEntry";
import type { Export, Format } from "./ExportDialog";

/** Tiles a section shows at first, and adds per "Show more": as the pool pages. */
const PAGE = 175;

const ZONE_LABEL: Record<string, string> = {
  commander: "Commander",
  main: "Main",
  side: "Sideboard",
};

interface Section {
  /** Absent for a place or checklist: one section, no heading. */
  zone?: string;
  /**
   * A heading of its own, not a zone's: a collection's wall split by its
   * goal drawn — what the goal lists, then the rest — and what it tallies.
   */
  heading?: { key: string; label: string; tally: string; rest?: boolean };
  /** Where a zone's cards live, when it is not the owner's own child. */
  elsewhere?: string;
  /** The zone names nothing that exists. */
  broken?: boolean;
  /**
   * A deck drawn as its decklist: copies the zone asks for, and holds of
   * them; `exact` when the zone allows nothing more.
   */
  built?: { asked: number; held: number; exact: boolean };
  /** The counts are minimums: a checklist's, not exact. */
  atLeast?: boolean;
  /** A pool's members: membership, no counts. */
  members?: boolean;
  /** The asset its tiles are lines of — the view's own, or a zone's — as a source for the target. */
  source?: { id: string; type: AssetType; name: string };
  tiles: Tile[];
}

/** A line's count, as a badge says it. */
function bounds(t: Tile, atLeast: boolean | undefined): string {
  return atLeast && !t.state ? `≥${t.count}` : `${t.count}×`;
}

/**
 * A section's first `limit` tiles, as the view draws them: a decklist's or
 * deck's main zone by card type, in the order a decklist reads, each by name
 * within; anything else as one run. A deck's extras — held, not asked for —
 * come last, as their own group.
 */
/**
 * A wall's tiles in the view's sort — the one All Magic behind it uses, so
 * the two agree. Quantity is the asset's own copies: most first, then by
 * name, and only ever offered with no Scryfall stream drawn.
 */
export function sortTiles(tiles: Tile[], key: SortKey, flipped: boolean): Tile[] {
  if (key === "quantity") {
    const sign = direction(key, flipped) === "desc" ? -1 : 1;
    return [...tiles].sort((a, b) => sign * (a.count - b.count) || a.card.name.localeCompare(b.card.name));
  }
  const by = comparator(key, flipped);
  return [...tiles].sort((a, b) => by(a.card, b.card));
}

function groups(
  s: Section,
  limit: number,
): { category?: string; count: number; tiles: Tile[] }[] {
  const listed = s.tiles.filter((t) => t.state !== "extra");
  const extra = s.tiles.filter((t) => t.state === "extra");
  const by = new Map<string, Tile[]>();
  if (s.zone === "main") {
    for (const t of listed) {
      const c = categoryOf(t.card);
      by.set(c, [...(by.get(c) ?? []), t]);
    }
  } else if (listed.length) by.set("", listed);
  if (extra.length) by.set("Extra", extra);
  let left = limit;
  const out: { category?: string; count: number; tiles: Tile[] }[] = [];
  for (const category of ["", ...CATEGORY_ORDER, "Extra"]) {
    const tiles = by.get(category);
    if (!tiles || left <= 0) continue;
    out.push({
      ...(category && { category }),
      count: tiles.reduce((n, t) => n + t.count, 0),
      tiles: tiles.slice(0, left),
    });
    left -= tiles.length;
  }
  return out;
}

/**
 * What a tile knows about its copies, one line per bucket. A pool's member
 * has no count, and no printing means any.
 */
function describe(b: HeldBucket, member = false): string {
  const printing = b.printing
    ? `${b.printing.set.toUpperCase()} ${b.printing.number}`
    : member
      ? "any printing"
      : "printing not recorded";
  const attrs = Object.entries(b.attrs).map(([k, v]) => `${k} ${String(v)}`);
  const what = [member ? printing : `${b.qty}× ${printing}`, b.finish, ...attrs]
    .filter(Boolean)
    .join(" · ");
  return b.place ? `${b.place.name}: ${what}` : what;
}

/**
 * All Magic behind an asset drawn as one wall: a place, a sum, a checklist
 * or a list pool. A deck is a sum too, but drawn by zones, which wait (TODO).
 */
const behindable = (type: AssetType) => (isA(type, "collection") && type !== "deck") || drawnByLine(type);

/**
 * A checklist's lines can overlap, and so can a list pool's members (any Bolt,
 * and M10 Bolt): drawn a tile per line at either grain behind, never added up.
 * Several lines of one card sit together where its tile would be.
 */
const drawnByLine = (type: AssetType) => type === "checklist" || type === "exact checklist" || type === "list pool";

/** The lab's target, as a view's buttons act on it (App holds it). */
export interface LabTarget {
  id: string;
  name: string;
  type: AssetType;
  /** What it holds of a bucket: a member counts 1. */
  countOf: (bucket: Bucket) => number;
  /** One more or one fewer, as its type takes it. */
  step: (bucket: Bucket, delta: 1 | -1) => void;
  /** One copy between places: `to` the target from `fromId`, or back. */
  move: (fromId: string, bucket: Bucket, dir: "to" | "back") => void;
}

/**
 * The asset a view shows, as its own buttons act on it: `−`/`+` step a
 * checklist's or a place's line, `+`/`×` a list pool's member. Every open
 * view reads again after.
 */
export function selfTarget(
  asset: { id: string; type: AssetType; name: string },
  countOf: (bucket: Bucket) => number,
): LabTarget {
  return {
    ...asset,
    countOf,
    step: (bucket, delta) =>
      void stepTarget({ select, execute }, asset, bucket, delta).then(() => window.dispatchEvent(new Event(LAB_CHANGED))),
    move: () => {},
  };
}

/**
 * A tile's two sets of buttons are decided apart (docs/inventory/asset-tree.md
 * → *Sources and targets*). Its own go by the viewed asset's type alone: a
 * sum holds nothing of its own, so has none.
 */
export const editsItself = (type: AssetType) => TARGETABLE.has(type);

/**
 * Active's go by active's type. When active is the bucket's own asset they
 * would act on it twice over: none beside an own set, which already does;
 * greyed where there is no own set — a sum's tile, whose bucket's place is
 * active — so the widget says why rather than vanishing.
 */
export const activeFor = (source: { id: string }, active: LabTarget | null | undefined, hasOwn: boolean) =>
  active && (active.id !== source.id || !hasOwn) ? active : null;

const MASS_ENTRY: Format[] = [
  { value: "printings", label: "TCGplayer Mass Entry, printings kept", extension: "txt" },
  { value: "any", label: "TCGplayer Mass Entry, any printing", extension: "txt" },
];

/** A checklist for the export dialog: every line, not what a search left showing. */
async function exportChecklist(node: AssetNode): Promise<Export> {
  const tiles = await lineContents({ select, execute }, await cardStore(), node.id, { by: "line" });
  const lines: AskedPattern[] = tiles.flatMap((t) =>
    t.buckets.map((b) => ({
      oracleId: t.oracleId,
      name: t.card.name,
      ...(b.printingId && { printingId: b.printingId }),
      ...(b.printing && { printing: b.printing }),
      ...(b.finish && { finish: b.finish }),
      attrs: b.attrs,
      qty: b.qty,
    })),
  );
  return {
    title: node.name,
    filenameBase: node.name,
    formats: MASS_ENTRY,
    render: (format) => massEntry(lines, { printings: format === "printings" }),
  };
}

/** A right-click add of the other binding: its bucket, and the count holding it where one does. */
interface Alt {
  kind: "card" | "printing";
  bucket: Bucket;
  held?: { card: Card; count: Count };
}

/**
 * Copies of a tile's display bucket itself among its counts: what its `−`
 * takes from and `→` moves. A Cards tile of only bound copies holds none.
 */
function heldExactly(t: Tile): number {
  const key = bucketKey(t.bucket);
  return t.buckets.filter((hb) => bucketKey(bucketAt(t, hb)) === key).reduce((n, hb) => n + hb.qty, 0);
}

/** The one bucket a tile stands for, whole; none when it covers several. */
function bucketOf(t: Tile): Bucket | null {
  return t.buckets.length === 1 ? bucketAt(t, t.buckets[0]) : null;
}

/** One of a tile's counts as the bucket it is. */
function bucketAt(t: Tile, b: Tile["buckets"][number]): Bucket {
  return {
    oracleId: t.oracleId,
    ...(b.printingId && { printingId: b.printingId }),
    ...(b.finish && { finish: b.finish }),
    attrs: b.attrs,
    ...(b.shownId && { shownId: b.shownId }),
  };
}

/**
 * A tile's buttons, which the target's type decides: a list pool takes the
 * bucket in or out (`+`, `×`); a checklist or place counts it (`−`, `+`);
 * and a place, from another place, takes a copy from it (`→`, `←`). They act
 * on the tile's display bucket, exactly, however many counts project into
 * it. In a sum, the one bucket's place is the source: copies are only in places.
 */
function TileControls({
  tile,
  source,
  own,
  active,
}: {
  tile: Tile;
  source: { id: string; type: AssetType };
  /** The viewed asset's own buttons. */
  own?: LabTarget | null;
  /** Active's, named, beside them. */
  active?: LabTarget | null;
}) {
  const place = tile.buckets.length === 1 ? tile.buckets[0].place : undefined;
  const from = place ? { id: place.id, type: "place" as const } : source;
  const theirs = activeFor(from, active, !!own);
  if (!own && !theirs) return null;
  const fromHas = heldExactly(tile);
  return (
    <span className="tile-controls">
      {theirs && (
        <BucketButtons
          bucket={tile.bucket}
          fromHas={fromHas}
          source={from}
          target={theirs}
          named
          className="tile-set tile-active"
        />
      )}
      {own && (
        <BucketButtons
          bucket={tile.bucket}
          fromHas={fromHas}
          source={from}
          target={own}
          className="tile-set"
        />
      )}
    </span>
  );
}

/**
 * The buttons for one bucket of a source, as the target's type decides —
 * on a tile: its display bucket.
 */
export function BucketButtons({
  bucket,
  fromHas,
  source,
  target,
  named = false,
  className,
}: {
  bucket: Bucket;
  /** Copies of `bucket` in the source: what `→` can move. */
  fromHas: number;
  source: { id: string; type: AssetType };
  target: LabTarget;
  /** Leads with the target's name: active's set, apart from the asset's own. */
  named?: boolean;
  className: string;
}) {
  const has = target.countOf(bucket);
  // Active is the bucket's own asset (`activeFor`): greyed, saying why.
  const itself = named && source.id === target.id;
  const why = itself ? `Already in ${target.name}` : undefined;
  // Between two places a copy moves; active as the bucket's own place keeps
  // the pair's shape, greyed, rather than turning into a stepper.
  const moving =
    source.type === "place" &&
    target.type === "place" &&
    (source.id !== target.id || itself);
  const buttons: { label: string; title: string; on: boolean; go: () => void }[] =
    moving
      ? [
          {
            label: "←",
            title: `Move one back from ${target.name}`,
            on: has > 0,
            go: () => target.move(source.id, bucket, "back"),
          },
          {
            label: "→",
            title: `Move one to ${target.name}`,
            on: fromHas > 0,
            go: () => target.move(source.id, bucket, "to"),
          },
        ]
      : target.type === "list pool"
        ? [
            has
              ? {
                  label: "×",
                  title: `Remove from ${target.name}`,
                  on: true,
                  go: () => target.step(bucket, -1),
                }
              : {
                  label: "+",
                  title: `Add to ${target.name}`,
                  on: true,
                  go: () => target.step(bucket, 1),
                },
          ]
        : [
            // Only while the target holds the bucket itself: absent, not greyed.
            ...(has > 0
              ? [
                  {
                    label: "−",
                    title: `One fewer in ${target.name}`,
                    on: true,
                    go: () => target.step(bucket, -1),
                  },
                ]
              : []),
            {
              label: "+",
              title: `One more in ${target.name}`,
              on: true,
              go: () => target.step(bucket, 1),
            },
          ];
  return (
    <span className={className} onClick={(e) => e.stopPropagation()}>
      {named && <span className="target-name" title={target.name}>{target.name}</span>}
      {/* Its own count is already on the tile or row. */}
      {target.type !== "list pool" && target.id !== source.id && bucket && (
        <span
          className="target-count"
          title={`${has} in ${target.name}`}
        >
          {has}
        </span>
      )}
      {buttons.map((b) => (
        // Title on the wrapper: a disabled button shows no tooltip.
        <span key={b.label} title={why ?? b.title}>
          <button disabled={itself || !b.on} onClick={b.go}>
            {b.label}
          </button>
        </span>
      ))}
    </span>
  );
}

/**
 * A place, checklist, decklist or deck of the new model, in the lab: one
 * tile per card (every copy of every printing counted together). A
 * decklist's zones show their checklists; a deck is drawn as the decklist it
 * builds, what it lacks dimmed. A checklist says whether it is exact, and
 * can be switched. Data comes from `lab.db` and the card store, so opening
 * one makes no requests but for images not yet on disk, paged as the pool
 * pages them.
 */
export function AssetView({
  node,
  selectedId,
  onSelect,
  onHoverCard,
  decklists = [],
  onSetList,
  onConvert,
  onExport,
  target,
  onSelectLines,
  behindShown = false,
  onBehind,
  renderBehind,
  refreshKey = 0,
  search,
  checklists = [],
  onSetChecks,
  selectedCounts = null,
  onRebucket,
  onSearched,
  targetRefusal,
  onTargetTile,
  onFind,
}: {
  /**
   * Whose counts the selection is, and which: a tile is outlined only in that
   * source's section, and only for its one count in its place — counts of one
   * printing differ by what no printing carries (bug 015).
   */
  selectedCounts?: { sourceId: string; counts: Count[] } | null;
  /** n of one bucket to another, in an asset: the pin. Absent, no pin. */
  onRebucket?: (assetId: string, from: Bucket, to: Bucket, n: number) => Promise<void>;
  /** The search as it changes, for the carousel to mark what matches. */
  onSearched?: (query: string) => void;
  /**
   * Right-click *Set as carousel target*: why this count cannot be where the
   * selected count's copies go — null, it can. Absent, no such item.
   */
  targetRefusal?: (bucket: Bucket, homeId: string) => string | null;
  /** Right-click *Find this card in…*, with the tile's place to move copies into. Absent, no such item. */
  onFind?: (card: Card, placeId: string | null) => void;
  /** Stage this count, drawn as `card`, as the selected count's target. */
  onTargetTile?: (bucket: Bucket, card: Card, homeId: string) => void;
  /** Every checklist in the tree, for a collection's *Checks*. */
  checklists?: AssetNode[];
  /** Points a collection at its goal, or none. Absent, *Checks* is read-only. */
  onSetChecks?: (collection: AssetNode, checklistId: string | null) => Promise<void>;
  /** The asset drawn: for a filtered one, the end of its chain of bases. */
  node: AssetNode;
  /**
   * A filtered asset open, drawing `node` narrowed
   * (docs/inventory/asset-tree.md → *Filtered assets*): its own search,
   * kept by `keep`, within its bases' (`within`). Named as itself; its
   * buttons are `node`'s.
   */
  search?: { asset: AssetNode; base: AssetNode; within: string; keep: KeepSearch };
  selectedId: string | null;
  onSelect: (card: Card) => void;
  onHoverCard?: (card: Card | null) => void;
  /** Every decklist in the tree, for a deck's *Builds*. */
  decklists?: AssetNode[];
  /** Points a deck at another decklist. Absent, *Builds* is read-only. */
  onSetList?: (deck: AssetNode, decklistId: string) => Promise<void>;
  /** Changes the asset's type: here, a checklist exact or not. */
  onConvert?: (node: AssetNode, to: AssetType) => Promise<void>;
  /** Opens the export dialog: here, a checklist as TCGplayer Mass Entry. */
  onExport?: (e: Export) => void;
  /**
   * The lab's target, which a tile's buttons act on — this view is the
   * source, and hands over the bucket a tile stands for. Absent, no buttons.
   */
  target?: LabTarget;
  /**
   * A tile chosen: which asset's lines it is, for the detail's buckets —
   * or, `missing` from a deck's zone, the zone to fill.
   */
  onSelectLines?: (
    source: { id: string; type: AssetType },
    oracleId: string,
    missing: boolean,
    /** The counts the tile is, each with its place: none for a missing card. */
    counts: Count[],
  ) => void;
  /** All Magic drawn behind the asset, dimmed: a place, checklist or pool. */
  behindShown?: boolean;
  onBehind?: (on: boolean) => void;
  /** The pool panel, drawing All Magic with the asset in front. */
  renderBehind?: (behind: Behind) => ReactNode;
  /** Bumped by an edit to the target — here or in All Magic — to read again. */
  refreshKey?: number;
}) {
  const [sections, setSections] = useState<Section[] | null>(null);
  const [list, setList] = useState<DeckList | null>(null);
  // Bumped by an edit made here, to read the asset again.
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pulling, setPulling] = useState(false);
  // A deck whose decklist no longer exists: drawn from its places instead.
  const [lost, setLost] = useState(false);
  // A tile's right-click menu: where, and for which count.
  // A tile's right-click menu: where, for which card, and its one count where it is one.
  const [tileMenu, setTileMenu] = useState<{
    x: number;
    y: number;
    card: Card;
    /** The tile's place: what *Find* moves copies into. */
    placeId: string | null;
    count?: { bucket: Bucket; homeId: string };
    /** The other binding's add, by grain: *Add as card*, *Add as printing*, or *Select…* where held. */
    alts: Alt[];
    source?: { id: string; type: AssetType; name: string };
  } | null>(null);
  const closeTileMenu = useCallback(() => setTileMenu(null), []);
  const [shown, setShown] = useState<Record<string, number>>({});
  // The search, kept as the pool panel keeps its own, under the same key: it
  // carries over when All Magic is drawn behind.
  const stateKey = `asset:${search?.asset.id ?? node.id}`;
  const saved = search?.keep.saved;
  const [filter, setFilter] = useRetained<CardFilter>(stateKey, "filter", saved ? { query: saved.query, ...saved.filters } : {});
  // The goal: the collection's own, stored — a filtered one's, not its base's.
  // Whether it is drawn is the view's, kept as the search is.
  const owner = search?.asset ?? node;
  const hasGoal = isA(owner.type, "collection") && owner.type !== "deck";
  const goalId = hasGoal ? owner.checks : undefined;
  const [goalShown, setGoalShown] = useRetained(stateKey, "goalShown", false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const goalName = checklists.find((c) => c.id === goalId)?.name ?? "the goal";
  const [showFilters, setShowFilters] = useRetained(stateKey, "showFilters", false);
  // The sort, too: the same fields All Magic behind reads, so both layers keep one order.
  const [sort, setSort] = useRetained<SortKey>(stateKey, "sort", DEFAULT_SORT);
  const [sortFlipped, setSortFlipped] = useRetained(stateKey, "sortFlipped", false);
  // The grain, shared with the pool panel drawing All Magic behind: one value
  // for both toolbars. A place or a sum draws at any of the three; a
  // checklist or a list pool a tile a count always, a deck by zone.
  const [grain, setGrain] = useRetained<ViewGrain>(stateKey, "grain", "cards");
  const offersFull = node.type === "place" || node.type === "sum";
  const tileGrain: TileGrain = !offersFull ? "card" : grain === "full" ? "line" : grain === "printings" ? "printing" : "card";
  const activeFilters = countActiveFilters(filter);
  const ownQuery = toScryfallQuery(filter).trim();
  const query = search?.within ? withinQuery(search.within, ownQuery) : ownQuery;
  // Half-typed: said, and the last answer kept.
  const [queryError, setQueryError] = useState<string | null>(null);
  const [front, setFront] = useState<Record<ViewGrain, Tile[]> | null>(null);

  // A refresh is not a reopen (bug 006): reset only when the asset changes;
  // an edit reads it again and swaps the new in over the old, keeping the
  // scroll and *Show more* where they were.
  // All Magic drawn behind: the pool panel draws the wall, this view only its own tiles.
  const canBehind = behindable(node.type);
  const behindNow = canBehind && behindShown && !!renderBehind;
  const opened = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    const asset = `${node.id}:${node.type}`;
    if (opened.current !== asset) {
      opened.current = asset;
      setSections(null);
      setError(null);
      setLost(false);
      setShown({});
    }
    // Hidden behind All Magic, the view runs no search: the search is shared
    // with the pool panel drawing, and a request a keystroke for a view not
    // seen is the Scryfall rule broken. Back alone, it runs once, as it is.
    if (behindNow) return;
    (async (): Promise<Section[]> => {
      const lab = { select, execute };
      const store = await cardStore();
      // `in:<set>` fetches its set first, so it answers complete. A typo is
      // one request, once: the refusal is remembered.
      const [refused] = await fillInSets(query);
      if (refused) throw new QueryError(refused.message, 0);
      setList(node.type === "deck" ? await deckList(lab, node.id) : null);
      if (
        node.type === "place" ||
        node.type === "checklist" ||
        node.type === "exact checklist"
      )
        return [
          {
            // A checklist a tile per line: its lines overlap, a card's total says nothing.
            tiles: await lineContents(lab, store, node.id, {
              by: node.type === "place" ? tileGrain : "line",
              query,
            }),
            atLeast: node.type === "checklist",
            source: { id: node.id, type: node.type, name: node.name },
          },
        ];
      if (node.type === "sum")
        return [
          {
            tiles: await sumContents(lab, store, node.id, { by: tileGrain, query }),
            source: { id: node.id, type: node.type, name: node.name },
          },
        ];
      if (node.type === "list pool")
        return [
          {
            tiles: await memberContents(lab, store, node.id, { query }),
            members: true,
            source: { id: node.id, type: node.type, name: node.name },
          },
        ];
      // A deck is drawn as the decklist it builds, missing copies dimmed.
      const built =
        node.type === "deck" ? await builtContents(lab, store, node.id) : null;
      if (node.type === "deck") setLost(!built);
      const zones: (ZoneContents &
        Partial<Pick<BuiltZone, "asked" | "held" | "exact">>)[] =
        built ?? (await deckContents(lab, store, node.id, undefined, true));
      const own = node.path.join("/");
      return zones.map((z) => {
        const at = z.target?.path.join("/");
        return {
          zone: z.zone,
          // A deck missing a zone its decklist has: everything there is missing.
          broken: !z.target && z.asked === undefined,
          ...(z.asked !== undefined && {
            built: { asked: z.asked, held: z.held ?? 0, exact: !!z.exact },
          }),
          atLeast: z.target?.type === "checklist",
          ...(z.target && { source: { id: z.target.id, type: z.target.type, name: z.target.path[z.target.path.length - 1] ?? z.zone } }),
          ...(at !== undefined &&
            at !== `${own}/${z.zone}` && { elsewhere: `/${at}` }),
          tiles: z.tiles,
        };
      });
    })()
      .then((s) => {
        if (!live) return;
        setSections(s);
        setError(null);
        setQueryError(null);
      })
      .catch((e) => {
        if (!live) return;
        if (e instanceof QueryError) setQueryError(e.message);
        else setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
    // The path as text: a reloaded tree hands over new arrays for the same path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, node.type, node.path.join("/"), version, refreshKey, query, behindNow, tileGrain]);

  // In front of All Magic: the asset's tiles at each grain, unsearched — the
  // search goes to Scryfall, and a tile shows where its card turns up.
  useEffect(() => {
    if (!behindShown || !behindable(node.type)) return setFront(null);
    let live = true;
    (async () => {
      const lab = { select, execute };
      const store = await cardStore();
      const at = (by: TileGrain) =>
        node.type === "sum"
          ? sumContents(lab, store, node.id, { by })
          : node.type === "list pool"
            ? memberContents(lab, store, node.id, { by })
            : lineContents(lab, store, node.id, { by });
      if (drawnByLine(node.type)) {
        const lines = await at("line");
        if (live) setFront({ cards: lines, printings: lines, full: lines });
        return;
      }
      const [cards, printings, full] = await Promise.all([at("card"), at("printing"), at("line")]);
      if (live) setFront({ cards, printings, full });
    })().catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [node.id, node.type, behindShown, version, refreshKey]);

  /**
   * Checked against its goal, searched as the view is: by its own search,
   * or — All Magic behind — by the panel's, which it tells us as it changes.
   * Against all it holds, so a held card never reads as lacking for being
   * off the page. Progress shows whether or not the goal is drawn.
   */
  const [behindQuery, setBehindQuery] = useState<string | null>(null);
  const behindOn = behindable(node.type) && behindShown && !!renderBehind;
  const goalQuery = behindOn ? (behindQuery ?? query) : query;
  // The view's search, for the carousel's marks: All Magic behind reports its own.
  useEffect(() => {
    if (!behindOn) onSearched?.(query ?? "");
  }, [behindOn, query, onSearched]);
  const heldTiles = behindOn ? front?.cards : sections?.length === 1 ? sections[0].tiles : undefined;
  useEffect(() => {
    if (!goalId || !heldTiles) return setChecked(null);
    let live = true;
    void cardStore()
      .then((store) => checkedContents({ select, execute }, store, goalId, heldTiles, { query: goalQuery }))
      .then((c) => live && setChecked(c))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalId, goalQuery, heldTiles]);

  /**
   * What the wall draws. With the goal drawn, the collection's one wall
   * splits: what the goal lists first — held, short, over, or lacking and
   * drawn for the goal alone — then, past a rule, the rest
   * (docs/inventory/asset-tree.md → *Sources and targets*).
   */
  const drawnSections: Section[] | null =
    sections && goalShown && checked && sections.length === 1 && !sections[0].zone
      ? (() => {
          const [s] = sections;
          const listed = s.tiles.filter((t) => checked.need.has(t.oracleId));
          const rest = s.tiles.filter((t) => !checked.need.has(t.oracleId));
          const goal: Section = {
            ...s,
            heading: { key: "goal", label: goalName, tally: `${checked.held} / ${checked.asked}` },
            tiles: [...listed, ...checked.lacking],
          };
          if (!rest.length) return [goal];
          const others: Section = {
            ...s,
            heading: {
              key: "rest",
              label: checked.exact ? `Not on ${goalName}: over` : `Not on ${goalName}`,
              tally: String(rest.reduce((n, t) => n + t.count, 0)),
              rest: true,
            },
            tiles: rest,
          };
          return [goal, others];
        })()
      : sections;
  const all = sections?.flatMap((s) => s.tiles) ?? [];
  /** Copies held of each card, whatever grain a tile is drawn at: what the goal is checked against. */
  const heldOf = new Map<string, number>();
  for (const t of all) heldOf.set(t.oracleId, (heldOf.get(t.oracleId) ?? 0) + t.count);
  const copies = all.reduce((n, t) => n + t.count, 0);
  const standIns = all.filter((t) => t.standIn).length;
  const isChecklist =
    node.type === "checklist" ||
    node.type === "exact checklist" ||
    node.type === "decklist";

  /**
   * What it costs, at least, to buy what a checklist asks: each line at its
   * cheapest printing (src/lib/price.ts). Print runs the store lacks are
   * pulled while the view is open, batch by batch, the figure an upper bound
   * ("≤") until they are all in.
   */
  const asked: AskedLine[] = isChecklist
    ? (sections ?? []).filter((s) => s.zone !== "maybe").flatMap((s) => s.tiles).flatMap((t) => t.buckets.map((b) => ({ oracleId: t.oracleId, ...(b.printingId && { printingId: b.printingId }), ...(b.finish && { finish: b.finish }), qty: b.qty })))
    : [];
  const askedCards = [...new Set(asked.map((l) => l.oracleId))].sort().join(",");
  const [runsIn, setRunsIn] = useState<{ cards: string; done: boolean; batches: number }>({ cards: "", done: false, batches: 0 });
  useEffect(() => {
    if (!askedCards) return;
    let live = true;
    setRunsIn({ cards: askedCards, done: false, batches: 0 });
    void ensurePrintRuns(askedCards.split(","), {
      stop: () => !live,
      onBatch: () => live && setRunsIn((r) => ({ ...r, batches: r.batches + 1 })),
    })
      .then(({ done }) => live && setRunsIn((r) => ({ ...r, done })))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [askedCards]);
  const [price, setPrice] = useState<(MinimumPrice & { exact: boolean }) | null>(null);
  const askedKey = JSON.stringify(asked);
  useEffect(() => {
    if (!asked.length) {
      setPrice(null);
      return;
    }
    let live = true;
    const exact = runsIn.cards === askedCards && runsIn.done;
    void cardStore()
      .then((store) => storedPricing(store, askedCards.split(",")))
      .then((ps) => live && setPrice({ ...minimumPrice(asked, ps), exact }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedKey, runsIn]);
  const built =
    sections?.every((s) => s.built) && sections.length > 0
      ? sections.reduce(
          (b, s) => ({
            asked: b.asked + s.built!.asked,
            held: b.held + s.built!.held,
          }),
          { asked: 0, held: 0 },
        )
      : null;

  /** One tile: on the asset's own wall, or in All Magic's place in front of it. */
  /**
   * How a tile misses the goal, when the goal is drawn: short or over, or
   * — a tile drawn for the goal alone — lacking, none held.
   */
  /**
   * `held/asked` on a card the goal lists and is not met; null otherwise —
   * one it does not list is said by its section, not its badge.
   */
  const goalBadge = (t: Tile): string | null => {
    const need = checked?.need.get(t.oracleId);
    if (need === undefined || !goalMiss(t)) return null;
    return `${lackingGoal(t) ? 0 : (heldOf.get(t.oracleId) ?? t.count)}/${need}`;
  };
  /** A tile drawn for the goal alone: it asks, and none is held. */
  const lackingGoal = (t: Tile) => t.state === "missing" && goalShown && !!checked;
  const goalMiss = (t: Tile): "short" | "over" | "lacking" | null => {
    if (!goalShown || !checked) return null;
    if (t.state === "missing") return "lacking";
    // The card's copies, not this tile's: at printing grain a tile is one printing's.
    return missesGoal(checked, t.oracleId, heldOf.get(t.oracleId) ?? t.count);
  };
  const goalWords = (t: Tile) => {
    const need = checked?.need.get(t.oracleId);
    switch (goalMiss(t)) {
      case "lacking":
        return `${goalName} asks for ${t.count}; none here`;
      case "short":
        return `${goalName} asks for ${need}; ${t.count} here`;
      case "over":
        return need === undefined ? `Not on ${goalName}, which is exact` : `${goalName} asks for exactly ${need}; ${t.count} here`;
      default:
        return null;
    }
  };

  /**
   * Where a tile's one count can be changed: its asset, or in a sum the
   * place holding it. Null for a tile of several counts, one the asset
   * lacks, or with nothing to change it through — no Set, no pin.
   */
  const home = (t: Tile, s: Section) => {
    const b = bucketOf(t);
    if (!b || !s.source || t.state === "missing" || !onRebucket) return null;
    const place = t.buckets[0].place;
    return { b, id: place?.id ?? s.source.id, type: place ? ("place" as const) : s.source.type };
  };
  /**
   * A tile's right-click adds of the other binding, by grain
   * (docs/inventory/buckets.md → *A tile is one bucket at its grain*): none
   * at Cards; the card at Printings; the card and the printing at Full
   * detail. Each the **bare** bucket, into the place itself; where the place
   * holds it already, selecting its count instead. Not the tile's own bucket.
   */
  const altsOf = (t: Tile, s: Section): Alt[] => {
    const source = s.source;
    if (!source || source.type !== "place" || t.state === "missing" || tileGrain === "card") return [];
    const card: Bucket = { oracleId: t.oracleId };
    const printing: Bucket = { oracleId: t.oracleId, printingId: t.bucket.printingId ?? t.card.id };
    const wanted: [Alt["kind"], Bucket][] = tileGrain === "printing" ? [["card", card]] : [["card", card], ["printing", printing]];
    return wanted
      .filter(([, b]) => bucketKey(b) !== bucketKey(t.bucket))
      .map(([kind, bucket]) => {
        const key = bucketKey(bucket);
        for (const other of s.tiles)
          for (const hb of other.buckets)
            if (bucketKey(bucketAt(other, hb)) === key)
              return { kind, bucket, held: { card: other.card, count: { bucket, homeId: hb.place?.id ?? source.id } } };
        return { kind, bucket };
      });
  };
  /** The counts a tile is, each with its place: none for a missing card, or outside a source. */
  const countsOf = (t: Tile, s: Section): Count[] =>
    !s.source || t.state === "missing"
      ? []
      : t.buckets.map((hb) => ({ bucket: bucketAt(t, hb), homeId: hb.place?.id ?? s.source!.id }));
  /**
   * Each of a tile's counts with its place, and their binding where they
   * share one: what the pin shows and toggles, all together. At Printings
   * and Full detail they always share it — a printing's tile is all bound,
   * a card's free tile all free; at Cards a tile may mix them, and has no pin.
   */
  const pinOf = (t: Tile, s: Section) => {
    if (!s.source || t.state === "missing" || !onRebucket || !t.buckets.length) return null;
    const source = s.source;
    const homes = countsOf(t, s);
    const counts = t.buckets.map((hb, i) => ({
      b: homes[i].bucket,
      id: homes[i].homeId,
      type: hb.place ? ("place" as const) : source.type,
      qty: hb.qty,
    }));
    const bound = counts.every((c) => c.b.printingId);
    if (!bound && counts.some((c) => c.b.printingId)) return null;
    return { counts, bound };
  };

  const drawTile = (t: Tile, s: Section) => {
    const h = home(t, s);
    // The tile keeps its printing while the carousel previews: only Set changes it.
    // Selected when it holds one of the selected counts, at any grain (bug 018);
    // a missing card has none, and is its card. No selected id: All Magic's
    // tile is the selection, never this one (bug 012).
    const counts = countsOf(t, s);
    const picked = !selectedCounts
      ? selectedId === t.card.id
      : selectedId !== null &&
        s.source?.id === selectedCounts.sourceId &&
        (selectedCounts.counts.length ? holdsSelected(counts, selectedCounts.counts) : selectedId === t.card.id);
    const pin = pinOf(t, s);
    return (
    <div
      // What the tile is at its grain (bug 017), and in a deck its state: a held
      // and a missing tile of one line are two. Prefixed, never an All Magic
      // candidate's key when drawn among them.
      key={`tile:${t.key}:${t.state ?? ""}`}
      className={[
        "card-tile",
        picked && "selected",
        t.standIn && "stand-in",
        t.state === "missing" && "dim",
        t.state === "missing" && "lacking",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={() => {
        onSelect(t.card);
        if (s.source) onSelectLines?.(s.source, t.oracleId, t.state === "missing", counts);
      }}
      onContextMenu={(e) => {
        const alts = altsOf(t, s);
        if (!onFind && !(h && targetRefusal) && !alts.length) return;
        e.preventDefault();
        setTileMenu({
          x: e.clientX,
          y: e.clientY,
          card: t.card,
          placeId: h?.id ?? s.source?.id ?? null,
          ...(h && { count: { bucket: h.b, homeId: h.id } }),
          alts,
          ...(s.source && { source: s.source }),
        });
      }}
      onMouseEnter={() => onHoverCard?.(t.card)}
      onMouseLeave={() => onHoverCard?.(null)}
      title={[
        t.card.name,
        t.state === "missing" && !goalMiss(t) && `${t.count} on the list, not in this deck`,
        t.state === "extra" && `${t.count} in this deck, not on the list`,
        goalMiss(t) && goalWords(t),
        ...(t.state === "missing"
          ? []
          : t.buckets.map((b) => describe(b, s.members))),
        t.standIn && "No printing recorded: shown as suggested",
      ]
        .filter(Boolean)
        .join("\n")}
    >
      <CardImage card={t.card} size="small" />
      {pin && (
        <button
          className={["tile-pin", pin.bound ? "bound" : "free", pin.bound !== bindsByDefault(pin.counts[0].type) && "exception"]
            .filter(Boolean)
            .join(" ")}
          title={
            (pin.bound ? "Bound to its printing: click to free" : "Free, any printing: click to bind to the one shown") +
            (pin.counts.length > 1 ? ` all ${pin.counts.length} counts` : " it")
          }
          onClick={async (e) => {
            e.stopPropagation();
            // Each count in turn: not one transaction (TODO, *Move transactions*),
            // so a refusal stops, says so, and a second click finishes the rest.
            // Selected, the selection follows its counts as they are re-keyed: the
            // outline and the card panel's editor stay on them (bug 018).
            const now: Count[] = pin.counts.map((c) => ({ bucket: c.b, homeId: c.id }));
            const follow = () => picked && s.source && onSelectLines?.(s.source, t.oracleId, false, now);
            for (const [i, c] of pin.counts.entries()) {
              const to = rebound(c.b, t.card.id);
              try {
                await onRebucket!(c.id, c.b, to, c.qty);
              } catch (err) {
                const why = err instanceof Error ? err.message : String(err);
                setError(i ? `Changed ${i} of ${pin.counts.length} counts, then: ${why}` : why);
                follow();
                return;
              }
              now[i] = { bucket: to, homeId: c.id };
            }
            follow();
          }}
        >
          📌
        </button>
      )}
      {!s.members && (
        <span className={`qty-badge ${goalBadge(t) ? "goal-unmet" : ""}`}>
          {/* The goal drawn: a card it lists and is not met says how far off. */}
          {goalBadge(t) ?? bounds(t, s.atLeast)}
        </span>
      )}
      {s.source && (
        <TileControls
          tile={t}
          source={s.source}
          // A deck's place missing a card holds none of it to step; a card
          // the goal asks for and none is held of can be added, from nothing.
          own={
            editsItself(s.source.type) && (lackingGoal(t) || !(s.source.type === "place" && t.state === "missing"))
              ? selfTarget(s.source, () => (lackingGoal(t) ? 0 : heldExactly(t)))
              : null
          }
          active={t.state === "missing" ? null : target}
        />
      )}
      {t.standIn && <span className="stand-in-badge">stand-in</span>}
    </div>
    );
  };

  // A place, checklist or pool: one wall of its own lines, which a search
  // narrows locally and All Magic can be drawn behind.
  const flat =
    node.type === "place" ||
    node.type === "sum" ||
    node.type === "checklist" ||
    node.type === "exact checklist" ||
    node.type === "list pool";
  // The asset's tiles in front of All Magic, as a section says how to draw them.
  const frontSection: Section = {
    source: { id: node.id, type: node.type, name: node.name },
    atLeast: node.type === "checklist",
    members: node.type === "list pool",
    tiles: [],
  };

  const header = (
    <div className="toolbar">
      <h1>{search?.asset.name ?? node.name}</h1>
        {search ? (
          <span className="asset-view-path">
            /{search.asset.path.join("/")} · search of /{search.base.path.join("/")}
          </span>
        ) : (
        <span className="asset-view-path">
          {/* One kind to the eye: the toggle says whether it is exact. */}/
          {node.path.join("/")} ·{" "}
          {node.type === "exact checklist"
            ? "checklist"
            : node.type === "sum"
              ? "collection"
              : node.type}
        </span>
        )}
        {(node.type === "checklist" || node.type === "exact checklist") && (
          <div
            className="segmented"
            role="radiogroup"
            aria-label="What the counts ask for"
          >
            {(
              [
                [
                  "checklist",
                  "At least",
                  "Each count is a minimum; anything else may be there too",
                ],
                [
                  "exact checklist",
                  "Exactly",
                  "Each count is exact, and nothing unlisted may be there",
                ],
              ] as const
            ).map(([type, label, title]) => (
              <button
                key={type}
                role="radio"
                aria-checked={node.type === type}
                className={node.type === type ? "on" : ""}
                disabled={!onConvert}
                title={title}
                onClick={() =>
                  node.type !== type && void onConvert?.(node, type)
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {(node.type === "checklist" || node.type === "exact checklist") && onExport && (
          <button
            className="ghost"
            title="The checklist as text, for TCGplayer's Mass Entry"
            onClick={() =>
              void exportChecklist(node)
                .then(onExport)
                .catch((e) => setError(e instanceof Error ? e.message : String(e)))
            }
          >
            Export…
          </button>
        )}
        {node.type === "decklist" && (
          <PrintingsMenu
            node={node}
            onChanged={() => setVersion((v) => v + 1)}
            onError={setError}
          />
        )}
        {node.type === "deck" && list && (
          <button className="ghost" title="Pull what the deck lacks from a collection" onClick={() => setPulling(true)}>
            Pull…
          </button>
        )}
        {pulling && (
          <PullSheet deck={node} onClose={() => setPulling(false)} onChanged={() => setVersion((v) => v + 1)} />
        )}
        {node.type === "deck" && (
          <label className="asset-builds" title="The decklist this deck builds">
            Builds
            <select
              value={list?.id ?? (list ? "by-name" : "")}
              disabled={!onSetList}
              onChange={async (e) => {
                if (e.target.value === "by-name" || e.target.value === "")
                  return;
                await onSetList?.(node, e.target.value);
                setVersion((v) => v + 1);
              }}
            >
              {!list && <option value="">(no longer exists)</option>}
              {list?.byName && (
                <option value="by-name">&amp;/{list.path.join("/")}</option>
              )}
              {decklists.map((d) => (
                <option key={d.id} value={d.id}>
                  /{d.path.join("/")}
                </option>
              ))}
            </select>
          </label>
        )}
        {hasGoal && (
          <label className="asset-builds" title="The checklist this is checked against: its goal">
            Checks
            <select
              value={goalId ?? (goalId === null ? "broken" : "")}
              disabled={!onSetChecks}
              onChange={async (e) => {
                if (e.target.value === "broken") return;
                await onSetChecks?.(owner, e.target.value || null);
              }}
            >
              <option value="">(nothing)</option>
              {goalId === null && <option value="broken">(no longer exists)</option>}
              {checklists.map((c) => (
                <option key={c.id} value={c.id}>
                  /{c.path.join("/")}
                </option>
              ))}
            </select>
          </label>
        )}
    </div>
  );

  // A tile's right-click menu, in either layout: alone, or All Magic behind (bug 015).
  const tileMenuEl = tileMenu ? (
    <ContextMenu x={tileMenu.x} y={tileMenu.y} onClose={closeTileMenu}>
      {tileMenu.source &&
        tileMenu.alts.map(({ kind, bucket, held }) => {
          const source = tileMenu.source!;
          return (
            <button
              key={kind}
              role="menuitem"
              title={
                held
                  ? `${source.name} has the ${kind} already: select its count`
                  : kind === "card"
                    ? `Add one to ${source.name}, any printing`
                    : `Add one to ${source.name}, this printing, nothing else said`
              }
              onClick={() => {
                if (held) {
                  onSelect(held.card);
                  onSelectLines?.(source, bucket.oracleId, false, [held.count]);
                } else selfTarget(source, () => 0).step(bucket, 1);
                setTileMenu(null);
              }}
            >
              {held ? `Select ${kind}` : `Add as ${kind}`}
            </button>
          );
        })}
      {onFind && (
        <button
          role="menuitem"
          onClick={() => {
            onFind(tileMenu.card, tileMenu.placeId);
            setTileMenu(null);
          }}
        >
          Find this card in…
        </button>
      )}
      {tileMenu.count &&
        targetRefusal &&
        (() => {
          const { bucket, homeId } = tileMenu.count;
          const why = targetRefusal(bucket, homeId);
          return (
            <span
              className={why ? "hint-wrap" : undefined}
              title={why ?? "The selected count's copies go here: choose how many, then Set"}
            >
              <button
                role="menuitem"
                disabled={!!why}
                onClick={() => {
                  onTargetTile?.(bucket, tileMenu.card, homeId);
                  setTileMenu(null);
                }}
              >
                Set as carousel target
              </button>
            </span>
          );
        })()}
    </ContextMenu>
  ) : null;

  if (behindNow && front)
    return (
      <div className="pool asset-view">
        {header}
        {renderBehind!({
          name: node.name,
          present: new Set(front.cards.map((t) => t.oracleId)),
          offersFull,
          tilesAt: (at) => {
            const m = new Map<string, ReactNode[]>();
            for (const t of front[at]) {
              const k =
                at === "cards"
                  ? t.oracleId
                  : `${t.oracleId}|${t.buckets[0]?.printingId ?? ""}`;
              m.set(k, [...(m.get(k) ?? []), drawTile(t, frontSection)]);
            }
            return m;
          },
          onHide: () => onBehind?.(false),
          onSearch: setBehindQuery,
          // The goal is the collection's, drawn behind as in front.
          ...(hasGoal && {
            goal: {
              name: goalId ? goalName : null,
              shown: goalShown,
              onShown: setGoalShown,
              need: (oracleId: string) => checked?.need.get(oracleId),
              tally: checked ? `${checked.held} / ${checked.asked}` : "",
              // What it lists, searched: a card held as the collection draws
              // it, one lacking as the goal does.
              cards: checked
                ? [...checked.need.keys()].map(
                    (id) => front.cards.find((t) => t.oracleId === id)?.card ?? checked.lacking.find((t) => t.oracleId === id)!.card,
                  )
                : [],
            },
          }),
        })}
        {tileMenuEl}
      </div>
    );

  return (
    <div className="pool asset-view">
      {header}

      {flat && (
        <>
          <div className="toolbar">
            <input
              className="search-input"
              placeholder={`Search ${node.name} — t:creature c:r mv<=3`}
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
            {search && (
              <SearchKeeper
                keep={search.keep}
                kept={splitSearch(filter)}
                onRevert={(s) => setFilter({ query: s.query, ...s.filters })}
              />
            )}
            {offersFull && (
              // Shared with the pool panel's when All Magic is behind: one grain.
              <div className="segmented">
                {(
                  [
                    ["cards", "Cards", "One tile per card"],
                    ["printings", "Printings", "One tile per printing"],
                    ["full", "Full detail", "One tile per count: finish, attributes and binding apart"],
                  ] as const
                ).map(([g, label, title]) => (
                  <button key={g} className={grain === g ? "on" : ""} onClick={() => setGrain(g)} title={title}>
                    {label}
                  </button>
                ))}
              </div>
            )}
            <label className="toggle" title={`Order ${node.name}`}>
              Sort
              {/* Alone, no Scryfall stream: every sort, quantity too. */}
              <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
                {availableSorts(false).map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </select>
              <button
                className="ghost"
                onClick={() => setSortFlipped((f) => !f)}
                title={`${direction(sort, sortFlipped) === "asc" ? "Ascending" : "Descending"} — click to reverse`}
              >
                {direction(sort, sortFlipped) === "asc" ? "↑" : "↓"}
              </button>
            </label>
            {canBehind && onBehind && renderBehind && (
              <label
                className="toggle"
                title={`Also draw All Magic, dimmed, around ${node.name}: paged from Scryfall as All Magic is`}
              >
                <input
                  type="checkbox"
                  checked={false}
                  onChange={() => onBehind(true)}
                />
                Show not in {node.name}
              </label>
            )}
            {hasGoal && (
              <label
                className="toggle"
                title={
                  goalId
                    ? `Draw ${goalName} against it: short or over outlined, what it lacks behind, dimmed`
                    : "No goal to draw: choose one in Checks"
                }
              >
                <input
                  type="checkbox"
                  checked={goalShown && !!goalId}
                  disabled={!goalId}
                  onChange={(e) => setGoalShown(e.target.checked)}
                />
                Show goal
              </label>
            )}
          </div>
          {showFilters && <CardFilters filter={filter} onChange={setFilter} />}
          {queryError && <div className="status error">{queryError}</div>}
        </>
      )}

      {sections && (
        <div className="stats">
          {built && (
            <div
              className="stat"
              title="Copies the decklist asks for that this deck holds"
            >
              <span className="label">Built</span>
              <span className="value">
                {built.held} / {built.asked}
              </span>
            </div>
          )}
          {checked && (
            <div
              className="stat"
              title={`Copies ${goalName} asks for that this holds${query ? ", among those searched" : ""}`}
            >
              <span className="label">Goal</span>
              <span className="value">
                {checked.held} / {checked.asked}
              </span>
            </div>
          )}
          {/* As the pool says them: every copy, then distinct cards — a
              decklist's 100 counts its seven Islands seven times. */}
          {node.type === "list pool" ? (
            <div
              className="stat"
              title="Members: a card with no printing, or a printing"
            >
              <span className="label">Members</span>
              <span className="value">{copies}</span>
            </div>
          ) : (
            <div
              className="stat"
              title={isChecklist ? "Copies asked for" : "Copies held"}
            >
              <span className="label">Cards</span>
              <span className="value">{copies}</span>
            </div>
          )}
          <div className="stat" title="Distinct cards">
            <span className="label">Unique</span>
            <span className="value">{all.length}</span>
          </div>
          {price && (
            <div
              className="stat"
              title={[
                "The least it costs to buy, by Scryfall's prices: each line at its cheapest printing that fills it",
                price.exact ? "" : "Still fetching print runs: a cheaper printing may yet turn up",
                price.unpriced ? `${price.unpriced} lines without a price, left out` : "",
              ]
                .filter(Boolean)
                .join(". ")}
            >
              <span className="label">Price</span>
              <span className="value">
                {price.exact ? "" : "≤ "}${price.total.toFixed(2)}
                {price.unpriced > 0 && <span className="hint"> +{price.unpriced} unpriced</span>}
              </span>
            </div>
          )}
          {standIns > 0 && (
            <div
              className="stat"
              title="Cards whose printing was not recorded: the image is Scryfall's pick"
            >
              <span className="label">Stand-ins</span>
              <span className="value">{standIns}</span>
            </div>
          )}
        </div>
      )}

      {error && <div className="status error">{error}</div>}
      {lost && (
        <div className="status error">
          The decklist this deck builds no longer exists: showing what it holds.
        </div>
      )}

      <div className="scroll">
        {!sections && !error && <div className="empty">Loading…</div>}
        {sections?.length === 0 && <div className="empty">No zones.</div>}
        {drawnSections?.map((unsorted) => {
          // A flat wall in the view's sort; a deck or decklist keeps its own order.
          const s = flat ? { ...unsorted, tiles: sortTiles(unsorted.tiles, sort, sortFlipped) } : unsorted;
          const key = s.heading?.key ?? s.zone ?? "";
          const limit = shown[key] ?? PAGE;
          return (
            <section key={key} className={`asset-section ${s.heading?.rest ? "goal-rest" : ""}`}>
              {s.heading && (
                <h2 className="asset-zone">
                  {s.heading.label}
                  <span className="asset-zone-count">{s.heading.tally}</span>
                </h2>
              )}
              {s.zone && (
                <h2 className="asset-zone">
                  {ZONE_LABEL[s.zone] ?? s.zone}
                  <span className="asset-zone-count">
                    {s.built
                      ? `${s.built.held} / ${s.built.asked}`
                      : s.tiles.reduce((n, t) => n + t.count, 0)}
                  </span>
                  {s.elsewhere && (
                    <span className="asset-zone-where">{s.elsewhere}</span>
                  )}
                  {s.broken && (
                    <span className="asset-zone-where missing">
                      names nothing
                    </span>
                  )}
                </h2>
              )}
              {s.tiles.length === 0 && !s.broken && (
                <div className="empty">Empty.</div>
              )}
              {groups(s, limit).map((g) => (
                <div key={g.category ?? ""}>
                  {g.category && (
                    <h3
                      className={`asset-category ${g.category === "Extra" && s.built?.exact ? "over" : ""}`}
                      title={
                        g.category !== "Extra"
                          ? undefined
                          : s.built?.exact
                            ? "More than this zone allows: it is exact"
                            : "More than this zone asks for: it asks for at least its counts"
                      }
                    >
                      {g.category === "Extra" && s.built?.exact
                        ? "Extra — over the list"
                        : g.category}
                      <span className="asset-zone-count">{g.count}</span>
                    </h3>
                  )}
                  <div className="card-grid">
                    {g.tiles.map((t) => drawTile(t, s))}
                  </div>
                </div>
              ))}
              {s.tiles.length > limit && (
                <div style={{ padding: "12px 0", textAlign: "center" }}>
                  <button
                    onClick={() =>
                      setShown((m) => ({ ...m, [key]: limit + PAGE }))
                    }
                  >
                    Show more ({s.tiles.length - limit})
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </div>
      {tileMenuEl}
    </div>
  );
}

/** What each of the *Printings* menu's changes says, before and after. */
const PRINTING_CHANGES: Record<PrintingChange, { label: string; ask: (name: string) => string }> = {
  bind: {
    label: "Bind",
    ask: (n) => `Bind every suggested printing in “${n}”? The deck then asks for exactly those printings.`,
  },
  unbind: {
    label: "Unbind",
    ask: (n) => `Unbind every printing in “${n}”? Each stays as the art shown, but any printing will do.`,
  },
  drop: {
    label: "Drop",
    ask: (n) => `Drop every printing in “${n}”, bound or suggested? Any printing will do, and Scryfall's is shown.`,
  },
};

/**
 * A decklist's printings, all at once, across its own zones
 * (docs/inventory/buckets.md → *Suggested printings*): bind, unbind or drop
 * them, or suggest each card's printing from a set. Each asks first, since
 * none can be undone.
 */
function PrintingsMenu({
  node,
  onChanged,
  onError,
}: {
  node: AssetNode;
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  const [askingSet, setAskingSet] = useState(false);
  const [set, setSet] = useState("");
  const [busy, setBusy] = useState(false);
  const lab = { select, execute };
  const run = async (work: () => Promise<number>) => {
    setBusy(true);
    try {
      const n = await work();
      onChanged();
      return n;
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const change = async (c: PrintingChange) => {
    const yes = await ask(`${PRINTING_CHANGES[c].ask(node.name)} This cannot be undone.`, {
      title: `${PRINTING_CHANGES[c].label} printings`,
      kind: "warning",
      okLabel: PRINTING_CHANGES[c].label,
      cancelLabel: "Cancel",
    });
    if (yes) await run(() => changePrintings(lab, node.id, c));
  };
  const fromSet = async () => {
    const code = set.trim();
    if (!code) return;
    const store = await cardStore();
    const cards = await decklistCards(lab, store, node.id);
    let picks: Map<string, string> | null = null;
    await run(async () => {
      const wanted = new Set(cards.map((c) => c.oracleId));
      picks = new Map([...plainestPrintings(await printingsInSet(code))].filter(([o]) => wanted.has(o)));
      return 0;
    });
    if (!picks) return;
    const found: Map<string, string> = picks;
    const yes = await ask(
      `${code.toUpperCase()} has ${found.size} of the ${cards.length} cards in “${node.name}”. Suggest its printing for each, on every line not bound? This cannot be undone.`,
      { title: "Suggest from set", kind: "warning", okLabel: "Suggest", cancelLabel: "Cancel" },
    );
    if (!yes) return;
    if ((await run(() => suggestPrintingsOf(lab, node.id, found))) !== null) {
      setAskingSet(false);
      setSet("");
    }
  };

  return (
    <span className="printings-menu">
      <select
        value=""
        disabled={busy}
        title="Change every printing in this decklist at once"
        onChange={(e) => {
          const v = e.target.value;
          if (v === "set") setAskingSet(true);
          else if (v) void change(v as PrintingChange);
        }}
      >
        <option value="">Printings…</option>
        {(Object.keys(PRINTING_CHANGES) as PrintingChange[]).map((c) => (
          <option key={c} value={c}>
            {PRINTING_CHANGES[c].label}
          </option>
        ))}
        <option value="set">Suggest from set…</option>
      </select>
      {askingSet && (
        <form
          className="printings-set"
          onSubmit={(e) => {
            e.preventDefault();
            void fromSet();
          }}
        >
          <input
            autoFocus
            value={set}
            placeholder="Set code, e.g. C21"
            size={14}
            disabled={busy}
            onChange={(e) => setSet(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setAskingSet(false)}
          />
          <button type="submit" disabled={busy || !set.trim()}>
            {busy ? "Fetching…" : "Suggest"}
          </button>
          <button type="button" className="ghost" onClick={() => setAskingSet(false)}>
            Cancel
          </button>
        </form>
      )}
    </span>
  );
}
