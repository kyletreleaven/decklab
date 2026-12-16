import { bucketKey, type Bucket } from "./assets";
import type { CountFields } from "./countEdit";
import type { Card } from "./types";

/**
 * The selection, and everything staged on it, as one value: the card, the
 * **source** and the **target** — two buckets of the view's asset, every
 * edit a move of copies from one to the other (docs/inventory/buckets.md →
 * *The carousel as the count's editor*). One reducer, so a selection, Set
 * or Reset changes all of it or none — the pieces kept apart and synced
 * drifted (bugs 012, 014).
 */

/**
 * A bucket and its place: the asset, or in a sum the place holding it —
 * null where a sum holds it in several, and no move can be scoped to one.
 */
export interface Count {
  bucket: Bucket;
  homeId: string | null;
}

/** What is selected in an asset's view: its card, and the source. */
export interface Lines {
  /** The view's asset. */
  assetId: string;
  oracleId: string;
  /** A deck's slot the card is missing from. */
  missing: boolean;
  /**
   * The source: the selected tile's display bucket. Null is **∞** — All
   * Magic's tile behind the asset, every bucket without end.
   */
  from: Count | null;
}

export interface Selection {
  card: Card | null;
  /** All Magic's tile at Printings: the carousel does not rotate on it. */
  fixed: boolean;
  /** Null: All Magic alone, or nothing — no asset's source. */
  lines: Lines | null;
  /** Where the carousel is: a printing chosen, null at the target's own. */
  at: Card | null;
  /** The target's fields as edited; null, untouched. */
  fields: CountFields | null;
  /** The target, where it is not the source: a bucket, drawn as `card`. */
  target: { bucket: Bucket; card: Card } | null;
  /** The carousel's pin: the target bound or free; null, as its bucket is. */
  bound: boolean | null;
  /** How many cross; undefined, untouched (`countEdit.transfer`). */
  crossing: number | undefined;
}

export const NO_SELECTION: Selection = {
  card: null,
  fixed: false,
  lines: null,
  at: null,
  fields: null,
  target: null,
  bound: null,
  crossing: undefined,
};

export type SelectionAction =
  /**
   * A tile chosen. `lines` given replaces the source; absent, keeps it.
   * `target` given starts the target there (All Magic's tile: from ∞).
   * Ends any staged edit.
   */
  | { type: "select"; card: Card; fixed?: boolean; lines?: Lines | null; target?: { bucket: Bucket; card: Card } }
  /** The chosen tile's source, reported by an asset's view. */
  | { type: "lines"; lines: Lines }
  /** The carousel turned to `printing`. */
  | { type: "choose"; printing: Card }
  | { type: "fields"; fields: CountFields }
  | { type: "cross"; crossing: number }
  /** The carousel's pin. */
  | { type: "bind"; bound: boolean }
  /** Another bucket as the target: its printing shown, the fields and pin its own, the split kept. */
  | { type: "target"; bucket: Bucket; card: Card }
  /** Source and target exchanged: `from`, the target as it would be, is the source, drawn as `card`. */
  | { type: "swap"; from: Count; card: Card }
  /** The source dropped: ∞, the target kept as staged, `card` drawing it. */
  | { type: "unsource"; target: { bucket: Bucket; card: Card } }
  /** Set committed all of the source: the selection follows it. */
  | { type: "moved"; card: Card; bucket: Bucket; homeId: string }
  /** Reset, or Set of a split: everything staged dropped, the selection where it was. */
  | { type: "reset" };

const UNSTAGED = { at: null, fields: null, target: null, bound: null, crossing: undefined } as const;

export function selection(s: Selection, a: SelectionAction): Selection {
  switch (a.type) {
    case "select":
      return {
        ...s,
        ...UNSTAGED,
        card: a.card,
        fixed: !!a.fixed,
        lines: a.lines === undefined ? s.lines : a.lines,
        target: a.target ?? null,
      };
    case "lines":
      return { ...s, lines: a.lines };
    case "choose": {
      // Back at the printing the carousel starts from is no choice at all.
      const from = s.target?.card ?? s.card;
      return { ...s, at: a.printing.id === from?.id ? null : a.printing };
    }
    case "fields":
      return { ...s, fields: a.fields };
    case "cross":
      return { ...s, crossing: a.crossing };
    case "bind":
      return { ...s, bound: a.bound };
    case "target":
      return { ...s, at: null, fields: null, bound: null, target: { bucket: a.bucket, card: a.card } };
    case "swap": {
      if (!s.lines?.from || !s.card) return s;
      return {
        ...s,
        ...UNSTAGED,
        card: a.card,
        lines: { ...s.lines, from: a.from },
        target: { bucket: s.lines.from.bucket, card: s.card },
        // The same copies crossing, now the other way.
        crossing: s.crossing === undefined ? undefined : -s.crossing,
      };
    }
    case "unsource":
      if (!s.lines?.from) return s;
      return { ...s, ...UNSTAGED, card: a.target.card, lines: { ...s.lines, from: null }, target: a.target };
    case "moved":
      return {
        ...s,
        ...UNSTAGED,
        card: a.card,
        lines: s.lines && { ...s.lines, from: { bucket: a.bucket, homeId: a.homeId } },
      };
    case "reset":
      // From ∞ the target is what was selected: Reset keeps it.
      return { ...s, ...UNSTAGED, target: s.lines && s.lines.from === null ? s.target : null };
  }
}

/** Anything staged: the carousel turned, a field, the pin, a target, a split. */
export const isStaged = (s: Selection): boolean =>
  !!s.at || !!s.fields || s.bound !== null || !!s.target || s.crossing !== undefined;

/** The printing the carousel shows on the selected card; null, the card's own. */
export const carouselAt = (s: Selection): Card | null => s.at ?? s.target?.card ?? null;

/**
 * Whether a tile is the source: its display bucket *is* the source's, in
 * its place — equal, not merely holding it, so a source no tile of the view
 * draws outlines none.
 */
export function isSource(tile: Count, from: Count | null | undefined): boolean {
  return !!from && from.homeId === tile.homeId && bucketKey(from.bucket) === bucketKey(tile.bucket);
}
