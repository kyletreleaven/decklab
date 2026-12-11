import { describe, expect, it } from "vitest";
import { canonicalV5, dumpV5, LibraryFormatError, loadV5, type V5Library } from "./v5";

const T1 = "2026-03-01T14:02:11.000Z";
const T2 = "2026-10-20T09:15:40.123Z";
const SOL = "6ad8011d-3471-4369-9d68-b264cc027487";
const ATRAXA = "d0b8ee6b-1a6b-4b2e-9e3a-000000000001";

const pinned = (...names: string[]) => ({ byName: false, rooted: false, names, facets: [] });

function sample(): V5Library {
  return {
    attributes: { condition: "condition", note: "text" },
    assets: [
      {
        path: ["Bulk box"],
        type: "place",
        storage: "box",
        checks: { byName: false, rooted: true, names: ["Wishlist"], facets: [] },
        created: T1,
        updated: T2,
        cards: [
          { bucket: { card: "Sol Ring", oracle: SOL, attrs: {} }, qty: 2, added: T1 },
          {
            bucket: { card: "Sol Ring", oracle: SOL, printing: { set: "c21", number: "263", lang: "en" }, finish: "foil", attrs: {} },
            qty: 1,
          },
          {
            bucket: { card: "Sol Ring", oracle: SOL, printing: { set: "cmr", number: "472", lang: "ja" }, attrs: { condition: "LP", note: 'from "Dave"' } },
            qty: 1,
          },
        ],
      },
      { path: ['St. Louis', 'Trade/Keep'], type: "place", cards: [] },
      {
        path: ["Wishlist"],
        type: "checklist",
        cards: [{ bucket: { card: "Mana Crypt", attrs: {} }, min: 1 }],
      },
      { path: ["pools", "ramp"], type: "list pool", cards: [{ bucket: { card: "Cultivate", attrs: {} } }] },
      { path: ["pools", "cheap blue"], type: "query pool", query: "c:u usd<1" },
      {
        path: ["Decks", "Atraxa v1.2"],
        type: "decklist",
        format: "commander",
        shows: { byName: false, rooted: false, names: [], facets: ["arranged", "by_mana"] },
        created: T1,
        updated: T2,
        zones: {
          commander: pinned("commander"),
          main: { byName: false, rooted: true, names: ["Cores", "core"], facets: [] },
          side: { byName: true, rooted: true, names: ["Sideboards", "current"], facets: [] },
        },
      },
      {
        path: ["Decks", "Atraxa v1.2", "commander"],
        type: "exact checklist",
        created: T1,
        updated: T2,
        cards: [
          {
            bucket: { card: "Atraxa, Praetors' Voice", oracle: ATRAXA, printing: { set: "2xm", number: "190", lang: "en" }, attrs: {} },
            qty: 1,
            added: T1,
          },
        ],
      },
      {
        path: ["Decks", "Atraxa v1.2", "maybe"],
        type: "checklist",
        cards: [{ bucket: { card: "Doubling Season", attrs: {} }, min: 1 }],
      },
      {
        path: ["Decks", "Atraxa v1.2", "piles"],
        type: "arrangement",
        of: { byName: false, rooted: true, names: ["Decks", "Atraxa v1.2"], facets: [] },
        piles: [
          { name: "Ramp", cards: [{ bucket: { card: "Sol Ring", oracle: SOL, attrs: {} } }] },
          { name: "Draw", query: ":draw" },
        ],
      },
      {
        path: ["Cores", "core"],
        type: "exact checklist",
        notes: "shared by three decks",
        cards: [{ bucket: { card: "Sol Ring", oracle: SOL, attrs: {} }, qty: 1 }],
      },
      { path: ["Empty"], type: "folder", notes: "for later" },
    ],
  };
}

const load = (body: string) => loadV5(`format = "decklab-library"\nversion = 5\n${body}`);

describe("library file, version 5", () => {
  it("round-trips: load(dump(lib)) is lib", () => {
    const lib = sample();
    expect(loadV5(dumpV5(lib))).toEqual(canonicalV5(lib));
  });

  it("dumps to the same text twice", () => {
    const text = dumpV5(sample());
    expect(dumpV5(loadV5(text))).toBe(text);
  });

  it("writes a zone inline when it is the deck's own child with a decklist's defaults", () => {
    const text = dumpV5(sample());
    expect(text).toContain("[asset.zones]\ncommander = [");
    expect(text).toContain("main = '/Cores/core'");
    expect(text).toContain("side = '&/Sideboards/current'");
    expect(text).not.toContain("path = '/Decks/\"Atraxa v1.2\"/commander'");
  });

  it("writes a zone as its own asset when it has anything of its own", () => {
    const lib = sample();
    const commander = lib.assets[6];
    commander.notes = "the face of the deck";
    const text = dumpV5(lib);
    expect(text).toContain("commander = 'commander'");
    expect(text).toContain("path = '/Decks/\"Atraxa v1.2\"/commander'");
    expect(loadV5(text)).toEqual(canonicalV5(lib));
  });

  it("quotes names in paths, as literal strings", () => {
    expect(dumpV5(sample())).toContain(`path = '/"St. Louis"/"Trade/Keep"'`);
  });

  it("leaves out what is absent, and fills nothing in", () => {
    const lib = load(`
[[asset]]
path = '/Box'
type = "place"
cards = [ { card = "Sol Ring", qty = 2 } ]
`);
    expect(lib.assets[0]).toEqual({
      path: ["Box"],
      type: "place",
      cards: [{ bucket: { card: "Sol Ring", attrs: {} }, qty: 2 }],
    });
  });

  it("takes a line that says which card by any means, and refuses one that does not", () => {
    const lib = load(`
[[asset]]
path = '/Box'
type = "place"
cards = [
  { qty = 1, set = "c21", number = "263" },
  { oracle = "${SOL}", qty = 1 },
  { card = "Sol Ring", qty = 1, finish = "foil" },
]
`);
    expect(lib.assets).toHaveLength(1);
    expect(() =>
      load(`[[asset]]\npath = '/Box'\ntype = "place"\ncards = [ { qty = 1, finish = "foil" } ]`),
    ).toThrow(/which card/);
  });

  it("takes `pool` and lets the key decide which kind", () => {
    const lib = load(`
[[asset]]
path = '/q'
type = "pool"
query = "t:land"

[[asset]]
path = '/l'
type = "pool"
cards = []
`);
    expect(lib.assets.map((a) => a.type)).toEqual(["query pool", "list pool"]);
  });

  it("refuses what a hand-written file could get wrong", () => {
    const cases: [string, RegExp][] = [
      [`[[asset]]\npath = '/a'\ntype = "place"\ncolour = "red"`, /unknown key `colour`/],
      [`[[asset]]\npath = '/a'\ntype = "binder"`, /unknown type "binder"/],
      [`[[asset]]\npath = '/a'\ntype = "pool"\nquery = "x"\ncards = []`, /not both/],
      [`[[asset]]\npath = '/a'\ntype = "pool"`, /needs `cards` or `query`/],
      [`[[asset]]\npath = '/a'\ntype = "place"\ncards = [ { card = "X", qty = 1, set = "c21" } ]`, /both `set` and `number`/],
      [`[[asset]]\npath = '/a'\ntype = "place"\ncards = [ { card = "X", qty = 1, attrs = { signed = true } } ]`, /not declared/],
      [`[[asset]]\npath = '/a'\ntype = "place"\ncards = [ { card = "X", qty = 1 }, { card = "X", qty = 2 } ]`, /same bucket/],
      // A checklist's lines are minimums, an exact one's exact; no ranges, no background.
      [`[[asset]]\npath = '/a'\ntype = "checklist"\ncards = [ { card = "X", qty = 1 } ]`, /unknown key `qty`/],
      [`[[asset]]\npath = '/a'\ntype = "checklist"\ncards = [ { card = "X", min = 1, max = 3 } ]`, /unknown key `max`/],
      [`[[asset]]\npath = '/a'\ntype = "checklist"\ncards = [ { card = "X", min = 0 } ]`, /`min` must be a whole number of at least 1/],
      [`[[asset]]\npath = '/a'\ntype = "checklist"\nunlisted = "any"\ncards = []`, /unknown key `unlisted`/],
      [`[[asset]]\npath = '/a'\ntype = "exact checklist"\ncards = [ { card = "X", min = 1 } ]`, /unknown key `min`/],
      [`[[asset]]\npath = '/a'\ntype = "collection"`, /an asset is a place/],
      // A decklist's commander and main are exact; its sideboard may be either.
      [`[[asset]]\npath = '/c'\ntype = "checklist"\ncards = []\n\n[[asset]]\npath = '/d'\ntype = "decklist"\n\n[asset.zones]\nmain = '/c'`, /is a checklist, not an exact checklist/],
      [`[[asset]]\npath = '/a'\ntype = "place"\n\n[[asset]]\npath = '/a'\ntype = "place"`, /two assets/],
      [`[[asset]]\npath = '/a/b'\ntype = "place"\n\n[[asset]]\npath = '/a'\ntype = "place"`, /before its parent/],
      [`[[asset]]\npath = '/d'\ntype = "decklist"\n\n[asset.zones]\nmain = '/nowhere'`, /nothing at \/nowhere/],
      [`[[asset]]\npath = '/p'\ntype = "place"\n\n[[asset]]\npath = '/d'\ntype = "decklist"\n\n[asset.zones]\nmaybe = '/p'`, /unknown key `maybe`/],
      [`[[asset]]\npath = '/d'\ntype = "decklist"\n\n[[asset]]\npath = '/x'\ntype = "arrangement"\nof = '/d.oracle.arranged.by_size'\npiles = []`, /no facet/],
      [`[[asset]]\npath = '/f'\ntype = "folder"\n\n[[asset]]\npath = '/x'\ntype = "arrangement"\nof = '/f'\npiles = []`, /a folder, not a decklist/],
      // A deck: always a `list`, a decklist; zones are places; `shows` one of its arrangements.
      [`[[asset]]\npath = '/d'\ntype = "decklist"\n\n[[asset]]\npath = '/c'\ntype = "checklist"\ncards = []\n\n[[asset]]\npath = '/k'\ntype = "deck"\nlist = '/d'\n\n[asset.zones]\nmain = '/c'`, /a checklist, not a place/],
      [`[[asset]]\npath = '/k'\ntype = "deck"\nformat = "commander"`, /unknown key `format`/],
      [`[[asset]]\npath = '/d'\ntype = "decklist"\nlist = '/d'`, /unknown key `list`/],
      [`[[asset]]\npath = '/p'\ntype = "place"\n\n[[asset]]\npath = '/k'\ntype = "deck"\nlist = '/p'`, /a place, not a decklist/],
      [`[[asset]]\npath = '/k'\ntype = "deck"`, /needs `list`/],
      [`[[asset]]\npath = '/d'\ntype = "decklist"\n\n[[asset]]\npath = '/k'\ntype = "deck"\nshows = '/d.arranged.by_mana'`, /needs `list`/],
      [`[[asset]]\npath = '/d'\ntype = "decklist"\n\n[[asset]]\npath = '/e'\ntype = "decklist"\n\n[[asset]]\npath = '/k'\ntype = "deck"\nlist = '/d'\nshows = '/e.arranged.by_mana'`, /not an arrangement of its decklist/],
      // A collection checks a checklist; a checklist names no collection.
      [`[[asset]]\npath = '/p'\ntype = "place"\ncards = []\n\n[[asset]]\npath = '/c'\ntype = "checklist"\non = '/p'\ncards = []`, /put `checks` on the collection/],
      [`[[asset]]\npath = '/r'\ntype = "list pool"\ncards = []\n\n[[asset]]\npath = '/p'\ntype = "place"\nchecks = '/r'\ncards = []`, /a list pool, not a checklist/],
      [`[[asset]]\npath = '/c'\ntype = "checklist"\ncards = []\nchecks = '/c'`, /unknown key `checks`/],
      // A filtered asset: a base of the type it searches, never itself down the chain.
      [`[[asset]]\npath = '/f'\ntype = "filtered collection"\nquery = "t:elf"`, /needs `base`/],
      [`[[asset]]\npath = '/c'\ntype = "checklist"\ncards = []\n\n[[asset]]\npath = '/f'\ntype = "filtered collection"\nbase = '/c'\nquery = ""`, /a checklist, not a place, sum or filtered collection/],
      [`[[asset]]\npath = '/p'\ntype = "place"\ncards = []\n\n[[asset]]\npath = '/q'\ntype = "query pool"\nbase = '/p'\nquery = ""`, /a place, not a pool/],
      [`[[asset]]\npath = '/r'\ntype = "list pool"\ncards = []\nbase = '/r'`, /only a query pool has `base`/],
      [`[[asset]]\npath = '/a'\ntype = "query pool"\nbase = '/b'\nquery = ""\n\n[[asset]]\npath = '/b'\ntype = "query pool"\nbase = '/a'\nquery = ""`, /come back round/],
    ];
    for (const [body, error] of cases) {
      expect(() => load(body), body).toThrow(LibraryFormatError);
      expect(() => load(body), body).toThrow(error);
    }
  });

  it("accepts a facet chain the ontology declares, and a by-name reference to nothing yet", () => {
    expect(() =>
      load(`
[[asset]]
path = '/d'
type = "decklist"
shows = '.oracle.arranged.by_type'

[asset.zones]
main = '&/not yet'
`),
    ).not.toThrow();
  });

  it("takes a deck: places for zones, written inline like a decklist's, and its decklist's arrangement", () => {
    const text = `format = "decklab-library"
version = 5

[[asset]]
path = '/Decklists/Izzet'
type = "decklist"

[asset.zones]
main = [
  { card = "Lightning Bolt", qty = 1 },
]

[[asset]]
path = '/Decklists/Izzet/piles'
type = "arrangement"
of = '/Decklists/Izzet'
piles = [
  { name = "Burn", query = "o:damage" },
]

[[asset]]
path = '/Decks/Izzet'
type = "deck"
list = '/Decklists/Izzet'
shows = '/Decklists/Izzet/piles'

[asset.zones]
main = [
  { card = "Lightning Bolt", qty = 1, set = "m10", number = "146" },
]
side = '/Boxes/Sideboards'

[[asset]]
path = '/Boxes/Sideboards'
type = "place"
storage = "deck box"
cards = []
`;
    const lib = loadV5(text);
    const main = lib.assets.find((a) => a.path.join("/") === "Decks/Izzet/main");
    expect(main).toMatchObject({ type: "place", cards: [{ qty: 1 }] });
    expect(dumpV5(loadV5(dumpV5(lib)))).toBe(dumpV5(lib));
    expect(dumpV5(lib)).toContain("main = [\n  { card = \"Lightning Bolt\", qty = 1, set = \"m10\", number = \"146\" },\n]");
    // A facet of its decklist does as well as a stored arrangement of it.
    expect(() => loadV5(text.replace("shows = '/Decklists/Izzet/piles'", "shows = '/Decklists/Izzet.oracle.arranged.by_type'"))).not.toThrow();
  });

  it("takes a decklist's sideboard as a plain checklist, written as its own asset", () => {
    const text = `format = "decklab-library"
version = 5

[[asset]]
path = '/d'
type = "decklist"

[asset.zones]
side = 'side'

[[asset]]
path = '/d/side'
type = "checklist"
cards = [
  { card = "Pyroblast", min = 1 },
]
`;
    expect(dumpV5(loadV5(text))).toBe(text);
  });

  it("points a schema 4 file at the converter", () => {
    expect(() => loadV5('format = "decklab-library"\nschema = 4\n')).toThrow(/decklab convert/);
  });
});
