// @vitest-environment jsdom
// The AssetView harness: an in-memory lab and card store, nothing fetched,
// and the selection held as App holds it. Regressions for drawing bugs go here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { LAB_CHANGED } from "../api/bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMember, assetTree, bucketKey, createAsset, moveLines, stepTarget, type AssetNode, type Bucket } from "../lib/assets";
import { writeLab } from "../lib/library/labdb";
import { loadV5 } from "../lib/library/v5";
import type { Count } from "../lib/selection";
import { sqlOver } from "../lib/sqlOver";
import type { Card } from "../lib/types";
import { AssetView } from "./AssetView";
import { PoolPanel } from "./PoolPanel";

const held = vi.hoisted(() => ({
  lab: null as null | ReturnType<typeof import("../lib/sqlOver").sqlOver>,
  store: null as null | ReturnType<typeof import("../lib/sqlOver").sqlOver>,
}));
vi.mock("../lib/db", async (original) => ({
  ...(await original<typeof import("../lib/db")>()),
  select: (sql: string, params?: unknown[]) => held.lab!.select(sql, params),
  execute: (sql: string, params?: unknown[]) => held.lab!.execute(sql, params),
  cardStore: async () => held.store!,
}));
// Never a request from a component test: anything Scryfall is a fake.
// `scryfall.ts` wraps fetch as it loads, so the wrapper is built and a call refused.
vi.mock("../lib/scheduler", async (original) => ({
  ...(await original<typeof import("../lib/scheduler")>()),
  scheduledFetch: () => () => {
    throw new Error("a component test must not fetch");
  },
}));
vi.mock("../lib/scryfall", async (original) => ({
  ...(await original<typeof import("../lib/scryfall")>()),
  storedPrintings: async () => [],
  printings: async () => [],
  fillInSets: async () => [],
  ensurePrintRuns: async () => {},
  printingsInSet: async () => [],
  // All Magic is the card store: every printing at Printings, a card each at Cards.
  search: async (_q: string, _page: number, _sort: unknown, grain: "cards" | "prints") => {
    const { rowToCard } = await vi.importActual<typeof import("../lib/db")>("../lib/db");
    const rows = await held.store!.select<import("../lib/db").CardRow>("SELECT * FROM cards ORDER BY name, released_at");
    const all = rows.map(rowToCard);
    const cards = grain === "prints" ? all : all.filter((c, i) => all.findIndex((d) => d.oracleId === c.oracleId) === i);
    return { cards, totalCards: cards.length, hasMore: false, nextPage: null };
  },
}));

const MIGRATIONS = join(__dirname, "../../src-tauri/migrations");

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(MIGRATIONS, "cache/001_store.sql"), "utf8"));
  const add = db.prepare(
    `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
     VALUES (?, 'bolt', 'Lightning Bolt', ?, 'Set', ?, ?, 'common', 'normal', '{"lang":"en"}', '2020-01-01')`,
  );
  add.run("bolt-m10", "m10", "146", "2009-07-17");
  add.run("bolt-2x2", "2x2", "117", "2022-07-08");
  // A card no binder holds: All Magic's alone.
  db.prepare(
    `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
     VALUES ('shock-m19', 'shock', 'Shock', 'm19', 'Set', '156', '2018-07-13', 'common', 'normal', '{"lang":"en"}', '2020-01-01')`,
  ).run();
  return db;
}

function lab() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  }
  db.exec(readFileSync(join(MIGRATIONS, "lab/1000_assets.sql"), "utf8"));
  return db;
}

// A binder holding Bolt as M10 (two counts: NM and LP), 2X2, and two free
// (one foil): at Printings, two tiles of several counts (bug 017).
const FILE = `format = "decklab-library"
version = 5

[[asset]]
path = '/Binders/Red'
type = "place"
cards = [
  { oracle = "bolt", qty = 2, set = "m10", number = "146" },
  { oracle = "bolt", qty = 1, set = "2x2", number = "117" },
  { oracle = "bolt", qty = 1 },
  { oracle = "bolt", qty = 1, finish = "foil" },
]

[[asset]]
path = '/Binders/Green'
type = "place"
cards = [ { oracle = "bolt", qty = 1, set = "m10", number = "146" } ]

[[asset]]
path = '/Wants'
type = "checklist"
cards = [ { oracle = "bolt", min = 2 }, { oracle = "bolt", min = 1, set = "2x2", number = "117" } ]
`;

let red: AssetNode;
let green: AssetNode;
let wants: AssetNode;
// All Magic draws Bolt as M10.
let boltM10: Card;

beforeEach(async () => {
  held.lab = sqlOver(lab());
  held.store = sqlOver(store());
  await writeLab(held.lab, held.store, loadV5(FILE), {
    fetchMissing: () => {
      throw new Error("must not fetch");
    },
  });
  const tree = await assetTree(held.lab);
  const binders = tree.find((n) => n.name === "Binders")!.children;
  red = binders.find((n) => n.name === "Red")!;
  green = binders.find((n) => n.name === "Green")!;
  wants = tree.find((n) => n.name === "Wants")!;
  const { rowToCard } = await vi.importActual<typeof import("../lib/db")>("../lib/db");
  boltM10 = rowToCard((await held.store.select<import("../lib/db").CardRow>("SELECT * FROM cards WHERE id = 'bolt-m10'"))[0]);
  // One of the M10 copies is LP: a second count of the printing.
  const m10: Bucket = { oracleId: "bolt", printingId: "bolt-m10" };
  await moveLines(held.lab, held.store, { assetId: red.id, bucket: m10 }, { assetId: red.id, bucket: { ...m10, attrs: { condition: "LP" } } }, 1);
  // All Magic draws Bolt as M10: the free tile is drawn as M10 too, as in bug 018.
  await held.lab.execute("INSERT INTO all_magic_shown (oracle_id, printing_id) VALUES ('bolt', 'bolt-m10')");
});
afterEach(cleanup);

/**
 * The view, with the source and target held as App holds them: a tile
 * chosen is the source, and the target too until right-click sets it.
 * The target is written out, for a test to read.
 */
function Harness({ node }: { node: AssetNode }) {
  const [card, setCard] = useState<Card | null>(null);
  const [sel, setSel] = useState<{ assetId: string; oracleId: string; from: Count | null } | null>(null);
  const [target, setTarget] = useState<Bucket | null>(null);
  // Bumped after a move or a step, as App bumps it, for the view to read again.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const changed = () => setVersion((v) => v + 1);
    window.addEventListener(LAB_CHANGED, changed);
    return () => window.removeEventListener(LAB_CHANGED, changed);
  }, []);
  const to = target ?? sel?.from?.bucket ?? null;
  return (
    <>
      <AssetView
        node={node}
        selectedId={card?.id ?? null}
        onSelect={setCard}
        selectedSource={sel}
        onSelectLines={(source, oracleId, _missing, from) => {
          setSel({ assetId: source.id, oracleId, from });
          setTarget(null);
        }}
        targetRefusal={(bucket, homeId) =>
          !sel
            ? "Select a tile of this card first"
            : to && bucketKey(bucket) === bucketKey(to)
              ? "This is the target already"
              : sel.from && homeId !== sel.from.homeId
                ? "In another place"
                : null
        }
        onTargetTile={(bucket) => setTarget(bucket)}
        refreshKey={version}
      />
      <output data-testid="target">{to ? bucketKey(to) : ""}</output>
    </>
  );
}

/** The view with All Magic behind, wired as App wires it: the asset in front, the destination itself. */
function Behind({ node }: { node: AssetNode }) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const changed = () => setVersion((v) => v + 1);
    window.addEventListener(LAB_CHANGED, changed);
    return () => window.removeEventListener(LAB_CHANGED, changed);
  }, []);
  return (
    <AssetView
      node={node}
      selectedId={null}
      onSelect={() => {}}
      refreshKey={version}
      behindShown
      onBehind={() => {}}
      renderBehind={(behind) => (
        <PoolPanel
          stateKey={`asset:${node.id}`}
          selectedId={null}
          onSelect={() => {}}
          destination={{
            name: node.name,
            quantities: {},
            quantityKind: "natural",
            heldAt: () => 0,
            add: (_: Card, bucket: Bucket) =>
              void stepTarget(held.lab!, node, bucket, 1).then(() => window.dispatchEvent(new Event(LAB_CHANGED))),
            remove: () => {},
          }}
          source={{ kind: "universe" }}
          activePrintings={{ bolt: boltM10 }}
          grainToggle
          refreshKey={version}
          behind={behind}
        />
      )}
    />
  );
}

const tiles = () => [...document.querySelectorAll<HTMLElement>(".card-tile")];
/** Each tile's copies, as its badge says them: "4×". */
const badges = () => tiles().map((t) => t.querySelector(".qty-badge")?.textContent?.trim());
/** The M10 tile at Printings: its counts, never the free tile drawn as M10. */
const m10Tile = () => tiles().find((t) => t.title.includes("M10 146") && !t.title.includes("not recorded"))!;
const grain = (label: "Cards" | "Printings" | "Full detail") =>
  fireEvent.click(screen.getByRole("button", { name: label }));
/** Waits until `n` tiles are drawn. */
const drawn = (n: number) => waitFor(() => expect(tiles()).toHaveLength(n));

describe("AssetView", () => {
  it("draws each tile once at every grain, and again after switching back (bugs 016, 017)", async () => {
    // Two tiles sharing a key is what React warns of, and then misdraws.
    const warned = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Harness node={red} />);
    await drawn(1); // Cards: the card
    grain("Printings");
    await drawn(3); // the free tile (plain and foil), M10 (NM and LP), 2X2
    grain("Full detail");
    await drawn(5); // free, free foil, M10 NM, M10 LP, 2X2
    grain("Printings");
    await drawn(3);
    grain("Cards");
    await drawn(1);
    expect(badges()).toEqual(["5×"]);
    expect(warned.mock.calls.filter((c) => String(c[0]).includes("same key"))).toEqual([]);
    warned.mockRestore();
  });

  it("selecting a printing's tile outlines it alone, not every tile drawn as that printing (bug 018)", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Printings");
    await drawn(3);
    const m10 = m10Tile();
    fireEvent.click(m10);
    await waitFor(() => expect(tiles().filter((t) => t.classList.contains("selected"))).toEqual([m10]));
    // At Full detail, the source — bare M10 — is the NM count's tile alone, not the LP.
    grain("Full detail");
    await drawn(5);
    expect(tiles().filter((t) => t.classList.contains("selected")).map((t) => t.title)).toEqual([expect.stringMatching(/1× M10 146$/)]);
    // At Cards, no tile is bare M10: none outlined, the source kept.
    grain("Cards");
    await drawn(1);
    expect(tiles()[0].classList.contains("selected")).toBe(false);
    grain("Printings");
    await drawn(3);
    await waitFor(() => expect(m10Tile().classList.contains("selected")).toBe(true));
  });

  it("a tile's stepper acts on its display bucket: − takes only that bucket, then is absent", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Printings");
    await drawn(3);
    const buttons = () => [...m10Tile().querySelector<HTMLElement>(".tile-set")!.querySelectorAll("button")];
    const minus = () => buttons().find((b) => b.textContent === "−");
    // M10 at Printings is bare M10 (NM) and LP: − takes the bare one.
    fireEvent.click(minus()!);
    await waitFor(() => expect(m10Tile().title).not.toMatch(/1× M10 146"?$/m));
    await waitFor(() => expect(minus()).toBeUndefined());
    expect(m10Tile().title).toContain("condition LP");
    // + adds bare M10 back, never another LP.
    fireEvent.click(buttons().find((b) => b.textContent === "+")!);
    await waitFor(() => expect(minus()).toBeDefined());
  });

  it("at Cards, + adds the card unbound and − takes only unbound copies", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    const buttons = () => [...tiles()[0].querySelector(".tile-set")!.querySelectorAll("button")];
    const press = (label: string) => fireEvent.click(buttons().find((b) => b.textContent === label)!);
    // Free: one plain (the bare card), one foil. − takes the plain one, then is absent.
    press("−");
    await waitFor(() => expect(badges()).toEqual(["4×"]));
    await waitFor(() => expect(buttons().map((b) => b.textContent)).toEqual(["+"]));
    press("+");
    await waitFor(() => expect(badges()).toEqual(["5×"]));
    grain("Full detail");
    await drawn(5);
    // The plain free count is one again; the foil was never touched.
    expect(tiles().filter((t) => t.title.includes("\n1× printing not recorded")).map((t) => t.title.includes("foil"))).toEqual([false, true]);
  });

  const items = () => screen.queryAllByRole("menuitem").map((b) => b.textContent);
  const target = () => screen.getByTestId("target").textContent;

  it("right-click sets the target, never adds: only on the source's card", async () => {
    render(<Harness node={green} />);
    await drawn(1);
    grain("Printings");
    await drawn(1); // M10 alone: no free count
    // Nothing selected: no tile of the source's card, no items.
    fireEvent.contextMenu(tiles()[0]);
    expect(items()).toEqual([]);
    fireEvent.click(tiles()[0]);
    fireEvent.contextMenu(tiles()[0]);
    expect(items()).toEqual(["Target this", "Target the card"]);
    // The tile is the target already: greyed.
    expect(screen.getByRole("menuitem", { name: "Target this" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Target the card" }));
    await waitFor(() => expect(target()).toBe(bucketKey({ oracleId: "bolt" })));
    // Nothing added: still the one tile.
    expect(tiles()).toHaveLength(1);
  });

  it("right-click at Full detail: this, the card, and the printing by its set", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Full detail");
    await drawn(5);
    const lp = () => tiles().find((t) => t.title.includes("condition LP"))!;
    fireEvent.click(lp());
    fireEvent.contextMenu(lp());
    expect(items()).toEqual(["Target this", "Target the card", "Target M10"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Target M10" }));
    await waitFor(() => expect(target()).toBe(bucketKey({ oracleId: "bolt", printingId: "bolt-m10" })));
    // The source stays the LP count.
    expect(lp().classList.contains("selected")).toBe(true);
  });

  it("a goal draws a tile a count: selecting a suggested free count makes it the source", async () => {
    // Wants' free count, suggesting 2X2: a bucket of its own.
    const free: Bucket = { oracleId: "bolt" };
    const suggested: Bucket = { oracleId: "bolt", shownId: "bolt-2x2" };
    await moveLines(held.lab!, held.store!, { assetId: wants.id, bucket: free }, { assetId: wants.id, bucket: suggested }, 2);
    render(<Harness node={wants} />);
    // Two counts, two tiles: the suggested free one and the bound 2X2.
    await drawn(2);
    fireEvent.click(tiles().find((t) => !t.title.includes("2X2 117 —"))!);
    await waitFor(() => expect(target()).toBe(bucketKey(suggested)));
  });

  it("a list pool draws a tile a member: selecting a suggested member makes it the source (bug 019)", async () => {
    const id = await createAsset(held.lab!, "root", "list pool", { name: "Burn" });
    const suggested: Bucket = { oracleId: "bolt", shownId: "bolt-2x2" };
    const m10: Bucket = { oracleId: "bolt", printingId: "bolt-m10" };
    await addMember(held.lab!, id, suggested);
    await addMember(held.lab!, id, m10);
    const pool = (await assetTree(held.lab!)).find((n) => n.id === id)!;
    render(<Harness node={pool} />);
    await drawn(2);
    fireEvent.click(tiles().find((t) => !t.title.includes("M10 146 —"))!);
    await waitFor(() => expect(target()).toBe(bucketKey(suggested)));
  });

  it("right-click uses the tile's printing for All Magic, greyed once it does, nothing selected", async () => {
    const used: string[] = [];
    const view = (uses: string | null) => (
      <AssetView node={green} selectedId={null} onSelect={() => {}} allMagicUses={() => uses} onUseForAllMagic={(p) => used.push(p.id)} />
    );
    const { rerender } = render(view(null));
    await drawn(1);
    grain("Printings");
    await drawn(1);
    fireEvent.contextMenu(tiles()[0]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Use M10 146 for All Magic" }));
    expect(used).toEqual(["bolt-m10"]);
    rerender(view("bolt-m10"));
    fireEvent.contextMenu(tiles()[0]);
    expect(screen.getByRole("menuitem", { name: "Use M10 146 for All Magic" })).toHaveProperty("disabled", true);
  });

  it("no pin on a tile: a collection's free tile says its printing is not recorded", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Printings");
    await drawn(3);
    expect(document.querySelector(".tile-pin")).toBeNull();
    const free = tiles().filter((t) => t.querySelector(".stand-in-badge")?.textContent === "printing not recorded");
    expect(free).toHaveLength(1);
    expect(m10Tile().querySelector(".stand-in-badge")).toBeNull();
  });

  it("a goal's free tile shows an unlocked lock instead, and no stand-in look", async () => {
    render(<Harness node={wants} />);
    await drawn(2);
    const free = tiles().find((t) => t.querySelector(".unlocked-set"))!;
    expect(free).toBeDefined();
    expect(free.classList.contains("stand-in")).toBe(false);
    // The bound 2X2 is drawn plain.
    expect(tiles().filter((t) => t.querySelector(".unlocked-set"))).toHaveLength(1);
  });
});

describe("AssetView with All Magic behind", () => {
  /** A layer's grain: the asset's group, or All Magic's. */
  const layer = (group: string, label: "Cards" | "Printings" | "Full detail") =>
    fireEvent.click(within(screen.getByRole("group", { name: group })).getByRole("button", { name: label }));
  /** The wall as names and sets: Green's tiles say "in Green" by their badge. */
  const wall = () => tiles().map((t) => `${t.title.split("\n")[0].split(" — ")[0]}${t.classList.contains("dim") ? "" : " (Green)"}`);

  it("each layer draws at its own grain: All Magic at Printings is the gap view, no any-printing tile", async () => {
    render(<Behind node={green} />);
    // Both at Cards: Green's Bolt, All Magic's Shock.
    await waitFor(() => expect(tiles()).toHaveLength(2));
    // All Magic at Printings, Green at Cards: Green's Bolt leads, then the
    // printing it lacks (2X2; M10 it holds); Shock's M19.
    layer("All Magic's grain", "Printings");
    await waitFor(() => expect(tiles()).toHaveLength(3));
    expect(wall()).toEqual(["Lightning Bolt (Green)", "Lightning Bolt", "Shock"]);
    expect(document.querySelector(".any-printing")).toBeNull();
    // Both at Printings: Green's M10 in its printing's place, 2X2 a candidate.
    layer("Green's grain", "Printings");
    await waitFor(() => expect(tiles()).toHaveLength(3));
    // All Magic at Cards, Green at Printings: Bolt is Green's, Shock All Magic's.
    layer("All Magic's grain", "Cards");
    await waitFor(() => expect(tiles()).toHaveLength(2));
    expect(wall()).toEqual(["Lightning Bolt (Green)", "Shock"]);
  });

  it("All Magic's tiles have no pin, and there is no Show beside", async () => {
    render(<Behind node={green} />);
    // At Cards: Green's Bolt, All Magic's Shock.
    await waitFor(() => expect(tiles()).toHaveLength(2));
    expect(screen.queryByText("Show beside")).toBeNull();
    const shock = tiles().find((t) => t.title.startsWith("Shock"))!;
    expect(shock.querySelector(".tile-pin")).toBeNull();
  });
});
