import { sameSearch, searchName, toScryfallQuery, type SavedFilters } from "../lib/filters";

/** A search as a query pool or filtered collection keeps it: text and *More filters* apart. */
export type KeptSearch = { query: string; filters: SavedFilters };

/**
 * Keeping the search as a query pool or filtered collection, in the lab: its
 * text and its *More filters* settings, apart (`splitSearch`), not its
 * results, so saving fetches nothing. `saved` is the open search's — Save
 * writes back to it, enabled once the search differs — and absent where
 * there is none open (All Magic), leaving only Save as.
 */
export interface KeepSearch {
  saved?: KeptSearch;
  /** The open search's name, and naming it after its saved search. */
  name?: string;
  onNameAfterSearch?: () => void;
  onSave?: (search: KeptSearch) => void;
  onSaveAs: (search: KeptSearch) => void;
  /** What *Save as* makes, for its label: "pool" from All Magic. */
  noun?: string;
}

/**
 * Save, Revert, Rename to search and Save as. Present and greyed rather than
 * absent: the reason a save is not on offer is worth reading.
 */
export function SearchKeeper({
  keep,
  kept,
  onRevert,
}: {
  keep: KeepSearch;
  /** The search on screen, as it would be kept. */
  kept: KeptSearch;
  onRevert: (saved: KeptSearch) => void;
}) {
  const { saved } = keep;
  const unchanged = saved !== undefined && sameSearch(kept, saved);
  const searchText = toScryfallQuery({ query: kept.query, ...kept.filters }).trim();
  // The saved search, not the one on screen: a name says what is kept.
  // "… 2" counts as named after it — a sibling had the name first.
  const savedName = saved ? searchName(saved.query, saved.filters) || "Saved search" : "";
  const namedAfterSearch =
    keep.name !== undefined &&
    (keep.name === savedName ||
      (keep.name.startsWith(`${savedName} `) && /^\d+$/.test(keep.name.slice(savedName.length + 1))));
  return (
    <>
      {saved !== undefined && keep.onSave && (
        <span
          className="hint-wrap"
          title={unchanged ? "Nothing changed since the search was saved" : `Keep this search: ${searchText || "everything"}`}
        >
          <button className="ghost" onClick={() => keep.onSave!(kept)} disabled={unchanged}>
            Save
          </button>
        </span>
      )}
      {saved !== undefined && (
        <span
          className="hint-wrap"
          title={
            unchanged
              ? "Nothing changed since the search was saved"
              : `Back to the saved search: ${toScryfallQuery({ query: saved.query, ...saved.filters }) || "everything"}`
          }
        >
          <button className="ghost" onClick={() => onRevert(saved)} disabled={unchanged}>
            Revert
          </button>
        </span>
      )}
      {saved !== undefined && keep.onNameAfterSearch && (
        <span
          className="hint-wrap"
          title={namedAfterSearch ? "Already named after its search" : `Name it after its saved search: ${savedName}`}
        >
          <button className="ghost" onClick={keep.onNameAfterSearch} disabled={namedAfterSearch}>
            Rename to search
          </button>
        </span>
      )}
      <button
        className="ghost"
        title="Keep this search as a new asset: the search, not its results"
        onClick={() => keep.onSaveAs(kept)}
      >
        {saved !== undefined ? "Save as…" : `Save as ${keep.noun ?? "pool"}`}
      </button>
    </>
  );
}
