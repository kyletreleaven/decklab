import type { Bucket } from "./assets";

/**
 * The carousel as a count's editor (docs/inventory/buckets.md → *Managing
 * printings and binding* → *The carousel as the count's editor*): what is
 * staged on the selected tile's count, and the transfer between it and the
 * bucket it would become. Pure: App keeps the state, so a hover loses nothing.
 */

/** Yes, no, or not recorded: how a flag attribute is edited. */
export type Flag = "" | "yes" | "no";

/** The fixed set of a count's fields the editor offers, besides its printing. */
export interface CountFields {
  finish: string;
  condition: string;
  signed: Flag;
  altered: Flag;
  note: string;
}

const flagOf = (v: unknown): Flag => (v === true ? "yes" : v === false ? "no" : "");
const asFlag = (f: Flag): boolean | undefined => (f === "yes" ? true : f === "no" ? false : undefined);

/** A count's fields as the editor starts them. */
export function fieldsOf(b: Bucket): CountFields {
  const a = b.attrs ?? {};
  return {
    finish: b.finish ?? "",
    condition: a.condition === undefined ? "" : String(a.condition),
    signed: flagOf(a.signed),
    altered: flagOf(a.altered),
    note: a.note === undefined ? "" : String(a.note),
  };
}

/**
 * The target the carousel shows: `from` turned to `printingId` (null, its
 * own), bound or free as the carousel's pin says (`bound` null, as `from`
 * is), and the fields. Bound takes the printing — the one turned to, else
 * `from`'s, else `drawn`. Free in a goal keeps it as the suggestion; free in
 * a collection drops it, a collection suggesting nothing. Attributes outside
 * the fixed set are kept as they are.
 */
export function targetBucket(
  from: Bucket,
  o: { printingId: string | null; bound: boolean | null; drawn: string; suggests: boolean },
  f: CountFields,
): Bucket {
  const { printingId: was, shownId: shown, finish: _f, attrs: _a, ...card } = from;
  const binds = o.bound ?? !!was;
  const printing = o.printingId ?? was ?? shown;
  const base: Bucket = binds
    ? { ...card, printingId: printing ?? o.drawn }
    : o.suggests && printing
      ? { ...card, shownId: printing }
      : card;
  return withFields(from, base, f);
}

/** `to` given the fields; attributes of `from` outside the fixed set kept. */
function withFields(from: Bucket, to: Bucket, f: CountFields): Bucket {
  const { finish: _f, attrs: _a, ...base } = to;
  const { condition: _c, signed: _s, altered: _al, note: _n, ...others } = from.attrs ?? {};
  const attrs = Object.fromEntries(
    Object.entries({
      ...others,
      condition: f.condition || undefined,
      signed: asFlag(f.signed),
      altered: asFlag(f.altered),
      note: f.note.trim() || undefined,
    }).filter(([, v]) => v !== undefined),
  );
  return { ...base, ...(f.finish && { finish: f.finish }), ...(Object.keys(attrs).length && { attrs }) };
}

/**
 * The split: how many cross from the count (left) to the target (right),
 * negative for copies coming back out of a target already held. `crossing`
 * undefined is untouched — all for a new target, so rotating and pressing
 * Set moves the whole count; none for one there is a tile for, so Set does
 * nothing by accident. Touched, it is kept across targets and clamped to
 * what each allows; ±Infinity are *all right* and *all left*. From ∞,
 * `fromQty` is Infinity, and *all right* is not offered.
 */
export function transfer(
  fromQty: number,
  targetQty: number,
  crossing: number | undefined,
  /** The most a bucket holds: a pool's member is in or out, at most one. */
  cap = Infinity,
): { crossing: number; left: number; right: number } {
  // From ∞ (`fromQty` Infinity) *all* means nothing: a new target takes one.
  const wanted = crossing ?? (targetQty > 0 ? 0 : Number.isFinite(fromQty) ? fromQty : 1);
  const c = Math.max(-targetQty, Math.min(fromQty, cap - targetQty, wanted)) || 0; // never -0
  return { crossing: c, left: fromQty - c, right: targetQty + c };
}
