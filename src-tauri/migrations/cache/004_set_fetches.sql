-- That a set's *complete* printings have been fetched, and when: the row
-- margin of the set × card matrix, as `oracle_fetches` is the column margin
-- (docs/query-language.md → *Considering: `in:` locally*).
--
-- `printings` is how many the walk returned — Scryfall's `total_cards` for
-- `e:<set> unique=prints` — so a stale stamp is checked against page 1's
-- total rather than a COUNT(*) of `cards`, which other paths can add to.
CREATE TABLE IF NOT EXISTS set_fetches (
  set_code   TEXT PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  printings  INTEGER NOT NULL
);
