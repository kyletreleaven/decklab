import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeLab } from "../lib/library/labdb";
import { loadV5 } from "../lib/library/v5";
import { sqlOver } from "../lib/sqlOver";
import { createApp } from "./app";

const MIGRATIONS = join(__dirname, "../../src-tauri/migrations");

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(MIGRATIONS, "cache/001_store.sql"), "utf8"));
  const insert = db.prepare(
    `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
     VALUES (?, ?, ?, ?, 'Set', ?, ?, 'common', 'normal', '{"lang":"en"}', '2020-01-01')`,
  );
  insert.run("sol-c21", "sol", "Sol Ring", "c21", "263", "2021-04-23");
  insert.run("sol-cmr", "sol", "Sol Ring", "cmr", "472", "2020-11-20");
  insert.run("bolt-m10", "bolt", "Lightning Bolt", "m10", "146", "2009-07-17");
  db.prepare(
    `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
     VALUES ('slime-tmc', 'slime', 'Acidic Slime', 'tmc', 'Set', '99', '2026-03-06', 'uncommon', 'normal',
             '{"lang":"en","flavor_name":"Marauding Mutagen"}', '2020-01-01')`,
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
cards = [ { oracle = "bolt", qty = 2 } ]
`;

const auth = { Authorization: "Bearer secret" };

describe("agent API, lab routes", () => {
  let cards: DatabaseSync;
  let db: DatabaseSync;
  let onWrite: ReturnType<typeof vi.fn<() => void>>;
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    cards = store();
    db = lab();
    await writeLab(sqlOver(db), sqlOver(cards), loadV5(FILE), {
      fetchMissing: () => {
        throw new Error("must not fetch");
      },
    });
    onWrite = vi.fn<() => void>();
    app = createApp(async () => "secret", {
      open: async () => ({ lab: sqlOver(db), cards: sqlOver(cards) }),
      onWrite,
    });
  });

  const put = (path: string, body: string, type = "application/json") =>
    app.request(path, { method: "PUT", headers: { ...auth, "Content-Type": type }, body });
  const patch = (path: string, body: string) =>
    app.request(path, { method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body });

  it("serves its guide, behind the token like everything else", async () => {
    expect((await app.request("/guide")).status).toBe(401);
    const res = await app.request("/guide", { headers: auth });
    expect(res.headers.get("content-type")).toMatch(/text\/markdown/);
    expect(await res.text()).toMatch(/^# Using DeckLab's agent API/);
  });

  it("answers only in lab mode", async () => {
    const off = createApp(async () => "secret", { open: async () => null });
    const res = await off.request("/lab/tree", { headers: auth });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/lab mode/);
  });

  it("reads the tree by path, no ids", async () => {
    const res = await app.request("/lab/tree", { headers: auth });
    expect(await res.json()).toEqual([
      { name: "Binders", path: "/Binders", type: "folder", children: [{ name: "Red", path: "/Binders/Red", type: "place", children: [] }] },
    ]);
  });

  it("reads an asset as the library file's object, or says there is none", async () => {
    const red = await (await app.request("/lab/assets/Binders/Red", { headers: auth })).json();
    expect(red).toMatchObject({ path: ["Binders", "Red"], type: "place", cards: [{ qty: 2, bucket: { oracle: "bolt", card: "Lightning Bolt" } }] });
    expect(await (await app.request("/lab/assets/Binders", { headers: auth })).json()).toEqual({ path: ["Binders"], type: "folder" });
    expect((await app.request("/lab/assets/Binders/Blue", { headers: auth })).status).toBe(404);
  });

  it("puts a list pool, making folders, and replaces its members, keeping those kept", async () => {
    const res = await put("/lab/assets/Pools/Golbez/ramp", JSON.stringify({ type: "list pool", cards: [{ card: "Sol Ring" }, { card: "Lightning Bolt", set: "M10", number: "146" }] }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: true, members: 2 });
    expect(onWrite).toHaveBeenCalledTimes(1);
    const members = () => db.prepare("SELECT oracle_id, printing_id, added_at FROM pool_members ORDER BY oracle_id").all() as { oracle_id: string; printing_id: string; added_at: string }[];
    const sol = members().find((m) => m.oracle_id === "sol")!;

    const again = await put("/lab/assets/Pools/Golbez/ramp", "1 Sol Ring\n1 Lightning Bolt", "text/plain");
    expect(again.status).toBe(200);
    expect(members().map((m) => [m.oracle_id, m.printing_id])).toEqual([
      ["bolt", ""],
      ["sol", ""],
    ]);
    expect(members().find((m) => m.oracle_id === "sol")!.added_at).toBe(sol.added_at);
  });

  it("patches a list pool: a union, leaving every member it had as it was", async () => {
    await put("/lab/assets/P", "1 Sol Ring (CMR) 472", "text/plain");
    const members = () =>
      db.prepare("SELECT oracle_id, shown_id, added_at FROM pool_members ORDER BY oracle_id").all() as { oracle_id: string; shown_id: string; added_at: string }[];
    const [sol] = members();
    onWrite.mockClear();

    // Sol Ring again, with another suggestion: still the member it was.
    const add = JSON.stringify({ add: [{ card: "Sol Ring", shown: { set: "c21", number: "263" } }, { card: "Lightning Bolt" }] });
    const res = await patch("/lab/assets/P", add);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ added: 1, members: 2 });
    expect(members().map((m) => m.oracle_id)).toEqual(["bolt", "sol"]);
    expect(members().find((m) => m.oracle_id === "sol")).toEqual(sol);
    expect(onWrite).toHaveBeenCalledTimes(1);

    // The same patch twice is the patch once, and changes nothing to redraw.
    expect(await (await patch("/lab/assets/P", add)).json()).toEqual({ added: 0, members: 2 });
    expect(onWrite).toHaveBeenCalledTimes(1);
  });

  it("patches with text as cards to add, suggestions read as a PUT reads them", async () => {
    await put("/lab/assets/P", "1 Sol Ring", "text/plain");
    const res = await app.request("/lab/assets/P", {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "text/plain" },
      body: "Lightning Bolt (M10) 146\nSol Ring",
    });
    expect(await res.json()).toEqual({ added: 1, members: 2 });
    expect(db.prepare("SELECT oracle_id, printing_id, shown_id FROM pool_members ORDER BY oracle_id").all()).toEqual([
      { oracle_id: "bolt", printing_id: "", shown_id: "bolt-m10" },
      { oracle_id: "sol", printing_id: "", shown_id: "" },
    ]);
  });

  it("refuses a patch it cannot apply, writing nothing", async () => {
    await put("/lab/assets/P", "1 Sol Ring", "text/plain");
    const refused = async (res: Response, status: number, why: RegExp) => {
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(why);
    };
    const one = JSON.stringify({ add: [{ card: "Lightning Bolt" }] });
    await refused(await patch("/lab/assets/Nope", one), 404, /PUT makes one/);
    await refused(await patch("/lab/assets/Binders/Red", one), 409, /is a place: PATCH adds to a list pool only/);
    await refused(await patch("/lab/assets/P", JSON.stringify({ remove: [{ card: "Sol Ring" }] })), 400, /unknown key `remove`/);
    await refused(await patch("/lab/assets/P", "1 Lightning Bolt"), 400, /PATCH body is JSON/);
    await refused(await patch("/lab/assets/P", JSON.stringify({ add: [{ card: "Lightning Bolt" }, { card: "No Such Card" }] })), 400, /No Such Card/);
    expect(db.prepare("SELECT oracle_id FROM pool_members").all()).toEqual([{ oracle_id: "sol" }]);
  });

  it("puts a new place with its copies, from JSON or text", async () => {
    const res = await put("/lab/assets/Binders/New", JSON.stringify({ type: "place", cards: [{ card: "Sol Ring", qty: 2 }, { card: "Lightning Bolt" }, { card: "Sol Ring" }] }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: true, copies: 4 });
    expect(onWrite).toHaveBeenCalledTimes(1);
    const held = await (await app.request("/lab/collections/Binders/New", { headers: auth })).json();
    expect(held.cards.map((l: { card: string; qty: number }) => [l.card, l.qty])).toEqual([
      ["Lightning Bolt", 1],
      ["Sol Ring", 3],
    ]);

    const text = await put("/lab/assets/Boxes/Old?type=place", "2 Lightning Bolt (M10) 146\nSol Ring", "text/plain");
    expect(await text.json()).toEqual({ created: true, copies: 3 });
  });

  it("never replaces a place, or makes one where anything is", async () => {
    const refused = async (res: Response, status: number, why: RegExp) => {
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(why);
    };
    const place = JSON.stringify({ type: "place", cards: [{ card: "Sol Ring" }] });
    await refused(await put("/lab/assets/Binders/Red", place), 409, /is already a place. PUT makes a new place only/);
    await refused(await put("/lab/assets/Binders/Red", "1 Sol Ring", "text/plain"), 409, /is already a place/);
    await refused(await put("/lab/assets/Binders", place), 409, /is already a folder/);
    await refused(await put("/lab/assets/Binders/New", JSON.stringify({ type: "place", cards: [{ card: "Sol Ring", qty: 0 }] })), 400, /qty must be a whole number/);
    await refused(await put("/lab/assets/Binders/New", JSON.stringify({ type: "place", cards: [{ card: "No Such Card" }] })), 400, /No Such Card/);
    expect(db.prepare("SELECT oracle_id, qty FROM lines").all()).toEqual([{ oracle_id: "bolt", qty: 2 }]);
    expect((await app.request("/lab/assets/Binders/New", { headers: auth })).status).toBe(404);
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("replaces a big pool in chunks: hundreds in, hundreds out", async () => {
    const insert = cards.prepare(
      `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
       VALUES (?, ?, ?, 'tst', 'Set', ?, '2020-01-01', 'common', 'normal', '{"lang":"en"}', '2020-01-01')`,
    );
    for (let i = 0; i < 250; i++) insert.run(`c${i}`, `o${i}`, `Card ${i}`, String(i));
    const deck = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `1 Card ${from + i}`).join("\n");
    expect(await (await put("/lab/assets/Big", deck(0, 250), "text/plain")).json()).toEqual({ created: true, members: 250 });
    expect(await (await put("/lab/assets/Big", deck(240, 250), "text/plain")).json()).toEqual({ created: false, members: 10 });
    const left = db.prepare("SELECT oracle_id FROM pool_members ORDER BY oracle_id").all() as { oracle_id: string }[];
    expect(left.map((m) => m.oracle_id)).toEqual(Array.from({ length: 10 }, (_, i) => `o${240 + i}`));
  });

  it("puts a query pool, and saves a new query into it", async () => {
    expect((await put("/lab/assets/Searches/cheap", JSON.stringify({ type: "query pool", query: "mv<=2" }))).status).toBe(201);
    expect((await put("/lab/assets/Searches/cheap", JSON.stringify({ type: "query pool", query: "mv<=1" }))).status).toBe(200);
    expect(db.prepare("SELECT query FROM assets WHERE name = 'cheap'").get()).toEqual({ query: "mv<=1" });
  });

  it("keeps a query pool's filters apart from its text, and refuses bad ones", async () => {
    const body = { type: "query pool", query: "o:proliferate", filters: { colors: ["U", "B"], colorField: "identity", colorOp: "containedBy" } };
    expect((await put("/lab/assets/Searches/golbez", JSON.stringify(body))).status).toBe(201);
    const got = await (await app.request("/lab/assets/Searches/golbez", { headers: auth })).json();
    expect(got).toMatchObject({ query: "o:proliferate", filters: body.filters });
    // Saving the text alone clears them.
    await put("/lab/assets/Searches/golbez", JSON.stringify({ type: "query pool", query: "o:proliferate" }));
    expect(db.prepare("SELECT filters FROM assets WHERE name = 'golbez'").get()).toEqual({ filters: null });
    const res = await put("/lab/assets/Searches/golbez", JSON.stringify({ ...body, filters: { colours: ["U"] } }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/unknown key `colours`/);
  });

  it("puts a decklist as text, zone by zone, and reads it back as text", async () => {
    const at = "/lab/assets/Decklists/Izzet";
    const res = await put(`${at}?type=decklist`, "Commander\n1 Sol Ring\n\nDeck\n2 Lightning Bolt\n1 Sol Ring (C21) 263\n\nMaybeboard\n1 Lightning Bolt *F*", "text/plain");
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: true, zones: { commander: 1, main: 3, maybe: 1 } });
    const text = async () => (await app.request(at, { headers: { ...auth, Accept: "text/plain" } })).text();
    expect(await text()).toBe("Commander\n1 Sol Ring\n\nDeck\n2 Lightning Bolt\n1 Sol Ring (C21) 263\n\nMaybeboard\n1 Lightning Bolt *F*\n");
    const lines = () =>
      db.prepare("SELECT a.name AS zone, l.oracle_id, l.qty, l.added_at FROM lines l JOIN assets a ON a.id = l.asset_id ORDER BY zone, oracle_id").all() as {
        zone: string;
        oracle_id: string;
        qty: number;
        added_at: string;
      }[];
    const bolt = lines().find((l) => l.zone === "main" && l.oracle_id === "bolt")!;

    // Only the zone it names: main gets a new count, keeping the line's date; the rest stay.
    expect((await put(at, "Deck\n3 Lightning Bolt", "text/plain")).status).toBe(200);
    expect(await text()).toBe("Commander\n1 Sol Ring\n\nDeck\n3 Lightning Bolt\n\nMaybeboard\n1 Lightning Bolt *F*\n");
    expect(lines().find((l) => l.zone === "main" && l.oracle_id === "bolt")!.added_at).toBe(bolt.added_at);
    // An empty heading empties its zone.
    await put(at, "Maybeboard\n", "text/plain");
    expect(await text()).toBe("Commander\n1 Sol Ring\n\nDeck\n3 Lightning Bolt\n");
    expect(onWrite).toHaveBeenCalledTimes(3);
  });

  it("reads a printing in text as a suggestion, unless `!` or a finish binds it, and writes it back the shortest way", async () => {
    const at = "/lab/assets/Decklists/Sol";
    const list = [
      "1 Sol Ring (C21) 263", // suggested
      "1 Sol Ring (CMR) 472 !", // bound
      "1 Sol Ring (C21) 263 *F*", // bound by its finish
      "1 Sol Ring (CMR) 472 ? *F*", // suggested, finish and all
    ].join("\n");
    expect((await put(`${at}?type=decklist`, `Deck\n${list}`, "text/plain")).status).toBe(201);
    const rows = db
      .prepare("SELECT printing_id, shown_id, finish FROM lines l JOIN assets a ON a.id = l.asset_id WHERE a.name = 'main' ORDER BY printing_id, shown_id, finish")
      .all();
    expect(rows).toEqual([
      { printing_id: "", shown_id: "sol-c21", finish: "" },
      { printing_id: "", shown_id: "sol-cmr", finish: "foil" },
      { printing_id: "sol-c21", shown_id: "", finish: "foil" },
      { printing_id: "sol-cmr", shown_id: "", finish: "" },
    ]);

    const text = async (q = "") => (await app.request(`${at}${q}`, { headers: { ...auth, Accept: "text/plain" } })).text();
    const back = await text();
    for (const l of list.split("\n")) expect(back).toContain(`${l}\n`);
    // Read back, it is the same decklist; without marks, another site's text, read with the defaults.
    expect((await put(at, back, "text/plain")).status).toBe(200);
    expect(await text()).toBe(back);
    const plain = await text("?marks=no");
    expect(plain).not.toMatch(/ [!?]( |\n)/);
    expect(plain).toContain("1 Sol Ring (CMR) 472\n");

    // The JSON says it outright: `set` is the bucket's printing, `shown` a suggestion.
    const me = await (await app.request(`${at}/main`, { headers: auth })).json();
    expect(me.cards).toContainEqual(
      expect.objectContaining({ bucket: expect.objectContaining({ shown: { set: "c21", number: "263", lang: "en" } }), qty: 1 }),
    );
  });

  it("reads a printing's own name as its card, suggesting that printing unless `!` binds it", async () => {
    expect((await put("/lab/assets/D?type=decklist", "Deck\n1 Marauding Mutagen\n1 marauding mutagen !", "text/plain")).status).toBe(201);
    expect(db.prepare("SELECT oracle_id, printing_id, shown_id FROM lines WHERE oracle_id = 'slime' ORDER BY printing_id").all()).toEqual([
      { oracle_id: "slime", printing_id: "", shown_id: "slime-tmc" },
      { oracle_id: "slime", printing_id: "slime-tmc", shown_id: "" },
    ]);
    // Written back as the card's own name.
    const text = await (await app.request("/lab/assets/D", { headers: { ...auth, Accept: "text/plain" } })).text();
    expect(text).toMatch(/1 Acidic Slime \(TMC\) 99\n/);
    // A printing's own name beside that printing is no conflict.
    expect((await put("/lab/assets/D", "Deck\n1 Marauding Mutagen (TMC) 99", "text/plain")).status).toBe(200);
  });

  it("refuses a `!` with no printing, and `set` beside `shown`; a pool keeps one suggestion a card", async () => {
    const refused = async (res: Response, why: RegExp) => {
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(why);
    };
    await refused(await put("/lab/assets/D?type=decklist", "1 Sol Ring !", "text/plain"), /`!` binds a printing, and the line gives none/);
    const both = { type: "list pool", cards: [{ card: "Sol Ring", set: "c21", number: "263", shown: { set: "cmr", number: "472" } }] };
    await refused(await put("/lab/assets/P", JSON.stringify(both)), /names its printing or suggests one/);
    const wrong = { type: "list pool", cards: [{ card: "Sol Ring", shown: { set: "m10", number: "146" } }] };
    await refused(await put("/lab/assets/P", JSON.stringify(wrong)), /that printing is Lightning Bolt/);

    // Membership has no copies to split: the first suggestion stands.
    expect((await put("/lab/assets/P", "1 Sol Ring\n1 Sol Ring (CMR) 472\n1 Sol Ring (C21) 263", "text/plain")).status).toBe(201);
    expect(db.prepare("SELECT printing_id, shown_id FROM pool_members").all()).toEqual([{ printing_id: "", shown_id: "sol-cmr" }]);
    // A new suggestion replaces it.
    await put("/lab/assets/P", "1 Sol Ring (C21) 263", "text/plain");
    expect(db.prepare("SELECT printing_id, shown_id FROM pool_members").all()).toEqual([{ printing_id: "", shown_id: "sol-c21" }]);
  });

  it("puts a decklist as JSON, making the zones it names, and refuses a zone it does not own", async () => {
    const at = "/lab/assets/Izzet";
    const body = { type: "decklist", format: "commander", zones: { main: [{ card: "Lightning Bolt", qty: 4 }], side: [{ oracle: "sol" }] } };
    expect(await (await put(at, JSON.stringify(body))).json()).toEqual({ created: true, zones: { main: 4, side: 1 } });
    const me = await (await app.request(at, { headers: auth })).json();
    expect(me).toMatchObject({ type: "decklist", format: "commander", zones: { main: { names: ["main"] }, side: { names: ["side"] } } });

    // Its main repointed at a checklist elsewhere: shared, so not the API's to write.
    db.exec(`INSERT INTO assets (id, parent_id, name, type) VALUES ('core', 'root', 'Core', 'exact checklist')`);
    db.exec(`UPDATE asset_refs SET target_id = 'core' WHERE role = 'main'`);
    const res = await put(at, JSON.stringify({ type: "decklist", zones: { main: [] } }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/its main is not its own/);
    expect((await put(at, JSON.stringify({ type: "decklist", zones: { mian: [] } }))).status).toBe(400);
  });

  it("deletes an asset and what is below it, but not copies, and not what is pinned", async () => {
    await put("/lab/assets/Pools/ramp", "1 Sol Ring", "text/plain");
    const del = (path: string) => app.request(path, { method: "DELETE", headers: auth });
    expect((await del("/lab/assets/Pools")).status).toBe(204);
    expect(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE name IN ('Pools', 'ramp')").get()).toEqual({ n: 0 });
    expect((await del("/lab/assets/Pools")).status).toBe(404);
    const held = await del("/lab/assets/Binders");
    expect(held.status).toBe(409);
    expect((await held.json()).error).toMatch(/copies are recorded/);
    // A checklist a decklist's zone pins.
    await put("/lab/assets/Izzet", JSON.stringify({ type: "decklist", zones: { main: [] } }));
    db.exec(`INSERT INTO assets (id, parent_id, name, type) VALUES ('core', 'root', 'Core', 'exact checklist')`);
    db.exec(`UPDATE asset_refs SET target_id = 'core' WHERE role = 'main'`);
    expect((await del("/lab/assets/Core")).status).toBe(409);
  });

  it("refuses what it cannot do, writing nothing", async () => {
    const refused = async (res: Response, status: number, why: RegExp) => {
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(why);
    };
    await refused(await put("/lab/assets/Binders/Red", JSON.stringify({ type: "list pool", cards: [] })), 409, /is a place/);
    await refused(await put("/lab/assets/P", JSON.stringify({ type: "sum", cards: [] })), 400, /"list pool", "query pool", "decklist" or "place"/);
    await refused(await put("/lab/assets/P", JSON.stringify({ type: "list pool", cards: [{ name: "Sol Ring" }] })), 400, /unknown key `name`/);
    await refused(await put("/lab/assets/P", "{"), 400, /not JSON/);
    // A card the store has never had is named, and never fetched.
    await refused(await put("/lab/assets/P", "1 Mana Crypt", "text/plain"), 400, /Not in the card store:\nMana Crypt/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE name = 'P'").get()).toEqual({ n: 0 });
    expect(onWrite).not.toHaveBeenCalled();
  });

  describe("collections", () => {
    // A sum: Box and Binder count; a folder's place and a checklist under it do not.
    beforeEach(() => {
      db.exec(`INSERT INTO assets (id, parent_id, name, type) VALUES
        ('mine', 'root', 'Mine', 'sum'),
        ('box', 'mine', 'Box', 'place'),
        ('binder', 'mine', 'Binder', 'place'),
        ('wants', 'mine', 'Wants', 'checklist'),
        ('trade', 'mine', 'Trade', 'folder'),
        ('loose', 'trade', 'Loose', 'place')`);
      db.exec(`INSERT INTO lines (asset_id, oracle_id, printing_id, qty) VALUES
        ('box', 'bolt', '', 2), ('box', 'bolt', 'bolt-m10', 1), ('box', 'sol', '', 1),
        ('binder', 'bolt', '', 1),
        ('wants', 'sol', '', 4),
        ('loose', 'sol', '', 9)`);
    });
    const get = async (path: string) => {
      const res = await app.request(path, { headers: auth });
      return { status: res.status, body: await res.json() };
    };

    it("adds a sum up over the places below it, printings together", async () => {
      expect((await get("/lab/collections/Mine")).body).toEqual({
        path: ["Mine"],
        type: "sum",
        cards: [
          { card: "Lightning Bolt", oracle: "bolt", qty: 4 },
          { card: "Sol Ring", oracle: "sol", qty: 1 },
        ],
      });
    });

    it("says where, with by_place, and narrows to the cards asked for", async () => {
      const { body } = await get("/lab/collections/Mine?by_place=true&cards=lightning%20bolt&cards=Acidic%20Slime");
      expect(body.cards).toEqual([
        {
          card: "Lightning Bolt",
          oracle: "bolt",
          qty: 4,
          places: [
            { path: "/Mine/Binder", qty: 1 },
            { path: "/Mine/Box", qty: 3 },
          ],
        },
      ]);
    });

    it("reads a place as itself", async () => {
      const { body } = await get("/lab/collections/Mine/Box?by_place=true&cards=Sol%20Ring");
      expect(body).toEqual({ path: ["Mine", "Box"], type: "place", cards: [{ card: "Sol Ring", oracle: "sol", qty: 1, places: [{ path: "/Mine/Box", qty: 1 }] }] });
    });

    it("refuses what is not a collection, a card no one knows, and a bad by_place", async () => {
      const refused = async (path: string, status: number, why: RegExp) => {
        const { status: s, body } = await get(path);
        expect(s).toBe(status);
        expect(body.error).toMatch(why);
      };
      await refused("/lab/collections/Mine/Wants", 400, /is a checklist, not a collection/);
      await refused("/lab/collections/Mine/Nope", 404, /Nothing at/);
      await refused("/lab/collections/Mine?cards=Mana%20Crypt", 400, /Not in the card store:\nMana Crypt/);
      await refused("/lab/collections/Mine?by_place=yes", 400, /`by_place` is `true` or `false`/);
    });
  });

  describe("fetching what the store has never had", () => {
    // Stands in for the app's channel: answers from a known list, into the store, and counts.
    const KNOWN: Record<string, [id: string, oracle: string]> = { "Mana Crypt": ["crypt-2xm", "crypt"] };
    let calls: string[][];
    const withFetch = (fail = false) => {
      calls = [];
      return createApp(async () => "secret", {
        open: async () => ({
          lab: sqlOver(db),
          cards: sqlOver(cards),
          fetch: async (ids) => {
            calls.push(ids.map((i) => ("name" in i ? i.name : JSON.stringify(i))));
            if (fail) throw new Error("HTTP 500");
            const found = ids.flatMap((i) => ("name" in i && KNOWN[i.name] ? [i.name] : []));
            for (const name of found) {
              const [id, oracle] = KNOWN[name];
              cards
                .prepare(
                  `INSERT INTO cards (id, oracle_id, name, set_code, set_name, collector_number, released_at, rarity, layout, data, cached_at)
                   VALUES (?, ?, ?, '2xm', 'Set', '1', '2020-01-01', 'mythic', 'normal', '{"lang":"en"}', '2020-01-01')`,
                )
                .run(id, oracle, name);
            }
            return { found: [] };
          },
        }),
        onWrite,
      });
    };
    const putWith = (a: ReturnType<typeof createApp>, path: string, body: string) =>
      a.request(path, { method: "PUT", headers: { ...auth, "Content-Type": "text/plain" }, body });

    it("fetches only the unknown cards, once, then writes", async () => {
      // Twice in the list, once in the request.
      const res = await putWith(withFetch(), "/lab/assets/P", "1 Sol Ring\n1 Mana Crypt\n1 mana crypt");
      expect(res.status).toBe(201);
      expect(calls).toEqual([["Mana Crypt"]]);
      // Now in the store: no second fetch.
      await putWith(withFetch(), "/lab/assets/P", "1 Mana Crypt");
      expect(calls).toEqual([]);
    });

    it("refuses what Scryfall does not know either, writing nothing", async () => {
      const res = await putWith(withFetch(), "/lab/assets/P", "1 Sol Ring\n1 Zzyzx Not A Card");
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/Zzyzx Not A Card: no card has that name/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE name = 'P'").get()).toEqual({ n: 0 });
    });

    it("fetches at most 150 a call, and says when Scryfall did not answer", async () => {
      const many = Array.from({ length: 151 }, (_, i) => `1 Unknown ${i}`).join("\n");
      const res = await putWith(withFetch(), "/lab/assets/P", many);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/151 cards are not in the card store/);
      expect(calls).toEqual([]);
      const down = await putWith(withFetch(true), "/lab/assets/P", "1 Mana Crypt");
      expect(down.status).toBe(503);
      expect((await down.json()).error).toMatch(/Try again later, not at once/);
    });
  });
});
