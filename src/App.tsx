import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { CardDetail } from "./components/CardDetail";
import { ANY_FINISHES, CountFieldsRow, CountOverlay } from "./components/CountEditor";
import { fieldsOf, targetBucket, transfer } from "./lib/countEdit";
import { carouselAt, isStaged, NO_SELECTION, selection } from "./lib/selection";
import { DeckView } from "./components/DeckView";
import { ExportDialog, type Export } from "./components/ExportDialog";
import { ImportDialog, type ImportTarget } from "./components/ImportDialog";
import { ManaCost } from "./components/ManaCost";
import { PoolPanel, type KeptSearch, type Scope } from "./components/PoolPanel";
import type { KeepSearch } from "./components/SearchKeeper";
import { SplitPane } from "./components/SplitPane";
import { AssetTree } from "./components/AssetTree";
import { AssetView, type LabTarget } from "./components/AssetView";
import { FindDialog } from "./components/FindDialog";
import { LAB_CHANGED } from "./api/bridge";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  assetTree,
  bucketKey,
  convertAsset,
  createAsset,
  createQueryPool,
  filterAsset,
  filteredRoot,
  baseRefusal,
  setBase,
  setChecks,
  deleteAsset,
  moveAsset,
  newDeckFrom,
  moveCopy,
  moveLines,
  bucketsOf,
  stepTarget,
  targetCounts,
  TARGETABLE,
  nameAfterSearch,
  renameAsset,
  setDeckList,
  setPoolQuery,
  subtreeSize,
  allMagicSuggestions,
  suggestInAllMagic,
  type AssetNode,
  type Creatable,
  type Bucket,
} from "./lib/assets";
import { isA, type AssetType } from "./lib/ontology";
import { cardStore, execute, processKind, rowToCard, select, type CardRow } from "./lib/db";
import * as collectionsApi from "./lib/collections";
import { UNIVERSE_ID, UNIVERSE_NAME } from "./lib/collections";
import type { CardFilter } from "./lib/filters";
import { forgetPanel } from "./lib/panelState";
import {
  saveSearchAsCollection,
  TooManyResults,
  type SaveProgress,
} from "./lib/saveSearch";
import type { SortKey } from "./lib/sort";
import { COLLECTION_KINDS } from "./lib/collections";
import { commanderIdentityOf } from "./lib/deckstats";
import { exportCollection, exportDeck, type ExportFormat } from "./lib/decklist";
import * as decksApi from "./lib/decks";
import type {
  Card,
  Collection,
  CollectionKind,
  Deck,
  DeckEntry,
} from "./lib/types";

type View =
  | { kind: "deck"; id: string }
  | { kind: "collection"; id: string }
  /** An asset of the new model, in the lab only. */
  | { kind: "asset"; id: string };

/**
 * One entry per deck or collection you have touched, most recent first.
 *
 * A single ordered list rather than separate slots, because the question that
 * matters is "the last deck *or* collection" — which a pair of slots cannot
 * answer without an extra discriminator, and this answers by construction.
 * Opening a deck therefore no longer evicts the active collection, which is
 * what makes the carousel's +/- unambiguous while deckbuilding.
 */
interface Touched {
  kind: "deck" | "collection";
  id: string;
  name: string;
}

/**
 * Whether cards can be put into an entry.
 *
 * Derived rather than stored: every deck and every stored collection is
 * writable, and the only thing that is not is All Magic, which is a synthetic
 * source rather than a `collections` row. This becomes a real field when a
 * *stored* collection wants locking — an imported reference binder — which is a
 * separate feature.
 *
 * Named now because `target` has to ask a question rather than take `touched[0]`
 * on faith: aiming a bare `+` at the universe has no coherent behaviour, since
 * there is nowhere to put the card.
 */
function isWritable(entry: Touched): boolean {
  return !isUniverse(entry);
}

function isUniverse(entry: Touched): boolean {
  return entry.kind === "collection" && entry.id === UNIVERSE_ID;
}

/**
 * Marks a sidebar entry as the active deck or collection, and marks the overall
 * most-recent one more strongly.
 *
 * Two levels rather than one, because they answer different questions: the ring
 * says "this is where deck/collection operations land", while the filled dot
 * says "this is the one a bare + would use". They coincide most of the time and
 * diverge exactly when it matters — with a deck open, the active collection is
 * still marked even though it is not on screen.
 */
function SlotDot({
  active,
  target,
  what,
  onTarget,
}: {
  active: boolean;
  target: boolean;
  what: "deck" | "collection";
  /** Retarget without navigating — the visible counterpart to ⌥-click. */
  onTarget: () => void;
}) {
  // Always rendered, so the row does not reflow when the state changes. CSS
  // hides it until the row is hovered unless it is already active.
  return (
    <span
      className={[
        "slot-dot",
        active ? "active" : "",
        target ? "target" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      // A nested <button> would be invalid inside the row's own button, so this
      // is a span that swallows the click rather than letting it navigate.
      onClick={(e) => {
        e.stopPropagation();
        onTarget();
      }}
      title={
        target
          ? `Active ${what} — and the most recent, so a bare + lands here`
          : `Make this the active ${what} without opening it`
      }
    />
  );
}

const PEEK_KEY = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌥" : "Alt";

/**
 * Opening a sidebar entry does two separable things — retarget, and navigate —
 * and each gesture covers one cell:
 *
 *     click        both
 *     click a dot  retarget only, staying where you are
 *     alt-click    navigate only, keeping the current target
 *
 * The last is for peeking at another deck without losing what you are building
 * against. Alt rather than ⌘ because Option means "a variant of the normal
 * action", and because ⌘-click means *extend the selection* — a meaning we will
 * want literally once ownership scope becomes the union of several selected
 * collections. Ctrl is avoided too: on macOS it is a secondary click.
 */
/** Where the app opens, and where it falls back after a delete. */
const UNIVERSE_VIEW = { kind: "collection", id: UNIVERSE_ID } as const;

function navigatesOnly(event: React.MouseEvent): boolean {
  return event.altKey;
}

export default function App() {
  const [decks, setDecks] = useState<Deck[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [view, setView] = useState<View>(UNIVERSE_VIEW);
  const [touched, setTouched] = useState<Touched[]>([]);
  /**
   * The selected tile and everything staged on it — its counts, where the
   * carousel is, the count's edit — one value, changed whole
   * (`lib/selection.ts`).
   */
  const [sel, dispatch] = useReducer(selection, NO_SELECTION);
  const selectedCard = sel.card;
  const selectedLines = sel.lines;
  /** A tile chosen, its counts kept: an asset's view reports them next. Ends any staged edit. */
  const selectCard = useCallback((card: Card, how?: { fixed?: boolean }) => {
    dispatch({ type: "select", card, fixed: how?.fixed });
  }, []);
  /**
   * A pool panel's tile chosen — All Magic's: no asset's counts are selected,
   * so the carousel acts on All Magic's tile even beside an asset's copy
   * of the card (bug 012).
   */
  const selectFromPool = useCallback((card: Card, how?: { fixed?: boolean }) => {
    dispatch({ type: "select", card, fixed: how?.fixed, lines: null });
  }, []);
  /**
   * All Magic's tile chosen behind an asset that takes copies: the source
   * is ∞, the target the tile's bucket — a printing's, or the card's, any
   * printing (docs/inventory/buckets.md → *The carousel as the count's
   * editor*). The carousel turns: the target is the asset's to choose.
   */
  const selectBehind = useCallback((asset: { id: string }, card: Card, how?: { fixed?: boolean }) => {
    const bucket: Bucket = how?.fixed ? { oracleId: card.oracleId, printingId: card.id } : { oracleId: card.oracleId };
    dispatch({
      type: "select",
      card,
      lines: { assetId: asset.id, oracleId: card.oracleId, missing: false, from: null },
      target: { bucket, card },
    });
  }, []);
  /** The search of the view in front, for the carousel to mark what matches. */
  const [viewSearch, setViewSearch] = useState("");
  const [hoveredCard, setHoveredCard] = useState<Card | null>(null);
  /** Where the carousel is on a hovered card: browsing it, forgotten when the hover moves. */
  const [hoverAt, setHoverAt] = useState<Card | null>(null);
  useEffect(() => setHoverAt(null), [hoveredCard?.id]);
  const hoverClear = useRef<number | null>(null);
  const [entries, setEntries] = useState<DeckEntry[]>([]);
  const [dialog, setDialog] = useState<"deck" | "collection" | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftKind, setDraftKind] = useState<CollectionKind>("paper");
  const [error, setError] = useState<string | null>(null);
  const [showPool, setShowPool] = useState(false);
  const [importTarget, setImportTarget] = useState<ImportTarget | null>(null);
  const [exportState, setExportState] = useState<Export | null>(null);

  // Bumped whenever collection contents change, so views recompute ownership
  // and owned-copy counts without threading callbacks everywhere.
  const [refreshKey, setRefreshKey] = useState(0);

  /**
   * The printing each card is currently *standing for*, by oracle id.
   *
   * Lives here because two surfaces have to agree on it: the card panel picks
   * it, and the pool renders and writes it. Only meaningful at oracle grain —
   * a collection row already is a specific printing, so it ignores this.
   *
   * Empty by default: with no choice made, each surface falls back to the
   * printing its own stream produced.
   *
   * In the lab it is All Magic's suggested printings, stored
   * (`all_magic_shown`): loaded at start, and written when the carousel
   * moves on an All Magic tile (docs/inventory/buckets.md → *Managing
   * printings and binding*). The same suggestions are the last display
   * layer of every asset's view.
   */
  const [activePrintings, setActivePrintings] = useState<Record<string, Card>>({});

  /** An in-flight or pending "save this search as a collection". */
  const [saving, setSaving] = useState<{
    name: string;
    filter: CardFilter;
    sort: SortKey;
    flipped: boolean;
    progress: SaveProgress | null;
    error: string | null;
  } | null>(null);
  const bump = useCallback(() => setRefreshKey((n) => n + 1), []);

  const reloadDecks = useCallback(async () => {
    setDecks(await decksApi.listDecks());
  }, []);

  const reloadCollections = useCallback(async () => {
    setCollections(await collectionsApi.listCollections());
  }, []);

  useEffect(() => {
    Promise.all([reloadDecks(), reloadCollections()]).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  }, [reloadDecks, reloadCollections]);

  // The lab shows the new model's assets in place of today's decks and
  // collections. Read once, and again after each edit to the tree.
  const [lab, setLab] = useState(false);
  const [assets, setAssets] = useState<AssetNode[]>([]);
  const labSql = useMemo(() => ({ select, execute }), []);
  const reloadAssets = useCallback(async () => setAssets(await assetTree(labSql)), [labSql]);
  useEffect(() => {
    processKind()
      .then(async (kind) => {
        if (kind !== "lab") return;
        setLab(true);
        await reloadAssets();
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [reloadAssets]);

  // All Magic's suggestions, as the cards they suggest: once, at start.
  useEffect(() => {
    if (!lab) return;
    let live = true;
    void (async () => {
      const ids = [...(await allMagicSuggestions(labSql)).values()];
      const store = await cardStore();
      const found: Record<string, Card> = {};
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        const rows = await store.select<CardRow>(
          `SELECT * FROM cards WHERE id IN (${chunk.map((_, j) => `$${j + 1}`).join(", ")})`,
          chunk,
        );
        for (const r of rows) {
          const c = rowToCard(r);
          found[c.oracleId] = c;
        }
      }
      if (live) setActivePrintings((prev) => ({ ...found, ...prev }));
    })().catch((err) => live && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      live = false;
    };
  }, [lab, labSql]);

  /** An edit to the tree, then the tree again; a refusal shown as it stands. */
  async function editTree<T>(edit: () => Promise<T>): Promise<T | null> {
    try {
      return await edit();
    } catch (err) {
      await message(err instanceof Error ? err.message : String(err), { title: "Assets", kind: "error" });
      return null;
    } finally {
      await reloadAssets();
    }
  }
  const createIn = (parent: AssetNode | null, type: Creatable) =>
    editTree(() => createAsset(labSql, parent?.id ?? "root", type));
  const renameTo = async (node: AssetNode, name: string) => {
    await editTree(() => renameAsset(labSql, node.id, name));
  };
  const moveTo = async (node: AssetNode, parent: AssetNode | null) => {
    await editTree(() => moveAsset(labSql, node.id, parent?.id ?? "root"));
  };
  const buildDeck = (decklist: AssetNode) => editTree(() => newDeckFrom(labSql, decklist.id));
  const setList = async (deck: AssetNode, decklistId: string) => {
    await editTree(() => setDeckList(labSql, deck.id, decklistId));
  };
  const convert = async (node: AssetNode, to: AssetType) => {
    await editTree(() => convertAsset(labSql, node.id, to));
  };
  /** Keep a search as a new query pool under `parentId` — of `of`, if given — and open it. */
  const saveQueryPool = async (parentId: string, { query, filters }: KeptSearch, of?: string) => {
    const id = await editTree(() => createQueryPool(labSql, parentId, query, { filters, of }));
    if (id) setView({ kind: "asset", id });
  };
  /** *Filter asset*: an empty search of it, as its child, opened to be typed. */
  const filterIn = async (node: AssetNode) => {
    const id = await editTree(() => filterAsset(labSql, node.id));
    if (id) setView({ kind: "asset", id });
  };
  const decklists = useMemo(() => {
    const out: AssetNode[] = [];
    const walk = (nodes: AssetNode[]) => {
      for (const n of nodes) {
        if (n.type === "decklist") out.push(n);
        walk(n.children);
      }
    };
    walk(assets);
    return out;
  }, [assets]);
  /** Every checklist, exact or not: what a collection may check. */
  const checklists = useMemo(() => {
    const out: AssetNode[] = [];
    const walk = (nodes: AssetNode[]) => nodes.forEach((n) => ((n.type === "checklist" || n.type === "exact checklist") && out.push(n), walk(n.children)));
    walk(assets);
    return out;
  }, [assets]);
  const setGoal = async (collection: AssetNode, checklistId: string | null) => {
    await editTree(() => setChecks(labSql, collection.id, checklistId));
  };
  const remove = async (node: AssetNode) => {
    const below = (await subtreeSize(labSql, node.id)) - 1;
    const what = below ? `“${node.name}” and the ${below} asset${below === 1 ? "" : "s"} inside it` : `“${node.name}”`;
    const yes = await ask(`Delete ${what}? This cannot be undone.`, {
      title: "Delete",
      kind: "warning",
      okLabel: "Delete",
      cancelLabel: "Cancel",
    });
    if (yes) await editTree(() => deleteAsset(labSql, node.id));
  };
  const currentAsset = useMemo(() => {
    if (view.kind !== "asset") return null;
    const find = (nodes: AssetNode[]): AssetNode | null => {
      for (const n of nodes) {
        if (n.id === view.id) return n;
        const below = find(n.children);
        if (below) return below;
      }
      return null;
    };
    return find(assets);
  }, [view, assets]);
  const assetsById = useMemo(() => {
    const m = new Map<string, AssetNode>();
    const walk = (nodes: AssetNode[]) => nodes.forEach((n) => (m.set(n.id, n), walk(n.children)));
    walk(assets);
    return m;
  }, [assets]);
  /**
   * The open asset, when it is a search: what it draws — All Magic (`root`
   * null) or an asset — and its bases' searches to search within. A query
   * pool of All Magic is one too, with nothing to search within. Null when
   * its chain of bases is broken.
   */
  const filtered = useMemo(() => {
    if (currentAsset?.type !== "query pool" && currentAsset?.type !== "filtered collection") return undefined;
    const r = filteredRoot(currentAsset, assetsById);
    if (!r) return null;
    const base = currentAsset.base ? assetsById.get(currentAsset.base)! : null;
    // A deck searched is its zones summed: a filtered collection has one wall.
    const root = r.root?.type === "deck" ? { ...r.root, type: "sum" as const } : r.root;
    return { root, base, within: r.searches.slice(0, -1).filter(Boolean).map((q) => `(${q})`).join(" ") };
  }, [currentAsset, assetsById]);
  /** *Set as base* in the tree, while a search is open: what it searches, changed in place. */
  const rebasing = useMemo(() => {
    const open = currentAsset;
    if (open?.type !== "query pool" && open?.type !== "filtered collection") return undefined;
    return {
      name: open.name,
      refusal: (node: AssetNode | null) => baseRefusal(open, node, assetsById),
      onSetBase: (node: AssetNode | null) => void editTree(() => setBase(labSql, open.id, node?.id ?? null)),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentAsset, assetsById]);
  /** What the open asset's view draws: itself, or what it searches. */
  const drawnAsset = filtered?.root ?? currentAsset;
  const keepSearch = (asset: AssetNode): KeepSearch => ({
    saved: { query: asset.query ?? "", filters: asset.filters ?? {} },
    name: asset.name,
    onNameAfterSearch: () => void editTree(() => nameAfterSearch(labSql, asset.id)),
    onSave: ({ query, filters }) => void editTree(() => setPoolQuery(labSql, asset.id, query, { filters })),
    onSaveAs: (search) => void saveQueryPool(asset.parentId, search, asset.base ?? undefined),
  });
  // The open asset deleted: back to All Magic rather than an empty pane.
  useEffect(() => {
    if (view.kind === "asset" && !currentAsset) setView(UNIVERSE_VIEW);
  }, [view, currentAsset]);

  /**
   * The lab's target: the asset `+` adds to from whatever view you are in —
   * the view is the source, and hands over the bucket a tile stands for;
   * the target only acts on it, as its type takes it (`TARGETABLE`). Set
   * from the tree's menu.
   */
  const [labTargetId, setLabTargetId] = useState<string | null>(null);
  const assetById = useMemo(() => {
    const m = new Map<string, AssetNode>();
    const walk = (nodes: AssetNode[]) => nodes.forEach((n) => (m.set(n.id, n), walk(n.children)));
    walk(assets);
    return m;
  }, [assets]);
  const labTarget = labTargetId ? (assetById.get(labTargetId) ?? null) : null;
  // Bumped by an edit to the target, so its counts and any open view read again.
  const [targetVersion, setTargetVersion] = useState(0);
  // An agent's write through the API: the tree and any open view read again.
  useEffect(() => {
    const changed = () => {
      void reloadAssets();
      setTargetVersion((v) => v + 1);
    };
    window.addEventListener(LAB_CHANGED, changed);
    return () => window.removeEventListener(LAB_CHANGED, changed);
  }, [reloadAssets]);
  const [targetHolds, setTargetHolds] = useState<Map<string, number> | null>(null);
  useEffect(() => {
    if (!labTarget || !TARGETABLE.has(labTarget.type)) {
      setTargetHolds(null);
      return;
    }
    let alive = true;
    targetCounts(labSql, labTarget).then((m) => alive && setTargetHolds(m));
    return () => {
      alive = false;
    };
  }, [labTarget?.id, labTarget?.type, targetVersion, labSql]);
  const editTarget = async (edit: () => Promise<void>) => {
    await editTree(edit);
    setTargetVersion((v) => v + 1);
  };
  /** The target as a view's buttons act on it: what each source hands over, stepped or moved. */
  const labTargeting: LabTarget | null =
    labTarget && targetHolds
      ? {
          id: labTarget.id,
          name: labTarget.name,
          type: labTarget.type,
          countOf: (bucket) => targetHolds.get(bucketKey(bucket)) ?? 0,
          step: (bucket, delta) =>
            void editTarget(() => stepTarget(labSql, labTarget, bucket, delta)),
          move: (fromId, bucket, dir) =>
            void editTarget(() =>
              dir === "to"
                ? moveCopy(labSql, fromId, labTarget.id, bucket)
                : moveCopy(labSql, labTarget.id, fromId, bucket),
            ),
        }
      : null;
  /**
   * The asset a selected tile's lines are in, and its card: what the
   * detail's Buckets section lists. Only while that card is the one
   * selected, in an asset view.
   */
  /** Asset views drawing All Magic behind the asset, by asset id. */
  const [behindShown, setBehindShown] = useState<Set<string>>(new Set());
  const linesSource =
    view.kind === "asset" && selectedLines && selectedCard?.oracleId === selectedLines.oracleId
      ? (assetById.get(selectedLines.assetId) ?? null)
      : null;
  /** n of one bucket to another, in the selected tile's asset — in a sum, the bucket's place. Throws, for the editor to say why. */
  const moveBucket = async (assetId: string, from: Bucket, to: Bucket, n: number) => {
    try {
      await moveLines(labSql, await cardStore(), { assetId, bucket: from }, { assetId, bucket: to }, n);
    } finally {
      await reloadAssets();
      setTargetVersion((v) => v + 1);
    }
  };
  /** The selected card's counts in the asset its tile is in, read again on any edit. */
  // Kept with whose they are: an edit swaps new ones in without a flash, and
  // another selection's are never taken for this one's.
  const [counts, setCounts] = useState<{ of: string; rows: Awaited<ReturnType<typeof bucketsOf>> } | null>(null);
  const countsOf = linesSource && selectedLines ? `${linesSource.id}:${selectedLines.oracleId}` : null;
  const selectedCounts = counts && counts.of === countsOf ? counts.rows : null;
  useEffect(() => {
    let live = true;
    if (linesSource && selectedLines && countsOf)
      bucketsOf(labSql, linesSource, selectedLines.oracleId).then((rows) => live && setCounts({ of: countsOf, rows }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countsOf, targetVersion]);
  /**
   * The carousel as the editor (docs/inventory/buckets.md → *The carousel as
   * the count's editor*): a move of copies from the source — the selected
   * tile's bucket, or ∞ — to the target the carousel shows, both in one
   * place of the asset. Null with no asset's source selected.
   */
  const countEdit = (() => {
    if (!linesSource || !selectedLines || !selectedCounts || !selectedCard) return null;
    const from = selectedLines.from;
    const base = sel.target?.bucket ?? from?.bucket;
    if (!base) return null;
    const placeOf = (r: (typeof selectedCounts)[number]) => r.place?.id ?? linesSource.id;
    const rowsOf = (b: Bucket) => selectedCounts.filter((r) => bucketKey(r.bucket) === bucketKey(b));
    // A goal's free bucket keeps its printing as the suggestion; a collection's never does.
    const suggests = isA(linesSource.type, "checklist");
    const shown = sel.at ?? sel.target?.card ?? selectedCard;
    const fields = sel.fields ?? fieldsOf(base);
    const to = targetBucket(base, { printingId: sel.at?.id ?? null, bound: sel.bound, drawn: shown.id, suggests }, fields);
    const toRows = rowsOf(to);
    // The move's one place, unambiguously, or none: from the source, or from ∞ the target's.
    const places = new Set(toRows.map(placeOf));
    let home: string | null = null;
    let why: string | null = null;
    if (from) {
      home = from.homeId;
      if (!home) why = "Held in several places: open one to change it";
      else if ([...places].some((p) => p !== home)) why = "The target is held in another place too: open the place to change it";
    } else if (linesSource.type !== "sum") home = linesSource.id;
    else if (places.size === 1) home = [...places][0];
    else why = places.size ? "Held in several places: open one to add to it" : "In none of its places yet: open one to add to it";
    const qtyIn = (rows: typeof toRows) => rows.filter((r) => placeOf(r) === home).reduce((n, r) => n + r.qty, 0);
    const fromQty = from ? qtyIn(rowsOf(from.bucket)) : Infinity;
    const held = qtyIn(toRows);
    const same = !!from && bucketKey(to) === bucketKey(from.bucket);
    // A pool's bucket holds at most one: a member is in or out. No slider:
    // what crosses follows — the member, from a source; from ∞, in if out, out if in.
    const members = linesSource.type === "list pool";
    const cap = members ? 1 : Infinity;
    const split = transfer(fromQty, held, members ? (from || !held ? 1 : -1) : sel.crossing, cap);
    // A finish the printing does not come in: only where the printing is known.
    const printing = to.printingId === shown.id ? shown : null;
    const finishes = (printing?.data.finishes as string[] | undefined) ?? ANY_FINISHES;
    const badFinish = !!printing && fields.finish !== "" && !finishes.includes(fields.finish);
    return { from, fromQty, home, why, shown, fields, to, same, held, members, split, suggests, printing, finishes, badFinish };
  })();
  const staged = isStaged(sel);
  /** n of a bucket added to a place from ∞, or taken back to it. */
  const stepBucket = async (assetId: string, bucket: Bucket, n: number) => {
    const asset = assetById.get(assetId);
    try {
      if (asset) for (let i = 0; i < Math.abs(n); i++) await stepTarget(labSql, asset, bucket, n > 0 ? 1 : -1);
    } finally {
      await reloadAssets();
      setTargetVersion((v) => v + 1);
    }
  };
  /**
   * Set: the move committed — the number crossing from the source to the
   * target, or back out of it. All of the source moved, or from ∞, the
   * selection follows to the target; a split, it stays put.
   */
  const setStaged = async () => {
    const e = countEdit;
    if (!e || !e.home || e.why) return;
    const n = e.split.crossing;
    try {
      if (!e.from) await stepBucket(e.home, e.to, n);
      else if (n > 0) await moveBucket(e.home, e.from.bucket, e.to, n);
      else if (n < 0) await moveBucket(e.home, e.to, e.from.bucket, -n);
      dispatch(!e.from || e.split.left === 0 ? { type: "moved", card: e.shown, bucket: e.to, homeId: e.home } : { type: "reset" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  /**
   * A printing as All Magic's for its card: drawn by every free bucket of it
   * with no suggestion of its own. Display only; stored in the lab.
   */
  const useForAllMagic = (printing: Card) => {
    setActivePrintings((prev) => ({ ...prev, [printing.oracleId]: printing }));
    if (!lab) return;
    void suggestInAllMagic(labSql, printing.oracleId, printing.id)
      .then(() => setTargetVersion((v) => v + 1))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };
  /** Source and target exchanged: the target, as staged, is the source. */
  const swap = () => {
    const e = countEdit;
    if (e?.from && e.home && !e.why) dispatch({ type: "swap", from: { bucket: e.to, homeId: e.home }, card: e.shown });
  };
  /** Peek: the source drawn in the carousel while the spyglass is hovered. */
  const [peeking, setPeeking] = useState(false);
  useEffect(() => setPeeking(false), [selectedLines?.from, sel.target]);
  /**
   * A tile's right-click *Target …*: why that bucket cannot be the target —
   * null, it can. Only a bucket of the source's card, in its place.
   */
  const targetRefusal = (bucket: Bucket, homeId: string | null): string | null => {
    if (!countEdit) return "Select a tile of this card first";
    if (bucket.oracleId !== selectedLines?.oracleId) return "Another card";
    if (bucketKey(bucket) === bucketKey(countEdit.to)) return "This is the target already";
    if (countEdit.from && homeId !== countEdit.from.homeId) return "In another place: moving between places is Find's";
    return null;
  };
  /** Another bucket as the target: its printing, binding, finish and attributes, the split kept. */
  const targetTile = (bucket: Bucket, card: Card) => dispatch({ type: "target", bucket, card });
  /**
   * *Find this card in…*: the card, and the place copies move into — the one
   * given, if it is a place (a deck's zone is one); else none, and the
   * dialog only finds.
   */
  const [finding, setFinding] = useState<{ card: Card; into: { id: string; name: string } | null } | null>(null);
  const openFind = (card: Card, intoId: string | null) => {
    const node = intoId ? assetById.get(intoId) : undefined;
    setFinding({ card, into: node && isA(node.type, "place") ? { id: node.id, name: node.path.join("/") } : null });
  };
  /** One copy into a place, from another, its bucket kept: *Find this card in…*'s `←`. */
  const takeInto = async (zoneId: string, fromId: string, bucket: Bucket) => {
    try {
      await moveLines(labSql, null, { assetId: fromId, bucket }, { assetId: zoneId, bucket }, 1);
    } finally {
      await reloadAssets();
      setTargetVersion((v) => v + 1);
    }
  };
  // All Magic and query pools as the source: a list pool takes members, anything else counts.
  const labDestination = labTargeting
    ? {
        name: labTargeting.name,
        quantities: {},
        quantityKind: labTargeting.type === "list pool" ? ("binary" as const) : ("natural" as const),
        heldAt: labTargeting.countOf,
        add: (_: Card, bucket: Bucket) => labTargeting.step(bucket, 1),
        remove: (_: Card, bucket: Bucket) => labTargeting.step(bucket, -1),
        active: true,
      }
    : null;

  const currentDeck =
    view.kind === "deck" ? (decks.find((d) => d.id === view.id) ?? null) : null;
  const currentCollection =
    view.kind === "collection"
      ? (collections.find((c) => c.id === view.id) ?? null)
      : null;

  /**
   * All Magic has no row in the `collections` table, so the usual lookup above
   * finds nothing and it has to resolve on its own.
   */
  const viewingUniverse = view.kind === "collection" && view.id === UNIVERSE_ID;

  const reloadEntries = useCallback(async (deckId: string) => {
    setEntries(await decksApi.deckEntries(deckId));
  }, []);

  useEffect(() => {
    if (currentDeck) reloadEntries(currentDeck.id);
    else setEntries([]);
  }, [currentDeck?.id, reloadEntries]);

  /**
   * Hover previews a card without disturbing the selection:
   *
   *     shown = hovered ?? selected ?? empty
   *
   * The panel re-renders immediately, since the card object is already in hand
   * from the grid. Only the queries and fetches keyed off it cost anything, and
   * the scheduler collapses those — a sweep across a grid leaves one request
   * standing rather than one per card.
   */
  const hoverCard = useCallback((card: Card | null) => {
    if (hoverClear.current !== null) {
      clearTimeout(hoverClear.current);
      hoverClear.current = null;
    }

    if (card) {
      setHoveredCard(card);
      return;
    }

    // Moving between adjacent cards fires leave-then-enter as two separate
    // events, which React does not batch — clearing immediately would flash the
    // selected card in between. A short grace period makes the handover seamless.
    hoverClear.current = window.setTimeout(() => setHoveredCard(null), 80);
  }, []);

  useEffect(() => {
    return () => {
      if (hoverClear.current !== null) clearTimeout(hoverClear.current);
    };
  }, []);

  /** What the card panel describes: the hovered card, else the selected one. */
  const shownCard = hoveredCard ?? selectedCard;
  /** The panel shows the selected card, not a hovered other. */
  const showingSelected = !hoveredCard || hoveredCard.id === selectedCard?.id;

  /** Move an entry to the front, or add it. Also refreshes a renamed entry. */
  const touch = useCallback((entry: Touched) => {
    setTouched((prev) => [
      entry,
      ...prev.filter((t) => !(t.kind === entry.kind && t.id === entry.id)),
    ]);
  }, []);

  const forget = useCallback((kind: Touched["kind"], id: string) => {
    setTouched((prev) => prev.filter((t) => !(t.kind === kind && t.id === id)));
  }, []);

  // Everything is derived from the one ordered list.
  const activeDeck = touched.find((t) => t.kind === "deck") ?? null;
  // The set the pool dims against. Any card set will do — dimming is a set
  // difference, not a claim about ownership — so this needs no predicate.
  const activeCollection = touched.find((t) => t.kind === "collection") ?? null;
  // Most recently touched thing you can actually add to — so viewing a
  // read-only source leaves + pointed where it was, rather than at nothing.
  const target = touched.find(isWritable) ?? null;

  function openDeck(deck: Deck, event?: React.MouseEvent) {
    if (!event || !navigatesOnly(event)) {
      touch({ kind: "deck", id: deck.id, name: deck.name });
    }
    setView({ kind: "deck", id: deck.id });
  }

  function openCollection(collection: Collection, event?: React.MouseEvent) {
    if (!event || !navigatesOnly(event)) {
      touch({ kind: "collection", id: collection.id, name: collection.name });
    }
    setView({ kind: "collection", id: collection.id });
  }

  async function addToDeck(card: Card, deckId: string, asCommander: boolean) {
    await decksApi.addCardToDeck(deckId, card, 1, asCommander ? "commander" : "main");
    await reloadDecks();
    if (view.kind === "deck" && view.id === deckId) await reloadEntries(deckId);
    // Reloading entries only refreshes the deck *view*; the card panel's counts
    // are keyed on refreshKey, so without this they stay stale.
    bump();
  }

  async function addToCollection(card: Card, collectionId: string) {
    await collectionsApi.addCardToCollection(collectionId, card, 1);
    await reloadCollections();
    bump();
  }

  async function addToTarget(card: Card) {
    if (!target) return;
    if (target.kind === "deck") await addToDeck(card, target.id, false);
    else await addToCollection(card, target.id);
  }

  async function adjustDeck(deckId: string, card: Card, delta: number) {
    // Maindeck is the default zone. Which zone the +/- writes to is a separate
    // question, and it depends on how zones get modelled.
    await decksApi.adjustDeckQuantity(deckId, card, delta, "main");
    await reloadDecks();
    if (view.kind === "deck" && view.id === deckId) await reloadEntries(deckId);
    bump();
  }

  async function adjustCollection(collectionId: string, card: Card, delta: number) {
    await collectionsApi.adjustCollectionQuantity(collectionId, card, delta);
    await reloadCollections();
    bump();
  }

  async function adjustTarget(card: Card, delta: number) {
    if (!target) return;
    if (target.kind === "deck") await adjustDeck(target.id, card, delta);
    else {
      await collectionsApi.adjustCollectionQuantity(target.id, card, delta);
      await reloadCollections();
      bump();
    }
  }

  async function createThing() {
    const name = draftName.trim();
    if (!name || !dialog) return;

    if (dialog === "deck") {
      const deck = await decksApi.createDeck(name);
      await reloadDecks();
      openDeck(deck);
    } else {
      const collection = await collectionsApi.createCollection(name, draftKind);
      await reloadCollections();
      openCollection(collection);
    }

    setDialog(null);
    setDraftName("");
    setDraftKind("paper");
  }

  /**
   * The commander identity of the *active* deck — which may not be the one on
   * screen, since the pool scopes itself by what you last touched.
   *
   * Read from `entries` when they are the same deck, and only queried when they
   * differ, so the common case costs nothing. Null means the commander zone is
   * empty, which is different from a colourless commander.
   */
  const [remoteIdentity, setRemoteIdentity] = useState<string | null>(null);

  useEffect(() => {
    if (!activeDeck || activeDeck.id === currentDeck?.id) {
      setRemoteIdentity(null);
      return;
    }
    let alive = true;
    decksApi.commanderIdentity(activeDeck.id).then((identity) => {
      if (alive) setRemoteIdentity(identity);
    });
    return () => {
      alive = false;
    };
  }, [activeDeck?.id, currentDeck?.id, refreshKey]);

  /**
   * What the active deck constrains, as *independent* toggles.
   *
   * Two rather than one bundled switch: format legality and colour identity are
   * orthogonal, and fusing them makes two useful questions unaskable — banned
   * cards inside your colours, and legal cards outside them when weighing a
   * splash.
   *
   * Keyed off the *active* deck rather than the displayed one, so they survive
   * navigating away — exactly when you are browsing for cards to add.
   */
  const deckScopes = useMemo<Scope[]>(() => {
    if (!activeDeck) return [];
    const deck = decks.find((d) => d.id === activeDeck.id);
    if (!deck) return [];

    const scopes: Scope[] = [
      {
        key: "format",
        label: `Legal in ${deck.format}`,
        title: `Only cards legal in ${deck.format}`,
        filter: { legalIn: deck.format },
      },
    ];

    const identity =
      activeDeck.id === currentDeck?.id
        ? commanderIdentityOf(entries)
        : remoteIdentity;

    // Only once a commander exists: with an empty zone there is nothing to
    // restrict to, and restricting to colourless would hide almost everything.
    if (deck.format === "commander" && identity !== null) {
      scopes.push({
        key: "identity",
        // Shown as symbols rather than the deck's name, because the constraint
        // is about colours.
        label: identity ? (
          <ManaCost cost={[...identity].map((c) => `{${c}}`).join("")} />
        ) : (
          "Colourless"
        ),
        title: `Only cards within ${deck.name}'s colour identity`,
        filter: { withinIdentity: identity },
      });
    }

    return scopes;
  }, [activeDeck, decks, currentDeck?.id, entries, remoteIdentity]);

  /**
   * Per-printing counts of the shown card in each active slot.
   *
   * Both are fetched regardless of which one is the target, because the panel
   * lists both — you want to see that a card is in your deck *and* how many you
   * hold, not just whichever you touched last.
   */
  const [deckQuantities, setDeckQuantities] = useState<Record<string, number>>({});
  const [collectionQuantities, setCollectionQuantities] = useState<
    Record<string, number>
  >({});

  useEffect(() => {
    const oracleId = shownCard?.oracleId;
    if (!activeDeck || !oracleId) {
      setDeckQuantities({});
      return;
    }
    let active = true;
    decksApi.printingQuantitiesInDeck(activeDeck.id, oracleId).then((rows) => {
      if (active) setDeckQuantities(rows);
    });
    return () => {
      active = false;
    };
  }, [activeDeck?.id, shownCard?.oracleId, refreshKey]);

  useEffect(() => {
    const oracleId = shownCard?.oracleId;
    if (!activeCollection || !oracleId) {
      setCollectionQuantities({});
      return;
    }
    let active = true;
    collectionsApi
      .printingQuantitiesInCollection(activeCollection.id, oracleId)
      .then((rows) => {
        if (active) setCollectionQuantities(rows);
      });
    return () => {
      active = false;
    };
  }, [activeCollection?.id, shownCard?.oracleId, refreshKey]);

  /**
   * Walk the search and store it. The abort controller is recreated per attempt
   * so a cancelled save does not poison the next one.
   */
  const saveAbort = useRef<AbortController | null>(null);

  async function runSave() {
    if (!saving || saving.progress) return;
    const controller = new AbortController();
    saveAbort.current = controller;

    setSaving(
      (prev) => prev && { ...prev, error: null, progress: { fetched: 0, total: 0 } },
    );
    try {
      const collection = await saveSearchAsCollection(
        saving.name,
        saving.filter,
        saving.sort,
        saving.flipped,
        (progress) => setSaving((prev) => prev && { ...prev, progress }),
        controller.signal,
      );
      await reloadCollections();
      setSaving(null);
      openCollection(collection);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setSaving(null);
        return;
      }
      setSaving(
        (prev) =>
          prev && {
            ...prev,
            progress: null,
            error:
              err instanceof TooManyResults
                ? err.message
                : err instanceof Error
                  ? err.message
                  : String(err),
          },
      );
    }
  }


  /**
   * Contents of the deck under the pool, and of the current target — one query
   * each, so a grid of results costs no per-card lookups.
   */
  const [deckContents, setDeckContents] = useState<Record<string, number>>({});
  const [targetContents, setTargetContents] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!currentDeck) {
      setDeckContents({});
      return;
    }
    let alive = true;
    decksApi.deckQuantitiesByPrinting(currentDeck.id).then((rows) => {
      if (alive) setDeckContents(rows);
    });
    return () => {
      alive = false;
    };
  }, [currentDeck?.id, refreshKey]);

  /** Per-printing counts for the collection on screen, for a pool attached to it. */
  const [collectionContents, setCollectionContents] = useState<
    Record<string, number>
  >({});

  useEffect(() => {
    if (!currentCollection) {
      setCollectionContents({});
      return;
    }
    let alive = true;
    collectionsApi
      .collectionQuantitiesByPrinting(currentCollection.id)
      .then((rows) => {
        if (alive) setCollectionContents(rows);
      });
    return () => {
      alive = false;
    };
  }, [currentCollection?.id, refreshKey]);

  useEffect(() => {
    if (!target) {
      setTargetContents({});
      return;
    }
    let alive = true;
    const load =
      target.kind === "deck"
        ? decksApi.deckQuantitiesByPrinting(target.id)
        : collectionsApi.collectionQuantitiesByPrinting(target.id);
    load.then((rows) => {
      if (alive) setTargetContents(rows);
    });
    return () => {
      alive = false;
    };
  }, [target?.kind, target?.id, refreshKey]);

  /**
   * Put a candidate-card pool above a container view.
   *
   * The pool fills what it is attached to — the deck in a deck view, the
   * collection in a collection view — which is why it is worth having at all:
   * adding without navigating away from the thing you are filling.
   */
  function withPool(pool: ReactNode, node: ReactNode, storageKey: string): ReactNode {
    if (!showPool) return node;
    return (
      <SplitPane storageKey={storageKey} defaultRatio={0.5} top={pool} bottom={node} />
    );
  }

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">DECKLAB</div>

        {lab && (
          <div className="nav-section">
            <AssetTree
              nodes={assets}
              activeId={currentAsset?.id ?? null}
              onOpen={(node) => setView({ kind: "asset", id: node.id })}
              onCreate={createIn}
              onRename={renameTo}
              onDelete={remove}
              onMove={moveTo}
              onBuildDeck={buildDeck}
              onFilter={filterIn}
              rebasing={rebasing}
              onConvert={convert}
              targetId={labTarget?.id ?? null}
              onTarget={(node) => setLabTargetId(node?.id ?? null)}
            >
              {/* Built in, not in the tree: always first, never moved, no menu. */}
              <button
                className={`nav-item ${viewingUniverse ? "active" : ""}`}
                onClick={() => setView(UNIVERSE_VIEW)}
                title={`${UNIVERSE_NAME} — every card that exists`}
              >
                <span className="name">{UNIVERSE_NAME}</span>
                <span className="count">∞</span>
              </button>
              <div className="nav-divider" />
            </AssetTree>
          </div>
        )}

        {/* Today's model: not for the lab, which shows assets instead. */}
        {!lab && (<>
        <div className="nav-section">
          <div className="nav-header">
            <span>Decks</span>
            <button
              className="ghost"
              style={{ padding: "0 6px" }}
              title="New deck"
              onClick={() => {
                setDialog("deck");
                setDraftName("");
              }}
            >
              +
            </button>
          </div>
          {decks.length === 0 && <div className="nav-empty">No decks yet.</div>}
          {decks.map((deck) => (
            <button
              key={deck.id}
              className={`nav-item ${
                view.kind === "deck" && view.id === deck.id ? "active" : ""
              }`}
              onClick={(e) => openDeck(deck, e)}
              title={`${deck.name} — ${PEEK_KEY}-click to open without retargeting`}
            >
              <span className="name">{deck.name}</span>
              <SlotDot
                active={activeDeck?.id === deck.id}
                target={target?.kind === "deck" && target.id === deck.id}
                what="deck"
                onTarget={() =>
                  touch({ kind: "deck", id: deck.id, name: deck.name })
                }
              />
            </button>
          ))}
        </div>

        <div className="nav-section">
          <div className="nav-header">
            <span>Collections</span>
            <button
              className="ghost"
              style={{ padding: "0 6px" }}
              title="New collection"
              onClick={() => {
                setDialog("collection");
                setDraftName("");
              }}
            >
              +
            </button>
          </div>
          {/* Pinned first: it is what every other collection is drawn from. */}
          <button
            className={`nav-item ${viewingUniverse ? "active" : ""}`}
            // Deliberately does not `touch`. Making the universe the active
            // collection would set it as the comparison set for dimming, and
            // that difference is empty — nothing would recede. Browsing all of
            // Magic while your own collection stays lit is the useful reading,
            // and it is what this view is for.
            onClick={() => setView({ kind: "collection", id: UNIVERSE_ID })}
            title={`${UNIVERSE_NAME} — every card that exists`}
          >
            <span className="name">{UNIVERSE_NAME}</span>
            <span className="count">∞</span>
          </button>

          <div className="nav-divider" />

          {collections.length === 0 && (
            <div className="nav-empty">No collections yet.</div>
          )}
          {collections.map((collection) => (
            <button
              key={collection.id}
              className={`nav-item ${
                view.kind === "collection" && view.id === collection.id ? "active" : ""
              }`}
              onClick={(e) => openCollection(collection, e)}
              title={`${collection.name} — ${PEEK_KEY}-click to open without retargeting`}
            >
              <span className="name">{collection.name}</span>
              <span className="count">{collection.kind}</span>
              <SlotDot
                active={activeCollection?.id === collection.id}
                target={
                  target?.kind === "collection" && target.id === collection.id
                }
                what="collection"
                onTarget={() =>
                  touch({
                    kind: "collection",
                    id: collection.id,
                    name: collection.name,
                  })
                }
              />
            </button>
          ))}
        </div>
        </>)}
      </nav>

      <main className="main">
        {error && <div className="status error">{error}</div>}

        {view.kind === "deck" && currentDeck && withPool(
          <PoolPanel
            // Remount per deck, like the collection view: the retained slot is
            // read once at mount, so switching decks without remounting would
            // seed the new pool from the previous deck's results.
            key={currentDeck.id}
            stateKey={`deck-pool:${currentDeck.id}`}
            selectedId={selectedCard?.id ?? null}
            onSelect={selectFromPool}
            onHoverCard={hoverCard}
            destination={{
              name: currentDeck.name,
              quantities: deckContents,
              add: (card) => addToDeck(card, currentDeck.id, false),
              remove: (card) => adjustDeck(currentDeck.id, card, -1),
            }}
            // All Magic, with what you own lit — the deckbuilding view. The
            // toggle narrows it to your collection alone.
            source={{ kind: "universe" }}
            lit={activeCollection}
            narrowable
            scopes={deckScopes}
            refreshKey={refreshKey}
            activePrintings={activePrintings}
            compact
          />,
          <DeckView
            deck={currentDeck}
            entries={entries}
            activeCollection={activeCollection}
            selectedCardId={selectedCard?.id ?? null}
            onSelectCard={selectFromPool}
            onHoverCard={hoverCard}
            refreshKey={refreshKey}
            onChangeQuantity={async (entry, quantity) => {
              await decksApi.setDeckCardQuantity(entry.id, currentDeck.id, quantity);
              await reloadEntries(currentDeck.id);
              bump();
            }}
            onRemove={async (entry) => {
              await decksApi.removeDeckEntry(entry.id, currentDeck.id);
              await reloadEntries(currentDeck.id);
              bump();
            }}
            onSetZone={async (entry, zone) => {
              await decksApi.moveDeckEntry(entry.id, currentDeck.id, zone);
              await reloadEntries(currentDeck.id);
              bump();
            }}
            onRename={async (name) => {
              await decksApi.renameDeck(currentDeck.id, name);
              await reloadDecks();
              touch({ kind: "deck", id: currentDeck.id, name });
            }}
            onDelete={async () => {
              await decksApi.deleteDeck(currentDeck.id);
              await reloadDecks();
              forgetPanel(`deck-pool:${currentDeck.id}`);
              setView(UNIVERSE_VIEW);
              forget("deck", currentDeck.id);
            }}
            onReloadEntries={() => reloadEntries(currentDeck.id)}
            onRebind={async () => {
              if (!activeCollection) return;
              const moved = await decksApi.rebindToCollection(currentDeck.id, [
                activeCollection.id,
              ]);
              await reloadEntries(currentDeck.id);
              bump();
              setError(
                moved
                  ? `Re-pointed ${moved} card${moved === 1 ? "" : "s"} at printings in ${activeCollection.name}.`
                  : "Nothing could be matched — no spare copies in " +
                    activeCollection.name +
                    ".",
              );
            }}
            onImport={() =>
              setImportTarget({
                kind: "deck",
                id: currentDeck.id,
                name: currentDeck.name,
              })
            }
            onExport={() =>
              setExportState({
                title: currentDeck.name,
                filenameBase: currentDeck.name,
                render: (format) => exportDeck(entries, format as ExportFormat),
              })
            }
            poolOn={showPool}
            onTogglePool={() => setShowPool((v) => !v)}
          />,
          "decklab.deck-pool-split",
        )}

        {viewingUniverse && (
          <PoolPanel
            onSearched={setViewSearch}
            key={UNIVERSE_ID}
            stateKey="universe"
            selectedId={selectedCard?.id ?? null}
            onSelect={selectFromPool}
            onHoverCard={hoverCard}
            // No subject: nothing to rename, delete or import into. And the
            // destination is the target, exactly as in search — the universe is
            // where cards come *from*.
            // In the lab, the lab's target: the old one is a deck or
            // collection the lab does not show.
            destination={
              lab
                ? labDestination
                : target
                ? {
                    name: target.name,
                    quantities: targetContents,
                    add: addToTarget,
                    remove: (card) => adjustTarget(card, -1),
                  }
                : null
            }
            // Nothing lit against: browsing all of Magic is not a judgement
            // about which cards you happen to own.
            source={{ kind: "universe" }}
            activePrintings={activePrintings}
            scopes={deckScopes}
            grainToggle
            refreshKey={refreshKey}
            // In the lab a search is kept as a query pool — its query, not its
            // results — at the top of the tree.
            {...(lab
              ? { queryPool: { onSaveAs: (search: KeptSearch) => void saveQueryPool("root", search) } }
              : {
                  onSaveSearch: (filter: CardFilter, sort: SortKey, flipped: boolean) =>
                    setSaving({
                      name: filter.query?.trim() || "Saved search",
                      filter,
                      sort,
                      flipped,
                      progress: null,
                      error: null,
                    }),
                })}
          />
        )}

        {/* A search of All Magic, its bases' searches within: the pool panel, running it. */}
        {currentAsset && filtered && filtered.root === null && (
          <PoolPanel
            onSearched={setViewSearch}
            key={`asset:${currentAsset.id}`}
            stateKey={`asset:${currentAsset.id}`}
            initialFilter={{ query: currentAsset.query ?? "", ...currentAsset.filters }}
            selectedId={selectedCard?.id ?? null}
            onSelect={selectFromPool}
            onHoverCard={hoverCard}
            destination={labDestination}
            source={{ kind: "universe" }}
            activePrintings={activePrintings}
            grainToggle
            refreshKey={refreshKey}
            within={filtered.within}
            searchOf={filtered.base?.path}
            queryPool={keepSearch(currentAsset)}
          />
        )}

        {currentAsset && filtered === null && (
          <div className="pool asset-view">
            <div className="toolbar">
              <h1>{currentAsset.name}</h1>
            </div>
            <div className="status error">
              What this searches no longer exists: its base was deleted, or is named rather than pinned.
            </div>
          </div>
        )}

        {currentAsset && (filtered === undefined || filtered?.root) && (
          <AssetView
            // Per asset: its search is retained per asset, read once on mount.
            key={currentAsset.id}
            // A search of an asset draws the asset, narrowed: its buttons are the asset's.
            node={filtered?.root ?? currentAsset}
            search={
              filtered?.root
                ? { asset: currentAsset, base: filtered.base!, within: filtered.within, keep: keepSearch(currentAsset) }
                : undefined
            }
            decklists={decklists}
            checklists={checklists}
            onSetChecks={setGoal}
            onSetList={setList}
            onConvert={convert}
            onExport={setExportState}
            target={labTargeting ?? undefined}
            refreshKey={targetVersion}
            onSelectLines={(source, oracleId, missing, from) =>
              dispatch({ type: "lines", lines: { assetId: source.id, oracleId, missing, from } })
            }
            // Outlined only where its bucket is the source: All Magic's tile beside
            // it may show the same printing (bug 012).
            selectedId={linesSource ? (selectedCard?.id ?? null) : null}
            selectedSource={selectedLines}
            onSelect={selectCard}
            onHoverCard={hoverCard}
            targetRefusal={targetRefusal}
            onTargetTile={targetTile}
            onFind={lab ? openFind : undefined}
            allMagicUses={(oracleId) => activePrintings[oracleId]?.id ?? null}
            onUseForAllMagic={useForAllMagic}
            onSearched={setViewSearch}
            behindShown={behindShown.has(currentAsset.id)}
            onBehind={(on) =>
              setBehindShown((s) => {
                const next = new Set(s);
                if (on) next.add(currentAsset.id);
                else next.delete(currentAsset.id);
                return next;
              })
            }
            // All Magic, the asset in front: paged as All Magic is, and the
            // search the asset view had, under the same panel key.
            renderBehind={(behind) => (
              <PoolPanel
                onSearched={setViewSearch}
                key={`behind:${currentAsset.id}`}
                stateKey={`asset:${currentAsset.id}`}
                // Outlined while it is selected from ∞, or with no asset's source.
                selectedId={linesSource && selectedLines?.from !== null ? null : (selectedCard?.id ?? null)}
                // Behind an asset that takes copies, from ∞; behind a sum, as All Magic alone.
                onSelect={(card, how) =>
                  TARGETABLE.has(drawnAsset!.type) ? selectBehind(drawnAsset!, card, how) : selectFromPool(card, how)
                }
                onHoverCard={hoverCard}
                // The two sets an asset's own tiles have (docs/inventory/asset-tree.md
                // → *Sources and targets*): the asset's own, where it edits
                // itself — a dimmed tile is one it holds none of; once it holds
                // one, its own tile evicts it — and active's, named, as All
                // Magic on its own has, unless active is the asset. Behind a
                // sum, active's alone.
                // A search of an asset: the asset's, and searched within its bases.
                active={labTargeting && labTargeting.id !== drawnAsset!.id ? labDestination : null}
                destination={
                  TARGETABLE.has(drawnAsset!.type)
                    ? {
                        name: drawnAsset!.name,
                        quantities: {},
                        quantityKind: drawnAsset!.type === "list pool" ? "binary" : "natural",
                        heldAt: () => 0,
                        add: (_: Card, bucket: Bucket) =>
                          void editTarget(() => stepTarget(labSql, drawnAsset!, bucket, 1)),
                        remove: () => {},
                      }
                    : null
                }
                source={{ kind: "universe" }}
                activePrintings={activePrintings}
                grainToggle
                refreshKey={refreshKey}
                behind={behind}
                within={filtered?.within}
                queryPool={filtered ? keepSearch(currentAsset) : undefined}
              />
            )}
          />
        )}

        {view.kind === "collection" && currentCollection && withPool(
          <PoolPanel
            key={`pool-${currentCollection.id}`}
            stateKey={`collection-pool:${currentCollection.id}`}
            selectedId={selectedCard?.id ?? null}
            onSelect={selectFromPool}
            onHoverCard={hoverCard}
            // Fills what it is attached to, like the deck pool.
            destination={{
              name: currentCollection.name,
              quantities: collectionContents,
              quantityKind: currentCollection.quantityKind,
              add: (card) => addToCollection(card, currentCollection.id),
              remove: (card) => adjustCollection(currentCollection.id, card, -1),
            }}
            // All Magic and nothing else: you are recording what you own, so
            // narrowing to what you have already recorded would be circular.
            // Nothing lit either — dimming answers "would I need a copy?", a
            // deck-building question. What is already here shows on the
            // stepper's count.
            source={{ kind: "universe" }}
            activePrintings={activePrintings}
            refreshKey={refreshKey}
            compact
          />,
          <PoolPanel
            // Remount per collection: the panel derives its initial state from
            // the subject (collection-only by default), which an update alone
            // would not re-run.
            key={currentCollection.id}
            stateKey={`collection:${currentCollection.id}`}
            selectedId={selectedCard?.id ?? null}
            onSelect={selectFromPool}
            onHoverCard={hoverCard}
            // The collection on screen, like the deck pool: an attached pool
            // fills what it is attached to. Unused while every row here is
            // printing grain — those steppers edit the entry directly — and
            // live as soon as this view gains a pool of its own.
            destination={{
              name: currentCollection.name,
              quantities: collectionContents,
              quantityKind: currentCollection.quantityKind,
              add: (card) => addToCollection(card, currentCollection.id),
              remove: (card) => adjustCollection(currentCollection.id, card, -1),
            }}
            source={{
              kind: "collection",
              id: currentCollection.id,
              name: currentCollection.name,
              quantityKind: currentCollection.quantityKind,
            }}
            // Lit by *your* collection when you are looking at someone else's —
            // alt-click into a friend's binder and it marks what you already
            // have. Viewing your own lights everything, since holding a set
            // against itself says nothing.
            lit={
              activeCollection && activeCollection.id !== currentCollection.id
                ? activeCollection
                : null
            }
            activePrintings={activePrintings}
            refreshKey={refreshKey}
            manage={{
              onSetItemQuantity: async (item, quantity) => {
                await collectionsApi.setCollectionItemQuantity(item.id, quantity);
                bump();
              },
              onRemoveItem: async (item) => {
                await collectionsApi.removeCollectionItem(item.id);
                bump();
              },
              onRename: async (name) => {
                await collectionsApi.renameCollection(currentCollection.id, name);
                await reloadCollections();
                touch({ kind: "collection", id: currentCollection.id, name });
              },
              onDelete: async () => {
                await collectionsApi.deleteCollection(currentCollection.id);
                await reloadCollections();
                forgetPanel(`collection:${currentCollection.id}`);
                setView(UNIVERSE_VIEW);
                forget("collection", currentCollection.id);
                bump();
              },
              onImport: () =>
                setImportTarget({
                  kind: "collection",
                  id: currentCollection.id,
                  name: currentCollection.name,
                }),
              onExport: async () => {
                // Export the whole collection, not whatever survived the
                // on-screen filter.
                const items = await collectionsApi.collectionItems(
                  currentCollection.id,
                );
                setExportState({
                  title: currentCollection.name,
                  filenameBase: currentCollection.name,
                  render: (format) => exportCollection(items, format as ExportFormat),
                });
              },
            }}
            poolToggle={{ on: showPool, onToggle: () => setShowPool((v) => !v) }}
          />,
          "decklab.collection-pool-split",
        )}

      </main>

      <CardDetail
        card={shownCard}
        onSetCommander={
          target?.kind === "deck" &&
          decks.find((d) => d.id === target.id)?.format === "commander"
            ? async (card) => {
                // Move rather than add: the old combo box inserted a second
                // entry, leaving the card held in two zones at once.
                await decksApi.setCommander(target.id, card);
                await reloadDecks();
                if (view.kind === "deck" && view.id === target.id) {
                  await reloadEntries(target.id);
                }
                bump();
              }
            : undefined
        }
        target={target}
        onTargetSlot={touch}
        activeDeck={activeDeck}
        deckQuantities={deckQuantities}
        activeCollection={activeCollection}
        collectionQuantities={collectionQuantities}
        onAdjustTarget={adjustTarget}
        fixed={sel.fixed}
        // The carousel's place is App's: the selection's, so a hover away and back
        // loses nothing (bug 014); a hovered card's own while it is shown.
        // Peeking, the source's own printing: the selected card, which is the source's.
        at={(showingSelected ? (peeking && countEdit?.from ? null : carouselAt(sel)) : hoverAt)?.id ?? null}
        countEditor={(() => {
          // Only while the panel shows the selected tile's card: a hovered one is read-only.
          const e = countEdit;
          if (!linesSource || !showingSelected || !e) return null;
          const members = e.members;
          const n = e.split.crossing;
          const set = e.why
            ? { disabled: true, title: e.why }
            : members
              ? // A pool's member is changed, put in or taken out: never copies.
                e.same
                ? { disabled: true, title: "The target is the member: turn the carousel to change it" }
                : e.from && e.fromQty === 0
                  ? { disabled: true, title: "Not a member: select its tile first" }
                  : n === 0
                    ? { disabled: true, title: "The pool has that member already" }
                    : !e.from
                      ? // From ∞, the pool tile's own buttons.
                        n > 0
                        ? { disabled: false, title: "Add to the pool", label: "+" }
                        : { disabled: false, title: "Take out of the pool", label: "×" }
                      : { disabled: false, title: "Change the member to the target" }
            : e.same
              ? { disabled: true, title: "The target is the source: change it to move copies" }
              : e.badFinish
                ? { disabled: true, title: `${e.printing!.setCode.toUpperCase()} ${e.printing!.collectorNumber} does not come ${e.fields.finish}` }
                : n === 0 && e.fromQty === 0 && e.held === 0
                  ? { disabled: true, title: "The source holds none of its bucket: select the tile of the copies to move" }
                  : n === 0
                  ? { disabled: true, title: "None cross: move some with the arrows" }
                  : !e.from
                    ? { disabled: false, title: n > 0 ? `Add ${n}` : `Take ${-n} away` }
                    : n > 0
                      ? { disabled: false, title: `Move ${n} of ${e.fromQty}` }
                      : { disabled: false, title: `Move ${-n} back` };
          const binds = !!e.to.printingId;
          return {
            // Always, while the editor is live: the source's controls are wanted before anything is staged.
            // A pool's the same but for the slider: what crosses follows from source and target.
            overlay: (
              <CountOverlay
                transfer={!members && !e.same && e.fromQty + e.held > 1 ? e.split : undefined}
                onCross={(crossing) => dispatch({ type: "cross", crossing })}
                onPeek={e.from ? setPeeking : undefined}
                onSwap={e.from && e.home && !e.why && !e.same ? swap : undefined}
                onDrop={e.from ? () => dispatch({ type: "unsource", target: { bucket: e.to, card: e.shown } }) : undefined}
                set={set}
                onSet={setStaged}
                staged={staged}
                onReset={() => dispatch({ type: "reset" })}
              />
            ),
            pin: (
              <button
                className={`carousel-pin ${binds ? "bound" : "free"}`}
                aria-pressed={binds}
                title={
                  binds
                    ? `Bound to its printing: click to free it${e.suggests ? ", the printing kept as the suggestion" : ", the printing not recorded"}`
                    : "Free, any printing: click to bind it to the printing shown"
                }
                onClick={() => dispatch({ type: "bind", bound: !binds })}
              >
                📌
              </button>
            ),
            // Free in a collection: the printing turned to is not recorded.
            dimArt: !binds && !e.suggests,
            fields: members ? null : (
              <CountFieldsRow fields={e.fields} finishes={e.finishes} onChange={(fields) => dispatch({ type: "fields", fields })} />
            ),
          };
        })()}
        search={viewSearch}
        onChoosePrinting={(printing) => {
          // A hovered card is browsed, not chosen: read-only.
          if (!showingSelected) {
            setHoverAt(printing);
            return;
          }
          dispatch({ type: "choose", printing });
          // On an asset's tile the carousel stages the printing: nothing stored
          // until Set (docs/inventory/buckets.md → *Managing printings and binding*).
          if (lab && linesSource) return;
          // On an All Magic tile — no asset's buckets selected — the choice is
          // All Magic's suggestion: stored, and drawn by every view's free
          // buckets of the card.
          useForAllMagic(printing);
        }}
        refreshKey={refreshKey}
        lab={
          !linesSource || !selectedLines ? null : (
            <div className="buckets-head">
              {selectedLines.missing && <>Missing from <strong>{linesSource.path.join("/")}</strong>. </>}
              <button onClick={() => openFind(selectedCard!, selectedLines.from?.homeId ?? linesSource.id)}>
                Find this card in…
              </button>
            </div>
          )
        }
      />

      {finding && (
        <FindDialog
          oracleId={finding.card.oracleId}
          name={finding.card.name}
          assets={assetById}
          into={finding.into}
          version={targetVersion}
          onTake={(fromId, bucket) => takeInto(finding.into!.id, fromId, bucket)}
          onClose={() => setFinding(null)}
        />
      )}

      {importTarget && (
        <ImportDialog
          target={importTarget}
          onClose={() => setImportTarget(null)}
          onImported={async (added) => {
            const finished = importTarget;
            setImportTarget(null);
            if (finished.kind === "deck") {
              await reloadDecks();
              if (view.kind === "deck" && view.id === finished.id) {
                await reloadEntries(finished.id);
              }
            } else {
              await reloadCollections();
              bump();
            }
            setError(added ? null : "Nothing was imported.");
          }}
        />
      )}

      {exportState && (
        <ExportDialog
          title={exportState.title}
          filenameBase={exportState.filenameBase}
          render={exportState.render}
          formats={exportState.formats}
          onClose={() => setExportState(null)}
        />
      )}

      {saving && (
        <div className="overlay" onClick={() => !saving.progress && setSaving(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h3>Save search as collection</h3>
            <div className="field">
              <label>Name</label>
              <input
                autoFocus
                value={saving.name}
                disabled={!!saving.progress}
                onChange={(e) =>
                  setSaving((prev) => prev && { ...prev, name: e.target.value })
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") runSave();
                  if (e.key === "Escape" && !saving.progress) setSaving(null);
                }}
              />
            </div>

            <p className="hint">
              A snapshot of what matches now — it records that these cards
              matched, not that you own them, so it carries no quantities.
            </p>

            {saving.progress && (
              <p className="hint">
                Fetched {saving.progress.fetched.toLocaleString()} of{" "}
                {saving.progress.total.toLocaleString()}…
              </p>
            )}
            {saving.error && <p className="status error">{saving.error}</p>}

            <div className="dialog-actions">
              <button
                onClick={() => {
                  saveAbort.current?.abort();
                  setSaving(null);
                }}
              >
                {saving.progress ? "Cancel" : "Close"}
              </button>
              <button
                className="primary"
                onClick={runSave}
                disabled={!saving.name.trim() || !!saving.progress}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {dialog && (
        <div className="overlay" onClick={() => setDialog(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h3>New {dialog}</h3>
            <div className="field">
              <label>Name</label>
              <input
                autoFocus
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") createThing();
                  if (e.key === "Escape") setDialog(null);
                }}
                placeholder={
                  dialog === "deck" ? "Atraxa Superfriends" : "Paper collection"
                }
              />
            </div>

            {dialog === "collection" && (
              <div className="field">
                <label>Kind</label>
                <select
                  value={draftKind}
                  onChange={(e) => setDraftKind(e.target.value as CollectionKind)}
                >
                  {COLLECTION_KINDS.map((kind) => (
                    <option key={kind.value} value={kind.value}>
                      {kind.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="actions">
              <button onClick={() => setDialog(null)}>Cancel</button>
              <button
                className="primary"
                onClick={createThing}
                disabled={!draftName.trim()}
              >
                Create
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
