import type { OrderCoupon } from "./order-coupon";
import type { OrderItemOption } from "./order-item-options";
import type { KeysetPage } from "@cadeau/database";
import type {
  BulkItemResult,
  OrderActivityView,
  OrderListView,
  OrderVendorGroupView,
  OrderView,
  OrderWriteResult,
  StatusChangeResult,
} from "./order.entity";
import type { ParsedOrderListQuery } from "./list-query";
import type { ProcessingProductsView } from "./processing-products";
import type {
  OrderItemVendorsView,
  TransferItemInput,
  TransferItemResult,
  TransferOptionsView,
} from "./vendor-transfer";
import type { FollowUpState, OrderStatus, PaymentStatus, SalesChannel } from "./order-status";

/** The tenant + acting member for a write. */
export interface WriteActor {
  readonly companyId: string;
  readonly actorId: string;
}

/** One line to add to an order at create time. */
export interface CreateOrderItemInput {
  readonly variantId: string;
  readonly quantity: number;
  /** Unit sell price, integer minor units. */
  readonly price: number;
  /**
   * Per-line warehouse override (storefront multi-vendor routing). `null`/
   * omitted means "use the order's single `warehouseId`" — the behavior for
   * every manual/CSV/bulk order, unchanged. Set only by storefront ingestion
   * when the connection has vendor->warehouse mappings for this order.
   */
  readonly warehouseId?: string | null;
  /** Set only by storefront ingestion. */
  readonly options?: readonly OrderItemOption[];
}

/** Fields accepted when creating an order. */
/**
 * The delivery snapshot to store on an order (2026-09-13). `line` is plaintext
 * here; the repository encrypts it. Omit the whole object on create to copy the
 * customer's current default address and name instead, so a staff-created
 * order is pinned to an address from the moment it exists too.
 */
export interface DeliverySnapshotInput {
  readonly name?: string | null;
  /** Plaintext here; the repository encrypts it. */
  readonly phone?: string | null;
  readonly line?: string | null;
  readonly landmark?: string | null;
  readonly rawCity?: string | null;
  readonly rawState?: string | null;
}

export interface CreateOrderInput {
  /** Set only by storefront ingestion; recorded, never subtracted. */
  readonly coupons?: readonly OrderCoupon[];
  readonly customerId: string;
  readonly warehouseId?: string | null;
  readonly assigneeId?: string | null;
  readonly labelId?: string | null;
  readonly reasonId?: string | null;
  readonly governorateId?: string | null;
  readonly followUpState?: FollowUpState;
  readonly shippingFee?: number;
  readonly discount?: number;
  /** Whether the customer requested gift wrapping; `giftWrapFeeMinor` adds into `total`. */
  readonly isGiftWrap?: boolean;
  readonly giftWrapFeeMinor?: number;
  readonly giftWrapType?: string | null;
  readonly collectedAmount?: number;
  readonly paymentStatus?: PaymentStatus;
  /**
   * Set `collectedAmount`/`paymentStatus` to "fully paid" from whatever
   * `total` this create computes, instead of a caller-supplied figure —
   * for a storefront order confirmed paid at checkout, where the caller
   * (storefront-integration) has no independent way to know `total` ahead of
   * this call (it's computed here, from resolved item prices). Overrides
   * `collectedAmount`/`paymentStatus` when both are given.
   */
  readonly markFullyPaid?: boolean;
  readonly salesChannel?: SalesChannel | null;
  readonly notes?: string | null;
  readonly delivery?: DeliverySnapshotInput;
  readonly items: readonly CreateOrderItemInput[];
  readonly idempotencyKey?: string | null;
}

/** Partial header update; omitted keys are left unchanged. Items, when present, replace the set. */
export interface UpdateOrderInput {
  readonly assigneeId?: string | null;
  readonly labelId?: string | null;
  readonly reasonId?: string | null;
  readonly governorateId?: string | null;
  readonly followUpState?: FollowUpState;
  readonly shippingFee?: number;
  readonly discount?: number;
  readonly isGiftWrap?: boolean;
  readonly giftWrapFeeMinor?: number;
  readonly giftWrapType?: string | null;
  readonly collectedAmount?: number;
  /** Same as {@link CreateOrderInput.markFullyPaid}, applied to the recomputed `total`. */
  readonly markFullyPaid?: boolean;
  readonly notes?: string | null;
  /** Replaces the order's delivery snapshot (storefront `order.updated` re-sync). */
  readonly delivery?: DeliverySnapshotInput;
  readonly items?: readonly CreateOrderItemInput[];
}

/** A status transition request. */
export interface TransitionInput {
  readonly toStatus: OrderStatus;
  readonly reasonId?: string | null;
  readonly note?: string | null;
  /**
   * Whether the stock side effect should run (the app layer decides this from
   * the company's `inventory` feature flag — decision D2).
   */
  readonly applyStock: boolean;
}

/**
 * Port for reading/writing orders (EPIC-11). The Prisma adapter binds the tenant
 * under RLS for every unit of work, issues the per-company order number, freezes
 * the variant cost snapshot, runs the feature-gated stock side effects atomically
 * (reusing the EPIC-9 `FOR UPDATE` path), and recomputes the customer KPIs inside
 * the same transaction (decision D3). Not-found reads/writes return `null`.
 */
export interface OrdersRepositoryPort {
  list(companyId: string, query: ParsedOrderListQuery): Promise<KeysetPage<OrderListView>>;

  /**
   * Display names of the given users, as members of this company (full name,
   * else email). A user who is not (or no longer) a member is simply absent.
   * Read in a tenant-only transaction, never a user-bound one, so the
   * `profiles` RLS policy cannot hide the other members' rows.
   */
  creatorNames(companyId: string, userIds: readonly string[]): Promise<Record<string, string>>;

  /**
   * Permanently deletes an order that is a `test` (2026-12-02), under the
   * order's row lock: its lines, status history, review, vendor groups and
   * message links go with it (ON DELETE CASCADE). Refuses — never cascades —
   * while a shipment, invoice, refund or vendor-ledger line still points at
   * it. Recomputes the customer's KPIs. `false` when no such order exists.
   */
  deleteTestOrder(actor: WriteActor, id: string): Promise<boolean>;

  /**
   * Each order's number within its own calendar month (Africa/Cairo), for the
   * orders board's `50/5` label and nowhere else: the company's 50th order,
   * the 5th of its month.
   *
   * Derived, never stored. Order numbers are issued contiguously per company
   * (a rolled-back create rolls its number back with it) and orders are never
   * hard-deleted, so `orderNumber − (the last number issued before that month
   * began)` is exact and never shifts afterwards.
   *
   * Computed over EVERY order in the company, not the caller's visible subset,
   * so `/5` means the same thing to everyone who sees the card. Rows carry
   * `assigneeId` so the caller can decide which of them this user may see.
   */
  monthlyNumbers(
    companyId: string,
    ids: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly assigneeId: string | null;
      readonly monthlyNumber: number;
    }[]
  >;

  /** Live per-status counts for the status tabs (`{ new: 3, … }`). */
  statusCounts(
    companyId: string,
    query: ParsedOrderListQuery,
  ): Promise<Record<OrderStatus, number>>;

  findById(companyId: string, id: string): Promise<OrderView | null>;

  create(actor: WriteActor, data: CreateOrderInput): Promise<OrderWriteResult>;

  update(actor: WriteActor, id: string, data: UpdateOrderInput): Promise<OrderView | null>;

  /**
   * The id of the reserved cancel reason that storefront-driven
   * cancellations are attributed to, creating it on this tenant on first use
   * (2026-09-12 incident). Cancelling *requires* a `cancel`-kind reason
   * (`requiresReason`), and no such reason is guaranteed to exist on a real
   * tenant — cancel reasons are tenant-editable master data, seeded only in
   * the demo seed. Without this, every storefront cancellation failed the
   * reason check. Idempotent across calls: the reason is upserted on its
   * `(companyId, kind, name)` unique key. Renaming it in master data is
   * therefore not advisable — the next storefront cancellation recreates the
   * reserved name alongside the renamed row.
   */
  ensureStorefrontCancelReasonId(companyId: string): Promise<string>;

  /**
   * Note on the order's timeline that the storefront cancelled it but the
   * order was kept because money is recorded on it. Once per order: `false`
   * means it was already noted (the storefront re-sends the same status on
   * every later edit), so the caller must not alert staff again.
   */
  recordStorefrontCancelHeld(actor: WriteActor, orderId: string): Promise<boolean>;

  /** Transition status, applying the stock side effect + KPI recompute. */
  transition(
    actor: WriteActor,
    id: string,
    data: TransitionInput,
  ): Promise<StatusChangeResult | null>;

  /** Assign (or unassign, `assigneeId: null`) an order. */
  assign(actor: WriteActor, id: string, assigneeId: string | null): Promise<OrderView | null>;

  /** Bulk transition; atomic per order, one result per requested id. */
  bulkTransition(
    actor: WriteActor,
    ids: readonly string[],
    data: TransitionInput,
  ): Promise<{ results: BulkItemResult[]; changes: StatusChangeResult[] }>;

  /** Bulk assign; atomic per order, one result per requested id. */
  bulkAssign(
    actor: WriteActor,
    ids: readonly string[],
    assigneeId: string | null,
  ): Promise<BulkItemResult[]>;

  /** A keyset page of an order's activity log, or `null` if the order is absent. */
  listActivity(
    companyId: string,
    orderId: string,
    limit: number | undefined,
    cursor: string | undefined,
  ): Promise<KeysetPage<OrderActivityView> | null>;

  /**
   * The order's vendor groups (Vendor Accounts, Phase 2): one per distinct
   * `warehouseId` among the order's items. Computed from the order's current
   * items and upserted idempotently — a repeat call for the same routing is a
   * no-op write. An order with no `warehouseId`-routed items (every order
   * today) returns an empty array. Assumes the order's existence/visibility
   * was already checked by the caller (same shape as `findById` + the
   * service's `assertVisible`); this method itself does not 404.
   */
  listVendorGroups(actor: WriteActor, orderId: string): Promise<OrderVendorGroupView[]>;

  /** Who fulfils each line, and whether lines may still move. `null` = no such order. */
  listItemVendors(companyId: string, orderId: string): Promise<OrderItemVendorsView | null>;

  /** Every line of every `processing` order (one assignee's, when given), totalled by product. */
  listProcessingProducts(
    companyId: string,
    assigneeId: string | null,
  ): Promise<ProcessingProductsView>;

  /** Where one line can be moved to. `null` = no such line on that order. */
  transferOptions(
    companyId: string,
    orderId: string,
    orderItemId: string,
  ): Promise<TransferOptionsView | null>;

  /**
   * Move one line to another warehouse, all in one transaction under the
   * order's row lock: its stock reservation, its vendor price, both vendor
   * groups and the activity row. The target needs no stock. `null` = no such
   * line on that order.
   */
  transferItem(
    actor: WriteActor,
    orderId: string,
    orderItemId: string,
    input: TransferItemInput,
  ): Promise<TransferItemResult | null>;

  // ---- Vendor Accounts, Phase 3 — vendor self-service surface --------------

  /**
   * The single warehouse an active `role = "vendor"` member is scoped to, or
   * `null` if the caller has no such membership in this tenant (not a vendor
   * at all, or not yet joined any warehouse).
   */
  findVendorWarehouseId(companyId: string, userId: string): Promise<string | null>;

  /**
   * Every vendor group at one warehouse, across every order, newest first —
   * the vendor's own "my orders" read. Does NOT materialize/create groups
   * (only the Parent Order's `processing` transition and the company-side
   * `listVendorGroups` do that) — a warehouse with no activated groups yet
   * simply returns an empty array.
   */
  listVendorGroupsForWarehouse(
    companyId: string,
    warehouseId: string,
  ): Promise<OrderVendorGroupView[]>;

  /**
   * One vendor group's ownership-relevant fields, or `null` if unknown in
   * this tenant. Used to check `warehouseId` ownership and the current
   * `status` before attempting a transition.
   */
  findVendorGroupById(
    companyId: string,
    groupId: string,
  ): Promise<{
    readonly id: string;
    readonly orderId: string;
    readonly warehouseId: string;
    readonly status: string;
  } | null>;

  /**
   * Advance one vendor group's status, guarded by its expected current status
   * (`fromStatus`) so a concurrent double-submit can't apply twice. Returns
   * the updated view, or `null` if the group is gone or was no longer at
   * `fromStatus` (someone else changed it first) — the caller decides how to
   * surface that.
   */
  updateVendorGroupStatus(
    actor: WriteActor,
    groupId: string,
    fromStatus: string,
    toStatus: string,
  ): Promise<OrderVendorGroupView | null>;
}

/** DI token for {@link OrdersRepositoryPort}. */
export const ORDERS_REPOSITORY = Symbol("ORDERS_REPOSITORY");
