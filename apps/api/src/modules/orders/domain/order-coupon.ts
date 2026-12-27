/**
 * A coupon the shopper used on the storefront. Information only: the line
 * prices already have it taken off, so it is never part of the order's own
 * `discount` or `total`.
 */
export interface OrderCoupon {
  readonly code: string;
  /** What it saved the shopper, integer minor units. */
  readonly discountMinor: number;
}

/** Reads the stored JSON; anything malformed is dropped. */
export function parseCoupons(raw: unknown): OrderCoupon[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { code, discountMinor } = entry as Record<string, unknown>;
    return typeof code === "string" && typeof discountMinor === "number"
      ? [{ code, discountMinor }]
      : [];
  });
}
