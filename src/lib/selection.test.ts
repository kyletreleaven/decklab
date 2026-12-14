import { describe, expect, it } from "vitest";
import { carouselAt, isStaged, NO_SELECTION, selection, type Selection, type SelectionAction } from "./selection";
import type { Card } from "./types";

const card = (id: string, oracleId = "o") => ({ id, oracleId }) as Card;
const m10 = card("m10");
const m11 = card("m11");
const lea = card("lea");
const lines = { sourceId: "binder", oracleId: "o", missing: false, bucket: { oracleId: "o" } };
const run = (...as: SelectionAction[]) => as.reduce(selection, NO_SELECTION);
const fields = { finish: "foil", condition: "", signed: "", altered: "", note: "" } as const;

/** Everything staged at once, on a tile of the binder. */
const busy = (): Selection =>
  run(
    { type: "select", card: m10, lines },
    { type: "choose", printing: m11 },
    { type: "fields", fields },
    { type: "cross", crossing: 2 },
  );

describe("selection", () => {
  it("a selection ends everything staged, a tile of the same printing included", () => {
    const s = selection(busy(), { type: "select", card: m10 });
    expect(isStaged(s)).toBe(false);
    expect(carouselAt(s)).toBeNull();
  });

  it("an asset's tile keeps its counts across the select its view sends first", () => {
    expect(selection(busy(), { type: "select", card: m11 }).lines).toBe(lines);
    expect(selection(busy(), { type: "select", card: m11, lines: null }).lines).toBeNull();
  });

  it("turning back to the tile's own printing is no choice", () => {
    const s = run({ type: "select", card: m10, lines }, { type: "choose", printing: m11 }, { type: "choose", printing: m10 });
    expect(s.at).toBeNull();
    expect(isStaged(s)).toBe(false);
  });

  it("a target: its printing shown, fields dropped, the split kept", () => {
    const s = selection(busy(), { type: "target", bucket: { oracleId: "o", printingId: "lea" }, card: lea });
    expect(carouselAt(s)).toBe(lea);
    expect(s.fields).toBeNull();
    expect(s.crossing).toBe(2);
    // Turning back to the target's printing is no choice either.
    expect(selection(s, { type: "choose", printing: lea }).at).toBeNull();
  });

  it("Set of all of it: the selection follows the count", () => {
    const to = { oracleId: "o", shownId: "m11" };
    const s = selection(busy(), { type: "moved", card: m11, bucket: to });
    expect(s.card).toBe(m11);
    expect(s.lines?.bucket).toBe(to);
    expect(isStaged(s)).toBe(false);
  });

  it("Reset drops everything staged and keeps the selection", () => {
    const s = selection(busy(), { type: "reset" });
    expect(s.card).toBe(m10);
    expect(s.lines).toBe(lines);
    expect(isStaged(s)).toBe(false);
  });
});
