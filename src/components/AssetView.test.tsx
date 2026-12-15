// @vitest-environment jsdom
// The AssetView harness: an in-memory lab and card store, nothing fetched,
// and the selection held as App holds it. Regressions for drawing bugs go here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { LAB_CHANGED } from "../api/bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetTree, moveLines, stepTarget, type AssetNode, type Bucket } from "../lib/assets";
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
`;

let red: AssetNode;
let green: AssetNode;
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
  const binders = (await assetTree(held.lab))[0].children;
  red = binders.find((n) => n.name === "Red")!;
  green = binders.find((n) => n.name === "Green")!;
  const { rowToCard } = await vi.importActual<typeof import("../lib/db")>("../lib/db");
  boltM10 = rowToCard((await held.store.select<import("../lib/db").CardRow>("SELECT * FROM cards WHERE id = 'bolt-m10'"))[0]);
  // One of the M10 copies is LP: a second count of the printing.
  const m10: Bucket = { oracleId: "bolt", printingId: "bolt-m10" };
  await moveLines(held.lab, held.store, { assetId: red.id, bucket: m10 }, { assetId: red.id, bucket: { ...m10, attrs: { condition: "LP" } } }, 1);
  // All Magic draws Bolt as M10: the free tile is drawn as M10 too, as in bug 018.
  await held.lab.execute("INSERT INTO all_magic_shown (oracle_id, printing_id) VALUES ('bolt', 'bolt-m10')");
});
afterEach(cleanup);

/** The view, with the selection held as App holds it. */
function Harness({ node }: { node: AssetNode }) {
  const [card, setCard] = useState<Card | null>(null);
  const [sel, setSel] = useState<{ sourceId: string; counts: Count[] } | null>(null);
  // Bumped after a move or a step, as App bumps it, for the view to read again.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const changed = () => setVersion((v) => v + 1);
    window.addEventListener(LAB_CHANGED, changed);
    return () => window.removeEventListener(LAB_CHANGED, changed);
  }, []);
  return (
    <AssetView
      node={node}
      selectedId={card?.id ?? null}
      onSelect={setCard}
      selectedCounts={sel}
      onSelectLines={(source, _oracle, _missing, counts) => setSel({ sourceId: source.id, counts })}
      refreshKey={version}
      onRebucket={async (assetId, from, to, n) => {
        try {
          await moveLines(held.lab!, held.store!, { assetId, bucket: from }, { assetId, bucket: to }, n);
        } finally {
          setVersion((v) => v + 1);
        }
      }}
    />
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
    // At Full detail, its two counts' tiles are the selection.
    grain("Full detail");
    await drawn(5);
    expect(tiles().filter((t) => t.classList.contains("selected"))).toHaveLength(2);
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

  it("right-click at Printings: Add as card, then Select card once the place has it", async () => {
    render(<Harness node={green} />);
    await drawn(1);
    grain("Printings");
    await drawn(1); // M10 alone: no free count
    const items = () => screen.queryAllByRole("menuitem").map((b) => b.textContent);
    fireEvent.contextMenu(tiles()[0]);
    expect(items()).toContain("Add as card");
    expect(items()).not.toContain("Add as printing"); // the tile is the printing
    fireEvent.click(screen.getByRole("menuitem", { name: "Add as card" }));
    await drawn(2); // the free tile leads, then M10
    fireEvent.contextMenu(m10Tile());
    expect(items()).toContain("Select card");
    fireEvent.click(screen.getByRole("menuitem", { name: "Select card" }));
    await waitFor(() => expect(tiles()[0].classList.contains("selected")).toBe(true));
    expect(m10Tile().classList.contains("selected")).toBe(false);
  });

  it("right-click at Full detail offers the card and the printing, selecting the bare counts held", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Full detail");
    await drawn(5);
    const lp = tiles().find((t) => t.title.includes("condition LP"))!;
    fireEvent.contextMenu(lp);
    const items = screen.queryAllByRole("menuitem").map((b) => b.textContent);
    expect(items).toEqual(expect.arrayContaining(["Select card", "Select printing"]));
    fireEvent.click(screen.getByRole("menuitem", { name: "Select printing" }));
    // Bare M10 selected: its tile, not the LP one.
    await waitFor(() => expect(tiles().filter((t) => t.classList.contains("selected")).map((t) => t.title)).toEqual([expect.stringMatching(/1× M10 146$/)]));
  });

  it("draws the pin on a printing's tile of several counts, and toggles them all", async () => {
    render(<Harness node={red} />);
    await drawn(1);
    grain("Printings");
    await drawn(3);
    const pin = m10Tile().querySelector<HTMLElement>(".tile-pin")!;
    expect(pin.className).toContain("bound");
    expect(pin.title).toContain("all 2 counts");
    fireEvent.click(pin);
    // Both M10 counts freed: they join the card's free tile, drawn as M10.
    await drawn(2);
    expect(badges().sort()).toEqual(["1×", "4×"]);
  });
});

describe("AssetView with All Magic behind", () => {
  it("at Printings, the card's free count leads its printings: All Magic's any-printing tile until the asset has one", async () => {
    render(<Behind node={green} />);
    await waitFor(() => expect(tiles().length).toBeGreaterThan(0));
    grain("Printings");
    // Bolt: any printing (All Magic's), Green's M10, 2X2 (All Magic's); Shock: any
    // printing, M19 (All Magic's).
    await waitFor(() => expect(tiles()).toHaveLength(5));
    const first = tiles()[0];
    expect(first.classList.contains("any-printing")).toBe(true);
    expect(first.title).toContain("any printing");
    // + on it adds the card, free; Green's free tile then takes its slot.
    fireEvent.click([...first.querySelectorAll("button")].find((b) => b.textContent === "+")!);
    await waitFor(() => expect(tiles()[0].classList.contains("any-printing")).toBe(false));
    expect(tiles()).toHaveLength(5);
    expect(tiles()[0].title).toContain("printing not recorded");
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
