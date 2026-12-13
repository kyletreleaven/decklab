import { describe, expect, it } from "vitest";
import { bucketKey } from "./assets";
import { editedBucket, fieldsOf, transfer } from "./countEdit";

const free = { oracleId: "o", attrs: { condition: "NM", grade: 9 } };
const bound = { oracleId: "o", printingId: "p1", finish: "foil" };

describe("editedBucket", () => {
  it("is the bucket itself when nothing is staged", () => {
    expect(bucketKey(editedBucket(free, null, fieldsOf(free)))).toBe(bucketKey(free));
    expect(bucketKey(editedBucket(bound, null, fieldsOf(bound)))).toBe(bucketKey(bound));
  });

  it("stores the printing as the binding says", () => {
    expect(editedBucket(free, "p2", fieldsOf(free))).toMatchObject({ shownId: "p2" });
    expect(editedBucket(free, "p2", fieldsOf(free)).printingId).toBeUndefined();
    expect(editedBucket(bound, "p2", fieldsOf(bound))).toMatchObject({ printingId: "p2", finish: "foil" });
  });

  it("sets and clears the fixed fields, keeping others", () => {
    const to = editedBucket(free, null, { ...fieldsOf(free), condition: "LP", signed: "yes", finish: "etched" });
    expect(to).toEqual({ oracleId: "o", finish: "etched", attrs: { grade: 9, condition: "LP", signed: true } });
    const cleared = editedBucket(bound, null, { ...fieldsOf(bound), finish: "" });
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
