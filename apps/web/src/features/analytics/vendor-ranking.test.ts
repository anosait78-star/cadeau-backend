import { describe, expect, it } from "vitest";
import type { VendorPerformanceRow } from "./analytics-api";
import { rankVendors } from "./vendor-ranking";

function row(id: string, revenueMinor: number, orderCount: number): VendorPerformanceRow {
  return {
    vendorId: id,
    vendorName: id.toUpperCase(),
    orderCount,
    unitsSold: orderCount,
    revenueMinor,
  };
}

const ROWS = [row("a", 9000, 1), row("b", 5000, 7), row("c", 0, 0), row("d", 7000, 3)];

describe("rankVendors", () => {
  it("ranks by sales value: highest first on top, lowest first on the bottom", () => {
    const { top, bottom } = rankVendors(ROWS, "value", 2);
    expect(top.map((r) => r.vendorId)).toEqual(["a", "d"]);
    expect(bottom.map((r) => r.vendorId)).toEqual(["c", "b"]);
  });

  it("ranks by order count when asked", () => {
    const { top, bottom } = rankVendors(ROWS, "count", 2);
    expect(top.map((r) => r.vendorId)).toEqual(["b", "d"]);
    expect(bottom.map((r) => r.vendorId)).toEqual(["c", "a"]);
  });

  it("never lists a vendor in both rankings when there are few vendors", () => {
    const { top, bottom } = rankVendors(ROWS.slice(0, 3), "value", 2);
    expect(top.map((r) => r.vendorId)).toEqual(["a", "b"]);
    expect(bottom.map((r) => r.vendorId)).toEqual(["c"]);
  });

  it("splits a handful of vendors in half so both rankings show", () => {
    const { top, bottom } = rankVendors(ROWS.slice(0, 3), "value", 5);
    expect(top.map((r) => r.vendorId)).toEqual(["a", "b"]);
    expect(bottom.map((r) => r.vendorId)).toEqual(["c"]);
  });

  it("breaks ties by name so the order is stable", () => {
    const { top, bottom } = rankVendors([row("z", 100, 1), row("m", 100, 1)], "value", 5);
    expect(top.map((r) => r.vendorId)).toEqual(["m"]);
    expect(bottom.map((r) => r.vendorId)).toEqual(["z"]);
  });

  it("returns empty rankings for no vendors", () => {
    expect(rankVendors([], "value", 5)).toEqual({ top: [], bottom: [] });
  });
});
