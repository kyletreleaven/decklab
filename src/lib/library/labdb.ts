import { filtersColumn, filtersOfColumn } from "../filters";
import { formatRef, parseRef, pathKey, resolveNames, type Ref } from "../paths";
import type { Identifier } from "../scryfall";
import type { Sql } from "../sql";
import type { Card } from "../types";
import {
  canonicalV5,
  LibraryFormatError,
  ZONES,
  type Asset,
  type AssetOf,
  type AttributeType,
  type AttributeValue,
  type Bucket,
  type Pile,
  type Printing,
  type V5Library,
  type Zone,
} from "./v5";

/**
 * Reading and writing the lab schema (`src-tauri/migrations/lab/1000_assets.sql`)
 * as a `V5Library`: the lab's (schema, dump, load) triplet against library
 * file version 5. See docs/library-format-5.md.
 *
 * Takes two SQL handles: the lab database, and the card store, which says
 * which card a line means. Identity is read from the store at any age —
 * which printing a set and number are never changes — so a load fetches only
 * what the store has never had, through the channel to Scryfall.
 */

/* ---------- buckets against the card store ---------- */

/** A bucket as stored: the card, and the rest of what is known. */
interface Stored {
  oracle_id: string;
  printing_id: string;
  finish: string;
  attrs: string;
  /** A suggested printing, `''` for none: drawn, never matched. */
  shown_id: string;
}

const BUCKET_COLUMNS = ["oracle_id", "printing_id", "finish", "attrs", "shown_id"] as const;

/** User attributes as canonical JSON, keys sorted: part of the bucket's key. */
function attrsJson(attrs: Record<string, AttributeValue>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(attrs).sort(([a], [b]) => (a < b ? -1 : 1))));
}

const fold = (name: string) => name.trim().toLowerCase();

/** A line's name fits a card's: equal, or the front face of it. */
function nameFits(line: string, card: string): boolean {
  return fold(line) === fold(card) || fold(line) === fold(card.split("//")[0]);
}

const printingKey = (set: string, number: string, lang: string) => `${set}|${number}|${lang}`;

interface PrintingRow {
  id: string;
  oracle_id: string;
  name: string;
  set_code: string;
  collector_number: string;
  lang: string;
  /** The printing's own name, where it has one: Scryfall's flavour name. */
  alias: string | null;
}

const CHUNK = 400;

async function inChunks<T, R>(items: T[], run: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(...(await run(items.slice(i, i + CHUNK))));
  return out;
}

const holes = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${from + i}`).join(", ");

async function printingsByKey(cards: Sql, keys: string[]): Promise<Map<string, PrintingRow>> {
  const rows = await inChunks(keys, (chunk) =>
    cards.select<PrintingRow>(
      `SELECT id, oracle_id, name, set_code, collector_number,
              COALESCE(json_extract(data, '$.lang'), 'en') AS lang,
              json_extract(data, '$.flavor_name') AS alias
         FROM cards
        WHERE set_code || '|' || collector_number IN (${holes(chunk.length)})`,
      chunk.map((k) => k.split("|").slice(0, 2).join("|")),
    ),
  );
  return new Map(rows.map((r) => [printingKey(r.set_code, r.collector_number, r.lang), r]));
}

async function namesByOracle(cards: Sql, oracles: string[]): Promise<Map<string, string>> {
  const rows = await inChunks(oracles, (chunk) =>
    cards.select<{ oracle_id: string; name: string }>(
      `SELECT oracle_id, MIN(name) AS name FROM cards
        WHERE oracle_id IN (${holes(chunk.length)}) GROUP BY oracle_id`,
      chunk,
    ),
  );
  return new Map(rows.map((r) => [r.oracle_id, r.name]));
}

/**
 * The printings a name is the own name of — Scryfall's flavour name, as on
 * *Marauding Mutagen*, TMC's Acidic Slime — plainest first: the lowest
 * collector number. Asked only for names no card has.
 */
async function printingsByAlias(cards: Sql, names: string[]): Promise<Map<string, PrintingRow[]>> {
  const folded = [...new Set(names.map(fold))];
  const rows = await inChunks(folded, (chunk) =>
    cards.select<PrintingRow>(
      `SELECT id, oracle_id, name, set_code, collector_number,
              COALESCE(json_extract(data, '$.lang'), 'en') AS lang,
              json_extract(data, '$.flavor_name') AS alias
         FROM cards
        WHERE lower(json_extract(data, '$.flavor_name')) IN (${holes(chunk.length)})
        ORDER BY CAST(collector_number AS INTEGER), collector_number`,
      chunk,
    ),
  );
  const out = new Map<string, PrintingRow[]>();
  for (const r of rows) {
    const k = fold(r.alias!);
    out.set(k, [...(out.get(k) ?? []), r]);
  }
  return out;
}

/** Every card a name could mean, by full name or front face. */
async function oraclesByName(cards: Sql, names: string[]): Promise<Map<string, Set<string>>> {
  const folded = [...new Set(names.map(fold))];
  const rows = await inChunks(folded, (chunk) =>
    cards.select<{ oracle_id: string; name: string }>(
      `SELECT DISTINCT oracle_id, name FROM cards
        WHERE lower(name) IN (${holes(chunk.length)})
           OR lower(trim(substr(name, 1, instr(name, ' // ') - 1))) IN (${holes(chunk.length, chunk.length + 1)})`,
      [...chunk, ...chunk],
    ),
  );
  // A whole name wins over a front face: "Sol Ring" is Sol Ring, not also
  // Secret Lair's reversible *Sol Ring // Sol Ring* (bug 008).
  const whole = new Map<string, Set<string>>();
  const face = new Map<string, Set<string>>();
  for (const name of folded) {
    whole.set(name, new Set());
    face.set(name, new Set());
  }
  for (const r of rows) {
    for (const name of folded) {
      if (fold(r.name) === name) whole.get(name)!.add(r.oracle_id);
      else if (nameFits(name, r.name)) face.get(name)!.add(r.oracle_id);
    }
  }
  return new Map(folded.map((name) => [name, whole.get(name)!.size ? whole.get(name)! : face.get(name)!]));
}

export interface LabWriteOptions {
  /**
   * Fetch what the store has never had, into the store. Defaults to Scryfall
   * through the channel; tests pass one that throws.
   */
  fetchMissing?: (identifiers: Identifier[]) => Promise<{ found: Card[] }>;
  /** The time a load gives what the file leaves undated. */
  now?: () => string;
}

/**
 * Which card every bucket means, checked: what a line gives — name, oracle
 * id, printing — must agree. All of it is settled before the first write.
 */
async function resolveBuckets(
  buckets: Bucket[],
  cards: Sql,
  fetchMissing: NonNullable<LabWriteOptions["fetchMissing"]>,
): Promise<{ resolve: (b: Bucket) => Stored; fetched: number }> {
  const keyOf = (p: Printing) => printingKey(p.set, p.number, p.lang);
  // Every printing a line names, its own or a suggestion: each looked up, and fetched, once.
  const printed = [...new Set(buckets.flatMap((b) => [b.printing, b.shown].filter((p) => p !== undefined)).map(keyOf))];
  const named = buckets.filter((b) => !b.printing && b.oracle === undefined && b.card !== undefined);

  let printings = await printingsByKey(cards, printed);
  let byName = await oraclesByName(cards, named.map((b) => b.card!));
  // A name no card has may be a printing's own: those, from the store.
  const unnamed = () => [...byName].filter(([, o]) => o.size === 0).map(([n]) => n);
  let byAlias = await printingsByAlias(cards, unnamed());

  // What the store has never had: fetched once, through the channel, then
  // read back from the store.
  const missingPrintings = printed.filter((k) => !printings.has(k));
  const foreign = missingPrintings.filter((k) => !k.endsWith("|en"));
  if (foreign.length) {
    throw new LibraryFormatError(
      `Not in the card store, and only English printings can be fetched yet:\n${foreign.join("\n")}`,
    );
  }
  const missingNames = unnamed().filter((n) => !byAlias.has(n));
  const wanted: Identifier[] = [
    ...missingPrintings.map((k) => {
      const [set, collector_number] = k.split("|");
      return { set, collector_number };
    }),
    // Once a name, however many lines give it, as the first of them spells it.
    ...[
      ...named
        .filter((b) => missingNames.includes(fold(b.card!)))
        .reduce((once, b) => (once.has(fold(b.card!)) ? once : once.set(fold(b.card!), b.card!)), new Map<string, string>())
        .values(),
    ].map((name) => ({ name })),
  ];
  let fetched = 0;
  if (wanted.length) {
    fetched = (await fetchMissing(wanted)).found.length;
    printings = await printingsByKey(cards, printed);
    byName = await oraclesByName(cards, named.map((b) => b.card!));
    byAlias = await printingsByAlias(cards, unnamed());
  }
  const oracles = new Set<string>();
  for (const b of buckets) if (b.oracle !== undefined) oracles.add(b.oracle);
  for (const p of printings.values()) oracles.add(p.oracle_id);
  for (const found of byName.values()) for (const o of found) oracles.add(o);
  for (const ps of byAlias.values()) for (const p of ps) oracles.add(p.oracle_id);
  const names = await namesByOracle(cards, [...oracles]);

  const problems: string[] = [];
  const resolved = new Map<Bucket, Stored>();
  for (const b of buckets) {
    const label = `${b.card ?? b.oracle ?? ""}${b.printing ? ` (${b.printing.set}) ${b.printing.number}` : ""}`;
    let oracle = b.oracle;
    let printingId = "";
    // The printing the line's name is the own name of, if that is what it gives.
    let aliased: PrintingRow | undefined;
    if (b.printing) {
      const p = printings.get(keyOf(b.printing));
      if (!p) {
        problems.push(`${label}: no such printing`);
        continue;
      }
      if (oracle !== undefined && oracle !== p.oracle_id) {
        problems.push(`${label}: that printing is ${p.name}, not the card its oracle id names`);
        continue;
      }
      oracle = p.oracle_id;
      printingId = p.id;
      if (p.alias && b.card !== undefined && fold(p.alias) === fold(b.card)) aliased = p;
    } else if (oracle === undefined) {
      const found = byName.get(fold(b.card!)) ?? new Set();
      const own = found.size ? [] : (byAlias.get(fold(b.card!)) ?? []);
      const ownCards = new Set(own.map((p) => p.oracle_id));
      if (found.size > 1 || ownCards.size > 1) {
        problems.push(`${label}: more than one card has that name`);
        continue;
      }
      if (!found.size && !own.length) {
        problems.push(`${label}: no card has that name`);
        continue;
      }
      aliased = own[0];
      oracle = aliased?.oracle_id ?? [...found][0];
    }
    if (b.bindsAlias && !aliased) {
      problems.push(`${label}: \`!\` binds a printing, and the line gives none.`);
      continue;
    }
    const name = names.get(oracle!);
    if (name === undefined) {
      problems.push(`${label}: no card in the store has that oracle id`);
      continue;
    }
    if (b.card !== undefined && !aliased && !nameFits(b.card, name)) {
      problems.push(`${label}: that card is ${name}`);
      continue;
    }
    // A printing's own name says which printing: suggested, unless the line binds it.
    let shownId = "";
    if (aliased && !b.printing) {
      if (b.bindsAlias) printingId = aliased.id;
      else if (!b.shown) shownId = aliased.id;
    }
    if (b.shown) {
      const s = printings.get(keyOf(b.shown));
      const as = `${b.card ?? name} suggested as (${b.shown.set}) ${b.shown.number}`;
      if (!s) {
        problems.push(`${as}: no such printing`);
        continue;
      }
      if (s.oracle_id !== oracle) {
        problems.push(`${as}: that printing is ${s.name}`);
        continue;
      }
      shownId = s.id;
    }
    resolved.set(b, {
      oracle_id: oracle!,
      printing_id: printingId,
      finish: b.finish ?? "",
      attrs: attrsJson(b.attrs),
      shown_id: shownId,
    });
  }
  if (problems.length) {
    const shown = problems.slice(0, 10).join("\n");
    const more = problems.length > 10 ? `\n…and ${problems.length - 10} more` : "";
    throw new LibraryFormatError(`Some lines do not say which card consistently:\n${shown}${more}`);
  }
  return { resolve: (b) => resolved.get(b)!, fetched };
}

/* ---------- write ---------- */

/** A bucket as the lab stores it: oracle id, printing id, finish, attributes as JSON; `''` for absent. */
export type StoredBucket = Stored;

/**
 * Which card every bucket means, for the agent API: from the card store,
 * and what it has never had through `fetchMissing` — at most `most` cards a
 * call, so one request from outside costs Scryfall a request or three, not
 * a burst (docs/agent-api.md → *Lab routes*). Without `fetchMissing`, from
 * the store alone, refusing the rest by name.
 */
export async function resolveForApi(
  buckets: Bucket[],
  cards: Sql,
  fetchMissing: LabWriteOptions["fetchMissing"] | null,
  { most = 150 }: { most?: number } = {},
): Promise<(b: Bucket) => StoredBucket> {
  const { resolve } = await resolveBuckets(buckets, cards, async (wanted) => {
    const named = wanted.map((w) =>
      "name" in w ? w.name : "set" in w ? `(${w.set.toUpperCase()}) ${w.collector_number}` : w.id,
    );
    if (!fetchMissing) throw new LibraryFormatError(`Not in the card store:\n${named.join("\n")}`);
    if (wanted.length > most) {
      throw new LibraryFormatError(
        `${wanted.length} cards are not in the card store, and one request fetches at most ${most}: send fewer at a time.`,
      );
    }
    return fetchMissing(wanted);
  });
  return resolve;
}

export interface LabWriteSummary {
  assets: number;
  lines: number;
  fetched: number;
}

/** Multi-row INSERTs, chunked under SQLite's variable limit. */
export async function insertRows(sql: Sql, table: string, columns: readonly string[], rows: unknown[][]) {
  const perChunk = Math.floor(900 / columns.length);
  for (let start = 0; start < rows.length; start += perChunk) {
    const chunk = rows.slice(start, start + perChunk);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      const base = params.length;
      params.push(...row);
      return `(${row.map((_, j) => `$${base + j + 1}`).join(", ")})`;
    });
    await sql.execute(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")}`, params);
  }
}

export async function labIsEmpty(sql: Sql): Promise<boolean> {
  const rows = await sql.select<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE id <> 'root'");
  return rows[0].n === 0;
}

function bucketsOf(a: Asset): Bucket[] {
  switch (a.type) {
    case "place":
    case "checklist":
    case "exact checklist":
    case "list pool":
      return (a.cards as { bucket: Bucket }[]).map((l) => l.bucket);
    case "arrangement":
      return a.piles.flatMap((p) => ("cards" in p ? p.cards.map((l) => l.bucket) : []));
    default:
      return [];
  }
}

/**
 * Write a library into an **empty** lab database. Everything that could fail
 * is checked first — `loadV5` checked the file, `resolveBuckets` the cards —
 * because the SQL plugin cannot hold a transaction across calls.
 */
export async function writeLab(
  sql: Sql,
  cards: Sql,
  lib: V5Library,
  options: LabWriteOptions = {},
): Promise<LabWriteSummary> {
  if (!(await labIsEmpty(sql))) {
    throw new LibraryFormatError("The lab already holds assets. A library loads only into an empty one.");
  }
  const now = options.now ?? (() => new Date().toISOString());
  const stamp = now();
  const fetchMissing =
    options.fetchMissing ?? (async (ids: Identifier[]) => (await import("../scryfall")).resolveIdentifiers(ids));
  // All Magic's suggestions are checked as lines are: the name, if given,
  // must be the printing's card.
  const suggestions = (lib.shown ?? []).map((s): Bucket => ({ card: s.card, printing: s.printing, attrs: {} }));
  const { resolve, fetched } = await resolveBuckets(
    [...lib.assets.flatMap(bucketsOf), ...suggestions],
    cards,
    fetchMissing,
  );
  const bucket = (b: Bucket) => {
    const s = resolve(b);
    return BUCKET_COLUMNS.map((c) => s[c]);
  };
  const newId = () => crypto.randomUUID();

  // The tree. A path segment with no asset of its own is an implied folder.
  const ids = new Map<string, string>([[pathKey([]), "root"]]);
  const assetRows: unknown[][] = [];
  const addRow = (path: string[], fields: Record<string, unknown>) => {
    const parent = ids.get(pathKey(path.slice(0, -1)))!;
    const id = newId();
    ids.set(pathKey(path), id);
    assetRows.push([
      id, parent, path[path.length - 1],
      fields.type, fields.notes ?? null, fields.created ?? null, fields.updated ?? null,
      fields.storage ?? null, fields.query ?? null, fields.filters ?? null, fields.format ?? null,
    ]);
    return id;
  };
  for (const a of lib.assets) {
    for (let n = 1; n < a.path.length; n++) {
      if (!ids.has(pathKey(a.path.slice(0, n)))) addRow(a.path.slice(0, n), { type: "folder" });
    }
    addRow(a.path, {
      type: a.type,
      notes: a.notes,
      created: a.created ?? stamp,
      updated: a.updated ?? stamp,
      storage: a.type === "place" ? a.storage : undefined,
      query: a.type === "query pool" || a.type === "filtered collection" ? a.query : undefined,
      filters: a.type === "query pool" || a.type === "filtered collection" ? filtersColumn(a.filters) : undefined,
      format: a.type === "decklist" ? a.format : undefined,
    });
  }

  const refRows: unknown[][] = [];
  const addRef = (a: Asset, role: string, ref: Ref) => {
    const facets = ref.facets.join(".");
    if (ref.byName) {
      const path = formatRef({ byName: false, rooted: false, names: ref.names, facets: [] });
      refRows.push([ids.get(pathKey(a.path)), role, null, path, ref.rooted ? 1 : 0, facets]);
    } else {
      const target = ids.get(pathKey(resolveNames(ref, a.path)))!;
      refRows.push([ids.get(pathKey(a.path)), role, target, null, ref.rooted ? 1 : 0, facets]);
    }
  };

  const lineRows: unknown[][] = [];
  const poolMembers: unknown[][] = [];
  const pileRows: unknown[][] = [];
  const pileMembers: unknown[][] = [];
  const attributeRows = Object.entries(lib.attributes).map(([name, type]) => [name, type]);

  for (const a of lib.assets) {
    const id = ids.get(pathKey(a.path))!;
    if ("checks" in a && a.checks) addRef(a, "checks", a.checks);
    switch (a.type) {
      case "place":
      case "exact checklist":
        for (const l of a.cards) lineRows.push([id, ...bucket(l.bucket), l.qty, l.added ?? null]);
        break;
      case "checklist":
        for (const l of a.cards) lineRows.push([id, ...bucket(l.bucket), l.min, l.added ?? null]);
        break;
      case "list pool":
        for (const l of a.cards) poolMembers.push([id, ...bucket(l.bucket), l.added ?? null]);
        break;
      case "query pool":
      case "filtered collection":
        if (a.base) addRef(a, "base", a.base);
        break;
      case "decklist":
      case "deck":
        for (const zone of ZONES) if (a.zones[zone]) addRef(a, zone, a.zones[zone]!);
        if (a.shows) addRef(a, "shows", a.shows);
        if (a.type === "deck") addRef(a, "list", a.list);
        break;
      case "arrangement":
        addRef(a, "of", a.of);
        a.piles.forEach((p, position) => {
          const pileId = newId();
          pileRows.push([pileId, id, position, p.name, "query" in p ? p.query : null]);
          if ("cards" in p) {
            for (const l of p.cards) pileMembers.push([pileId, ...bucket(l.bucket), l.added ?? null]);
          }
        });
        break;
    }
  }

  await insertRows(sql, "attributes", ["name", "type"], attributeRows);
  await insertRows(
    sql,
    "assets",
    ["id", "parent_id", "name", "type", "notes", "created_at", "updated_at", "storage", "query", "filters", "format"],
    assetRows,
  );
  await insertRows(sql, "asset_refs", ["asset_id", "role", "target_id", "path", "rooted", "facets"], refRows);
  await insertRows(sql, "lines", ["asset_id", ...BUCKET_COLUMNS, "qty", "added_at"], lineRows);
  await insertRows(sql, "pool_members", ["asset_id", ...BUCKET_COLUMNS, "added_at"], poolMembers);
  await insertRows(sql, "piles", ["id", "arrangement_id", "position", "name", "query"], pileRows);
  await insertRows(sql, "pile_members", ["pile_id", ...BUCKET_COLUMNS, "added_at"], pileMembers);

  const shownRows = new Map<string, string>();
  for (const b of suggestions) {
    const s = resolve(b);
    if (shownRows.has(s.oracle_id)) {
      throw new LibraryFormatError(`all_magic: two suggestions for ${b.card ?? s.oracle_id}; a card has one`);
    }
    shownRows.set(s.oracle_id, s.printing_id);
  }
  await insertRows(sql, "all_magic_shown", ["oracle_id", "printing_id"], [...shownRows]);

  return {
    assets: assetRows.length,
    lines: lineRows.length + poolMembers.length + pileMembers.length,
    fetched,
  };
}

/* ---------- read ---------- */

interface AssetRow {
  id: string;
  parent_id: string | null;
  name: string;
  type: Asset["type"];
  notes: string | null;
  created_at: string | null;
  updated_at: string | null;
  storage: string | null;
  query: string | null;
  filters: string | null;
  format: string | null;
}

interface RefRow {
  asset_id: string;
  role: string;
  target_id: string | null;
  path: string | null;
  rooted: number;
  facets: string;
}

type LineRow = Stored & { owner: string; added_at: string | null };

const isUnder = (path: string[], ancestor: string[]) =>
  path.length > ancestor.length && ancestor.every((n, i) => path[i] === n);

/**
 * Read the lab database as a library. Lossless or nothing: what the file
 * cannot carry — a broken reference, a printing the store has lost — stops
 * the dump rather than being left out.
 *
 * `only`, the one asset at that path: as the whole dump would write it, but
 * reading only its own lines and references — the tree is still read whole,
 * for the paths its references name. Nothing there, no assets.
 */
export async function readLab(sql: Sql, cards: Sql, { only }: { only?: string[] } = {}): Promise<V5Library> {
  const problems: string[] = [];

  const attributes: Record<string, AttributeType> = {};
  for (const r of await sql.select<{ name: string; type: AttributeType }>("SELECT name, type FROM attributes")) {
    attributes[r.name] = r.type;
  }

  const rows = await sql.select<AssetRow>(
    `SELECT id, parent_id, name, type, notes, created_at, updated_at,
            storage, query, filters, format
       FROM assets`,
  );
  const children = new Map<string, AssetRow[]>();
  for (const r of rows) {
    if (r.parent_id === null) continue;
    children.set(r.parent_id, [...(children.get(r.parent_id) ?? []), r]);
  }

  // Tree order: a parent before its children; `canonicalV5` orders siblings.
  const ordered: { row: AssetRow; path: string[] }[] = [];
  const paths = new Map<string, string[]>([["root", []]]);
  const walk = (id: string, path: string[]) => {
    for (const child of children.get(id) ?? []) {
      const childPath = [...path, child.name];
      paths.set(child.id, childPath);
      ordered.push({ row: child, path: childPath });
      walk(child.id, childPath);
    }
  };
  walk("root", []);

  // One asset: the rest of the tree only lends its paths.
  let scope: string | null = null;
  if (only) {
    const at = ordered.find((o) => pathKey(o.path) === pathKey(only));
    if (!at) return { attributes, assets: [] };
    scope = at.row.id;
    ordered.splice(0, ordered.length, at);
  }
  const owned = (column: string) => (scope === null ? "" : ` WHERE ${column} = $1`);
  const scoped = scope === null ? [] : [scope];

  const lines = async (table: string, extra: string) =>
    sql.select<LineRow & Record<string, unknown>>(
      `SELECT ${table === "pile_members" ? "pile_id" : "asset_id"} AS owner,
              ${BUCKET_COLUMNS.join(", ")}, added_at${extra}
         FROM ${table}${
           table === "pile_members"
             ? scope === null
               ? ""
               : " WHERE pile_id IN (SELECT id FROM piles WHERE arrangement_id = $1)"
             : owned("asset_id")
         }`,
      scoped,
    );
  const group = <R extends { owner: string }>(list: R[]) => {
    const out = new Map<string, R[]>();
    for (const r of list) out.set(r.owner, [...(out.get(r.owner) ?? []), r]);
    return out;
  };
  const countedLines = await lines("lines", ", qty");
  const poolMembers = await lines("pool_members", "");
  const pileMembers = await lines("pile_members", "");
  const piles = await sql.select<{ id: string; arrangement_id: string; position: number; name: string; query: string | null }>(
    `SELECT id, arrangement_id, position, name, query FROM piles${owned("arrangement_id")} ORDER BY position`,
    scoped,
  );
  const refs = await sql.select<RefRow>(
    `SELECT asset_id, role, target_id, path, rooted, facets FROM asset_refs${owned("asset_id")}`,
    scoped,
  );

  // What the file says about each card, from the store.
  const all = [...countedLines, ...poolMembers, ...pileMembers];
  // All Magic's suggestions belong to the whole library, not to one asset.
  const shownRows =
    scope === null
      ? await sql.select<{ oracle_id: string; printing_id: string }>("SELECT oracle_id, printing_id FROM all_magic_shown")
      : [];
  const printingIds = [
    ...new Set([...all.flatMap((l) => [l.printing_id, l.shown_id]), ...shownRows.map((r) => r.printing_id)].filter((p) => p !== "")),
  ];
  const printingRows = await inChunks(printingIds, (chunk) =>
    cards.select<PrintingRow>(
      `SELECT id, oracle_id, name, set_code, collector_number,
              COALESCE(json_extract(data, '$.lang'), 'en') AS lang
         FROM cards WHERE id IN (${holes(chunk.length)})`,
      chunk,
    ),
  );
  const printings = new Map(printingRows.map((p) => [p.id, p]));
  const names = await namesByOracle(cards, [...new Set(all.map((l) => l.oracle_id))]);

  const bucketOf = (l: Stored): Bucket => {
    const b: Bucket = { attrs: JSON.parse(l.attrs) as Record<string, AttributeValue> };
    const p = l.printing_id === "" ? undefined : printings.get(l.printing_id);
    const name = p?.name ?? names.get(l.oracle_id);
    if (name !== undefined) b.card = name;
    b.oracle = l.oracle_id;
    if (l.printing_id !== "") {
      if (!p) problems.push(`printing ${l.printing_id} is not in the card store`);
      else b.printing = { set: p.set_code, number: p.collector_number, lang: p.lang };
    }
    if (l.finish !== "") b.finish = l.finish;
    if (l.shown_id !== "") {
      const s = printings.get(l.shown_id);
      if (!s) problems.push(`suggested printing ${l.shown_id} is not in the card store`);
      else b.shown = { set: s.set_code, number: s.collector_number, lang: s.lang };
    }
    return b;
  };
  const added = (l: { added_at: string | null }) => (l.added_at === null ? {} : { added: l.added_at });

  const linesBy = group(countedLines);
  const poolBy = group(poolMembers);
  const pileMembersBy = group(pileMembers);
  const pilesBy = new Map<string, typeof piles>();
  for (const p of piles) pilesBy.set(p.arrangement_id, [...(pilesBy.get(p.arrangement_id) ?? []), p]);
  const refsBy = new Map<string, Map<string, RefRow>>();
  for (const r of refs) {
    if (!refsBy.has(r.asset_id)) refsBy.set(r.asset_id, new Map());
    refsBy.get(r.asset_id)!.set(r.role, r);
  }

  /** A stored reference as written: pinned ones relative only while below. */
  const refOf = (r: RefRow, from: string[]): Ref => {
    const facets = r.facets === "" ? [] : r.facets.split(".");
    if (r.path !== null) {
      const parsed = r.path === "" ? { names: [] as string[] } : parseRef(r.path);
      return { byName: true, rooted: r.rooted === 1, names: parsed.names, facets };
    }
    const target = r.target_id === null ? undefined : paths.get(r.target_id);
    if (target === undefined) {
      problems.push(`${pathKey(from)}: its \`${r.role}\` names an asset that no longer exists`);
      return { byName: false, rooted: true, names: [], facets };
    }
    // A relative reference reaches down only: to the referrer itself (`.oracle`)
    // or below it. A target that has moved elsewhere is written rooted.
    const relative = r.rooted === 0 && (pathKey(target) === pathKey(from) || isUnder(target, from));
    return relative
      ? { byName: false, rooted: false, names: target.slice(from.length), facets }
      : { byName: false, rooted: true, names: target, facets };
  };

  const assets: Asset[] = [];
  for (const { row, path } of ordered) {
    const common = {
      path,
      ...(row.notes !== null && { notes: row.notes }),
      ...(row.created_at !== null && { created: row.created_at }),
      ...(row.updated_at !== null && { updated: row.updated_at }),
    };
    const myRefs = refsBy.get(row.id) ?? new Map<string, RefRow>();
    /** A collection's `checks`, spread in where it has one. */
    const checksOf = () => {
      const r = myRefs.get("checks");
      return r ? { checks: refOf(r, path) } : {};
    };
    switch (row.type) {
      case "folder": {
        // Implied in the file when it has children and nothing of its own.
        const bare = row.notes === null && row.created_at === null && row.updated_at === null;
        // Asked for by path, though, it is there.
        if (scope !== null || !(bare && (children.get(row.id) ?? []).length)) assets.push({ ...common, type: "folder" });
        break;
      }
      case "sum":
        assets.push({ ...common, type: "sum", ...checksOf() });
        break;
      case "place":
        assets.push({
          ...common,
          type: "place",
          ...(row.storage !== null && { storage: row.storage }),
          ...checksOf(),
          cards: (linesBy.get(row.id) ?? []).map((l) => ({ bucket: bucketOf(l), qty: Number(l.qty), ...added(l) })),
        });
        break;
      case "checklist":
      case "exact checklist": {
        const cards = (linesBy.get(row.id) ?? []).map((l) => ({ bucket: bucketOf(l), n: Number(l.qty), ...added(l) }));
        assets.push(
          row.type === "checklist"
            ? { ...common, type: "checklist", cards: cards.map(({ n, ...l }) => ({ ...l, min: n })) }
            : { ...common, type: "exact checklist", cards: cards.map(({ n, ...l }) => ({ ...l, qty: n })) },
        );
        break;
      }
      case "list pool":
        assets.push({
          ...common,
          type: "list pool",
          cards: (poolBy.get(row.id) ?? []).map((l) => ({ bucket: bucketOf(l), ...added(l) })),
        });
        break;
      case "query pool": {
        const filters = filtersOfColumn(row.filters);
        const base = myRefs.get("base");
        assets.push({
          ...common,
          type: "query pool",
          ...(base && { base: refOf(base, path) }),
          query: row.query!,
          ...(Object.keys(filters).length > 0 && { filters }),
        });
        break;
      }
      case "filtered collection": {
        const filters = filtersOfColumn(row.filters);
        const base = myRefs.get("base");
        if (!base) {
          problems.push(`${pathKey(path)}: a filtered collection with no \`base\``);
          break;
        }
        assets.push({
          ...common,
          type: "filtered collection",
          ...checksOf(),
          base: refOf(base, path),
          query: row.query!,
          ...(Object.keys(filters).length > 0 && { filters }),
        });
        break;
      }
      case "decklist":
      case "deck": {
        const zones: Partial<Record<Zone, Ref>> = {};
        for (const zone of ZONES) {
          const r = myRefs.get(zone);
          if (r) zones[zone] = refOf(r, path);
        }
        const shows = myRefs.get("shows");
        const list = myRefs.get("list");
        if (row.type === "deck" && !list) problems.push(`${pathKey(path)}: a deck with no \`list\``);
        const deck: AssetOf<"decklist" | "deck"> =
          row.type === "decklist"
            ? {
                ...common,
                type: "decklist",
                ...(row.format !== null && { format: row.format }),
                ...(shows && { shows: refOf(shows, path) }),
                zones,
              }
            : {
                ...common,
                type: "deck",
                list: list ? refOf(list, path) : { byName: false, rooted: true, names: [], facets: [] },
                ...(shows && { shows: refOf(shows, path) }),
                ...checksOf(),
                zones,
              };
        assets.push(deck);
        break;
      }
      case "arrangement": {
        const of = myRefs.get("of");
        if (!of) {
          problems.push(`${pathKey(path)}: an arrangement with no \`of\``);
          break;
        }
        const ps: Pile[] = (pilesBy.get(row.id) ?? []).map((p) =>
          p.query !== null
            ? { name: p.name, query: p.query }
            : { name: p.name, cards: (pileMembersBy.get(p.id) ?? []).map((l) => ({ bucket: bucketOf(l), ...added(l) })) },
        );
        assets.push({ ...common, type: "arrangement", of: refOf(of, path), piles: ps });
        break;
      }
    }
  }

  if (problems.length) {
    const shown = problems.slice(0, 10).join("\n");
    const more = problems.length > 10 ? `\n…and ${problems.length - 10} more` : "";
    throw new LibraryFormatError(`Cannot dump this lab:\n${shown}${more}`);
  }
  // A suggestion whose printing the store has lost is dropped, not a problem:
  // it is display only, and the card falls back to Scryfall's pick.
  const suggested = shownRows.flatMap((r) => {
    const p = printings.get(r.printing_id);
    return p ? [{ card: p.name, printing: { set: p.set_code, number: p.collector_number, lang: p.lang } }] : [];
  });
  return canonicalV5({ attributes, assets, ...(suggested.length ? { shown: suggested } : {}) });
}
