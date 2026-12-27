/**
 * The generic normalized contract (storefront-integration §7/D8). This IS the
 * expected v1 wire shape — {@link GenericJsonAdapter} is an identity mapping.
 * When a real platform (Salla/Zid/Shopify/WooCommerce) is added, its adapter
 * translates that platform's own shape into these same types and calls the
 * same ingestion handler — zero change to `OrdersService`/`ProductsService`/
 * `InventoryService`/`CustomersService`.
 */

export interface NormalizedOrderItem {
  /**
   * The storefront's own sku for this line. Synthesized from the platform's
   * product id when the line carries none (WooCommerce lets a product be
   * published without one), because the CRM matches a line to a variant by
   * sku and has nothing else stable to match on.
   */
  readonly sku: string;
  /**
   * The product name as the storefront printed it on the order — the only
   * description of the product available when the sku matches nothing in the
   * catalogue, and what the invented placeholder variant is named after
   * (2026-10-14). `undefined` for a platform whose line items carry no name.
   */
  readonly name?: string;
  /**
   * `true` when {@link sku} was synthesized rather than read off the line, so
   * the caller knows the match it is about to attempt cannot succeed against
   * a real catalogue sku and the audit trail can say why.
   */
  readonly skuSynthesized?: boolean;
  readonly quantity: number;
  /** Integer minor units. */
  readonly unitPriceMinor: number;
  /**
   * The marketplace vendor that owns this line, as the platform's own id
   * (WooCommerce/WCFM: the vendor's WordPress user id, as a string) —
   * `undefined` when the platform has no vendor concept, or this specific
   * line carries none. Used only for multi-vendor warehouse routing
   * (storefront-integration multi-vendor discovery, 2026-08-10); absent for
   * every non-multi-vendor order, which keeps using the connection's single
   * default warehouse exactly as before.
   */
  readonly vendorExternalId?: string;
  /**
   * What the shopper chose or wrote on the product page — engraving text,
   * wrapping, add-ons — in the storefront's own words (2026-12-27).
   */
  readonly options?: readonly { readonly label: string; readonly value: string }[];
}

/**
 * A delivery address as the storefront itself typed it — raw, unmapped free
 * text. Matching `city`/`state` against internal reference data (a
 * governorate id) is the customers module's job, not the adapter's
 * (`no-cross-feature-imports` — the adapter has no business knowing the
 * `Governorate` schema).
 */
export interface NormalizedAddress {
  readonly line: string;
  readonly city?: string;
  readonly state?: string;
  /**
   * Who the order is delivered TO — the storefront's shipping name, falling
   * back to billing (2026-09-13). On a gift order this is the recipient, not
   * the buyer, which is why it is kept apart from the customer's own name.
   */
  readonly recipientName?: string;
  /** The recipient's phone, only when it is not the buyer's own. */
  readonly recipientPhone?: string;
}

export interface NormalizedCustomer {
  readonly name: string;
  /**
   * The BILLING name only — the buyer (2026-09-13). The one name a returning
   * customer's record may be renamed to; `name` falls back to the shipping
   * name and so can be a gift recipient's.
   */
  readonly billingName?: string;
  /** As typed by the storefront — normalized to E.164 by the customers module. */
  readonly phone: string;
  /**
   * The storefront's phone was missing or could not be made into a valid
   * E.164 number, and {@link phone} is a synthesized placeholder standing in
   * for it so the order is never rejected over a phone (2026-09-12 policy
   * call, after order #31638 was lost to a number typed without its `+`).
   *
   * Absent on the overwhelming majority of orders. When set, the caller is
   * expected to audit it: the customer record it produces is deliberately
   * wrong-but-visible, and staff need to know to go fix it.
   */
  readonly phonePlaceholder?: boolean;
  readonly email?: string | null;
  readonly address?: NormalizedAddress;
}

/** A gift-wrap request on an order, and its fee (storefront-order-sync). */
export interface NormalizedGiftWrap {
  /** Integer minor units. */
  readonly feeMinor: number;
  /** Which wrap the shopper picked, in the storefront's own words. */
  readonly type?: string;
}

export interface NormalizedOrder {
  readonly externalId: string;
  readonly placedAt: string;
  readonly customer: NormalizedCustomer;
  readonly items: readonly NormalizedOrderItem[];
  readonly currency?: string;
  readonly notes?: string | null;
  /**
   * The platform's own order status, verbatim (WooCommerce: `pending`,
   * `processing`, `on-hold`, `completed`, `cancelled`, `refunded`, `failed`,
   * `trash`) — `undefined` for a platform/payload with no status concept
   * (never treated as cancelled). Found live (2026-09-07): a `cancelled`
   * WooCommerce order was still being synced in as a normal, active CRM
   * order — this exists so `StorefrontIngestionService` can cancel it
   * instead.
   */
  readonly status?: string;
  /** Integer minor units — the platform's own shipping charge for this order. */
  readonly shippingFeeMinor?: number;
  readonly giftWrap?: NormalizedGiftWrap;
  /** Coupons used. Line prices already have them taken off (2026-12-28). */
  readonly coupons?: readonly { readonly code: string; readonly discountMinor: number }[];
  /**
   * Whether the platform has confirmed this order is actually paid
   * (WooCommerce: `date_paid !== null` — true regardless of payment method,
   * false for an unconfirmed/COD order). The *amount* collected is never
   * taken from the platform's own total (D4: WooCommerce's stated total is
   * not trusted) — `StorefrontIngestionService` derives it from the same
   * line/shipping/gift-wrap figures it already computes.
   */
  readonly paidOnline?: boolean;
}

export interface NormalizedProduct {
  readonly externalId: string;
  readonly name: string;
  readonly description?: string | null;
  /**
   * Synthesized from the platform's product id (`WOO-<id>`) when the product
   * carries no sku of its own (2026-10-14). WooCommerce publishes such
   * products freely, and until today each one failed its webhook with
   * `missing required field "sku"` — which is how the product webhook came to
   * be auto-disabled on 29 Sept, taking 65 products' worth of catalogue with
   * it. A synthesized sku is a worse match key than a real one, but it syncs.
   */
  readonly sku: string;
  /** `true` when {@link sku} was synthesized; see the note there. */
  readonly skuSynthesized?: boolean;
  readonly barcode?: string | null;
  /** A display image URL, when the platform's payload carries one. */
  readonly imageUrl?: string | null;
  /** Integer minor units — maps to `ProductVariant.sellingPriceMinor` (§8). */
  readonly priceMinor: number;
  /**
   * Absolute on-hand quantity, applied via an inventory adjustment (D5).
   * `undefined` when the platform has no absolute figure to give (e.g.
   * WooCommerce `manage_stock: false`) — the catalog fields (name, price,
   * image, ...) still sync; only the stock-sync step is skipped, leaving
   * the CRM's own inventory untouched rather than guessing.
   */
  readonly stockQuantity?: number;
  readonly active?: boolean;
  /**
   * The marketplace vendor that owns this product, as the platform's own id
   * (WooCommerce/WCFM: the vendor's WordPress user id, as a string) —
   * `undefined` when the platform has no vendor concept, or this product
   * carries none. Used only for multi-vendor warehouse routing at product
   * sync time (mirrors {@link NormalizedOrderItem.vendorExternalId}); absent
   * products keep syncing stock into the connection's single default
   * warehouse exactly as before.
   */
  readonly vendorExternalId?: string;
}

/**
 * Translates one platform's raw webhook payload into the generic contract
 * (D8). `GenericJsonAdapter` (the identity mapping) and `WooCommerceAdapter`
 * both implement this; `StorefrontAdapterResolverPort` picks the right one
 * per connection at request time — a new platform is one more implementation
 * of this same interface, registered in the resolver.
 */
export interface StorefrontAdapterPort {
  parseOrder(raw: unknown): NormalizedOrder;
  parseProduct(raw: unknown): NormalizedProduct;
  /**
   * Whether this delivery carries no resource at all because the platform
   * deleted it before the webhook was sent. Such a delivery is acknowledged
   * and ignored. Omitted by platforms that never send one.
   */
  isDeletedResource?(raw: unknown): boolean;
}

/**
 * DI tokens for the two concrete v1 adapters. `StorefrontAdapterResolver`
 * (application layer) depends on these — never on the concrete
 * `GenericJsonAdapter`/`WooCommerceAdapter` classes, which live in
 * `infrastructure/` and would violate the `layer-application-no-outer`
 * architecture rule. `integrations.module.ts` (composition root, exempt from
 * that rule) binds each token to its concrete class.
 */
export const GENERIC_STOREFRONT_ADAPTER = Symbol("GENERIC_STOREFRONT_ADAPTER");
export const WOOCOMMERCE_STOREFRONT_ADAPTER = Symbol("WOOCOMMERCE_STOREFRONT_ADAPTER");
