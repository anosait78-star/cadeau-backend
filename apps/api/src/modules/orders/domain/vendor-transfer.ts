/**
 * Moving one order line from a vendor to another (2026-12-23) — the rules, as
 * decided with the product owner:
 *
 * - Allowed until the order ships. From `shipped` on, the goods left the old
 *   vendor's shelf; from `completed` on, the vendor's account is frozen too.
 * - The target needs no stock (or even a stock row) for the product.
 * - The whole line moves; quantities are never split.
 * - The new vendor's per-unit price is mandatory: the catalogue price is the
 *   old vendor's, so guessing would owe the new one the wrong amount. A move to
 *   the company's own warehouse owes nobody and carries no price.
 */
import type { OrderStatus } from "./order-status";

const TRANSFERABLE_STATES: ReadonlySet<OrderStatus> = new Set([
  "new",
  "confirming",
  "processing",
  "incomplete",
  "ready",
  "postponed",
]);

/** States in which the vendors have already been told about the order. */
const VENDORS_NOTIFIED_STATES: ReadonlySet<OrderStatus> = new Set([
  "processing",
  "incomplete",
  "ready",
  "postponed",
]);

/**
 * Whether an order's lines may still change vendor. `wasShipped` matters for
 * `postponed` only, which an order can enter after it left the shelf.
 */
export function canTransferItems(status: OrderStatus, wasShipped: boolean): boolean {
  return TRANSFERABLE_STATES.has(status) && !wasShipped;
}

/** Before `processing` no vendor was notified; entering it will do that itself. */
export function shouldNotifyVendorsOfTransfer(status: OrderStatus): boolean {
  return VENDORS_NOTIFIED_STATES.has(status);
}

/** Who fulfils one line of an order. */
export interface OrderItemVendorView {
  readonly orderItemId: string;
  readonly imageUrl: string | null;
  /** The line's effective warehouse: its own, else the order's. */
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  /** False for the company's own warehouse. */
  readonly isVendor: boolean;
  /** The vendor's progress on this order; null when they have no group on it. */
  readonly vendorStatus: string | null;
  /** A vendor's line nobody has priced: it is owed, and costed, at zero. */
  readonly needsWholesalePrice: boolean;
}

export interface OrderItemVendorsView {
  readonly transferable: boolean;
  readonly items: readonly OrderItemVendorView[];
}

/** One warehouse a line can be moved to. */
export interface TransferTargetView {
  readonly warehouseId: string;
  readonly name: string;
  readonly isVendor: boolean;
  /** False = nobody joined this warehouse, so no one gets the notification. */
  readonly hasAccount: boolean;
}

export interface TransferOptionsView {
  /** What the line's vendor is paid per unit today; null = not priced. */
  readonly currentUnitCostMinor: number | null;
  readonly targets: readonly TransferTargetView[];
}

export interface TransferItemInput {
  readonly toWarehouseId: string;
  readonly unitCostMinor?: number | null;
  readonly reason?: string | null;
}

export interface TransferItemResult {
  readonly fromWarehouseId: string | null;
  readonly toWarehouseId: string;
  readonly fromUnitCostMinor: number | null;
  readonly toUnitCostMinor: number | null;
  readonly orderNumber: number;
  readonly notifyVendors: boolean;
}
