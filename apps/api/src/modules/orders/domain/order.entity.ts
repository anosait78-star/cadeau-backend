/**
 * Order domain views (EPIC-11): the shapes the application layer returns and the
 * presentation layer renders, decoupled from the Prisma rows. Money is always
 * integer minor units (api-conventions §money).
 */

import type { OrderCoupon } from "./order-coupon";
import type { OrderItemOption } from "./order-item-options";
import type { FollowUpState, OrderStatus, PaymentStatus, SalesChannel } from "./order-status";

/** One line on an order: a variant, a quantity, a unit price, a frozen cost. */
export interface OrderItemView {
  readonly id: string;
  readonly variantId: string;
  /** Product + variant label frozen when the line was added. */
  readonly nameSnapshot: string;
  readonly quantity: number;
  /** Unit sell price, integer minor units. */
  readonly price: number;
  /** The variant's moving-average cost frozen at add time — stable COGS. */
  readonly costSnapshot: number;
  /**
   * Per-line warehouse override (storefront multi-vendor routing). `null`
   * for every manual/CSV/bulk order — those use the order's single
   * `warehouseId` instead.
   */
  readonly warehouseId: string | null;
  /**
   * The line points at a variant the CRM invented from this very order
   * because the storefront sold a product the catalogue had never received
   * (2026-10-14). Staff-facing only: the UI shows "not in the CRM" beside the
   * name. Clears itself when the real product syncs.
   */
  readonly isPlaceholder: boolean;
  /** What the shopper chose or wrote for this line on the storefront. */
  readonly options: readonly OrderItemOption[];
}

/**
 * The money block, all integer minor units.
 * `total = subtotal + shippingFee + giftWrapFeeMinor − discount`.
 */
export interface OrderMoney {
  readonly subtotal: number;
  readonly shippingFee: number;
  /** Whether the customer requested gift wrapping. */
  readonly isGiftWrap: boolean;
  readonly giftWrapFeeMinor: number;
  readonly discount: number;
  readonly total: number;
  readonly collectedAmount: number;
  readonly paymentStatus: PaymentStatus;
}

/** An order as it appears in a list row (no items). */
export interface OrderListView extends OrderMoney {
  readonly id: string;
  readonly orderNumber: number;
  readonly customerId: string;
  /** The customer's name — plaintext, partially searchable (never the phone). */
  readonly customerName: string;
  readonly assigneeId: string | null;
  readonly status: OrderStatus;
  readonly followUpState: FollowUpState;
  readonly labelId: string | null;
  readonly reasonId: string | null;
  readonly governorateId: string | null;
  readonly warehouseId: string | null;
  /** Where the order came from; null when nobody recorded one. */
  readonly salesChannel: SalesChannel | null;
  readonly itemCount: number;
  /**
   * The user the order was created as (`orders.created_by`). Internal: never
   * sent to a client as-is — {@link createdBy} is what a manager sees. For a
   * storefront order this is the connection's admin (system attribution),
   * not someone who keyed it in, which is why {@link source} exists.
   */
  readonly createdById: string | null;
  /** How the order entered the system — derived, see {@link OrderSource}. */
  readonly source: OrderSource;
  /**
   * Who keyed the order in, for callers holding `orders.view_creator` only;
   * absent otherwise. `null` for a storefront order or one with no record.
   * `name` is null when that user is no longer a member of the company.
   */
  readonly createdBy?: OrderCreator | null;
  readonly statusChangedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * How an order entered the system, derived (no stored column):
 * - `storefront` — synced from a connected shop (`sales_channel = storefront`);
 * - `staff` — entered by a team member (form, CSV import, smart paste);
 * - `unknown` — an old order with no creator recorded.
 */
export type OrderSource = "staff" | "storefront" | "unknown";

/** The team member who entered an order. */
export interface OrderCreator {
  readonly id: string;
  readonly name: string | null;
}

/**
 * Who and where an order ships to (2026-09-13), captured when it was placed so
 * a customer's later address or name change can never re-route it. `line` is
 * decrypted. Null when the order predates the snapshot and the backfill has not
 * covered it — readers then fall back to the customer's saved address.
 */
export interface DeliverySnapshotView {
  readonly name: string | null;
  /** Decrypted; set only when the recipient's phone is not the buyer's. */
  readonly phone: string | null;
  readonly line: string | null;
  readonly landmark: string | null;
  readonly rawCity: string | null;
  readonly rawState: string | null;
}

/** An order as it appears on the detail read: the header plus its items. */
export interface OrderView extends OrderListView {
  readonly notes: string | null;
  /** The gift wrap the shopper picked, as the storefront names it. */
  readonly giftWrapType: string | null;
  /** Storefront coupons used; already inside the item prices. */
  readonly coupons: readonly OrderCoupon[];
  readonly items: readonly OrderItemView[];
  readonly delivery?: DeliverySnapshotView | null;
}

/**
 * One item within a vendor group (Vendor Accounts, Phase 2) — the subset of
 * {@link OrderItemView} the Company Order Tracking view needs; no
 * `costSnapshot` (COGS stays an internal-only figure everywhere it's shown).
 */
export interface OrderVendorGroupItemView {
  readonly id: string;
  readonly variantId: string;
  readonly nameSnapshot: string;
  readonly quantity: number;
  /**
   * Unit price for whoever reads this view: the store's sell price on the
   * company's tracking view, but the vendor's WHOLESALE price on every
   * vendor-facing read — a vendor never learns what the store charges.
   */
  readonly price: number;
  /** Vendor-facing reads only: true while no wholesale price is known yet. */
  readonly needsPricing?: boolean;
  /**
   * The variant's product's display image (Vendor Accounts, Phase 7) — the
   * same `Product.imageUrl` column products already expose; `null` when the
   * product has none. Never a new image system, never touches storage.
   */
  readonly imageUrl: string | null;
  /** What the shopper asked for on this line — the vendor has to make it. */
  readonly options: readonly OrderItemOption[];
}

/**
 * A vendor's slice of one order (Vendor Accounts, Phase 2): the items routed
 * to one warehouse via `order_items.warehouse_id`, plus that warehouse's
 * display info and — if one has joined — the vendor member's identity.
 * `status` is reserved for a later phase's per-vendor lifecycle; always
 * `"new"` today.
 */
export interface OrderVendorGroupView {
  readonly id: string;
  /** The Parent Order this group belongs to — needed by the vendor's own list read. */
  readonly orderId: string;
  readonly orderNumber: number;
  readonly warehouseId: string;
  readonly warehouseName: string;
  readonly warehouseCode: string | null;
  readonly vendorMemberId: string | null;
  readonly vendorName: string | null;
  readonly status: string;
  /** When `status` (or the group itself) last changed — reuses `updatedAt`, no dedicated column (Phase 3 decision). */
  readonly updatedAt: string;
  readonly items: readonly OrderVendorGroupItemView[];
}

/** One row of the per-order activity log. */
export interface OrderActivityView {
  readonly id: string;
  readonly kind: string;
  readonly fromValue: string | null;
  readonly toValue: string | null;
  readonly note: string | null;
  readonly actorId: string | null;
  readonly createdAt: string;
}

/**
 * The outcome of a create that may have been an idempotent **replay** (same
 * `Idempotency-Key`). A replay wrote nothing, so the service records no audit
 * row and emits no event — the EPIC-9/10 contract.
 */
export interface OrderWriteResult {
  readonly order: OrderView;
  readonly replayed: boolean;
}

/** The outcome of a status transition, carrying what the service needs to emit. */
export interface StatusChangeResult {
  readonly order: OrderView;
  readonly fromStatus: OrderStatus;
  readonly toStatus: OrderStatus;
  /** Set when the transition changed collected money (drives `payment.collected`). */
  readonly collectedDelta: number;
}

/** One item's outcome in a bulk operation (atomic per item, reported per item). */
export interface BulkItemResult {
  readonly orderId: string;
  readonly ok: boolean;
  /** Present when `ok` is false: the api-conventions error code. */
  readonly error?: { readonly code: string; readonly message: string };
}
