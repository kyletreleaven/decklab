// @vitest-environment jsdom
// The AssetView harness: an in-memory lab and card store, nothing fetched,
// and the selection held as App holds it. Regressions for drawing bugs go here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetTree, moveLines, type AssetNode, type Bucket } from "../lib/assets";
import { writeLab } from "../lib/library/labdb";
import { loadV5 } from "../lib/library/v5";
import type { Count } from "../lib/selection";
import { sqlOver } from "../lib/sqlOver";
import type { Card } from "../lib/types";
import { AssetView } from "./AssetView";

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
vi.mock("../lib/scheduler", () => ({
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
`;

let red: AssetNode;

beforeEach(async () => {
  held.lab = sqlOver(lab());
  held.store = sqlOver(store());
  await writeLab(held.lab, held.store, loadV5(FILE), {
    fetchMissing: () => {
      throw new Error("must not fetch");
    },
  });
  red = (await assetTree(held.lab))[0].children.find((n) => n.name === "Red")!;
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
  // Bumped after a move, as App bumps it, for the view to read again.
  const [version, setVersion] = useState(0);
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
