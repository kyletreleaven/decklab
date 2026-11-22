import {
  addZone,
  AssetError,
  assetTree,
  createAsset,
  createQueryPool,
  deleteAsset,
  setPoolQuery,
  sumPlaces,
  type AssetNode,
} from "../lib/assets";
import { isA, type AssetType } from "../lib/ontology";
import { asSection, parseDecklist, type ParsedLine, type Section } from "../lib/decklist";
import { parseSavedFilters, type SavedFilters } from "../lib/filters";
import { insertRows, readLab, resolveForApi, type LabWriteOptions, type StoredBucket } from "../lib/library/labdb";
import { LibraryFormatError } from "../lib/library/v5";
import type { Asset, Bucket } from "../lib/library/v5";
import { badName, formatPath } from "../lib/paths";
import type { Sql } from "../lib/sql";

/**
 * What the agent API's lab routes do, over the lab's tables
 * (docs/agent-api.md → *Lab routes*). Assets by path, as the library file
 * names them. Cards come from the card store, and what it has never had
 * through `fetch` — the app's own channel, rate-limited — a few requests at
 * most per call.
 */

/** A refusal, with the HTTP status that says what kind. */
export class LabApiError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 503,
  ) {
    super(message);
    this.name = "LabApiError";
  }
}

/** One asset in the tree, as an agent reads it: no ids, a path. */
export interface TreeNode {
  name: string;
  path: string;
  type: string;
  query?: string;
  filters?: SavedFilters;
  children: TreeNode[];
}

export async function tree(lab: Sql): Promise<TreeNode[]> {
  const out = (nodes: AssetNode[]): TreeNode[] =>
    nodes.map((n) => ({
      name: n.name,
      path: formatPath(n.path),
      type: n.type,
      ...(n.query !== undefined && { query: n.query }),
      ...(n.filters !== undefined && { filters: n.filters }),
      children: out(n.children),
    }));
  return out(await assetTree(lab));
}

/** The asset at `names`, as the library file's object. */
export async function assetAt(lab: Sql, cards: Sql, names: string[]): Promise<Asset> {
  if (!names.length) throw new LabApiError("The root is not an asset: read /lab/tree.", 400);
  const [found] = (await readLab(lab, cards, { only: names })).assets;
  if (!found) throw new LabApiError(`Nothing at ${formatPath(names)}.`, 404);
  return found;
}

async function nodeAt(lab: Sql, names: string[]): Promise<{ id: string; type: string } | null> {
  let at: { id: string; type: string } = { id: "root", type: "folder" };
  for (const name of names) {
    const [next] = await lab.select<{ id: string; type: string }>(
      "SELECT id, type FROM assets WHERE parent_id = $1 AND name = $2",
      [at.id, name],
    );
    if (!next) return null;
    at = next;
  }
  return at;
}

/* ---------- collections ---------- */

/** A card in a collection: how many copies, and with `byPlace` how many in each place. */
export interface HeldCard {
  card: string;
  oracle: string;
  qty: number;
  places?: { path: string; qty: number }[];
}

/**
 * What the collection at `names` holds — a place's cards, or a sum's (a
 * deck's) added up over the places below it, as the app adds them
 * (`sumPlaces`). `cards`, names, narrows it to those; one the card store has
 * never had is refused by name, never fetched. `byPlace` says where each is
 * (docs/agent-api.md → *Each route is a named query*).
 */
export async function collectionAt(
  lab: Sql,
  cards: Sql,
  names: string[],
  { cards: only, byPlace = false }: { cards?: string[]; byPlace?: boolean } = {},
): Promise<{ path: string[]; type: string; cards: HeldCard[] }> {
  if (!names.length) throw new LabApiError("The root is not an asset: read /lab/tree.", 400);
  const node = await nodeAt(lab, names);
  if (!node) throw new LabApiError(`Nothing at ${formatPath(names)}.`, 404);
  const type = node.type as AssetType;
  if (type !== "place" && !isA(type, "sum")) {
    throw new LabApiError(`${formatPath(names)} is a ${type}, not a collection: a place, a sum or a deck.`, 400);
  }

  let oracles: string[] | undefined;
  if (only) {
    const asked: Bucket[] = only.map((card) => ({ card, attrs: {} }));
    const resolve = await resolveForApi(asked, cards, null).catch(refuse);
    oracles = [...new Set(asked.map((b) => resolve(b).oracle_id))];
    if (!oracles.length) return { path: names, type, cards: [] };
  }

  const places = type === "place" ? [{ id: node.id }] : await sumPlaces(lab, node.id);
  const held = new Map<string, { qty: number; byPlace: Map<string, number> }>();
  for (let i = 0; i < places.length; i += 400) {
    const chunk = places.slice(i, i + 400);
    const filter = oracles ? `AND oracle_id IN (${oracles.map((_, j) => `$${chunk.length + j + 1}`).join(", ")})` : "";
    const rows = await lab.select<{ asset_id: string; oracle_id: string; qty: number }>(
      `SELECT asset_id, oracle_id, SUM(qty) AS qty FROM lines
        WHERE asset_id IN (${chunk.map((_, j) => `$${j + 1}`).join(", ")}) ${filter}
        GROUP BY asset_id, oracle_id`,
      [...chunk.map((p) => p.id), ...(oracles ?? [])],
    );
    for (const r of rows) {
      const h = held.get(r.oracle_id) ?? { qty: 0, byPlace: new Map<string, number>() };
      h.qty += Number(r.qty);
      h.byPlace.set(r.asset_id, Number(r.qty));
      held.set(r.oracle_id, h);
    }
  }

  const ids = [...held.keys()];
  const nameOf = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = await cards.select<{ oracle_id: string; name: string }>(
      `SELECT oracle_id, MIN(name) AS name FROM cards WHERE oracle_id IN (${chunk.map((_, j) => `$${j + 1}`).join(", ")}) GROUP BY oracle_id`,
      chunk,
    );
    for (const r of rows) nameOf.set(r.oracle_id, r.name);
  }

  // Places in the order the app lists them; each by its full path.
  let pathOf = new Map<string, string>();
  if (byPlace) {
    const walk = (ns: AssetNode[]): [string, string][] => ns.flatMap((n) => [[n.id, formatPath(n.path)], ...walk(n.children)]);
    pathOf = new Map(walk(await assetTree(lab)));
  }
  const rank = new Map(places.map((p, i) => [p.id, i]));

  const out: HeldCard[] = ids.map((oracle) => {
    const h = held.get(oracle)!;
    return {
      card: nameOf.get(oracle) ?? oracle,
      oracle,
      qty: h.qty,
      ...(byPlace && {
        places: [...h.byPlace]
          .sort(([a], [b]) => rank.get(a)! - rank.get(b)!)
          .map(([id, qty]) => ({ path: pathOf.get(id) ?? id, qty })),
      }),
    };
  });
  out.sort((a, b) => a.card.localeCompare(b.card));
  return { path: names, type, cards: out };
}

/** The type of what is at `names`, or null: what a text body is read as. */
export async function typeAt(lab: Sql, names: string[]): Promise<string | null> {
  return names.length ? ((await nodeAt(lab, names))?.type ?? null) : null;
}

/* ---------- bodies ---------- */

/** A pool as a `PUT` gives it: members, or a query. */
export type PoolBody = { type: "list pool"; cards: Bucket[] } | { type: "query pool"; query: string; filters?: SavedFilters };

/** The zones a decklist `PUT` may write. `maybe` is not a zone but the decklist's `maybe` checklist. */
export const DECK_ZONES = ["commander", "main", "side", "maybe"] as const satisfies readonly Section[];
export type DeckZone = (typeof DECK_ZONES)[number];

export interface CountLine {
  bucket: Bucket;
  qty: number;
}

/** A decklist as a `PUT` gives it: the zones it names, each whole. A zone left out is left alone. */
export interface DecklistBody {
  type: "decklist";
  format?: string;
  zones: Partial<Record<DeckZone, CountLine[]>>;
}

/** A place as a `PUT` makes one: its copies. Only ever a new place. */
export interface PlaceBody {
  type: "place";
  cards: CountLine[];
}

export type PutBody = PoolBody | DecklistBody | PlaceBody;

/** Fetching what the card store has never had: the app's channel. Absent, nothing is fetched. */
export type Fetch = LabWriteOptions["fetchMissing"];

const MEMBER_KEYS = ["card", "oracle", "set", "number", "lang", "finish"];

const bad = (why: string): never => {
  throw new LabApiError(why, 400);
};

/** One card line from JSON, any of its keys saying which card; `extra` keys are the caller's. */
function bucketFromJson(raw: unknown, where: string, extra: string[] = []): { bucket: Bucket; m: Record<string, unknown> } {
  if (typeof raw !== "object" || raw === null) return bad(`${where} must be an object.`);
  const m = raw as Record<string, unknown>;
  for (const k of Object.keys(m)) {
    if (!MEMBER_KEYS.includes(k) && k !== "shown" && !extra.includes(k)) bad(`${where}: unknown key \`${k}\`.`);
  }
  for (const k of MEMBER_KEYS) if (m[k] !== undefined && typeof m[k] !== "string") bad(`${where}.${k} must be a string.`);
  const s = (k: string) => m[k] as string | undefined;
  if (!s("card") && !s("oracle") && !s("set")) bad(`${where} must say which card: \`card\`, \`oracle\`, or \`set\` and \`number\`.`);
  if (!!s("set") !== !!s("number")) bad(`${where}: a printing needs both \`set\` and \`number\`.`);
  // A suggested printing: how the line is drawn, not which card it is.
  let shown: Bucket["shown"];
  if (m.shown !== undefined) {
    const v = m.shown as Record<string, unknown>;
    const ok = typeof v === "object" && v !== null && typeof v.set === "string" && typeof v.number === "string";
    if (!ok || Object.keys(v).some((k) => !["set", "number", "lang"].includes(k)) || (v.lang !== undefined && typeof v.lang !== "string")) {
      bad(`${where}.shown must be \`{ set, number }\`, with \`lang\` only when not English.`);
    }
    if (s("set")) bad(`${where}: a line names its printing or suggests one with \`shown\`, not both.`);
    shown = { set: (v.set as string).toLowerCase(), number: v.number as string, lang: (v.lang as string | undefined) ?? "en" };
  }
  return {
    m,
    bucket: {
      ...(s("card") && { card: s("card") }),
      ...(s("oracle") && { oracle: s("oracle") }),
      ...(s("set") && { printing: { set: s("set")!.toLowerCase(), number: s("number")!, lang: s("lang") ?? "en" } }),
      ...(s("finish") && { finish: s("finish") }),
      attrs: {},
      ...(shown && { shown }),
    },
  };
}

/**
 * A body from JSON: `{ type: "list pool", cards: [{ card, oracle, set,
 * number, lang, finish }] }`, any of the card's keys saying which; `{ type:
 * "query pool", query, filters? }` — `filters` as *More filters* sets them
 * (`SavedFilters`); or `{ type: "decklist", format?, zones: { commander,
 * main, side, maybe } }`, each zone's lines a card's keys plus `qty`.
 * Attributes are not taken yet.
 */
export function bodyFromJson(json: unknown): PutBody {
  if (typeof json !== "object" || json === null) return bad("The body must be a JSON object.");
  const o = json as Record<string, unknown>;
  const only = (keys: string[]) => {
    for (const k of Object.keys(o)) if (!keys.includes(k)) bad(`A ${String(o.type)}: unknown key \`${k}\`.`);
  };
  if (o.type === "query pool") {
    only(["type", "query", "filters"]);
    if (typeof o.query !== "string") return bad("A query pool needs `query`, a string.");
    return {
      type: "query pool",
      query: o.query,
      ...(o.filters !== undefined && { filters: parseSavedFilters(o.filters, bad) }),
    };
  }
  if (o.type === "list pool") {
    only(["type", "cards"]);
    if (!Array.isArray(o.cards)) return bad("A list pool needs `cards`, an array.");
    return { type: "list pool", cards: o.cards.map((raw, i) => bucketFromJson(raw, `cards[${i}]`).bucket) };
  }
  if (o.type === "place") {
    only(["type", "cards"]);
    if (!Array.isArray(o.cards)) return bad("A place needs `cards`, an array.");
    return { type: "place", cards: o.cards.map((raw, i) => countLineFromJson(raw, `cards[${i}]`)) };
  }
  if (o.type === "decklist") {
    only(["type", "format", "zones"]);
    if (o.format !== undefined && typeof o.format !== "string") bad("`format` must be a string.");
    if (typeof o.zones !== "object" || o.zones === null || Array.isArray(o.zones)) return bad("A decklist needs `zones`, an object.");
    const zones: DecklistBody["zones"] = {};
    for (const [zone, lines] of Object.entries(o.zones)) {
      if (!(DECK_ZONES as readonly string[]).includes(zone)) bad(`zones: unknown zone \`${zone}\` — ${DECK_ZONES.join(", ")}.`);
      if (!Array.isArray(lines)) bad(`zones.${zone} must be an array.`);
      zones[zone as DeckZone] = (lines as unknown[]).map((raw, i) => countLineFromJson(raw, `zones.${zone}[${i}]`));
    }
    return { type: "decklist", ...(o.format !== undefined && { format: o.format as string }), zones };
  }
  return bad('`type` must be "list pool", "query pool", "decklist" or "place".');
}

/** A card line with its count, `qty` defaulting to 1. */
function countLineFromJson(raw: unknown, where: string): CountLine {
  const { bucket, m } = bucketFromJson(raw, where, ["qty"]);
  const qty = m.qty ?? 1;
  if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1) bad(`${where}.qty must be a whole number of at least 1.`);
  return { bucket, qty: qty as number };
}

/**
 * A text line's card. `(SET) 123` suggests a printing, unless `!` binds it
 * or a finish (`*F*`, `*E*`) does, since a marked foil is almost always that
 * foil; `?` keeps it a suggestion even then (docs/inventory/buckets.md →
 * *Suggested printings*).
 */
function textBucket(l: ParsedLine): Bucket {
  const given = l.setCode && l.collectorNumber ? { set: l.setCode.toLowerCase(), number: l.collectorNumber, lang: "en" } : undefined;
  const finish = l.finish ?? (l.foil ? "foil" : undefined);
  const binds = l.marker === "!" || (l.marker !== "?" && finish !== undefined);
  return {
    card: l.name,
    ...(given && (binds ? { printing: given } : { shown: given })),
    // No printing given: the name must be a printing's own, checked as it resolves.
    ...(!given && l.marker === "!" && { bindsAlias: true as const }),
    ...(finish && { finish }),
    attrs: {},
  };
}

function parsed(text: string) {
  const result = parseDecklist(text);
  if (result.skipped.length) throw new LabApiError(`Lines not understood:\n${result.skipped.slice(0, 10).join("\n")}`, 400);
  return result;
}

/**
 * A list pool from a decklist, as an import reads one: a card per line,
 * counts ignored — a pool has none — and `(SET) 123` pinning a printing.
 */
export function poolFromText(text: string): Extract<PoolBody, { type: "list pool" }> {
  return { type: "list pool", cards: parsed(text).lines.map(textBucket) };
}

/** A place from a decklist: its counts are copies, so they are kept. */
export function placeFromText(text: string): PlaceBody {
  return { type: "place", cards: parsed(text).lines.map((l) => ({ bucket: textBucket(l), qty: l.quantity })) };
}

/**
 * A decklist from text: `Commander`, `Deck`, `Sideboard` and `Maybeboard`
 * headers (and the usual others), lines before any header in `main`. The
 * zones it names are written whole, an empty header emptying its zone; one
 * it does not name is left alone.
 */
export function decklistFromText(text: string): DecklistBody {
  const { lines } = parsed(text);
  const named = new Set<DeckZone>(lines.map((l) => l.section));
  for (const raw of text.split(/\r?\n/)) {
    const s = asSection(raw.trim());
    if (s && s !== "ignore") named.add(s);
  }
  const zones: DecklistBody["zones"] = {};
  for (const zone of named) {
    zones[zone] = lines.filter((l) => l.section === zone).map((l) => ({ bucket: textBucket(l), qty: l.quantity }));
  }
  return { type: "decklist", zones };
}

/* ---------- writing ---------- */

type Row = StoredBucket & { qty?: number; added_at?: string | null };

const rowKey = (s: StoredBucket) => JSON.stringify([s.oracle_id, s.printing_id, s.finish, s.attrs, s.shown_id]);

/** A pool member's key: its bucket's match, since a member has one suggestion at most. */
const memberKey = (s: StoredBucket) => JSON.stringify([s.oracle_id, s.printing_id, s.finish, s.attrs]);

/**
 * Make an asset's rows — a pool's members, or a checklist's lines with their
 * counts — exactly `wanted`, in a few statements, not one a row: the plugin
 * holds no transaction, so fewer is a shorter window for a failure to leave
 * it half replaced. A row kept keeps when it was added, its count changed
 * or not. Returns whether anything changed.
 */
async function replaceRows(
  lab: Sql,
  table: "lines" | "pool_members",
  assetId: string,
  wanted: Map<string, Row>,
  at: string,
): Promise<boolean> {
  const counted = table === "lines";
  const keyOf = counted ? rowKey : memberKey;
  const had = await lab.select<Row>(
    `SELECT oracle_id, printing_id, finish, attrs, shown_id, added_at${counted ? ", qty" : ""} FROM ${table} WHERE asset_id = $1`,
    [assetId],
  );
  const gone: Row[] = [];
  const fresh = new Map(wanted);
  for (const h of had) {
    const w = fresh.get(keyOf(h));
    if (!w) gone.push(h);
    else if ((counted && Number(h.qty) !== w.qty) || h.shown_id !== w.shown_id) {
      // A new count, or a member's new suggestion: out, and back in with its old date.
      gone.push(h);
      fresh.set(keyOf(h), { ...w, added_at: h.added_at });
    } else fresh.delete(keyOf(h));
  }
  for (let i = 0; i < gone.length; i += 200) {
    const chunk = gone.slice(i, i + 200);
    await lab.execute(
      `DELETE FROM ${table} WHERE asset_id = $1 AND (oracle_id, printing_id, finish, attrs, shown_id) IN (VALUES ${chunk
        .map((_, j) => `($${5 * j + 2}, $${5 * j + 3}, $${5 * j + 4}, $${5 * j + 5}, $${5 * j + 6})`)
        .join(", ")})`,
      [assetId, ...chunk.flatMap((h) => [h.oracle_id, h.printing_id, h.finish, h.attrs, h.shown_id])],
    );
  }
  const columns = ["asset_id", "oracle_id", "printing_id", "finish", "attrs", "shown_id", "added_at", ...(counted ? ["qty"] : [])];
  await insertRows(
    lab,
    table,
    columns,
    [...fresh.values()].map((s) => [
      assetId,
      s.oracle_id,
      s.printing_id,
      s.finish,
      s.attrs,
      s.shown_id,
      s.added_at === undefined ? at : s.added_at,
      ...(counted ? [s.qty] : []),
    ]),
  );
  const changed = gone.length > 0 || fresh.size > 0;
  if (changed) await lab.execute("UPDATE assets SET updated_at = $2 WHERE id = $1", [assetId, at]);
  return changed;
}

function checkNames(names: string[], what: string) {
  if (!names.length) throw new LabApiError(`${what} needs a path.`, 400);
  for (const n of names) {
    const why = badName(n);
    if (why) throw new LabApiError(`${formatPath(names)}: ${why}.`, 400);
  }
}

/** The asset at `names` of `type`, made — and any folders above it — if missing. */
async function ensure(
  lab: Sql,
  names: string[],
  type: string,
  make: (parent: string, name: string) => Promise<string>,
  at: string,
): Promise<{ id: string; created: boolean }> {
  const existing = await nodeAt(lab, names);
  if (existing && existing.type !== type) {
    throw new LabApiError(`${formatPath(names)} is a ${existing.type}, not a ${type}.`, 409);
  }
  if (existing) return { id: existing.id, created: false };
  let parent = "root";
  for (let i = 0; i < names.length - 1; i++) {
    parent = (await nodeAt(lab, names.slice(0, i + 1)))?.id ?? (await createAsset(lab, parent, "folder", { name: names[i], at }));
  }
  return { id: await make(parent, names[names.length - 1]), created: true };
}

/**
 * Create or replace the pool at `names`: a list pool's members — those
 * kept keep when they were added — or a query pool's query. Folders above
 * it are made where missing. Every card is settled before the first write.
 */
export async function putPool(
  lab: Sql,
  cards: Sql,
  names: string[],
  body: PoolBody,
  { fetch, at = new Date().toISOString() }: { fetch?: Fetch; at?: string } = {},
): Promise<{ created: boolean; members?: number }> {
  checkNames(names, "A pool");
  const resolve = body.type === "list pool" ? await resolveForApi(body.cards, cards, fetch ?? null).catch(refuse) : null;
  if (body.type === "query pool") {
    const { id, created } = await ensure(
      lab,
      names,
      "query pool",
      (parent, name) => createQueryPool(lab, parent, body.query, { name, at, filters: body.filters }),
      at,
    );
    if (!created) await setPoolQuery(lab, id, body.query, { filters: body.filters, at });
    return { created };
  }
  const { id, created } = await ensure(lab, names, "list pool", (parent, name) => createAsset(lab, parent, "list pool", { name, at }), at);
  // One member a match, with the first suggestion its lines give.
  const wanted = new Map<string, Row>();
  for (const s of body.cards.map((b) => resolve!(b))) {
    const prior = wanted.get(memberKey(s));
    if (!prior || (prior.shown_id === "" && s.shown_id !== "")) wanted.set(memberKey(s), s);
  }
  await replaceRows(lab, "pool_members", id, wanted, at);
  const [{ n }] = await lab.select<{ n: number }>("SELECT COUNT(*) AS n FROM pool_members WHERE asset_id = $1", [id]);
  return { created, members: n };
}

/**
 * Make a place at `names` holding `body`'s copies, and folders above it
 * where missing. Only a new one: a place is a record of copies that exist,
 * so one already there is never replaced (`409`) — nor is anything else at
 * the path. Every card is settled before the first write.
 */
export async function putPlace(
  lab: Sql,
  cards: Sql,
  names: string[],
  body: PlaceBody,
  { fetch, at = new Date().toISOString() }: { fetch?: Fetch; at?: string } = {},
): Promise<{ created: true; copies: number }> {
  checkNames(names, "A place");
  const existing = await nodeAt(lab, names);
  if (existing) {
    throw new LabApiError(
      `${formatPath(names)} is already a ${existing.type}. PUT makes a new place only, never replacing one's copies.`,
      409,
    );
  }
  const resolve = await resolveForApi(body.cards.map((l) => l.bucket), cards, fetch ?? null).catch(refuse);
  const wanted = new Map<string, Row>();
  for (const l of body.cards) {
    const s = resolve(l.bucket);
    const prior = wanted.get(rowKey(s));
    wanted.set(rowKey(s), { ...s, qty: (prior?.qty ?? 0) + l.qty });
  }
  const { id } = await ensure(lab, names, "place", (parent, name) => createAsset(lab, parent, "place", { name, at }), at);
  await replaceRows(lab, "lines", id, wanted, at);
  return { created: true, copies: body.cards.reduce((n, l) => n + l.qty, 0) };
}

/** A `PATCH`: changes to an asset that exists, never its replacement. */
export interface PatchBody {
  /** List pool members to add. One already a member is left as it is. */
  add: Bucket[];
}

/**
 * A `PATCH` body from JSON: `{ add: [{ card, oracle, set, number, lang,
 * finish, shown }] }`, each line as a list pool `PUT` takes it. Only `add`
 * is built (docs/agent-api.md → *PATCH*).
 */
export function patchFromJson(json: unknown): PatchBody {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return bad("The body must be a JSON object.");
  const o = json as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "add") bad(`A patch: unknown key \`${k}\`. Only \`add\` is built.`);
  if (!Array.isArray(o.add)) return bad("A patch needs `add`, an array.");
  return { add: o.add.map((raw, i) => bucketFromJson(raw, `add[${i}]`).bucket) };
}

/**
 * Add members to the list pool at `names`: a union. A card already a member
 * is left exactly as it is — its suggestion, and when it was added — so the
 * same patch twice is the same patch once. A new match comes in with the
 * first suggestion its lines give, as in a `PUT`. Nothing is made: the pool
 * must exist, and `PUT` makes one. Every card is settled before the first
 * write.
 */
export async function patchPool(
  lab: Sql,
  cards: Sql,
  names: string[],
  body: PatchBody,
  { fetch, at = new Date().toISOString() }: { fetch?: Fetch; at?: string } = {},
): Promise<{ added: number; members: number }> {
  if (!names.length) throw new LabApiError("The root is not an asset: read /lab/tree.", 400);
  const node = await nodeAt(lab, names);
  if (!node) throw new LabApiError(`Nothing at ${formatPath(names)}. PATCH changes a pool; PUT makes one.`, 404);
  if (node.type !== "list pool") {
    throw new LabApiError(`${formatPath(names)} is a ${node.type}: PATCH adds to a list pool only, so far.`, 409);
  }
  const resolve = await resolveForApi(body.add, cards, fetch ?? null).catch(refuse);

  const wanted = new Map<string, Row>();
  const had = await lab.select<Row>(
    "SELECT oracle_id, printing_id, finish, attrs, shown_id, added_at FROM pool_members WHERE asset_id = $1",
    [node.id],
  );
  for (const h of had) wanted.set(memberKey(h), h);
  for (const s of body.add.map((b) => resolve(b))) if (!wanted.has(memberKey(s))) wanted.set(memberKey(s), s);
  if (await replaceRows(lab, "pool_members", node.id, wanted, at)) {
    await lab.execute("UPDATE assets SET updated_at = $2 WHERE id = $1", [node.id, at]);
  }
  return { added: wanted.size - had.length, members: wanted.size };
}

/**
 * Create or replace the decklist at `names`, zone by zone: each zone the
 * body names is made exactly its lines — those kept keep when they were
 * added — and the rest are left alone. A zone is written only where it is
 * the decklist's own (its inline child, named after the zone), never one
 * shared with another decklist; `maybe` is its `maybe` checklist.
 * Every card is settled before the first write.
 */
export async function putDecklist(
  lab: Sql,
  cards: Sql,
  names: string[],
  body: DecklistBody,
  { fetch, at = new Date().toISOString() }: { fetch?: Fetch; at?: string } = {},
): Promise<{ created: boolean; zones: Partial<Record<DeckZone, number>> }> {
  checkNames(names, "A decklist");
  const all = Object.values(body.zones).flat();
  const resolve = await resolveForApi(all.map((l) => l.bucket), cards, fetch ?? null).catch(refuse);

  // Where each zone goes, settled before anything is written.
  const existing = await nodeAt(lab, names);
  if (existing && existing.type !== "decklist") {
    throw new LabApiError(`${formatPath(names)} is a ${existing.type}, not a decklist.`, 409);
  }
  const targets = new Map<DeckZone, string | null>();
  for (const zone of Object.keys(body.zones) as DeckZone[]) {
    targets.set(zone, existing ? await zoneTarget(lab, existing.id, names, zone) : null);
  }

  const { id, created } = await ensure(lab, names, "decklist", (parent, name) => createAsset(lab, parent, "decklist", { name, at }), at);
  if (body.format !== undefined) {
    await lab.execute("UPDATE assets SET format = $2, updated_at = $3 WHERE id = $1", [id, body.format || null, at]);
  }
  const counts: Partial<Record<DeckZone, number>> = {};
  for (const [zone, lines] of Object.entries(body.zones) as [DeckZone, CountLine[]][]) {
    // A new decklist comes with its main; any other zone is made here.
    let target = targets.get(zone) ?? (created ? await zoneTarget(lab, id, names, zone) : null);
    if (!target) {
      if (zone === "maybe") target = await createAsset(lab, id, "checklist", { name: "maybe", at });
      else {
        await addZone(lab, id, zone, "exact checklist", at);
        target = (await nodeAt(lab, [...names, zone]))!.id;
      }
    }
    const wanted = new Map<string, Row>();
    for (const l of lines) {
      const s = resolve(l.bucket);
      const prior = wanted.get(rowKey(s));
      wanted.set(rowKey(s), { ...s, qty: (prior?.qty ?? 0) + l.qty });
    }
    if (await replaceRows(lab, "lines", target, wanted, at)) {
      await lab.execute("UPDATE assets SET updated_at = $2 WHERE id = $1", [id, at]);
    }
    counts[zone] = lines.reduce((n, l) => n + l.qty, 0);
  }
  return { created, zones: counts };
}

/**
 * The asset a decklist's zone is written to, when it has one: its own, an
 * inline child named after the zone. Null when it has none yet. A zone
 * that names anything else — a checklist shared with another decklist — is
 * refused, as is a child of that name that is not the zone.
 */
async function zoneTarget(lab: Sql, decklistId: string, names: string[], zone: DeckZone): Promise<string | null> {
  const where = formatPath([...names, zone]);
  const child = await nodeAt(lab, [...names, zone]);
  if (zone === "maybe") {
    if (child && child.type !== "checklist") throw new LabApiError(`${where} is a ${child.type}, not the maybeboard's checklist.`, 409);
    return child?.id ?? null;
  }
  const [ref] = await lab.select<{ target_id: string | null; path: string | null }>(
    "SELECT target_id, path FROM asset_refs WHERE asset_id = $1 AND role = $2",
    [decklistId, zone],
  );
  if (ref && (ref.target_id === null || ref.target_id !== child?.id)) {
    throw new LabApiError(
      `${formatPath(names)}: its ${zone} is not its own but names another asset; change that one, or the zone, in the app.`,
      409,
    );
  }
  if (!ref && child) throw new LabApiError(`${where} is there, but is not the decklist's ${zone}.`, 409);
  return ref ? child!.id : null;
}

/* ---------- reading as text ---------- */

const HEADINGS: [DeckZone, string][] = [
  ["commander", "Commander"],
  ["main", "Deck"],
  ["side", "Sideboard"],
  ["maybe", "Maybeboard"],
];

/**
 * A line in the shortest form that reads back the same: a marker only where
 * the default would read it otherwise — `!` on a bound printing with no
 * finish, `?` on a suggested one with a finish. `marks: false` leaves them
 * out, for another site, which reads back with the defaults.
 */
function textLine(qty: number, b: Bucket, marks: boolean): string {
  const p = b.printing ?? b.shown;
  const finish = b.finish === "foil" ? " *F*" : b.finish === "etched" ? " *E*" : "";
  const marker = !marks || !p ? "" : b.printing && !finish ? " !" : b.shown && finish ? " ?" : "";
  const printing = p ? ` (${p.set.toUpperCase()}) ${p.number}` : "";
  return `${qty} ${b.card ?? b.oracle}${printing}${marker}${finish}`;
}

/**
 * A decklist as text, the way `PUT` takes one: a heading per zone it has,
 * then its maybeboard. Attributes are not written; nor, with `marks: false`,
 * whether a printing binds.
 */
export async function decklistText(lab: Sql, cards: Sql, names: string[], { marks = true } = {}): Promise<string> {
  const me = await assetAt(lab, cards, names);
  if (me.type !== "decklist") throw new LabApiError(`${formatPath(names)} is a ${me.type}: only a decklist reads as text.`, 400);
  const blocks: string[] = [];
  for (const [zone, heading] of HEADINGS) {
    let at: string[] | undefined;
    if (zone === "maybe") at = [...names, "maybe"];
    else {
      const ref = me.zones[zone];
      if (ref) at = ref.rooted ? ref.names : [...names, ...ref.names];
    }
    if (!at) continue;
    const [asset] = (await readLab(lab, cards, { only: at })).assets;
    if (!asset || !("cards" in asset)) continue;
    const lines = (asset.cards as { bucket: Bucket; qty?: number; min?: number }[]).map((l) =>
      textLine(l.qty ?? l.min ?? 1, l.bucket, marks),
    );
    if (lines.length || zone !== "maybe") blocks.push([heading, ...lines].join("\n"));
  }
  return blocks.join("\n\n") + "\n";
}

/* ---------- deleting ---------- */

/**
 * Delete the asset at `names` and everything below it, as the tree does:
 * refused while something outside pins it. Refused too where copies are
 * recorded below it — a place's or a deck's cards are the user's to drop,
 * in the app, not an agent's.
 */
export async function deleteAt(lab: Sql, names: string[]): Promise<void> {
  if (!names.length) throw new LabApiError("The root cannot be deleted.", 400);
  const node = await nodeAt(lab, names);
  if (!node) throw new LabApiError(`Nothing at ${formatPath(names)}.`, 404);
  const [{ n }] = await lab.select<{ n: number }>(
    `WITH RECURSIVE below(id) AS (
       SELECT $1 UNION ALL SELECT a.id FROM assets a JOIN below b ON a.parent_id = b.id
     )
     SELECT COUNT(*) AS n FROM lines l JOIN assets a ON a.id = l.asset_id
      WHERE a.id IN (SELECT id FROM below) AND a.type = 'place'`,
    [node.id],
  );
  if (n) {
    throw new LabApiError(`${formatPath(names)}: copies are recorded in it or below it. Delete those in the app.`, 409);
  }
  try {
    await deleteAsset(lab, node.id);
  } catch (e) {
    if (e instanceof AssetError) throw new LabApiError(e.message, 409);
    throw e;
  }
}

/**
 * A card no one can settle is the caller's mistake; Scryfall not answering
 * is no one's, and worth trying again later — never at once.
 */
function refuse(e: unknown): never {
  if (e instanceof LibraryFormatError) throw new LabApiError(e.message, 400);
  throw new LabApiError(`Could not fetch cards from Scryfall: ${e instanceof Error ? e.message : String(e)}. Try again later, not at once.`, 503);
}
