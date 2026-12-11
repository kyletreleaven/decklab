import { describe, expect, it } from "vitest";
import { scheduledFetch } from "./scheduler";

/**
 * Contract tests for the Scryfall API.
 *
 * These exist mainly as **executable documentation** of the assumptions
 * `scryfall.ts` and the importer rely on. They hit the live network, so they are
 * skipped by default and only run when asked:
 *
 *     npm run test:contract
 *
 * Each test names what breaks if the assumption stops holding. When one fails,
 * the fix is usually in our code, not in the test.
 */

const ENABLED = !!process.env.SCRYFALL_CONTRACT;

const API = "https://api.scryfall.com";
const UA = "DeckLab/0.1.0 (contract tests)";

/**
 * Every request in this file shares one queue — the app's own scheduler, not a
 * per-call sleep.
 *
 * A `setTimeout` before each fetch spaces nothing: it is a delay, not a
 * serialisation, so anything overlapping just sleeps concurrently and then
 * fires together. Scryfall's limit is per *client*, so the whole file has to
 * share one pipe or a long run trips 429 and every assertion after it fails for
 * a reason that has nothing to do with the contract.
 *
 * The background lane specifically: FIFO and never evicted. The interactive
 * lane would have same-key requests supersede each other, which for a test
 * means the request silently never happens.
 */
const send = scheduledFetch(fetch);

const request = (path: string, init?: RequestInit): Promise<Response> =>
  send(`${API}${path}`, init, { lane: "background" });

async function get(path: string): Promise<Response> {
  return request(path, {
    headers: { Accept: "application/json", "User-Agent": UA },
  });
}

async function post(path: string, body: unknown): Promise<Response> {
  return request(path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": UA,
    },
    body: JSON.stringify(body),
  });
}

/** Sol Ring — heavily reprinted, so a good probe for printing behaviour. */
const SOL_RING_ORACLE = "6ad8011d-3471-4369-9d68-b264cc027487";

describe.runIf(ENABLED)("scryfall contract", () => {
  describe("search", () => {
    it("404s an empty result set rather than returning zero rows", async () => {
      // scryfall.ts catches this and converts it to an empty page. Without the
      // catch, an ordinary "no matches" search surfaces as an error.
      const res = await get("/cards/search?q=name:zzzznotarealcard");
      expect(res.status).toBe(404);
    });

    it("accepts `oracleid:` as the printings-lookup prefix", async () => {
      // Not `oracle_id:`. The printings carousel is built on this.
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints`,
      );
      expect(res.ok).toBe(true);
      const body = await res.json();
      expect(body.object).toBe("list");
      expect(body.total_cards).toBeGreaterThan(50);
    });

    it("returns several printings from the same set under unique=prints", async () => {
      // Variants (borderless, showcase, surge foil) share a set code, so the
      // carousel must label by collector number or they look like duplicates.
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints`,
      );
      const body = await res.json();
      const perSet = new Map<string, number>();
      for (const card of body.data) {
        perSet.set(card.set, (perSet.get(card.set) ?? 0) + 1);
      }
      expect([...perSet.values()].some((n) => n > 1)).toBe(true);
    });

    it("draws a unique=cards row as a printing that matched the search", async () => {
      // Breaks: the All Magic view's Matches grain (docs/inventory/buckets.md →
      // *Drawing a pattern at printing grain*) draws each card as its row's
      // printing, and puts on it only copies that might match. Bolt's newest
      // printing is not M10's, so a row drawn as the newest would show here.
      const body = await (
        await get(`/cards/search?q=${encodeURIComponent('!"Lightning Bolt" s:m10')}&unique=cards`)
      ).json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].set).toBe("m10");
    });

    it("distinguishes foil-only printings with a ★ collector number", async () => {
      // e.g. Warhammer 40k surge foils are separate printings sharing a base
      // collector number; `variantTraits()` leans on the single-finish signal.
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints`,
      );
      const body = await res.json();
      const starred = body.data.filter((c: { collector_number: string }) =>
        c.collector_number.includes("★"),
      );
      expect(starred.length).toBeGreaterThan(0);
    });
  });

  describe("query grammar", () => {
    /**
     * The grammar a local parser has to match if collection search is to mean
     * the same thing as All Magic search. Each is asserted by *relationship*
     * rather than absolute count, so these do not fail every time a set is
     * released.
     */
    const count = async (q: string): Promise<number> => {
      const res = await get(`/cards/search?q=${encodeURIComponent(q)}`);
      if (res.status === 404) return 0;
      const body = await res.json();
      return body.total_cards ?? 0;
    };

    it("treats juxtaposition as AND", async () => {
      const both = await count("c:r t:creature");
      const justRed = await count("c:r");
      expect(both).toBeGreaterThan(0);
      expect(both).toBeLessThan(justRed);
    });

    it("supports parentheses and `or`, and the grouping really binds", async () => {
      const anded = await count("c:r t:creature");
      const ored = await count("(c:r or c:w) t:creature");
      // If the parens were ignored this would not be strictly larger.
      expect(ored).toBeGreaterThan(anded);
    });

    it("supports an explicit `and` keyword", async () => {
      const n = await count("t:land and mv>3");
      expect(n).toBeGreaterThan(0);
      expect(n).toBe(await count("t:land mv>3"));
    });

    it("supports nested groups mixing and/or", async () => {
      expect(await count("t:creature (c:r or (c:w and mv<=2))")).toBeGreaterThan(0);
    });

    it("supports `-` negation", async () => {
      const red = await count("c:r");
      const redNonCreature = await count("-t:creature c:r");
      expect(redNonCreature).toBeGreaterThan(0);
      expect(redNonCreature).toBeLessThan(red);
    });
  });

  describe("sorting", () => {
    /**
     * Sorting the universe cannot be done locally — a page is 175 rows of tens
     * of thousands — so it has to be pushed into `order=`/`dir=`. These pin the
     * semantics that decision rests on.
     */
    const names = async (query: string, params = ""): Promise<string[]> => {
      const res = await get(
        `/cards/search?q=${encodeURIComponent(query)}${params}`,
      );
      if (res.status === 404) return [];
      const body = await res.json();
      return (body.data ?? []).map((c: { name: string }) => c.name);
    };

    it("rejects `order:` inside parentheses — it is a display option, not a predicate", async () => {
      // Why the sort control cannot simply be compiled into the query text
      // alongside the facets: display options are only legal at the top level.
      const res = await get(
        `/cards/search?q=${encodeURIComponent("t:creature (order:cmc or c:r)")}`,
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.details).toMatch(/parentheses/i);
    });

    it("takes `order` as a URL parameter or as an in-query term", async () => {
      const viaParam = await names("t:creature", "&order=cmc");
      const viaQuery = await names("t:creature order:cmc");
      expect(viaParam.length).toBeGreaterThan(0);
      expect(viaQuery).toEqual(viaParam);
    });

    it("lets an in-query `order:` beat the URL parameter", async () => {
      // The trap for a sort control: a user typing `order:` into the search box
      // silently overrides it, so we either strip display options when
      // compiling or reflect them back into the control.
      const conflicted = await names("t:creature order:cmc", "&order=name");
      const byCmc = await names("t:creature", "&order=cmc");
      expect(conflicted).toEqual(byCmc);
    });

    it("defaults direction per sort key, so `dir` is not optional", async () => {
      // cmc ascends by default, usd descends. Anything relying on one default
      // for every key gets the price list backwards.
      expect(await names("t:creature", "&order=cmc")).toEqual(
        await names("t:creature", "&order=cmc&dir=asc"),
      );
      expect(await names("t:creature", "&order=usd")).toEqual(
        await names("t:creature", "&order=usd&dir=desc"),
      );
    });

    it("accepts `direction:` as the in-query spelling of `dir`", async () => {
      expect(await names("t:creature order:cmc direction:desc")).toEqual(
        await names("t:creature", "&order=cmc&dir=desc"),
      );
    });

    it("accepts `*` as a catch-all query", async () => {
      // The pool opens on this rather than an empty grid, and Scryfall rejects
      // an empty `q`. Compared against two unrelated always-true predicates: if
      // `*` ever became a narrowing term these would diverge.
      const res = await get("/cards/search?q=*");
      expect(res.status).toBe(200);
      const total = (await res.json()).total_cards;
      expect(total).toBeGreaterThan(20000);

      for (const equivalent of ["c>=0", "year>=0"]) {
        const other = await get(
          `/cards/search?q=${encodeURIComponent(equivalent)}`,
        );
        expect((await other.json()).total_cards).toBe(total);
      }
    });
  });

  describe("batching printings", () => {
    it("accepts several oracleid terms joined by or", async () => {
      // The basis for fetching print runs for a page of results in one request
      // instead of one request per card.
      const bolt = await (await get("/cards/named?exact=Lightning+Bolt")).json();
      const q = encodeURIComponent(
        `oracleid:${SOL_RING_ORACLE} or oracleid:${bolt.oracle_id}`,
      );

      const res = await get(`/cards/search?q=${q}&unique=prints`);
      expect(res.ok).toBe(true);
      const body = await res.json();

      const names = new Set(body.data.map((c: { name: string }) => c.name));
      expect(names.has("Sol Ring")).toBe(true);
      expect(names.has("Lightning Bolt")).toBe(true);
    });

    it("caps a page at 175 results and flags has_more", async () => {
      // The real constraint on batch size — NOT URL length. A batch of popular
      // cards averaging ~19 printings each overflows this and silently returns
      // only some of the requested cards, so batches must be sized against
      // expected printings or follow has_more.
      const res = await get("/cards/search?q=t:creature&unique=prints");
      const body = await res.json();

      expect(body.data.length).toBeLessThanOrEqual(175);
      expect(body.has_more).toBe(true);
      expect(body.next_page).toContain("page=2");
    });

    it("combines batching with CSV, which is how backfill should fetch", async () => {
      const bolt = await (await get("/cards/named?exact=Lightning+Bolt")).json();
      const q = encodeURIComponent(
        `oracleid:${SOL_RING_ORACLE} or oracleid:${bolt.oracle_id}`,
      );

      const res = await get(`/cards/search?q=${q}&unique=prints&format=csv`);
      expect(res.ok).toBe(true);

      const text = await res.text();
      const header = text.split("\n")[0];
      expect(header).toContain("scryfall_id");
      // Well under the JSON weight for the same rows.
      expect(text.length).toBeLessThan(200_000);
    });
  });

  describe("response formats", () => {
    it("serves CSV far more cheaply than JSON for the same query", async () => {
      // The basis for a lightweight printings index: ~20x smaller.
      const path = `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints`;
      const json = await (await get(path)).text();
      const csv = await (await get(`${path}&format=csv`)).text();

      expect(csv.length).toBeLessThan(json.length / 5);
    });

    it("exposes the columns a printings index needs", async () => {
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints&format=csv`,
      );
      const header = (await res.text()).split("\n")[0].split(",");

      for (const column of [
        "set",
        "collector_number",
        "rarity",
        "name",
        "image_uri",
        "scryfall_id",
      ]) {
        expect(header).toContain(column);
      }
    });

    it("cannot answer a local query: CSV omits most searchable fields", async () => {
      // The reason a CSV-backed cache would only *identify* cards, not let you
      // search them. `compileQuery` filters on colour identity, oracle text,
      // power/toughness and keywords — none of which survive the CSV. So the
      // 20x saving buys a printings index, not a searchable one.
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints&format=csv`,
      );
      const header = (await res.text()).split("\n")[0].split(",");

      for (const present of ["type_line", "cmc", "name", "scryfall_id"]) {
        expect(header).toContain(present);
      }
      for (const absent of [
        "oracle_text",
        "colors",
        "color_identity",
        "keywords",
        "power",
        "toughness",
        "released_at",
      ]) {
        expect(header).not.toContain(absent);
      }
    });

    it("does NOT provide set_name or frame data in CSV", async () => {
      // Documents the gap: set names come from /sets, and variant traits
      // (border_color, frame_effects, finishes) still need the full object.
      const res = await get(
        `/cards/search?q=oracleid:${SOL_RING_ORACLE}&unique=prints&format=csv`,
      );
      const header = (await res.text()).split("\n")[0].split(",");

      expect(header).not.toContain("set_name");
      expect(header).not.toContain("frame_effects");
      expect(header).not.toContain("finishes");
    });
  });

  describe("collection endpoint", () => {
    it("echoes unresolved identifiers in not_found", async () => {
      // The importer reports these as unmatched lines.
      const res = await post("/cards/collection", {
        identifiers: [{ name: "Sol Ring" }, { name: "Definitely Not A Real Card" }],
      });
      const body = await res.json();

      expect(body.data.map((c: { name: string }) => c.name)).toContain("Sol Ring");
      expect(body.not_found).toEqual([{ name: "Definitely Not A Real Card" }]);
    });

    it("resolves by set and collector number, preserving exact printings", async () => {
      // Import's first pass depends on this; without it every line would fall
      // back to a name lookup and lose the printing.
      const res = await post("/cards/collection", {
        identifiers: [{ set: "c21", collector_number: "263" }],
      });
      const body = await res.json();

      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe("Sol Ring");
      expect(body.data[0].set).toBe("c21");
    });

    it("rejects more than 75 identifiers", async () => {
      // Why the importer chunks. If this limit rises we can enlarge the batch.
      const res = await post("/cards/collection", {
        identifiers: Array.from({ length: 76 }, () => ({ name: "Sol Ring" })),
      });
      expect(res.ok).toBe(false);
    });
  });

  describe("card objects", () => {
    it("carries oracle_id, and image_uris with the sizes we render", async () => {
      const res = await get("/cards/named?exact=Sol+Ring");
      const card = await res.json();

      expect(card.oracle_id).toBeTruthy();
      for (const size of ["small", "normal", "large", "art_crop"]) {
        expect(card.image_uris[size]).toMatch(/^https:\/\//);
      }
    });

    it("puts images on faces rather than the card for double-faced layouts", async () => {
      // Why `normalize()` falls back to card_faces[0].image_uris.
      const res = await get("/cards/named?exact=Delver+of+Secrets+//+Insectile+Aberration");
      const card = await res.json();

      expect(card.image_uris).toBeUndefined();
      expect(card.card_faces[0].image_uris.normal).toMatch(/^https:\/\//);
    });

    it("does NOT embed a card's printings — only a pointer to them", async () => {
      // The carousel therefore always costs a second request. A card object is
      // ~5KB and carries no print run, so there is no "look up the card and get
      // its sets" shortcut, however much we might want one.
      const res = await get("/cards/named?exact=Sol+Ring");
      const card = await res.json();

      expect(card.printings).toBeUndefined();
      expect(card.prints).toBeUndefined();
      expect(card.sets).toBeUndefined();

      // What you get instead is a URL to run yourself.
      expect(card.prints_search_uri).toContain("oracleid");
      expect(card.prints_search_uri).toContain("unique=prints");
    });

    it("describes only its own printing on the card object", async () => {
      // set/set_name/collector_number are printing-level and describe *this*
      // printing, which is why the panel splits oracle from printing fields.
      const res = await get("/cards/named?exact=Sol+Ring");
      const card = await res.json();

      expect(typeof card.set).toBe("string");
      expect(typeof card.collector_number).toBe("string");
      expect(card.reprint).toBe(true);
    });

    it("is mostly URLs rather than card data", async () => {
      // Justifies not persisting the raw payload: we store `data` verbatim
      // today, and the great majority of those bytes are affiliate links,
      // API self-references and image URLs we can regenerate or ignore.
      // Ratios rather than absolute sizes, so new Scryfall fields do not break
      // this — the claim is about proportion, not bytes.
      const res = await get("/cards/named?exact=Sol+Ring");
      const card = await res.json();

      const bytes = (value: unknown) => JSON.stringify(value ?? null).length;
      const total = bytes(card);

      const urlHeavy =
        bytes(card.image_uris) +
        bytes(card.purchase_uris) +
        bytes(card.related_uris);

      const CORE = [
        "name",
        "mana_cost",
        "type_line",
        "oracle_text",
        "cmc",
        "colors",
        "color_identity",
        "power",
        "toughness",
        "rarity",
        "set",
        "collector_number",
        "released_at",
        "keywords",
      ];
      const core = CORE.reduce((sum, key) => sum + bytes(card[key]), 0);

      expect(total).toBeGreaterThan(3000);
      expect(urlHeavy / total).toBeGreaterThan(0.3);
      // The stuff we actually search and display is a rounding error.
      expect(core / total).toBeLessThan(0.15);
    });

    it("reports legalities per format as a flat string map", async () => {
      const res = await get("/cards/named?exact=Black+Lotus");
      const card = await res.json();

      expect(card.legalities.commander).toBe("banned");
      expect(card.legalities.vintage).toBe("restricted");
    });
  });

  /**
   * `in:<set>` is answered locally from the set's printings, walked as
   * `printingsInSet` walks them (docs/query-language.md → *`in:` locally*).
   * Three requests: The Dark is one page either way.
   */
  describe("in:", () => {
    it("names the same cards as the walk of the set's printings, whose page 1 total is its length", async () => {
      // Breaks: local in:<set> drifts from Scryfall's, and a stale set is refetched every check.
      const prints = await (await get("/cards/search?q=e%3Adrk&unique=prints&order=set&dir=asc")).json();
      const cards = await (await get("/cards/search?q=in%3Adrk&unique=cards")).json();
      expect(prints.has_more).toBe(false);
      expect(cards.has_more).toBe(false);
      expect(prints.total_cards).toBe(prints.data.length);

      const walked = new Set(prints.data.map((c: { oracle_id: string }) => c.oracle_id));
      const members = new Set(cards.data.map((c: { oracle_id: string }) => c.oracle_id));
      expect([...walked].sort()).toEqual([...members].sort());
    });

    it("has no language code that is also a set code", async () => {
      // Breaks: `in:<language>` is refused by name, so a set with that code could never be asked for.
      const LANGUAGES = ["en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht", "he", "la", "grc", "ar", "sa", "ph", "qya"];
      const sets = await (await get("/sets")).json();
      const codes = new Set(sets.data.map((s: { code: string }) => s.code));
      expect(LANGUAGES.filter((l) => codes.has(l))).toEqual([]);
    });
  });

  describe("autocomplete", () => {
    it("returns a flat array of names under data", async () => {
      const res = await get("/cards/autocomplete?q=lightn");
      const body = await res.json();

      expect(Array.isArray(body.data)).toBe(true);
      expect(typeof body.data[0]).toBe("string");
    });
  });
});
