import { Hono, type Context } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { listDecks } from "../lib/decks";
import type { Sql } from "../lib/sql";
import guide from "../../docs/agents/using-the-api.md?raw";
import {
  assetAt,
  bodyFromJson,
  collectionAt,
  decklistFromText,
  decklistText,
  deleteAt,
  LabApiError,
  type Fetch,
  patchFromJson,
  patchPool,
  placeFromText,
  poolFromText,
  putDecklist,
  putPlace,
  putPool,
  tree,
  typeAt,
} from "./lab";

/**
 * The lab's databases, when the app runs in lab mode: the lab's own and the
 * card store, and `fetch` for what the store has never had — the app's own
 * channel to Scryfall. `onWrite` is told after every write, so the app can
 * read again.
 */
export interface LabAccess {
  open: () => Promise<{ lab: Sql; cards: Sql; fetch?: Fetch } | null>;
  onWrite?: () => void;
}

/**
 * The agent API, as a Fetch-standard Hono app.
 *
 * Nothing here knows about Tauri: `bridge.ts` feeds it requests forwarded from
 * Rust, and a headless backend could serve the same app directly. The token
 * check lives here rather than in Rust for the same reason — it moves with the
 * routes. `token` is asked for on every request, so a rotation takes effect
 * immediately; `null` means the API is off and nothing gets in. Every route is
 * behind it: a web page can send requests to localhost
 * but never sees the token, so a route that skips the check is one a page can
 * use.
 */
export function createApp(token: () => Promise<string | null>, labAccess?: LabAccess) {
  const app = new Hono();

  app.use(
    "*",
    bearerAuth({ verifyToken: async (given) => given === (await token()) }),
  );

  // Middleware signals refusals (a bad token is a 401) by throwing; only
  // anything else is our failure.
  app.onError((err, c) =>
    err instanceof HTTPException
      ? err.getResponse()
      : err instanceof LabApiError
        ? c.json({ error: err.message }, err.status)
        : c.json({ error: err.message }, 500),
  );

  app.get("/decks", async (c) => c.json(await listDecks()));

  // How to use all this, for an agent with no copy of the repo: the guide,
  // bundled, so it matches the running app.
  app.get("/guide", (c) => c.body(guide, 200, { "Content-Type": "text/markdown; charset=utf-8" }));

  // The lab's assets, by path (docs/agent-api.md → *Lab routes*). Lab mode only.
  const lab = async () => {
    const open = await labAccess?.open();
    if (!open) throw new LabApiError("The lab routes answer only when the app runs in lab mode (npm run lab).", 404);
    return open;
  };
  /** The asset path a `/lab/assets/…` (or `/lab/collections/…`) URL names: its segments, decoded. */
  const pathOf = (c: Context, route = "/lab/assets") =>
    c.req
      .path.slice(route.length)
      .split("/")
      .filter((s) => s !== "")
      .map((s) => decodeURIComponent(s));

  app.get("/lab/tree", async (c) => c.json(await tree((await lab()).lab)));

  app.get("/lab/assets/*", async (c) => {
    const { lab: sql, cards } = await lab();
    // A decklist reads as text when asked: the zones, as `PUT` takes them;
    // `?marks=no` without `!` and `?`, for another site.
    if ((c.req.header("accept") ?? "").includes("text/plain")) {
      return c.text(await decklistText(sql, cards, pathOf(c), { marks: c.req.query("marks") !== "no" }));
    }
    return c.json(await assetAt(sql, cards, pathOf(c)));
  });

  // What a collection holds: its variables are `cards`, repeated, and `by_place`.
  app.get("/lab/collections/*", async (c) => {
    const { lab: sql, cards } = await lab();
    const byPlace = c.req.query("by_place");
    if (byPlace !== undefined && byPlace !== "true" && byPlace !== "false") {
      throw new LabApiError("`by_place` is `true` or `false`.", 400);
    }
    const only = c.req.queries("cards");
    return c.json(await collectionAt(sql, cards, pathOf(c, "/lab/collections"), { cards: only, byPlace: byPlace === "true" }));
  });

  app.put("/lab/assets/*", async (c) => {
    const { lab: sql, cards, fetch } = await lab();
    const names = pathOf(c);
    const text = await c.req.text();
    let body;
    if ((c.req.header("content-type") ?? "").startsWith("text/plain")) {
      // Text is a decklist or a list pool: what is there says which, and
      // `?type=decklist` where nothing is yet.
      const asked = c.req.query("type");
      if (asked !== undefined && asked !== "decklist" && asked !== "list pool" && asked !== "place") {
        throw new LabApiError("Text is a decklist, a list pool or a place: `?type=decklist`, `list pool` or `place`.", 400);
      }
      const type = asked ?? (await typeAt(sql, names)) ?? "list pool";
      body = type === "decklist" ? decklistFromText(text) : type === "place" ? placeFromText(text) : poolFromText(text);
    } else {
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new LabApiError("The body is not JSON. Send a decklist as Content-Type: text/plain.", 400);
      }
      body = bodyFromJson(json);
    }
    const result =
      body.type === "decklist"
        ? await putDecklist(sql, cards, names, body, { fetch })
        : body.type === "place"
          ? await putPlace(sql, cards, names, body, { fetch })
          : await putPool(sql, cards, names, body, { fetch });
    labAccess?.onWrite?.();
    return c.json(result, result.created ? 201 : 200);
  });

  // A change to what is there, never a replacement: a separate verb, so a
  // dropped flag cannot turn a merge into a PUT's replace.
  app.patch("/lab/assets/*", async (c) => {
    const { lab: sql, cards, fetch } = await lab();
    const text = await c.req.text();
    let body;
    if ((c.req.header("content-type") ?? "").startsWith("text/plain")) {
      // The verb already says this is no replacement, so text can only mean
      // *add these*: read as a list pool `PUT` reads it, `(SET) 123` and all.
      body = { add: poolFromText(text).cards };
    } else {
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new LabApiError('A PATCH body is JSON — `{"add": [{"card": "Sol Ring"}]}` — or text/plain cards to add.', 400);
      }
      body = patchFromJson(json);
    }
    const result = await patchPool(sql, cards, pathOf(c), body, { fetch });
    if (result.added) labAccess?.onWrite?.();
    return c.json(result);
  });

  app.delete("/lab/assets/*", async (c) => {
    const { lab: sql } = await lab();
    await deleteAt(sql, pathOf(c));
    labAccess?.onWrite?.();
    return c.body(null, 204);
  });

  return app;
}
