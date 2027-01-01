import { describe, expect, it } from "vitest";
import { assignByAmountAndDate } from "./matcher";

const c = (date: string, amountCents: number) => ({ date, amountCents });

describe("assignByAmountAndDate", () => {
  it("matches a unique charge/candidate pair", () => {
    const charges = [c("2026-06-08", 1645)];
    const cands = [c("2026-06-07", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0]);
  });

  it("resolves a balanced 2x2 ambiguous cluster (the reported bug)", () => {
    // Two $16.45 charges on Jun 8, two $16.45 orders on Jun 7. Both must match.
    const charges = [c("2026-06-08", 1645), c("2026-06-08", 1645)];
    const cands = [c("2026-06-07", 1645), c("2026-06-07", 1645)];
    const result = assignByAmountAndDate(charges, cands);
    expect(result).toHaveLength(2);
    expect(result[0]).not.toBeNull();
    expect(result[1]).not.toBeNull();
    // Distinct candidates — 1:1, no double assignment.
    expect(new Set(result).size).toBe(2);
  });

  it("leaves an unbalanced cluster unmatched (1 charge, 2 same-amount orders)", () => {
    const charges = [c("2026-06-08", 1645)];
    const cands = [c("2026-06-07", 1645), c("2026-06-07", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null]);
  });

  it("leaves an unbalanced cluster unmatched (2 charges, 1 order)", () => {
    const charges = [c("2026-06-08", 1645), c("2026-06-08", 1645)];
    const cands = [c("2026-06-07", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null, null]);
  });

  it("does not match when amounts differ", () => {
    const charges = [c("2026-06-08", 1645)];
    const cands = [c("2026-06-08", 1646)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null]);
  });

  it("does not match outside the ±3 day window", () => {
    const charges = [c("2026-06-08", 1645)];
    const cands = [c("2026-06-04", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null]);
  });

  it("matches at exactly the ±3 day boundary", () => {
    const charges = [c("2026-06-08", 1645)];
    const cands = [c("2026-06-05", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0]);
  });

  it("matches a forced edge in an asymmetric balanced cluster (A-X, B-X, B-Y)", () => {
    // A only fits X (Jun 7); B fits X and Y (Jun 5). Balanced 2x2 → A→X, B→Y.
    const charges = [c("2026-06-08", 500), c("2026-06-06", 500)];
    const cands = [c("2026-06-07", 500), c("2026-06-04", 500)];
    const result = assignByAmountAndDate(charges, cands);
    expect(result[0]).toBe(0); // A forced to X
    expect(result[1]).toBe(1); // B to Y
  });

  it("matches independent unique pairs of differing amounts", () => {
    const charges = [c("2026-06-08", 1645), c("2026-06-08", 5707)];
    const cands = [c("2026-06-07", 5707), c("2026-06-07", 1645)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([1, 0]);
  });

  it("returns all-null for empty candidates", () => {
    expect(assignByAmountAndDate([c("2026-06-08", 1645)], [])).toEqual([null]);
  });

  it("resolves each amount group independently (one balanced, one unbalanced)", () => {
    // Two $5.00 charges pair with two $5.00 orders; the lone $9.99 charge has no
    // candidate and must stay null without disturbing the matched group.
    const charges = [c("2026-06-08", 500), c("2026-06-08", 500), c("2026-06-08", 999)];
    const cands = [c("2026-06-07", 500), c("2026-06-07", 500)];
    const result = assignByAmountAndDate(charges, cands);
    expect(result[2]).toBeNull();
    expect(new Set([result[0], result[1]])).toEqual(new Set([0, 1]));
  });

  it("an out-of-window group stays null while another in-window group matches", () => {
    const charges = [c("2026-06-08", 500), c("2026-06-08", 700)];
    const cands = [c("2026-06-07", 500), c("2026-06-01", 700)]; // 700 is 7 days off
    expect(assignByAmountAndDate(charges, cands)).toEqual([0, null]);
  });

  // Amounts are grouped via a numeric key that round-trips through a string
  // (groupBy → Object.entries → Number). Lock the edge values of that round-trip.
  it("matches a zero-amount charge", () => {
    expect(assignByAmountAndDate([c("2026-06-08", 0)], [c("2026-06-07", 0)])).toEqual([0]);
  });

  it("pairs a purchase charge with the purchase row, not the same-amount refund row", () => {
    // A $6.34 purchase refunded in full: Amazon lists a charge row and a refund
    // row of the same amount under one order. The lone purchase charge must
    // still match the charge row.
    const charges = [{ date: "2026-11-22", amountCents: 634, isRefund: false }];
    const cands = [
      { date: "2026-11-22", amountCents: 634, isRefund: false },
      { date: "2026-11-26", amountCents: 634, isRefund: true },
    ];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0]);
  });

  it("pairs a refund charge with the refund row, not the same-amount purchase row", () => {
    const charges = [{ date: "2026-11-26", amountCents: 634, isRefund: true }];
    const cands = [
      { date: "2026-11-22", amountCents: 634, isRefund: false },
      { date: "2026-11-26", amountCents: 634, isRefund: true },
    ];
    expect(assignByAmountAndDate(charges, cands)).toEqual([1]);
  });

  it("matches a negative (refund) amount", () => {
    expect(assignByAmountAndDate([c("2026-06-08", -500)], [c("2026-06-07", -500)])).toEqual([0]);
  });

  // Recurring same-amount charges (e.g. Subscribe & Save): only rows and charges
  // that could pair within the window count against each other.
  it("ignores a same-amount row from a month earlier", () => {
    const charges = [c("2026-12-20", 2499)];
    const cands = [c("2026-12-20", 2499), c("2026-11-20", 2499)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0]);
  });

  it("matches two same-amount charges a month apart, each to its own row", () => {
    const charges = [c("2026-12-20", 2499), c("2026-11-20", 2499)];
    const cands = [c("2026-11-19", 2499), c("2026-12-19", 2499)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([1, 0]);
  });

  it("matches the one charge with a row in its window and leaves the other null", () => {
    const charges = [c("2026-12-20", 2499), c("2026-11-20", 2499)];
    const cands = [c("2026-12-19", 2499)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0, null]);
  });

  it("stays unmatched with two rows in the window, whatever lies outside it", () => {
    // The second charge has no row of its own; equal totals must not hide that
    // the first charge has two.
    const charges = [c("2026-12-20", 2499), c("2026-11-20", 2499)];
    const cands = [c("2026-12-20", 2499), c("2026-12-18", 2499)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null, null]);
  });

  it("ignores an out-of-window row even when it sits close to the in-window row", () => {
    // Rows at day 3 and day 0, charge at day 6: the rows are near each other, but
    // only the day-3 row can pair with the charge.
    const charges = [c("2026-06-07", 500)];
    const cands = [c("2026-06-04", 500), c("2026-06-01", 500)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([0]);
  });

  it("counts a chain of overlapping windows as one cluster", () => {
    const [day0, day3, day6] = [c("2026-06-01", 500), c("2026-06-04", 500), c("2026-06-07", 500)];
    // Balanced: paired in date order.
    expect(assignByAmountAndDate([day0, day3, day6], [day6, day3, day0])).toEqual([2, 1, 0]);
    // Unbalanced: the day-3 row or charge could belong to either end, so the
    // whole chain is left alone.
    expect(assignByAmountAndDate([day0, day6], [day3])).toEqual([null, null]);
    expect(assignByAmountAndDate([day0, day6], [day0, day3, day6])).toEqual([null, null]);
    expect(assignByAmountAndDate([day0, day3, day6], [day0, day6])).toEqual([null, null, null]);
  });

  it("leaves a balanced chain unmatched when its date-ordered pairs don't all fit", () => {
    // Jun 1 and Jun 2 both fit only the Jun 4 row; Jun 6 fits all three rows.
    const charges = [c("2026-06-01", 500), c("2026-06-02", 500), c("2026-06-06", 500)];
    const cands = [c("2026-06-04", 500), c("2026-06-08", 500), c("2026-06-09", 500)];
    expect(assignByAmountAndDate(charges, cands)).toEqual([null, null, null]);
  });
});
