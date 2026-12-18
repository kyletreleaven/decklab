import { describe, expect, it } from "vitest";
import { bucketKey, type Bucket } from "./assets";
import { fieldsOf, targetBucket, transfer } from "./countEdit";

const free = { oracleId: "o", attrs: { condition: "NM", grade: 9 } };
const bound = { oracleId: "o", printingId: "p1", finish: "foil" };
const suggested = { oracleId: "o", shownId: "p1" };
/** Turned to `printingId`, the pin as `bound`, drawn as p9; in a goal unless said. */
const to = (b: Bucket, printingId: string | null, pin: boolean | null, suggests = true) =>
  targetBucket(b, { printingId, bound: pin, drawn: "p9", suggests }, fieldsOf(b));

describe("targetBucket", () => {
  it("is the bucket itself when nothing is staged", () => {
    expect(bucketKey(to(free, null, null))).toBe(bucketKey(free));
    expect(bucketKey(to(bound, null, null))).toBe(bucketKey(bound));
    expect(bucketKey(to(suggested, null, null))).toBe(bucketKey(suggested));
  });

  it("turned, keeps its binding: a goal's free bucket suggests, a collection's does not", () => {
    expect(to(free, "p2", null)).toMatchObject({ shownId: "p2" });
    expect(to(free, "p2", null).printingId).toBeUndefined();
    expect(to(free, "p2", null, false).shownId).toBeUndefined();
    expect(to(bound, "p2", null)).toMatchObject({ printingId: "p2", finish: "foil" });
  });

  it("the carousel's pin: bound takes the printing; freed, a goal suggests it and a collection drops it", () => {
    expect(to(free, null, true)).toMatchObject({ printingId: "p9" });
    expect(to(suggested, null, true)).toMatchObject({ printingId: "p1" });
    expect(to(free, "p2", true)).toMatchObject({ printingId: "p2" });
    expect(to(bound, null, false)).toEqual({ oracleId: "o", shownId: "p1", finish: "foil" });
    expect(to(bound, null, false, false)).toEqual({ oracleId: "o", finish: "foil" });
  });

  it("sets and clears the fixed fields, keeping others", () => {
    const t = targetBucket(free, { printingId: null, bound: null, drawn: "p9", suggests: false }, { ...fieldsOf(free), condition: "LP", signed: "yes", finish: "etched" });
    expect(t).toEqual({ oracleId: "o", finish: "etched", attrs: { grade: 9, condition: "LP", signed: true } });
    const cleared = targetBucket(bound, { printingId: null, bound: null, drawn: "p9", suggests: false }, { ...fieldsOf(bound), finish: "" });
    expect(cleared.finish).toBeUndefined();
  });
});

describe("transfer", () => {
  it("untouched: all to a new target, none to one already held", () => {
    expect(transfer(4, 0, undefined)).toEqual({ crossing: 4, left: 0, right: 4 });
    expect(transfer(3, 1, undefined)).toEqual({ crossing: 0, left: 3, right: 1 });
  });

  it("touched: the number crossing, kept across targets", () => {
    expect(transfer(4, 0, 2)).toEqual({ crossing: 2, left: 2, right: 2 });
    expect(transfer(4, 1, 2)).toEqual({ crossing: 2, left: 2, right: 3 });
  });

  it("clamps to what each target allows, both ways", () => {
    expect(transfer(3, 1, -Infinity)).toEqual({ crossing: -1, left: 4, right: 0 });
    expect(transfer(3, 1, Infinity)).toEqual({ crossing: 3, left: 0, right: 4 });
    expect(transfer(3, 0, -2)).toEqual({ crossing: 0, left: 3, right: 0 });
  });
});

describe("transfer from ∞", () => {
  it("a new target takes one, a held one none; never all", () => {
    expect(transfer(Infinity, 0, undefined)).toEqual({ crossing: 1, left: Infinity, right: 1 });
    expect(transfer(Infinity, 2, undefined)).toEqual({ crossing: 0, left: Infinity, right: 2 });
    expect(transfer(Infinity, 2, 3)).toEqual({ crossing: 3, left: Infinity, right: 5 });
    // Back to ∞: no more than the target holds.
    expect(transfer(Infinity, 2, -5)).toEqual({ crossing: -2, left: Infinity, right: 0 });
  });
});

describe("transfer in a pool", () => {
  it("a member is in or out: at most one crosses, none into one already in", () => {
    expect(transfer(1, 0, undefined, 1)).toEqual({ crossing: 1, left: 0, right: 1 });
    expect(transfer(Infinity, 0, Infinity, 1)).toEqual({ crossing: 1, left: Infinity, right: 1 });
    expect(transfer(1, 1, 1, 1)).toEqual({ crossing: 0, left: 1, right: 1 });
    expect(transfer(1, 1, -1, 1)).toEqual({ crossing: -1, left: 2, right: 0 });
  });
});
