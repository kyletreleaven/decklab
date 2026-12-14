// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetTree, type AssetNode } from "../lib/assets";
import { writeLab } from "../lib/library/labdb";
import { loadV5 } from "../lib/library/v5";
import { sqlOver } from "../lib/sqlOver";
import { FindDialog } from "./FindDialog";

// The lab the dialog reads: an in-memory one, as the library's tests use.
const held = vi.hoisted(() => ({ lab: null as null | ReturnType<typeof import("../lib/sqlOver").sqlOver> }));
vi.mock("../lib/db", () => ({
  select: (sql: string, params?: unknown[]) => held.lab!.select(sql, params),
  execute: (sql: string, params?: unknown[]) => held.lab!.execute(sql, params),
}));
// Never a request from a component test: anything Scryfall is a fake.
vi.mock("../lib/scheduler", () => ({
  scheduledFetch: () => {
    throw new Error("a component test must not fetch");
  },
}));
vi.mock("../lib/scryfall", () => ({ storedPrintings: async () => [], printings: async () => [] }));

const MIGRATIONS = join(__dirname, "../../src-tauri/migrations");

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(MIGRATIONS, "cache/001_store.sql"), "utf8"));
  db.prepare(
    `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
     VALUES ('bolt-m10', 'bolt', 'Lightning Bolt', 'm10', 'Set', '146', '2009-07-17', 'common', 'normal', '{"lang":"en"}', '2020-01-01')`,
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

const FILE = `format = "decklab-library"
version = 5

[[asset]]
path = '/Binders/Red'
type = "place"
cards = [ { oracle = "bolt", qty = 2, set = "m10", number = "146" }, { oracle = "bolt", qty = 1 } ]

[[asset]]
path = '/Binders/Blue'
type = "place"
cards = [ { oracle = "bolt", qty = 1, set = "m10", number = "146" } ]

[[asset]]
path = '/Decks/Burn'
type = "decklist"

[asset.zones]
main = [ { oracle = "bolt", qty = 4 } ]
`;

let byId: Map<string, AssetNode>;
const id = (path: string) => [...byId.values()].find((n) => n.path.join("/") === path)!.id;

beforeEach(async () => {
  const db = lab();
  held.lab = sqlOver(db);
  await writeLab(held.lab, sqlOver(store()), loadV5(FILE), {
    fetchMissing: () => {
      throw new Error("must not fetch");
    },
  });
  byId = new Map();
  const walk = (ns: AssetNode[]) => ns.forEach((n) => (byId.set(n.id, n), walk(n.children)));
  walk(await assetTree(held.lab));
});
afterEach(cleanup);

const open = (into: string | null) => {
  const onTake = vi.fn(async () => {});
  render(
    <FindDialog
      oracleId="bolt"
      name="Lightning Bolt"
      assets={byId}
      into={into ? { id: id(into), name: into } : null}
      version={0}
      onTake={onTake}
      onClose={() => {}}
    />,
  );
  return onTake;
};

describe("FindDialog", () => {
  it("finds the card where it is held and where it is asked for", async () => {
    open(null);
    const heldIn = (await screen.findByText("Held in")).closest("section")!;
    // In path order, each count its own row: Blue's one, Red's two.
    expect(within(heldIn).getAllByText(/^Binders\//).map((n) => n.textContent)).toEqual(["Binders/Blue", "Binders/Red"]);
    expect(within(heldIn).getAllByText(/×/).map((n) => n.textContent)).toEqual(["1×", "2×", "1×"]);
    const asked = screen.getByText("Asked for by").closest("section")!;
    expect(within(asked).getByText("Decks/Burn/main")).toBeTruthy();
    // No place to move into: it only finds.
    expect(screen.queryByText("←")).toBeNull();
  });

  it("moves one from a place holding it, never from here or where it is asked for", async () => {
    const onTake = open("Binders/Blue");
    await screen.findByText("Held in");
    // Red's two counts can move; Blue is here, the decklist only asks.
    const take = screen.getAllByText("←");
    expect(take).toHaveLength(2);
    expect(screen.getByText("Binders/Blue").closest(".find-asset")!.querySelector("button")).toBeNull();
    fireEvent.click(take[0]);
    expect(onTake).toHaveBeenCalledWith(id("Binders/Red"), expect.objectContaining({ oracleId: "bolt", printingId: "bolt-m10" }));
  });
});
