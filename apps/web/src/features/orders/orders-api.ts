import type { OrderItemOption } from "@/components/order-item-options/order-item-options";
import { apiFetch } from "@/lib/api-client";
import type { VendorGroupStatus } from "@/features/vendor/vendor-api";

/**
 * Client for `/v1/orders` (contract: docs/api/orders.md). Money is always integer
 * minor units. A list row is an {@link OrderListItem} (no items); the items and
 * notes arrive with the {@link OrderDetail} single-order read.
 */

/**
 * The 13 lifecycle states, in lifecycle order (docs/epic-11-design.md §6).
 * `test` marks an order placed only to try the system out: terminal, and
 * counted in no figure anywhere.
 */
export const ORDER_STATUSES = [
  "new",
  "confirming",
  "processing",
  "incomplete",
  "ready",
  "shipped",
  "delivered",
  "completed",
  "postponed",
  "cancelled",
  "returned",
  "exchanged",
  "test",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const FOLLOW_UP_STATES = ["none", "pending", "contacted", "scheduled", "no_answer"] as const;
export type FollowUpState = (typeof FOLLOW_UP_STATES)[number];

export type PaymentStatus = "unpaid" | "partial" | "paid";

/**
 * Where an order came from. The first five are what staff pick when they take
 * an order by hand; `storefront` is set by the shop integration itself and is
 * never offered in the form.
 */
export const STAFF_SALES_CHANNELS = [
  "facebook",
  "whatsapp",
  "tiktok",
  "instagram",
  "phone",
] as const;
export const SALES_CHANNELS = [...STAFF_SALES_CHANNELS, "storefront"] as const;
export type SalesChannel = (typeof SALES_CHANNELS)[number];
export type StaffSalesChannel = (typeof STAFF_SALES_CHANNELS)[number];

/** The money block, all integer minor units. */
export interface OrderMoney {
  readonly subtotal: number;
  readonly shippingFee: number;
  readonly isGiftWrap: boolean;
  readonly giftWrapFeeMinor: number;
  readonly discount: number;
  readonly total: number;
  readonly collectedAmount: number;
  readonly paymentStatus: PaymentStatus;
}

/** An order line. */
export interface OrderItem {
  readonly id: string;
  readonly variantId: string;
  readonly nameSnapshot: string;
  readonly quantity: number;
  readonly price: number;
  readonly costSnapshot: number;
  /**
   * The product is not in the CRM catalogue: it was invented from this order's
   * line because the storefront sold something the CRM had never received.
   */
  readonly isPlaceholder: boolean;
  /** What the shopper chose or wrote for this line on the storefront. */
  readonly options?: readonly OrderItemOption[];
}

/** An order as a list row (no items). */
export interface OrderListItem extends OrderMoney {
  readonly id: string;
  readonly orderNumber: number;
  readonly customerId: string;
  readonly customerName: string;
  readonly assigneeId: string | null;
  readonly status: OrderStatus;
  readonly followUpState: FollowUpState;
  readonly labelId: string | null;
  readonly reasonId: string | null;
  readonly governorateId: string | null;
  readonly warehouseId: string | null;
  /** Where the order came from; null on orders that predate this, or unrecorded. */
  readonly salesChannel?: SalesChannel | null;
  readonly itemCount: number;
  /** How the order entered: keyed in by staff, synced from the storefront, or unknown (old). */
  readonly source?: OrderSource;
  /**
   * Who keyed it in — sent only to managers (`orders.view_creator`); absent
   * for everyone else. Null for storefront orders or when nobody was recorded.
   */
  readonly createdBy?: OrderCreator | null;
  readonly statusChangedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** How an order entered the system (derived by the API). */
export type OrderSource = "staff" | "storefront" | "unknown";

/** The team member who keyed an order in; `name` null once they left the company. */
export interface OrderCreator {
  readonly id: string;
  readonly name: string | null;
}

/**
 * Who and where an order ships to, captured when it arrived (2026-09-13) so a
 * customer's later address or name change cannot re-route it. Absent or null
 * on orders from before the snapshot existed.
 */
export interface OrderDelivery {
  /** The recipient — on a gift, the person receiving it, not the buyer. */
  readonly name: string | null;
  /** The recipient's phone, only when it is not the buyer's. */
  readonly phone?: string | null;
  readonly line: string | null;
  readonly landmark: string | null;
  readonly rawCity: string | null;
  readonly rawState: string | null;
}

/** A single order read: the header plus its items and notes. */
export interface OrderDetail extends OrderListItem {
  readonly notes: string | null;
  /** The gift wrap the shopper picked, as the storefront names it. */
  readonly giftWrapType?: string | null;
  /** Storefront coupons used; the item prices already have them taken off. */
  readonly coupons?: readonly { readonly code: string; readonly discountMinor: number }[];
  readonly items: OrderItem[];
  readonly delivery?: OrderDelivery | null;
}

/** One row of the activity log. */
export interface OrderActivity {
  readonly id: string;
  readonly kind: string;
  readonly fromValue: string | null;
  readonly toValue: string | null;
  readonly note: string | null;
  readonly actorId: string | null;
  readonly createdAt: string;
}

interface Page<T> {
  readonly data: T[];
  readonly page: {
    readonly limit: number;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  };
}

export type OrderPage = Page<OrderListItem>;
export type OrderActivityPage = Page<OrderActivity>;

/** Query options for the orders list. */
export interface ListOptions {
  readonly cursor?: string;
  /**
   * Page size. The board asks for a small first page per column (twelve
   * columns load in parallel); the grid leaves it to the server default.
   * Passed straight through by `buildQuery`, and the server has always
   * accepted it (`orders/domain/list-query.ts`).
   */
  readonly limit?: string;
  readonly q?: string;
  readonly status?: OrderStatus;
  readonly followUpState?: FollowUpState;
  readonly assigneeId?: string;
  readonly customerId?: string;
  readonly labelId?: string;
  readonly reasonId?: string;
  readonly governorateId?: string;
  readonly createdAtFrom?: string;
  readonly createdAtTo?: string;
  readonly sort?: "-createdAt" | "-updatedAt";
}

function buildQuery(options: ListOptions): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && String(value).length > 0) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs.length > 0 ? `?${qs}` : "";
}

/** A line to send when creating/updating an order. */
export interface OrderItemInput {
  readonly variantId: string;
  readonly quantity: number;
  readonly price: number;
}

/** Create-order body. */
export interface CreateOrderInput {
  readonly customerId: string;
  readonly warehouseId?: string | null;
  readonly assigneeId?: string | null;
  readonly labelId?: string | null;
  readonly reasonId?: string | null;
  readonly governorateId?: string | null;
  readonly followUpState?: FollowUpState;
  readonly shippingFee?: number;
  readonly discount?: number;
  readonly paymentStatus?: PaymentStatus;
  readonly collectedAmount?: number;
  readonly salesChannel?: StaffSalesChannel;
  readonly notes?: string | null;
  readonly items: OrderItemInput[];
}

/** Update-order body (partial). Items, when present, replace the set. */
export interface UpdateOrderInput {
  readonly assigneeId?: string | null;
  readonly labelId?: string | null;
  readonly reasonId?: string | null;
  readonly governorateId?: string | null;
  readonly followUpState?: FollowUpState;
  readonly shippingFee?: number;
  readonly discount?: number;
  readonly collectedAmount?: number;
  readonly notes?: string | null;
  readonly items?: OrderItemInput[];
}

/** One item's outcome in a bulk operation. */
export interface BulkResultItem {
  readonly orderId: string;
  readonly ok: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

/** `GET /v1/orders` — keyset-paginated orders. */
export function listOrders(options: ListOptions = {}): Promise<OrderPage> {
  return apiFetch<OrderPage>(`/orders${buildQuery(options)}`);
}

/** `GET /v1/orders/status-counts` — per-status counts for the tabs. */
export function orderStatusCounts(
  options: ListOptions = {},
): Promise<{ counts: Record<string, number> }> {
  return apiFetch<{ counts: Record<string, number> }>(
    `/orders/status-counts${buildQuery(options)}`,
  );
}

/**
 * `GET /v1/orders/monthly-numbers` — each order's number within its own month,
 * for the board card's `50/5` label and nowhere else. Split into batches of 50
 * because the board can ask about 240 orders at once, and that many UUIDs in a
 * single query string (~9 KB) overruns common proxy header limits. The server
 * caps a request at 100.
 */
export async function orderMonthlyNumbers(ids: readonly string[]): Promise<Record<string, number>> {
  const BATCH = 50;
  const batches: (readonly string[])[] = [];
  for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));
  const pages = await Promise.all(
    batches.map((batch) =>
      apiFetch<{ numbers: Record<string, number> }>(
        `/orders/monthly-numbers?ids=${batch.map(encodeURIComponent).join(",")}`,
      ),
    ),
  );
  return Object.assign({}, ...pages.map((page) => page.numbers));
}

/** `GET /v1/orders/{id}` — order detail (items + money). */
export function getOrder(id: string): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/orders/${id}`);
}

/** `POST /v1/orders` — create an order. */
export function createOrder(body: CreateOrderInput): Promise<OrderDetail> {
  return apiFetch<OrderDetail>("/orders", { method: "POST", body });
}

/** `PATCH /v1/orders/{id}` — edit order fields. */
export function updateOrder(id: string, body: UpdateOrderInput): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/orders/${id}`, { method: "PATCH", body });
}

/** `POST /v1/orders/{id}/status` — transition status. */
export function transitionOrder(
  id: string,
  body: { toStatus: OrderStatus; reasonId?: string | null; note?: string | null },
): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/orders/${id}/status`, { method: "POST", body });
}

/**
 * `DELETE /v1/orders/{id}` — permanently deletes an order marked as a test
 * (`orders.delete_test`). 422 for any other status; 409 while a shipment,
 * invoice, refund or vendor-ledger line still points at it.
 */
export function deleteTestOrder(id: string): Promise<void> {
  return apiFetch<void>(`/orders/${id}`, { method: "DELETE" });
}

/** `POST /v1/orders/{id}/assign` — assign (or unassign) an order. */
export function assignOrder(id: string, assigneeId: string | null): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/orders/${id}/assign`, { method: "POST", body: { assigneeId } });
}

/** `POST /v1/orders/bulk/status` — bulk status change. */
export function bulkStatus(
  orderIds: string[],
  toStatus: OrderStatus,
  reasonId?: string | null,
): Promise<{ results: BulkResultItem[] }> {
  return apiFetch<{ results: BulkResultItem[] }>("/orders/bulk/status", {
    method: "POST",
    body: { orderIds, toStatus, ...(reasonId !== undefined ? { reasonId } : {}) },
  });
}

/** `POST /v1/orders/bulk/assign` — bulk assignment. */
export function bulkAssign(
  orderIds: string[],
  assigneeId: string | null,
): Promise<{ results: BulkResultItem[] }> {
  return apiFetch<{ results: BulkResultItem[] }>("/orders/bulk/assign", {
    method: "POST",
    body: { orderIds, assigneeId },
  });
}

/** `GET /v1/orders/{id}/activity` — the order's activity log (keyset). */
export function listOrderActivity(id: string, cursor?: string): Promise<OrderActivityPage> {
  const qs = cursor !== undefined ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return apiFetch<OrderActivityPage>(`/orders/${id}/activity${qs}`);
}

/** One item within a vendor group (Vendor Accounts, Phase 2/3) — no cost snapshot. */
export interface OrderVendorGroupItem {
  readonly id: string;
  readonly variantId: string;
  readonly nameSnapshot: string;
  readonly quantity: number;
  readonly price: number;
  /** The product's display image, or null (Vendor Accounts, Phase 7). */
  readonly imageUrl: string | null;
}

/**
 * A vendor's slice of this order — the items routed to one warehouse, plus
 * that warehouse's own tracking status (`new`/`processing`/`ready`/`delivered`).
 */
export interface OrderVendorGroup {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: number;
  readonly warehouseId: string;
  readonly warehouseName: string;
  readonly warehouseCode: string | null;
  readonly vendorMemberId: string | null;
  /** The vendor's name/email, or null if no vendor has joined this warehouse yet. */
  readonly vendorName: string | null;
  readonly status: string;
  /** When `status` (or the group) last changed. */
  readonly updatedAt: string;
  readonly items: readonly OrderVendorGroupItem[];
}

/**
 * `GET /v1/orders/{id}/vendor-groups` — the order's items grouped by
 * warehouse (Vendor Accounts, Phase 2/3). Empty for every order that isn't
 * multi-vendor-routed (every order before this feature, and every manual/
 * CSV/bulk order since).
 *
 * `aggregateStatus` (Phase 8) is the LEAST advanced status among all groups
 * — the order isn't really done until every vendor is — computed fresh on
 * every read, never persisted, never affecting `Order.status` itself. `null`
 * when `data` is empty.
 */
export function listOrderVendorGroups(
  id: string,
): Promise<{ data: OrderVendorGroup[]; aggregateStatus: VendorGroupStatus | null }> {
  return apiFetch(`/orders/${id}/vendor-groups`);
}

/**
 * `POST /v1/orders/{orderId}/vendor-groups/{groupId}/status` — set a vendor
 * group's status in **either** direction. The manager-level counterpart to the
 * vendor's own forward-only route: a vendor who marked a group delivered by
 * mistake cannot undo it themselves.
 *
 * Requires `orders.vendor_groups.override`, which is seeded into the Owner and
 * Manager templates only — plain `orders.manage` is deliberately not enough,
 * so callers must gate the control on that capability. `422` when `toStatus`
 * is the status the group already holds; `409` if it changed underneath us.
 */
export function overrideVendorGroupStatus(
  orderId: string,
  groupId: string,
  toStatus: VendorGroupStatus,
): Promise<OrderVendorGroup> {
  return apiFetch<OrderVendorGroup>(`/orders/${orderId}/vendor-groups/${groupId}/status`, {
    method: "POST",
    body: { toStatus },
  });
}

/** Who fulfils one line of an order. */
export interface OrderItemVendor {
  readonly orderItemId: string;
  readonly imageUrl: string | null;
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  /** False for the company's own warehouse. */
  readonly isVendor: boolean;
  readonly vendorStatus: string | null;
  /** A vendor's line whose product has no wholesale price. */
  readonly needsWholesalePrice: boolean;
}

/** One product to prepare at one warehouse, across every order asking for it. */
export interface ProcessingProduct {
  readonly variantId: string;
  readonly name: string;
  readonly imageUrl: string | null;
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  readonly isVendor: boolean;
  readonly quantity: number;
  readonly orders: readonly {
    readonly orderId: string;
    readonly orderNumber: number;
    readonly quantity: number;
    readonly options: readonly OrderItemOption[];
  }[];
}

export interface ProcessingProducts {
  readonly orderCount: number;
  readonly unitCount: number;
  readonly products: readonly ProcessingProduct[];
}

/** `GET /orders/processing-products` — what every `processing` order still needs. */
export function listProcessingProducts(): Promise<ProcessingProducts> {
  return apiFetch<ProcessingProducts>("/orders/processing-products");
}

export interface ItemWholesalePrice {
  /** False = it already had a price, which was left alone. */
  readonly applied: boolean;
  readonly wholesaleCostMinor: number;
}

/** `POST …/items/{itemId}/wholesale-price` — a product's first price. `orders.manage`. */
export function setOrderItemWholesalePrice(
  orderId: string,
  itemId: string,
  unitCostMinor: number,
): Promise<ItemWholesalePrice> {
  return apiFetch<ItemWholesalePrice>(`/orders/${orderId}/items/${itemId}/wholesale-price`, {
    method: "POST",
    body: { unitCostMinor },
  });
}

export interface OrderItemVendors {
  /** True until the order ships. */
  readonly transferable: boolean;
  readonly data: readonly OrderItemVendor[];
}

export interface TransferOptions {
  readonly currentUnitCostMinor: number | null;
  readonly targets: readonly {
    readonly warehouseId: string;
    readonly name: string;
    readonly isVendor: boolean;
    /** False = the vendor has no account, so nobody is notified. */
    readonly hasAccount: boolean;
  }[];
}

/** `GET /v1/orders/{id}/item-vendors` — who fulfils each line. */
export function listOrderItemVendors(id: string): Promise<OrderItemVendors> {
  return apiFetch<OrderItemVendors>(`/orders/${id}/item-vendors`);
}

/** `GET …/items/{itemId}/transfer-options` — where a line can go. `orders.manage`. */
export function getTransferOptions(orderId: string, itemId: string): Promise<TransferOptions> {
  return apiFetch<TransferOptions>(`/orders/${orderId}/items/${itemId}/transfer-options`);
}

/** `POST …/items/{itemId}/transfer` — move a line to another vendor. `orders.manage`. */
export function transferOrderItem(
  orderId: string,
  itemId: string,
  body: {
    readonly toWarehouseId: string;
    readonly unitCostMinor: number | null;
    readonly reason: string | null;
  },
): Promise<OrderItemVendors> {
  return apiFetch<OrderItemVendors>(`/orders/${orderId}/items/${itemId}/transfer`, {
    method: "POST",
    body,
  });
}

/** A parsed order line from smart-paste. */
export interface ParsedItem {
  readonly name: string;
  readonly quantity: number;
}

/** The structured draft a paste resolves to (deterministic, no AI). */
export interface ParsedDraft {
  readonly name: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly items: ParsedItem[];
  readonly notes: string | null;
}

/** `POST /v1/orders/parse` — deterministic smart-paste → draft fields (no AI). */
export function parseOrder(text: string): Promise<ParsedDraft> {
  return apiFetch<ParsedDraft>("/orders/parse", { method: "POST", body: { text } });
}

/** The column mapping for a CSV import (values are header column names). */
export interface ImportMapping {
  readonly customerId: string;
  readonly variantId: string;
  readonly quantity: string;
  readonly price: string;
  readonly shippingFee?: string;
  readonly discount?: string;
}

/** One row's outcome in a CSV import. */
export interface ImportResultItem {
  readonly row: number;
  readonly ok: boolean;
  readonly orderId?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

/** `POST /v1/orders/import` — import orders from CSV with a column mapping. */
export function importOrders(
  csv: string,
  mapping: ImportMapping,
): Promise<{ results: ImportResultItem[] }> {
  return apiFetch<{ results: ImportResultItem[] }>("/orders/import", {
    method: "POST",
    body: { csv, mapping },
  });
}
