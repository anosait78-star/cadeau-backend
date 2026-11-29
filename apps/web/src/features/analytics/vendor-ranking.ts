import type { VendorPerformanceRow } from "./analytics-api";

/** What the vendors are ranked by: sales value, or number of orders. */
export type VendorMetric = "value" | "count";

function metricOf(row: VendorPerformanceRow, metric: VendorMetric): number {
  return metric === "value" ? row.revenueMinor : row.orderCount;
}

/**
 * Splits every vendor into a "top sellers" and a "lowest sellers" ranking of
 * at most `size` each, by the chosen metric. Ties fall back to the name so
 * the order is stable. A vendor appears in one ranking only: with fewer than
 * `2 × size` vendors they are split in half (the top gets the odd one), so
 * a company with three vendors still sees both rankings.
 */
export function rankVendors(
  rows: readonly VendorPerformanceRow[],
  metric: VendorMetric,
  size: number,
): { top: VendorPerformanceRow[]; bottom: VendorPerformanceRow[] } {
  const byName = (a: VendorPerformanceRow, b: VendorPerformanceRow): number =>
    a.vendorName.localeCompare(b.vendorName);
  const descending = [...rows].sort(
    (a, b) => metricOf(b, metric) - metricOf(a, metric) || byName(a, b),
  );
  const top = descending.slice(0, Math.min(size, Math.ceil(rows.length / 2)));
  const inTop = new Set(top.map((r) => r.vendorId));
  const bottom = [...rows]
    .filter((r) => !inTop.has(r.vendorId))
    .sort((a, b) => metricOf(a, metric) - metricOf(b, metric) || byName(a, b))
    .slice(0, size);
  return { top, bottom };
}
