/**
 * Product domain views (EPIC-8). The shapes the application layer returns and
 * the presentation layer renders — decoupled from the Prisma row. Money
 * (`averageCost`) is an integer count of minor units (api-conventions §money).
 */

/** A catalog item, without its variants. */
export interface ProductView {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly categoryId: string | null;
  readonly unitId: string | null;
  /** A display image URL — hosted elsewhere; this is never file bytes. */
  readonly imageUrl: string | null;
  /** Oversell policy (EPIC-9): when true, reservations may exceed available stock. */
  readonly allowOversell: boolean;
  /** Soft-delete flag; `false` means archived. */
  readonly active: boolean;
  /**
   * Names of every warehouse holding stock for one of this product's variants
   * (EPIC-9 `InventoryStock`) — there is no direct product→warehouse column;
   * this is derived and can be empty (no stock rows yet) or hold more than
   * one name (variants split across warehouses). Sorted, deduplicated.
   */
  readonly warehouseNames: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A concrete sellable unit under a product. */
export interface ProductVariantView {
  readonly id: string;
  readonly productId: string;
  readonly name: string;
  readonly sku: string | null;
  readonly barcode: string | null;
  /** Moving-average cost in integer minor units; derived (EPIC-13), read-only. */
  readonly averageCost: number;
  /** Sellable price in integer minor units; client/storefront-writable (storefront-integration §8). */
  readonly sellingPriceMinor: number;
  /**
   * What the company pays the vendor per unit, integer minor units (vendor
   * payouts). `null` = not priced yet. Staff-entered; unrelated to `averageCost`.
   */
  readonly wholesaleCostMinor: number | null;
  readonly active: boolean;
  /**
   * The CRM invented this variant from a storefront order line whose sku
   * matched nothing (2026-10-14) — it holds the line's name and price and
   * nothing else, and is shown as "not in the CRM" wherever it appears.
   * Clears itself when the real product syncs.
   */
  readonly isPlaceholder: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A product together with its variants (the detail view). */
export interface ProductWithVariants extends ProductView {
  readonly variants: readonly ProductVariantView[];
}

/**
 * A catalog item as seen by a vendor (Vendor Accounts): read-only, scoped to
 * their own warehouse. `availableQuantity` sums `InventoryStock.available`
 * across this product's variants, restricted to stock rows in that one
 * warehouse — never the company-wide total.
 */
export interface VendorProductView {
  readonly id: string;
  readonly name: string;
  readonly imageUrl: string | null;
  // Deliberately no store selling price: a vendor must never see it.
  /**
   * Lowest wholesale cost among those same variants — what the vendor is paid
   * per unit. `null` when none of them is priced yet.
   */
  readonly wholesaleCostMinor: number | null;
  readonly availableQuantity: number;
}

/**
 * A product stocked in one vendor's warehouse, as the COMPANY sees it (the
 * vendor detail page): the vendor's own view plus the store's selling price.
 * Never returned to a vendor — they get {@link VendorProductView} only.
 */
export interface WarehouseProductView extends VendorProductView {
  /** Lowest store selling price among those variants, integer minor units. */
  readonly sellingPriceMinor: number;
}

/**
 * One sellable variant, already joined to its product — a row of the order
 * form's product picker.
 *
 * Flattened on purpose. The picker's unit of choice is a variant, not a
 * product, and building this shape on the client meant one request per product
 * to discover its variants; searching a catalogue of any size then raced
 * against the requests still in flight.
 */
export interface SellableVariantView {
  readonly variantId: string;
  readonly variantName: string;
  readonly sku: string | null;
  readonly sellingPriceMinor: number;
  readonly productId: string;
  readonly productName: string;
  readonly imageUrl: string | null;
}
