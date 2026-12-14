import type { Bucket } from "./assets";
import type { CountFields } from "./countEdit";
import type { Card } from "./types";

/**
 * The selected tile, and everything staged on it, as one value: the card,
 * whose counts it stands for, where the carousel is, and the count's edit
 * (docs/inventory/buckets.md → *The carousel as the count's editor*). One
 * reducer, so a selection, Set or Reset changes all of it or none — the
 * pieces kept apart and synced drifted (bugs 012, 014).
 */

/** The selected tile's counts: which asset, which card, and its one count where it is one. */
export interface Lines {
  sourceId: string;
  oracleId: string;
  /** A deck's slot the card is missing from. */
  missing: boolean;
  /** The tile's one count, where it is one: what Set changes. */
  bucket?: Bucket;
  /** Its place: the source, or in a sum the place holding it. */
  homeId?: string;
}

export interface Selection {
  card: Card | null;
  /** All Magic's tile at Printings: the carousel does not rotate on it. */
  fixed: boolean;
  /** Null: All Magic's tile, or none — no asset's counts selected. */
  lines: Lines | null;
  /** Where the carousel is: a printing chosen, null at the tile's own (or the target's). */
  at: Card | null;
  /** The count's fields as edited; null, untouched. */
  fields: CountFields | null;
  /** Another count chosen as the target (*Set as carousel target*). */
  target: { bucket: Bucket; card: Card } | null;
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
  crossing: undefined,
};

export type SelectionAction =
  /** A tile chosen. `lines` given replaces the counts; absent, keeps them. Ends any staged edit. */
  | { type: "select"; card: Card; fixed?: boolean; lines?: Lines | null }
  /** The chosen tile's counts, reported by an asset's view. */
  | { type: "lines"; lines: Lines }
  /** The carousel turned to `printing`. */
  | { type: "choose"; printing: Card }
  | { type: "fields"; fields: CountFields }
  | { type: "cross"; crossing: number }
  /** Another count staged as the target: its printing shown, the fields its own, the split kept. */
  | { type: "target"; bucket: Bucket; card: Card }
  /** Set committed all of the count: the selection follows it. */
  | { type: "moved"; card: Card; bucket: Bucket }
  /** Reset, or Set of a split: everything staged dropped, the selection where it was. */
  | { type: "reset" };

const UNSTAGED = { at: null, fields: null, target: null, crossing: undefined } as const;

export function selection(s: Selection, a: SelectionAction): Selection {
  switch (a.type) {
    case "select":
      return {
        ...s,
        ...UNSTAGED,
        card: a.card,
        fixed: !!a.fixed,
        lines: a.lines === undefined ? s.lines : a.lines,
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
    case "target":
      return { ...s, at: null, fields: null, target: { bucket: a.bucket, card: a.card } };
    case "moved":
      return { ...s, ...UNSTAGED, card: a.card, lines: s.lines && { ...s.lines, bucket: a.bucket } };
    case "reset":
      return { ...s, ...UNSTAGED };
  }
}

/** Anything staged: the carousel turned, a field, a target, a split. */
export const isStaged = (s: Selection): boolean =>
  !!s.at || !!s.fields || !!s.target || s.crossing !== undefined;

/** The printing the carousel shows on the selected card; null, the card's own. */
export const carouselAt = (s: Selection): Card | null => s.at ?? s.target?.card ?? null;
