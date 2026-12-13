import { fetch } from "@tauri-apps/plugin-http";
import type { Card } from "./types";
import { canonicalColors } from "./types";
import { cacheCards, type Stamped } from "./cards";
import { cardStore } from "./db";
import { scheduledFetch, type Lane } from "./scheduler";
import {
  completePrintings,
  completeRuns,
  freshById,
  freshBySetNumber,
  freshDefaults,
  markPrintingsFetched,
  markSetFetched,
  nameKey,
  recordDefaults,
  setNumberKey,
  setStamp,
  storeCards,
  storedPrintings as storedRun,
  storedSet,
  TTL_MS,
} from "./store";
import { inSetCodes, SET_CODE } from "./query";

/** Tauri's HTTP plugin, on the shared queue. */
const request_ = scheduledFetch(fetch);

const API = "https://api.scryfall.com";

/**
 * Scryfall asks for 50-100ms between requests and a descriptive User-Agent.
 * Requests go through the Tauri HTTP plugin rather than the webview's `fetch`
 * so we can actually set that header, and through the scheduler so the spacing
 * holds and interactive work can preempt background work.
 */

export class ScryfallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ScryfallError";
  }
}

interface RequestOptions extends RequestInit {
  /** Scopes eviction in the interactive lane. Per *kind*, not per argument. */
  key?: string;
  lane?: Lane;
}

async function request<T>(path: string, init?: RequestOptions): Promise<T> {
  const { key, lane, ...fetchInit } = init ?? {};
  const response = await request_(
    `${API}${path}`,
    {
      ...fetchInit,
      headers: {
        Accept: "application/json",
        "User-Agent": "DeckLab/0.1.0 (desktop)",
        ...(fetchInit.body ? { "Content-Type": "application/json" } : {}),
        ...fetchInit.headers,
      },
    },
    { lane, key },
  );

  const body = await response.json().catch(() => null);

  if (!response.ok) {
    const detail =
      (body as { details?: string } | null)?.details ??
      `Scryfall returned ${response.status}`;
    throw new ScryfallError(detail, response.status);
  }

  return body as T;
}

/*
 * The stand-in. Every function below asks the card store before Scryfall,
 * and keeps what Scryfall sends: into the store first, then the user
 * database's working copy, so a user row never refers to a card the store
 * has not got. A store hit is copied into the working copy too. Hits are
 * answered at once; only misses reach `request()` and the queue. See
 * docs/card-fetching.md → *The card store*.
 */

/**
 * Keep Scryfall's answer. `asCards` marks a reply that gave each card
 * without naming a printing (a name lookup, a `unique=cards` search), so
 * the printing it chose is recorded as that card's default.
 */
async function keep(cards: Card[], asCards = false): Promise<void> {
  if (!cards.length) return;
  const at = new Date().toISOString();
  const store = await cardStore();
  const rows = await storeCards(store, cards, at);
  if (asCards) await recordDefaults(store, cards, at);
  await cacheCards(rows);
}

/** Answer from the store. */
async function serve(rows: Stamped[]): Promise<Card[]> {
  await cacheCards(rows);
  return rows.map((row) => row.card);
}

/** Raw Scryfall card JSON. Only the fields we denormalise are typed. */
export interface ScryfallCard {
  id: string;
  oracle_id?: string;
  name: string;
  set: string;
  set_name: string;
  collector_number: string;
  released_at?: string;
  rarity: string;
  layout: string;
  mana_cost?: string;
  cmc?: number;
  type_line?: string;
  oracle_text?: string;
  power?: string;
  toughness?: string;
  loyalty?: string;
  colors?: string[];
  color_identity?: string[];
  keywords?: string[];
  legalities?: Record<string, string>;
  prices?: Record<string, string | null>;
  image_uris?: Record<string, string>;
  card_faces?: {
    name: string;
    mana_cost?: string;
    type_line?: string;
    oracle_text?: string;
    power?: string;
    toughness?: string;
    loyalty?: string;
    colors?: string[];
    image_uris?: Record<string, string>;
  }[];
  edhrec_rank?: number;
  reserved?: boolean;
  digital?: boolean;
  [key: string]: unknown;
}

/**
 * Double-faced cards carry their images on the faces rather than the card, and
 * split/adventure cards duplicate text across faces. Flatten both so the cache
 * always has something to display and search.
 */
export function normalize(raw: ScryfallCard): Card {
  const front = raw.card_faces?.[0];
  const images = raw.image_uris ?? front?.image_uris ?? {};

  const oracleText =
    raw.oracle_text ??
    raw.card_faces?.map((f) => f.oracle_text ?? "").join("\n//\n") ??
    "";

  // A face's colours are only part of the story; fall back to colour identity
  // so colourless-looking DFCs still filter correctly.
  const colors = raw.colors ?? front?.colors ?? [];

  return {
    id: raw.id,
    oracleId: raw.oracle_id ?? raw.id,
    name: raw.name,
    setCode: raw.set,
    setName: raw.set_name,
    collectorNumber: raw.collector_number,
    releasedAt: raw.released_at ?? null,
    rarity: raw.rarity,
    layout: raw.layout,
    manaCost: raw.mana_cost ?? front?.mana_cost ?? null,
    cmc: raw.cmc ?? 0,
    typeLine: raw.type_line ?? front?.type_line ?? "",
    oracleText,
    power: raw.power ?? front?.power ?? null,
    toughness: raw.toughness ?? front?.toughness ?? null,
    loyalty: raw.loyalty ?? front?.loyalty ?? null,
    colors: canonicalColors(colors),
    colorIdentity: canonicalColors(raw.color_identity),
    keywords: raw.keywords ?? [],
    legalities: raw.legalities ?? {},
    prices: raw.prices ?? {},
    imageSmall: images.small ?? null,
    imageNormal: images.normal ?? images.large ?? null,
    imageArtCrop: images.art_crop ?? null,
    edhrecRank: raw.edhrec_rank ?? null,
    reserved: !!raw.reserved,
    digital: !!raw.digital,
    data: raw as unknown as Record<string, unknown>,
  };
}

export interface SearchPage {
  cards: Card[];
  totalCards: number;
  hasMore: boolean;
  nextPage: number | null;
}

interface ScryfallList {
  data: ScryfallCard[];
  total_cards?: number;
  has_more?: boolean;
}

/**
 * Full Scryfall search, always from Scryfall: results move, and paging and
 * sorting are Scryfall's. Every card that comes back is kept.
 *
 * `grain` picks one result per card (`unique=cards`) or per printing
 * (`unique=prints`). Only the first names no printing, so only its results
 * become each card's default printing: a printings search must not overwrite
 * Scryfall's pick with whichever printing came last.
 */
export async function search(
  query: string,
  page = 1,
  sort: { order: string; dir: "asc" | "desc" } = { order: "name", dir: "asc" },
  grain: "cards" | "prints" = "cards",
  /** The scheduler key: a request with the same one supersedes this. */
  key = "search",
): Promise<SearchPage> {
  const params = new URLSearchParams({
    q: query,
    page: String(page),
    unique: grain,
    // Always both: Scryfall's default direction varies by key, so omitting
    // `dir` sorts prices ascending on one key and descending on another.
    order: sort.order,
    dir: sort.dir,
  });

  let list: ScryfallList;
  try {
    list = await request<ScryfallList>(`/cards/search?${params}`, { key });
  } catch (error) {
    // Scryfall 404s an empty result set rather than returning zero rows.
    if (error instanceof ScryfallError && error.status === 404) {
      return { cards: [], totalCards: 0, hasMore: false, nextPage: null };
    }
    throw error;
  }

  const cards = list.data.map(normalize);
  await keep(cards, grain === "cards");

  return {
    cards,
    totalCards: list.total_cards ?? cards.length,
    hasMore: !!list.has_more,
    nextPage: list.has_more ? page + 1 : null,
  };
}

export async function autocomplete(partial: string): Promise<string[]> {
  if (partial.trim().length < 2) return [];
  const params = new URLSearchParams({ q: partial });
  const body = await request<{ data: string[] }>(
    `/cards/autocomplete?${params}`,
    { key: "autocomplete" },
  );
  return body.data ?? [];
}

/** An exact name can be answered by its default printing; a fuzzy one cannot. */
export async function named(name: string, exact = true): Promise<Card> {
  if (exact) {
    const hit = (await freshDefaults(await cardStore(), [name], Date.now())).get(nameKey(name));
    if (hit) return (await serve([hit]))[0];
  }
  const params = new URLSearchParams(exact ? { exact: name } : { fuzzy: name });
  const card = normalize(
    await request<ScryfallCard>(`/cards/named?${params}`, { key: "named" }),
  );
  await keep([card], true);
  return card;
}

/**
 * A card's print run barely changes — new sets arrive every few weeks and
 * nothing else about an existing run moves — so it is cached for a week at two
 * levels:
 *
 *   1. an in-memory memo, which saves even the database round trip in-session
 *   2. `oracle_fetches` in the card store, which survives restarts
 *
 * The second matters because the printings themselves were always persisted;
 * what was not was the knowledge that we had them *all*, so every restart
 * refetched print runs it already held.
 */
const PRINTINGS_TTL_MS = TTL_MS;
const printingsMemo = new Map<string, { at: number; cards: Card[] }>();
const printingsInflight = new Map<string, Promise<Card[]>>();

async function fetchPrintings(oracleId: string): Promise<Card[]> {
  const params = new URLSearchParams({
    q: `oracleid:${oracleId}`,
    unique: "prints",
    order: "released",
  });
  const list = await request<ScryfallList>(`/cards/search?${params}`, {
    key: "printings",
  });
  const cards = list.data.map(normalize);
  await keep(cards);
  // Stamp only after a successful write, so a failure part-way leaves the run
  // marked incomplete and it gets refetched.
  await markPrintingsFetched(await cardStore(), oracleId, new Date().toISOString());
  return cards;
}

/** Serve a complete print run from the store when the stamp is still fresh. */
async function printingsFromDisk(oracleId: string): Promise<Card[] | null> {
  const rows = await completePrintings(await cardStore(), oracleId, Date.now());
  return rows && serve(rows);
}

/**
 * Whatever printings of a card the store holds, however old, newest first:
 * something to show while `printings` makes sure of the whole run.
 */
export async function storedPrintings(oracleId: string): Promise<Card[]> {
  const rows = await storedRun(await cardStore(), oracleId);
  return rows.map((row) => row.card);
}

/** Every printing of a card, used by the printings carousel. */
export async function printings(oracleId: string): Promise<Card[]> {
  const hit = printingsMemo.get(oracleId);
  if (hit && Date.now() - hit.at < PRINTINGS_TTL_MS) return hit.cards;

  // Collapse concurrent asks for the same card into one request. Without this,
  // moving focus back and forth re-enqueues work that is already in flight.
  const pending = printingsInflight.get(oracleId);
  if (pending) return pending;

  const task = (async () => {
    // Disk before network: a print run fetched within the TTL is already
    // complete on disk, so going to Scryfall would be pure waste.
    const stored = await printingsFromDisk(oracleId);
    return stored ?? fetchPrintings(oracleId);
  })()
    .then((cards) => {
      printingsMemo.set(oracleId, { at: Date.now(), cards });
      return cards;
    })
    .finally(() => {
      printingsInflight.delete(oracleId);
    });

  printingsInflight.set(oracleId, task);
  return task;
}

/** Cards to one print-run search: a short enough query, few enough requests. */
const ORACLES_PER_SEARCH = 25;

/**
 * Make sure of these cards' whole print runs, for what a checklist costs:
 * those the store has within the TTL are skipped, the rest searched
 * `ORACLES_PER_SEARCH` at a time — `oracleid:` ORed, every page, background lane —
 * and stamped complete once all their pages are in. Bounded by the cards
 * asked; a second look costs nothing until the TTL. `stop` is asked
 * between batches: a view no longer active starts no more. Basic lands are
 * left to what the store has: hundreds of printings, worth cents.
 */
export async function ensurePrintRuns(
  oracleIds: string[],
  { stop = () => false, onBatch }: { stop?: () => boolean; onBatch?: () => void } = {},
): Promise<{ requests: number; done: boolean }> {
  const store = await cardStore();
  const complete = await completeRuns(store, oracleIds, Date.now());
  const basics = new Set(
    (
      await store.select<{ oracle_id: string }>(
        `SELECT DISTINCT oracle_id FROM cards WHERE type_line LIKE 'Basic Land%' AND oracle_id IN (${oracleIds.map((_, i) => `$${i + 1}`).join(", ") || "''"})`,
        oracleIds,
      )
    ).map((r) => r.oracle_id),
  );
  const wanted = oracleIds.filter((o) => !complete.has(o) && !basics.has(o) && /^[0-9a-f-]{36}$/.test(o));
  let requests = 0;
  for (let i = 0; i < wanted.length; i += ORACLES_PER_SEARCH) {
    const chunk = wanted.slice(i, i + ORACLES_PER_SEARCH);
    // Asked before a batch, never inside one: its pages are only any use together.
    if (stop()) return { requests, done: false };
    const q = chunk.map((o) => `oracleid:${o}`).join(" or ");
    for (let page = 1; ; page++) {
      let list: ScryfallList;
      try {
        requests++;
        list = await request<ScryfallList>(`/cards/search?${new URLSearchParams({ q, unique: "prints", page: String(page) })}`, {
          lane: "background",
        });
      } catch (error) {
        if (error instanceof ScryfallError && error.status === 404) break;
        throw error;
      }
      await keep(list.data.map(normalize));
      if (!list.has_more) break;
    }
    // Stamped only once every page is in: a stop part-way leaves them to fetch again.
    const at = new Date().toISOString();
    for (const o of chunk) await markPrintingsFetched(store, o, at);
    onBatch?.();
  }
  return { requests, done: true };
}

/** Identifier shapes accepted by Scryfall's /cards/collection endpoint. */
export type Identifier =
  | { id: string }
  | { set: string; collector_number: string }
  | { name: string };

export interface IdentifierResult {
  found: Card[];
  notFound: Identifier[];
}

/**
 * Batch-resolve arbitrary identifiers. Used by import, where a line may pin an
 * exact printing (Archidekt gives us Scryfall ids outright, Arena gives set +
 * collector number) or may only know a name.
 *
 * The store answers what it can; the rest goes to Scryfall in chunks, exact
 * printings and bare names apart, since only a name's answer is the card's
 * default. Store hits come first in `found`, so it is not in request order.
 */
export async function resolveIdentifiers(
  identifiers: Identifier[],
): Promise<IdentifierResult> {
  const store = await cardStore();
  const now = Date.now();

  const hits: Stamped[] = [];
  const byId = await freshById(store, identifiers.flatMap((i) => ("id" in i ? [i.id] : [])), now);
  hits.push(...byId);
  const ids = new Set(byId.map((row) => row.card.id));

  const bySet = await freshBySetNumber(
    store,
    identifiers.flatMap((i) => ("set" in i ? [setNumberKey(i.set, i.collector_number)] : [])),
    now,
  );
  hits.push(...bySet);
  const setKeys = new Set(bySet.map((row) => setNumberKey(row.card.setCode, row.card.collectorNumber)));

  const defaults = await freshDefaults(
    store,
    identifiers.flatMap((i) => ("name" in i ? [i.name] : [])),
    now,
  );
  hits.push(...defaults.values());

  const exact: Identifier[] = [];
  const names: Identifier[] = [];
  for (const i of identifiers) {
    if ("id" in i) {
      if (!ids.has(i.id)) exact.push(i);
    } else if ("set" in i) {
      if (!setKeys.has(setNumberKey(i.set, i.collector_number))) exact.push(i);
    } else if (!defaults.has(nameKey(i.name))) {
      names.push(i);
    }
  }

  const found = await serve(hits);
  const notFound: Identifier[] = [];
  for (const [misses, asCards] of [[exact, false], [names, true]] as const) {
    for (let i = 0; i < misses.length; i += 75) {
      const chunk = misses.slice(i, i + 75);
      const body = await request<{
        data: ScryfallCard[];
        not_found: Identifier[];
      }>("/cards/collection", {
        method: "POST",
        body: JSON.stringify({ identifiers: chunk }),
        // Background lane: every chunk carries distinct cards, so these must
        // queue rather than evict one another, and they should yield to
        // whatever the user is doing.
        lane: "background",
      });

      const cards = (body.data ?? []).map(normalize);
      await keep(cards, asCards);
      found.push(...cards);
      notFound.push(...(body.not_found ?? []));
    }
  }

  // A name no card has may be a printing's own (its flavour name), which
  // the collection endpoint does not match but search does: the misses,
  // ORed, one page a chunk.
  const unnamed = notFound.flatMap((i) => ("name" in i ? [i.name] : []));
  const aliased = new Set<string>();
  for (let i = 0; i < unnamed.length; i += ALIASES_PER_SEARCH) {
    const chunk = unnamed.slice(i, i + ALIASES_PER_SEARCH);
    const q = chunk.map((n) => `!"${n.replace(/"/g, "")}"`).join(" or ");
    let list: ScryfallList;
    try {
      list = await request<ScryfallList>(`/cards/search?${new URLSearchParams({ q, unique: "prints" })}`, { lane: "background" });
    } catch (error) {
      if (error instanceof ScryfallError && error.status === 404) continue;
      throw error;
    }
    const cards = list.data.map(normalize);
    await keep(cards);
    found.push(...cards);
    for (const c of list.data) if (typeof c.flavor_name === "string") aliased.add(nameKey(c.flavor_name));
  }

  return { found, notFound: notFound.filter((i) => !("name" in i && aliased.has(nameKey(i.name)))) };
}

/** Names to a flavour-name search: short enough a query, few enough requests. */
const ALIASES_PER_SEARCH = 20;

export interface ResolveResult {
  found: Card[];
  notFound: string[];
}

/**
 * Every printing in a set: the row margin of the set × card matrix
 * (docs/query-language.md → *Considering: `in:` locally*). For *Suggest from
 * set…*, and to make `in:<set>` complete.
 *
 * One search, a page of 175 a request, on the background lane so pages queue
 * rather than evict one another. A set of more than `SET_PAGES_AT_MOST` pages
 * — The List, Secret Lair — is refused after its first page, so one click is
 * never a burst. Stamped in the store once every page is kept, so a fresh
 * stamp is answered with no request. A stale one costs page 1: the same
 * `total_cards` re-stamps, a different one walks again. If Scryfall cannot be
 * reached, the old stamp stands and the stored printings answer.
 *
 * One walk per set a session, however many ask at once. A refusal Scryfall
 * gave — no such set, too many printings — stands for the session too, so a
 * typo costs one request; anything else is tried again next time.
 */
export const SET_PAGES_AT_MOST = 4;
const setMemo = new Map<string, Promise<Card[]>>();

export function printingsInSet(set: string): Promise<Card[]> {
  const code = set.trim().toLowerCase();
  if (!SET_CODE.test(code)) return Promise.reject(new ScryfallError(`“${set}” is not a set code.`, 400));
  let memo = setMemo.get(code);
  if (!memo) {
    memo = setFromStore(code);
    setMemo.set(code, memo);
    memo.catch((error) => {
      if (!isRefusal(error)) setMemo.delete(code);
    });
  }
  return memo;
}

/** Scryfall's own no, as against being unreachable or rate limited. */
function isRefusal(error: unknown): error is ScryfallError {
  return error instanceof ScryfallError && error.status >= 400 && error.status < 500 && error.status !== 429;
}

async function setFromStore(code: string): Promise<Card[]> {
  const store = await cardStore();
  const stamp = await setStamp(store, code, Date.now());
  if (stamp?.fresh) return serve(await storedSet(store, code));
  if (!stamp) return walkSet(code);
  try {
    const first = await setPage(code, 1);
    if ((first.total_cards ?? 0) !== stamp.printings) return await walkSet(code, first);
    await markSetFetched(store, code, stamp.printings, new Date().toISOString());
  } catch (error) {
    if (isRefusal(error)) throw error;
    // Unreachable: the old stamp stands, and a set that has almost certainly
    // not changed answers from what is stored.
  }
  return serve(await storedSet(store, code));
}

async function setPage(code: string, page: number): Promise<ScryfallList> {
  const params = new URLSearchParams({ q: `e:${code}`, unique: "prints", order: "set", dir: "asc", page: String(page) });
  try {
    return await request<ScryfallList>(`/cards/search?${params}`, { lane: "background" });
  } catch (error) {
    if (error instanceof ScryfallError && error.status === 404) throw new ScryfallError(`Scryfall has no set “${code}”.`, 404);
    throw error;
  }
}

/** Walk a set, keep every page, then stamp it with page 1's total. */
async function walkSet(code: string, first?: ScryfallList): Promise<Card[]> {
  const at = new Date().toISOString();
  const cards: Card[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const list = page === 1 && first ? first : await setPage(code, page);
    if (page === 1) {
      total = list.total_cards ?? 0;
      if (total > 175 * SET_PAGES_AT_MOST) {
        throw new ScryfallError(`${code.toUpperCase()} has ${total} printings: too many to fetch at once.`, 400);
      }
    }
    const got = list.data.map(normalize);
    await keep(got);
    cards.push(...got);
    if (!list.has_more) break;
  }
  await markSetFetched(await cardStore(), code, total, at);
  return cards;
}

/** A set an `in:` term names that cannot be filled, and why. */
export interface SetRefusal {
  code: string;
  message: string;
}

/**
 * Fill the sets a local query's `in:` terms name, so it answers complete:
 * using `in:<set>` is what fetches that set. Call before the query runs, once
 * typing has settled. Sets Scryfall refuses are returned, for the caller to
 * report; an unreachable Scryfall is not a refusal, and the query answers
 * from the printings already stored.
 */
export async function fillInSets(query: string): Promise<SetRefusal[]> {
  const refused: SetRefusal[] = [];
  await Promise.all(
    inSetCodes(query).map((code) =>
      printingsInSet(code).catch((error) => {
        if (isRefusal(error)) refused.push({ code, message: error.message });
      }),
    ),
  );
  return refused;
}

/** Batch name lookup: `resolveIdentifiers` with bare names only. */
export async function resolveNames(names: string[]): Promise<ResolveResult> {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  const { found, notFound } = await resolveIdentifiers(unique.map((name) => ({ name })));
  return {
    found,
    notFound: notFound.map((entry) => ("name" in entry ? entry.name : "unknown")),
  };
}
