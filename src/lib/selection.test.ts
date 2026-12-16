import { describe, expect, it } from "vitest";
import { carouselAt, isSource, isStaged, NO_SELECTION, selection, type Selection, type SelectionAction } from "./selection";
import type { Card } from "./types";

const card = (id: string, oracleId = "o") => ({ id, oracleId }) as Card;
const m10 = card("m10");
const m11 = card("m11");
const lea = card("lea");
const from = { bucket: { oracleId: "o" }, homeId: "binder" };
const lines = { assetId: "binder", oracleId: "o", missing: false, from };
const run = (...as: SelectionAction[]) => as.reduce(selection, NO_SELECTION);
const fields = { finish: "foil", condition: "", signed: "", altered: "", note: "" } as const;

/** Everything staged at once, on a tile of the binder. */
const busy = (): Selection =>
  run(
    { type: "select", card: m10, lines },
    { type: "choose", printing: m11 },
    { type: "fields", fields },
    { type: "bind", bound: true },
    { type: "cross", crossing: 2 },
  );

describe("selection", () => {
  it("a selection ends everything staged, a tile of the same printing included", () => {
    const s = selection(busy(), { type: "select", card: m10 });
    expect(isStaged(s)).toBe(false);
    expect(carouselAt(s)).toBeNull();
  });

  it("an asset's tile keeps its source across the select its view sends first", () => {
    expect(selection(busy(), { type: "select", card: m11 }).lines).toBe(lines);
    expect(selection(busy(), { type: "select", card: m11, lines: null }).lines).toBeNull();
  });

  it("turning back to the target's own printing is no choice", () => {
    const s = run({ type: "select", card: m10, lines }, { type: "choose", printing: m11 }, { type: "choose", printing: m10 });
    expect(s.at).toBeNull();
    expect(isStaged(s)).toBe(false);
  });

  it("the carousel's pin is staged", () => {
    expect(isStaged(run({ type: "select", card: m10, lines }, { type: "bind", bound: false }))).toBe(true);
  });

  it("a target: its printing shown, fields and pin dropped, the split kept", () => {
    const s = selection(busy(), { type: "target", bucket: { oracleId: "o", printingId: "lea" }, card: lea });
    expect(carouselAt(s)).toBe(lea);
    expect(s.fields).toBeNull();
    expect(s.bound).toBeNull();
    expect(s.crossing).toBe(2);
    // Turning back to the target's printing is no choice either.
    expect(selection(s, { type: "choose", printing: lea }).at).toBeNull();
  });

  it("All Magic's tile: from ∞, the target its bucket, kept by Reset", () => {
    const target = { bucket: { oracleId: "o", printingId: "lea" }, card: lea };
    const s = run({ type: "select", card: lea, lines: { ...lines, from: null }, target }, { type: "cross", crossing: 3 });
    expect(s.lines?.from).toBeNull();
    expect(carouselAt(s)).toBe(lea);
    expect(selection(s, { type: "reset" }).target).toEqual(target);
    expect(selection(s, { type: "reset" }).crossing).toBeUndefined();
  });

  it("swap: the target as staged is the source, the source the target, the crossing reversed", () => {
    const to = { bucket: { oracleId: "o", printingId: "m11" }, homeId: "binder" };
    const s = selection(busy(), { type: "swap", from: to, card: m11 });
    expect(s.lines?.from).toEqual(to);
    expect(s.card).toBe(m11);
    expect(s.target).toEqual({ bucket: from.bucket, card: m10 });
    expect(s.crossing).toBe(-2);
    expect([s.at, s.fields, s.bound]).toEqual([null, null, null]);
  });

  it("dropping the source: ∞, the target kept as staged", () => {
    const target = { bucket: { oracleId: "o", printingId: "m11", finish: "foil" }, card: m11 };
    const s = selection(busy(), { type: "unsource", target });
    expect(s.lines?.from).toBeNull();
    expect(s.target).toEqual(target);
    expect(s.card).toBe(m11);
    expect([s.at, s.fields, s.bound, s.crossing]).toEqual([null, null, null, undefined]);
  });

  it("Set of all of it: the selection follows to the target", () => {
    const to = { oracleId: "o", shownId: "m11" };
    const s = selection(busy(), { type: "moved", card: m11, bucket: to, homeId: "binder" });
    expect(s.card).toBe(m11);
    expect(s.lines?.from).toEqual({ bucket: to, homeId: "binder" });
    expect(isStaged(s)).toBe(false);
  });

  it("Reset drops everything staged and keeps the selection", () => {
    const s = selection(busy(), { type: "reset" });
    expect(s.card).toBe(m10);
    expect(s.lines).toBe(lines);
    expect(isStaged(s)).toBe(false);
  });
});

describe("isSource", () => {
  const nm = { bucket: { oracleId: "o", printingId: "m10" }, homeId: "binder" };
  const lp = { bucket: { oracleId: "o", printingId: "m10", attrs: { condition: "LP" } }, homeId: "binder" };

  it("a tile is the source when its display bucket is, not when it merely holds it (bug 018)", () => {
    expect(isSource(nm, nm)).toBe(true);
    expect(isSource(lp, nm)).toBe(false);
    // The Cards tile — the card, free — is not a bound source it holds.
    expect(isSource({ bucket: { oracleId: "o" }, homeId: "binder" }, nm)).toBe(false);
  });

  it("a bucket is its place's: the same bucket in another place is another; ∞ is no tile", () => {
    expect(isSource({ ...nm, homeId: "box" }, nm)).toBe(false);
    expect(isSource(nm, null)).toBe(false);
  });
});
