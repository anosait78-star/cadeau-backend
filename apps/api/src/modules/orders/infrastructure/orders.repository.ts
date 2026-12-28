import { Inject, Injectable } from "@nestjs/common";
import {
  buildKeysetPage,
  clampLimit,
  type CursorValues,
  decodeCursor,
  InvalidCursorError,
  type KeysetPage,
  Prisma,
  type PrismaClient,
  setTenantContext,
  stampForCreate,
  stampForUpdate,
} from "@cadeau/database";
import type {
  BulkItemResult,
  OrderActivityView,
  OrderItemView,
  OrderListView,
  OrderSource,
  OrderVendorGroupView,
  OrderView,
  OrderWriteResult,
  StatusChangeResult,
} from "../domain/order.entity";
import {
  derivePaymentStatus,
  isConsistentPaymentStatus,
  type OrderStatus,
  ORDER_STATUSES,
  canTransition,
  requiresReason,
  stockEffectOf,
} from "../domain/order-status";
import type { ParsedOrderListQuery } from "../domain/list-query";
import {
  DuplicateOrderError,
  EmptyOrderError,
  IllegalTransitionError,
  InsufficientStockError,
  InvalidAmountError,
  InvalidListCursorError,
  OrderItemsLockedError,
  PaymentStatusMismatchError,
  ReasonRequiredError,
  ReferenceNotFoundError,
  OrderHasDependentsError,
  OrderNotTestError,
  SameVendorTransferError,
  TransferNotAllowedError,
  TransferPriceRequiredError,
} from "../domain/orders.errors";
import {
  buildVendorAccruals,
  canEditOrderItems,
  effectiveWarehouseOf,
  vendorLedgerEffectOf,
} from "../domain/vendor-ledger";
import type {
  CreateOrderInput,
  CreateOrderItemInput,
  OrdersRepositoryPort,
  TransitionInput,
  UpdateOrderInput,
  WriteActor,
} from "../domain/orders-repository.port";
import {
  canTransferItems,
  shouldNotifyVendorsOfTransfer,
  type OrderItemVendorsView,
  type TransferItemInput,
  type TransferItemResult,
  type TransferOptionsView,
} from "../domain/vendor-transfer";
import { parseCoupons } from "../domain/order-coupon";
import { groupProcessingLines, type ProcessingProductsView } from "../domain/processing-products";
import { carryOptions, parseItemOptions, type OrderItemOption } from "../domain/order-item-options";
import { ORDERS_PRISMA_CLIENT } from "./prisma-client.provider";
import { decrypt, encrypt } from "@cadeau/crypto";
import { APP_CONFIG, type InjectedAppConfig } from "../../../shared/config/config.tokens";
import type { DeliverySnapshotView } from "../domain/order.entity";
import type { DeliverySnapshotInput } from "../domain/orders-repository.port";

type Tx = Prisma.TransactionClient;
/** The order columns that hold its delivery snapshot. */
interface DeliveryColumns {
  deliveryName: string | null;
  deliveryLineEncrypted: string | null;
  deliveryLandmark: string | null;
  deliveryRawCity: string | null;
  deliveryRawState: string | null;
  deliveryPhoneEncrypted: string | null;
}

/**
 * The business's calendar for "this month" in the board's `50/5` label —
 * Egypt, daylight-saving switch included, which is why the month boundary is
 * left to Postgres's timezone rules instead of a fixed UTC offset.
 */
const CAIRO_TZ = "Africa/Cairo";
/** Groups timestamps by Cairo calendar month (`"2026-09"`); the boundary math itself stays in SQL. */
const CAIRO_MONTH = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TZ,
  year: "numeric",
  month: "2-digit",
});

/**
 * The reserved cancel reason storefront-driven cancellations are attributed
 * to (2026-09-12 incident). `kind` matches one of the two spellings
 * `assertCancelReason` accepts; the name is deliberately Arabic and
 * staff-readable, since it surfaces in the orders UI like any other reason.
 */
const STOREFRONT_CANCEL_REASON_KIND = "cancellation";
const STOREFRONT_CANCEL_REASON_NAME = "ملغي من المتجر";

interface DecodedCursor {
  readonly p: string;
  readonly t: string;
}

const ORDER_LIST_SELECT = {
  id: true,
  orderNumber: true,
  customerId: true,
  assigneeId: true,
  status: true,
  followUpState: true,
  labelId: true,
  reasonId: true,
  governorateId: true,
  warehouseId: true,
  subtotal: true,
  shippingFee: true,
  isGiftWrap: true,
  giftWrapFeeMinor: true,
  discount: true,
  total: true,
  collectedAmount: true,
  paymentStatus: true,
  salesChannel: true,
  createdBy: true,
  statusChangedAt: true,
  createdAt: true,
  updatedAt: true,
  customer: { select: { name: true } },
  _count: { select: { items: true } },
} as const;

const ITEM_SELECT = {
  id: true,
  variantId: true,
  warehouseId: true,
  nameSnapshot: true,
  quantity: true,
  price: true,
  costSnapshot: true,
  options: true,
  variant: { select: { isPlaceholder: true } },
} as const;

const ORDER_DETAIL_SELECT = {
  ...ORDER_LIST_SELECT,
  notes: true,
  deliveryName: true,
  deliveryLineEncrypted: true,
  deliveryLandmark: true,
  deliveryRawCity: true,
  deliveryRawState: true,
  deliveryPhoneEncrypted: true,
  giftWrapType: true,
  coupons: true,
  items: { select: ITEM_SELECT, orderBy: { createdAt: "asc" as const } },
} as const;

/**
 * {@link OrderSource}, derived — no stored column. The storefront sync is the
 * only writer of `sales_channel = storefront` (the order form rejects it), so
 * that alone marks a synced order, whatever its `created_by` says.
 */
export function orderSource(salesChannel: string | null, createdBy: string | null): OrderSource {
  if (salesChannel === "storefront") return "storefront";
  return createdBy === null ? "unknown" : "staff";
}

type OrderListRow = Prisma.OrderGetPayload<{ select: typeof ORDER_LIST_SELECT }>;
type OrderDetailRow = Prisma.OrderGetPayload<{ select: typeof ORDER_DETAIL_SELECT }>;

/**
 * Prisma-backed orders repository (EPIC-11). Beyond the usual CRUD it owns four
 * things, each inside a single tenant transaction so they commit atomically:
 *
 * 1. **Tenant isolation** — `setTenantContext` binds RLS for every unit of work.
 * 2. **Order-number issuance** — an atomic `INSERT … ON CONFLICT DO UPDATE …
 *    RETURNING` on `order_sequences` serializes the per-company number.
 * 3. **Stock side effects** (decision D2, feature-gated by the caller) — reserve
 *    on `processing`, ship (decrement on-hand + release) on `shipped`, release on
 *    a pre-ship cancel/return — reusing the EPIC-9 `SELECT … FOR UPDATE` path.
 * 4. **Customer KPI recompute** (decision D3) — `orders_count` / `total_spent` /
 *    `last_order_at` recomputed from the customer's own orders in the same
 *    transaction, so they can never drift.
 */
@Injectable()
export class OrdersRepository implements OrdersRepositoryPort {
  constructor(
    @Inject(ORDERS_PRISMA_CLIENT) private readonly prisma: PrismaClient,
    // The delivery snapshot's address line is encrypted at rest, like the
    // customer address it is copied from (2026-09-13).
    @Inject(APP_CONFIG) private readonly config: InjectedAppConfig,
  ) {}

  /** {@link OrdersRepositoryPort.deleteTestOrder}. */
  async deleteTestOrder(actor: WriteActor, id: string): Promise<boolean> {
    return this.tenantTx(actor.companyId, async (tx) => {
      // Same row lock as a transition: a concurrent status change cannot
      // slip in between the check below and the delete.
      const locked = await tx.$queryRaw<{ id: string; status: string; customer_id: string }[]>`
        SELECT id, status, customer_id
          FROM public.orders
         WHERE id = ${id}::uuid AND company_id = ${actor.companyId}::uuid
         FOR UPDATE`;
      const row = locked[0];
      if (row === undefined) return false;
      if (row.status !== "test") throw new OrderNotTestError();

      const where = { companyId: actor.companyId, orderId: id };
      const [shipments, invoices, refunds, ledger] = await Promise.all([
        tx.shipment.count({ where }),
        tx.invoice.count({ where }),
        tx.refund.count({ where }),
        tx.vendorLedgerEntry.count({ where }),
      ]);
      if (shipments > 0) throw new OrderHasDependentsError("shipment");
      if (invoices > 0) throw new OrderHasDependentsError("invoice");
      if (refunds > 0) throw new OrderHasDependentsError("refund");
      if (ledger > 0) throw new OrderHasDependentsError("vendor_ledger");

      await tx.order.delete({ where: { id } });
      await this.recomputeCustomerKpis(tx, actor.companyId, row.customer_id);
      return true;
    });
  }

  /** {@link OrdersRepositoryPort.creatorNames} — tenant context only, never user-bound. */
  async creatorNames(
    companyId: string,
    userIds: readonly string[],
  ): Promise<Record<string, string>> {
    if (userIds.length === 0) return {};
    const members = await this.tenantTx(companyId, (tx) =>
      tx.companyMember.findMany({
        where: { companyId, userId: { in: [...userIds] } },
        select: { userId: true, user: { select: { fullName: true, email: true } } },
      }),
    );
    const names: Record<string, string> = {};
    for (const m of members) {
      const name = m.user.fullName?.trim();
      names[m.userId] = name !== undefined && name.length > 0 ? name : m.user.email;
    }
    return names;
  }

  async list(companyId: string, query: ParsedOrderListQuery): Promise<KeysetPage<OrderListView>> {
    const limit = clampLimit(query.limit);
    const cursor = this.decode(query.cursor);
    const where = this.buildWhere(companyId, query, cursor, true);
    const orderBy = [{ [query.sort.field]: query.sort.dir }, { id: query.sort.dir }];
    const rows = await this.tenantTx(companyId, (tx) =>
      tx.order.findMany({ where, orderBy, take: limit + 1, select: ORDER_LIST_SELECT }),
    );
    const views = rows.map((r) => this.toListView(r));
    return buildKeysetPage(views, limit, (view) => this.toCursor(query, view));
  }

  /** {@link OrdersRepositoryPort.monthlyNumbers}. */
  async monthlyNumbers(
    companyId: string,
    ids: readonly string[],
  ): Promise<{ id: string; assigneeId: string | null; monthlyNumber: number }[]> {
    if (ids.length === 0) return [];
    return this.tenantTx(companyId, async (tx) => {
      const orders = await tx.order.findMany({
        where: { companyId, id: { in: [...ids] } },
        select: { id: true, assigneeId: true, orderNumber: true, createdAt: true },
      });

      // One base lookup per distinct month, not per order. JS only produces
      // the grouping key; Postgres computes the exact boundary below.
      const byMonth = new Map<string, typeof orders>();
      for (const order of orders) {
        const key = CAIRO_MONTH.format(order.createdAt);
        const group = byMonth.get(key);
        if (group === undefined) byMonth.set(key, [order]);
        else group.push(order);
      }

      const result: { id: string; assigneeId: string | null; monthlyNumber: number }[] = [];
      for (const group of byMonth.values()) {
        const first = group.reduce((a, b) => (b.orderNumber < a.orderNumber ? b : a));
        // `order_number < first` guards the one ordering hazard: a number is
        // issued inside the create transaction while `created_at` is that
        // transaction's start, so two creates racing across midnight on the
        // 1st could otherwise put a later number in the earlier month and
        // drag this month's figures to zero or below.
        const rows = await tx.$queryRaw<{ base: bigint | null }[]>`
          SELECT MAX(order_number) AS base
            FROM public.orders
           WHERE company_id = ${companyId}::uuid
             AND order_number < ${first.orderNumber}
             AND created_at < (
               date_trunc('month', ${first.createdAt}::timestamptz AT TIME ZONE ${CAIRO_TZ}::text)
               AT TIME ZONE ${CAIRO_TZ}::text
             )`;
        const base = rows[0]?.base ?? 0n;
        for (const order of group) {
          result.push({
            id: order.id,
            assigneeId: order.assigneeId,
            monthlyNumber: Number(order.orderNumber - base),
          });
        }
      }
      return result;
    });
  }

  async statusCounts(
    companyId: string,
    query: ParsedOrderListQuery,
  ): Promise<Record<OrderStatus, number>> {
    // Counts reflect every filter EXCEPT status (the tabs partition by status).
    const where = this.buildWhere(companyId, query, null, false);
    const grouped = await this.tenantTx(companyId, (tx) =>
      tx.order.groupBy({ by: ["status"], where, _count: { _all: true } }),
    );
    const counts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<
      OrderStatus,
      number
    >;
    for (const row of grouped) counts[row.status as OrderStatus] = row._count._all;
    return counts;
  }

  async findById(companyId: string, id: string): Promise<OrderView | null> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.order.findFirst({ where: { id, companyId }, select: ORDER_DETAIL_SELECT }),
    );
    return row === null ? null : this.toDetailView(row);
  }

  async create(actor: WriteActor, data: CreateOrderInput): Promise<OrderWriteResult> {
    if (data.items.length === 0) throw new EmptyOrderError();
    return this.tenantTx(actor.companyId, async (tx) => {
      const replay = await this.findByIdempotencyKey(tx, actor.companyId, data.idempotencyKey);
      if (replay !== null) return { order: this.toDetailView(replay), replayed: true };

      await this.assertCustomer(tx, actor.companyId, data.customerId);
      const delivery = await this.resolveDelivery(tx, actor.companyId, data);
      await this.assertReferences(tx, actor.companyId, data);
      const lines = await this.resolveItems(tx, actor.companyId, data.items);
      const money = this.computeMoney(
        lines,
        data.shippingFee ?? 0,
        data.discount ?? 0,
        data.giftWrapFeeMinor ?? 0,
      );
      const orderNumber = await this.issueNumber(tx, actor.companyId);

      const collectedAmount =
        data.markFullyPaid === true ? money.total : (data.collectedAmount ?? 0);
      const paymentStatus = data.markFullyPaid === true ? "paid" : (data.paymentStatus ?? "unpaid");
      if (collectedAmount < 0 || collectedAmount > money.total) {
        throw new InvalidAmountError("collectedAmount");
      }
      if (!isConsistentPaymentStatus(paymentStatus, collectedAmount, money.total)) {
        throw new PaymentStatusMismatchError();
      }

      try {
        const order = await tx.order.create({
          data: stampForCreate(actor, {
            orderNumber,
            customerId: data.customerId,
            warehouseId: data.warehouseId ?? null,
            assigneeId: data.assigneeId ?? null,
            labelId: data.labelId ?? null,
            reasonId: data.reasonId ?? null,
            governorateId: data.governorateId ?? null,
            followUpState: data.followUpState ?? "none",
            subtotal: BigInt(money.subtotal),
            shippingFee: BigInt(money.shippingFee),
            discount: BigInt(money.discount),
            isGiftWrap: data.isGiftWrap ?? false,
            giftWrapFeeMinor: BigInt(money.giftWrapFeeMinor),
            giftWrapType: data.giftWrapType ?? null,
            ...(data.coupons === undefined ? {} : { coupons: data.coupons.map((c) => ({ ...c })) }),
            total: BigInt(money.total),
            collectedAmount: BigInt(collectedAmount),
            paymentStatus,
            salesChannel: data.salesChannel ?? null,
            notes: data.notes ?? null,
            idempotencyKey: data.idempotencyKey ?? null,
            ...delivery,
          }) as Prisma.OrderUncheckedCreateInput,
          select: { id: true },
        });
        await this.insertItems(tx, actor, order.id, lines);
        await this.addActivity(tx, actor, order.id, {
          kind: "created",
          toValue: "new",
        });
        await this.recomputeCustomerKpis(tx, actor.companyId, data.customerId);
        const full = await tx.order.findFirstOrThrow({
          where: { id: order.id },
          select: ORDER_DETAIL_SELECT,
        });
        return { order: this.toDetailView(full), replayed: false };
      } catch (error) {
        const raced = await this.replayOnKeyConflict(
          tx,
          actor.companyId,
          data.idempotencyKey,
          error,
        );
        if (raced !== null) return { order: this.toDetailView(raced), replayed: true };
        throw this.mapWriteError(error);
      }
    });
  }

  async update(actor: WriteActor, id: string, data: UpdateOrderInput): Promise<OrderView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const current = await tx.order.findFirst({
        where: { id, companyId: actor.companyId },
        select: {
          id: true,
          customerId: true,
          status: true,
          subtotal: true,
          shippingFee: true,
          discount: true,
          isGiftWrap: true,
          giftWrapFeeMinor: true,
          total: true,
          collectedAmount: true,
        },
      });
      if (current === null) return null;
      await this.assertReferences(tx, actor.companyId, data);

      const patch: Record<string, unknown> = {};
      if (data.assigneeId !== undefined) patch["assigneeId"] = data.assigneeId;
      if (data.labelId !== undefined) patch["labelId"] = data.labelId;
      if (data.reasonId !== undefined) patch["reasonId"] = data.reasonId;
      if (data.governorateId !== undefined) patch["governorateId"] = data.governorateId;
      if (data.followUpState !== undefined) patch["followUpState"] = data.followUpState;
      if (data.notes !== undefined) patch["notes"] = data.notes;
      if (data.isGiftWrap !== undefined) patch["isGiftWrap"] = data.isGiftWrap;
      if (data.giftWrapType !== undefined) patch["giftWrapType"] = data.giftWrapType;
      if (data.delivery !== undefined) Object.assign(patch, this.deliveryColumns(data.delivery));

      // Recompute the money block when items or any amount changed.
      let subtotal = Number(current.subtotal);
      if (data.items !== undefined) {
        if (!canEditOrderItems(current.status as OrderStatus)) {
          throw new OrderItemsLockedError(current.status);
        }
        if (data.items.length === 0) throw new EmptyOrderError();
        const lines = await this.resolveItems(tx, actor.companyId, data.items);
        subtotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
        const where = { orderId: id, companyId: actor.companyId };
        const previous = await tx.orderItem.findMany({
          where,
          select: { variantId: true, options: true },
          orderBy: { createdAt: "asc" },
        });
        await tx.orderItem.deleteMany({ where });
        await this.insertItems(tx, actor, id, carryOptions(lines, previous));
      }
      const shippingFee = data.shippingFee ?? Number(current.shippingFee);
      const discount = data.discount ?? Number(current.discount);
      const giftWrapFeeMinor = data.giftWrapFeeMinor ?? Number(current.giftWrapFeeMinor);
      const money = this.computeMoney(
        // computeMoney takes lines; reuse via a synthetic subtotal
        [
          {
            price: subtotal,
            quantity: 1,
            variantId: "",
            nameSnapshot: "",
            costSnapshot: 0,
            warehouseId: null,
          },
        ],
        shippingFee,
        discount,
        giftWrapFeeMinor,
      );
      patch["subtotal"] = BigInt(money.subtotal);
      patch["shippingFee"] = BigInt(money.shippingFee);
      patch["discount"] = BigInt(money.discount);
      patch["giftWrapFeeMinor"] = BigInt(money.giftWrapFeeMinor);
      patch["total"] = BigInt(money.total);

      let collectedDelta = 0;
      if (data.markFullyPaid === true) {
        collectedDelta = money.total - Number(current.collectedAmount);
        patch["collectedAmount"] = BigInt(money.total);
        patch["paymentStatus"] = "paid";
      } else if (data.collectedAmount !== undefined) {
        if (data.collectedAmount < 0) throw new InvalidAmountError("collectedAmount");
        collectedDelta = data.collectedAmount - Number(current.collectedAmount);
        patch["collectedAmount"] = BigInt(data.collectedAmount);
        patch["paymentStatus"] = derivePaymentStatus(data.collectedAmount, money.total);
      } else {
        // Total may have changed; keep paymentStatus consistent with it.
        patch["paymentStatus"] = derivePaymentStatus(Number(current.collectedAmount), money.total);
      }

      try {
        await tx.order.updateMany({
          where: { id, companyId: actor.companyId },
          data: stampForUpdate(actor, patch) as Prisma.OrderUncheckedUpdateManyInput,
        });
      } catch (error) {
        throw this.mapWriteError(error);
      }
      await this.addActivity(tx, actor, id, { kind: "edited" });
      if (collectedDelta !== 0) {
        await this.addActivity(tx, actor, id, {
          kind: "payment",
          toValue: String(data.collectedAmount),
        });
      }
      await this.recomputeCustomerKpis(tx, actor.companyId, current.customerId);
      const full = await tx.order.findFirstOrThrow({ where: { id }, select: ORDER_DETAIL_SELECT });
      return this.toDetailView(full);
    });
  }

  /**
   * {@link OrdersRepositoryPort.ensureStorefrontCancelReasonId}. Upserted
   * rather than read-then-created so two concurrent storefront cancellations
   * on a fresh tenant can't race into a unique-key violation.
   *
   * `createdBy`/`updatedBy` stay `null`: this row is created by the
   * storefront sync itself, and the system actor is not a real user id.
   */
  async ensureStorefrontCancelReasonId(companyId: string): Promise<string> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.orderReason.upsert({
        where: {
          companyId_kind_name: {
            companyId,
            kind: STOREFRONT_CANCEL_REASON_KIND,
            name: STOREFRONT_CANCEL_REASON_NAME,
          },
        },
        create: {
          companyId,
          kind: STOREFRONT_CANCEL_REASON_KIND,
          name: STOREFRONT_CANCEL_REASON_NAME,
          isActive: true,
        },
        // Nothing to change — the upsert exists purely for its race-safe
        // "create if absent" half.
        update: {},
        select: { id: true },
      }),
    );
    return row.id;
  }

  /** {@link OrdersRepositoryPort.recordStorefrontCancelHeld} */
  async recordStorefrontCancelHeld(actor: WriteActor, orderId: string): Promise<boolean> {
    const { companyId } = actor;
    return this.tenantTx(companyId, async (tx) => {
      // Locked so two deliveries of the same cancellation can't both be first.
      await tx.$queryRaw`
        SELECT id FROM public.orders
         WHERE id = ${orderId}::uuid AND company_id = ${companyId}::uuid
         FOR UPDATE`;
      const noted = await tx.orderActivity.findFirst({
        where: { orderId, companyId, kind: "storefront_cancel_held" },
        select: { id: true },
      });
      if (noted !== null) return false;
      await this.addActivity(tx, actor, orderId, { kind: "storefront_cancel_held" });
      return true;
    });
  }

  async transition(
    actor: WriteActor,
    id: string,
    data: TransitionInput,
  ): Promise<StatusChangeResult | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      // Lock the order row for the transition so concurrent transitions serialize.
      const locked = await tx.$queryRaw<
        {
          id: string;
          status: string;
          customer_id: string;
          warehouse_id: string | null;
          total: bigint;
          collected_amount: bigint;
        }[]
      >`
        SELECT id, status, customer_id, warehouse_id, total, collected_amount
          FROM public.orders
         WHERE id = ${id}::uuid AND company_id = ${actor.companyId}::uuid
         FOR UPDATE`;
      const row = locked[0];
      if (row === undefined) return null;
      const from = row.status as OrderStatus;
      const to = data.toStatus;

      if (from === to) throw new IllegalTransitionError(from, to);
      if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
      if (requiresReason(to)) await this.assertCancelReason(tx, actor.companyId, data.reasonId);

      if (data.applyStock) {
        await this.applyStockEffect(tx, actor, id, from, to, row.warehouse_id);
      }

      // Vendor payouts: the order entering `completed` owes each vendor for
      // their lines; a return after delivery mirrors that. Same transaction as
      // the status write, so a completed order can never exist without its
      // accruals (or a returned one keep a debt it no longer owes). Not gated
      // by `applyStock`: what is owed does not depend on stock tracking.
      const ledgerEffect = vendorLedgerEffectOf(from, to);
      if (ledgerEffect === "accrue") {
        await this.accrueVendorLines(tx, actor, id, row.warehouse_id);
      } else if (ledgerEffect === "reverse") {
        await this.reverseVendorAccruals(tx, actor, id);
      }

      // Vendor Accounts, Phase 3: entering `processing` guarantees this
      // order's vendor groups exist (same idempotent materialization the read
      // endpoint uses) — unconditional, not gated by `data.applyStock`/the
      // `inventory` feature flag, since grouping is organizational, not
      // inventory-dependent. Groups are created at their default status
      // ("new"); this does NOT touch any vendor group's own status — the
      // company's transition only makes them exist/visible, each vendor
      // advances their own group themselves. A non-multi-vendor order (no
      // `warehouseId`-routed items) resolves to zero groups, same as today.
      if (to === "processing") {
        await this.materializeVendorGroups(tx, actor, id);
      }

      // A completed order counts as fully paid (2026-12-10): whatever was
      // still outstanding is recorded as collected, and the vendors see their
      // groups completed. A later return keeps the money collected; refunds
      // are recorded separately.
      const total = Number(row.total);
      const collectedDelta =
        to === "completed" ? Math.max(0, total - Number(row.collected_amount)) : 0;
      if (to === "completed") {
        await tx.orderVendorGroup.updateMany({
          where: { orderId: id, companyId: actor.companyId },
          data: { status: "completed", updatedBy: actor.actorId, updatedAt: new Date() },
        });
      }

      const patch: Record<string, unknown> = { status: to, statusChangedAt: new Date() };
      if (data.reasonId !== undefined && data.reasonId !== null) patch["reasonId"] = data.reasonId;
      if (collectedDelta > 0) {
        patch["collectedAmount"] = BigInt(total);
        patch["paymentStatus"] = derivePaymentStatus(total, total);
      }
      await tx.order.updateMany({
        where: { id, companyId: actor.companyId },
        data: stampForUpdate(actor, patch) as Prisma.OrderUncheckedUpdateManyInput,
      });
      await this.addActivity(tx, actor, id, {
        kind: "status_changed",
        fromValue: from,
        toValue: to,
        ...(data.note !== undefined && data.note !== null ? { note: data.note } : {}),
      });
      if (collectedDelta > 0) {
        await this.addActivity(tx, actor, id, {
          kind: "payment",
          fromValue: String(row.collected_amount),
          toValue: String(total),
          note: "اكتمل الدفع تلقائيًا عند إكمال الطلب",
        });
      }
      await this.recomputeCustomerKpis(tx, actor.companyId, row.customer_id);
      const full = await tx.order.findFirstOrThrow({ where: { id }, select: ORDER_DETAIL_SELECT });
      return { order: this.toDetailView(full), fromStatus: from, toStatus: to, collectedDelta };
    });
  }

  async assign(
    actor: WriteActor,
    id: string,
    assigneeId: string | null,
  ): Promise<OrderView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const current = await tx.order.findFirst({
        where: { id, companyId: actor.companyId },
        select: { id: true, assigneeId: true },
      });
      if (current === null) return null;
      if (assigneeId !== null) await this.assertAssignee(tx, actor.companyId, assigneeId);
      await tx.order.updateMany({
        where: { id, companyId: actor.companyId },
        data: stampForUpdate(actor, { assigneeId }) as Prisma.OrderUncheckedUpdateManyInput,
      });
      await this.addActivity(tx, actor, id, {
        kind: "assigned",
        fromValue: current.assigneeId,
        toValue: assigneeId,
      });
      const full = await tx.order.findFirstOrThrow({ where: { id }, select: ORDER_DETAIL_SELECT });
      return this.toDetailView(full);
    });
  }

  async bulkTransition(
    actor: WriteActor,
    ids: readonly string[],
    data: TransitionInput,
  ): Promise<{ results: BulkItemResult[]; changes: StatusChangeResult[] }> {
    const results: BulkItemResult[] = [];
    const changes: StatusChangeResult[] = [];
    // Atomic PER ITEM: each transition is its own transaction, so one bad order
    // never rolls back the others (api-conventions: bulk reports per-item results).
    for (const id of ids) {
      try {
        const change = await this.transition(actor, id, data);
        if (change === null) {
          results.push({
            orderId: id,
            ok: false,
            error: { code: "NOT_FOUND", message: "Order not found." },
          });
        } else {
          results.push({ orderId: id, ok: true });
          changes.push(change);
        }
      } catch (error) {
        results.push({ orderId: id, ok: false, error: this.toBulkError(error) });
      }
    }
    return { results, changes };
  }

  async bulkAssign(
    actor: WriteActor,
    ids: readonly string[],
    assigneeId: string | null,
  ): Promise<BulkItemResult[]> {
    const results: BulkItemResult[] = [];
    for (const id of ids) {
      try {
        const order = await this.assign(actor, id, assigneeId);
        results.push(
          order === null
            ? { orderId: id, ok: false, error: { code: "NOT_FOUND", message: "Order not found." } }
            : { orderId: id, ok: true },
        );
      } catch (error) {
        results.push({ orderId: id, ok: false, error: this.toBulkError(error) });
      }
    }
    return results;
  }

  async listActivity(
    companyId: string,
    orderId: string,
    limit: number | undefined,
    cursor: string | undefined,
  ): Promise<KeysetPage<OrderActivityView> | null> {
    return this.tenantTx(companyId, async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, companyId },
        select: { id: true },
      });
      if (order === null) return null;
      const take = clampLimit(limit);
      const decoded = this.decode(cursor);
      const where: Prisma.OrderActivityWhereInput = { orderId, companyId };
      if (decoded !== null) {
        where.OR = [
          { createdAt: { lt: new Date(decoded.p) } },
          { AND: [{ createdAt: new Date(decoded.p) }, { id: { lt: decoded.t } }] },
        ];
      }
      const rows = await tx.orderActivity.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: take + 1,
        select: {
          id: true,
          kind: true,
          fromValue: true,
          toValue: true,
          note: true,
          actorId: true,
          createdAt: true,
        },
      });
      const views = rows.map((r) => this.toActivityView(r));
      return buildKeysetPage(views, take, (v) => ({ p: v.createdAt, t: v.id }));
    });
  }

  async listVendorGroups(actor: WriteActor, orderId: string): Promise<OrderVendorGroupView[]> {
    return this.tenantTx(actor.companyId, (tx) => this.materializeVendorGroups(tx, actor, orderId));
  }

  /**
   * Group an order's `warehouseId`-routed items by warehouse and upsert one
   * `OrderVendorGroup` row per distinct warehouse found — idempotent (a repeat
   * call for the same routing is a no-op insert). Called from two places
   * (Vendor Accounts, Phase 2 + 3): the read-only `listVendorGroups` above, and
   * `transition` below when the Parent Order enters `processing`, so group
   * existence is guaranteed by that transition rather than depending on the
   * read endpoint having been called first. An order with no `warehouseId`-
   * routed items (every order before this feature, and every non-multi-vendor
   * order since) resolves to an empty array both times — no new rows, no
   * behavior change. Must run inside an already-tenant-bound transaction.
   */
  /**
   * variantId → the variant's product's `imageUrl` (Vendor Accounts, Phase 7)
   * — reuses the existing `Product.imageUrl` column products already expose;
   * no new image system, no WooCommerce/storage changes. A variant with no
   * image, or one Prisma can't resolve, maps to `null`.
   */
  private async productImagesByVariant(
    tx: Tx,
    companyId: string,
    variantIds: readonly string[],
  ): Promise<Map<string, string | null>> {
    if (variantIds.length === 0) return new Map();
    const rows = await tx.productVariant.findMany({
      where: { id: { in: [...variantIds] }, companyId },
      select: { id: true, product: { select: { imageUrl: true } } },
    });
    return new Map(rows.map((row) => [row.id, row.product.imageUrl]));
  }

  /**
   * What a vendor is paid per unit for each of their order lines — shown to
   * the vendor in place of the store's sell price, which they must never see.
   * The vendor ledger's frozen accrual wins; a line not accrued yet falls back
   * to its own price (set by a vendor transfer), then to the variant's current
   * wholesale cost; unpriced → 0 + `needsPricing`.
   * Call AFTER {@link productImagesByVariant} (both read product variants).
   */
  private async vendorUnitPrices(
    tx: Tx,
    companyId: string,
    items: readonly {
      readonly id: string;
      readonly variantId: string;
      readonly vendorUnitCostMinor: bigint | null;
    }[],
  ): Promise<Map<string, { price: number; needsPricing: boolean }>> {
    const prices = new Map<string, { price: number; needsPricing: boolean }>();
    if (items.length === 0) return prices;
    const accrued = await tx.vendorLedgerEntry.findMany({
      where: { companyId, kind: "accrual", orderItemId: { in: items.map((i) => i.id) } },
      select: { orderItemId: true, unitCostMinor: true, needsPricing: true },
    });
    for (const row of accrued) {
      if (row.orderItemId === null) continue;
      prices.set(row.orderItemId, {
        price: Number(row.unitCostMinor ?? 0n),
        needsPricing: row.needsPricing,
      });
    }
    const missing = items.filter((i) => !prices.has(i.id));
    if (missing.length === 0) return prices;
    const variants = await tx.productVariant.findMany({
      where: { id: { in: [...new Set(missing.map((i) => i.variantId))] }, companyId },
      select: { id: true, wholesaleCostMinor: true },
    });
    const costByVariant = new Map(variants.map((v) => [v.id, v.wholesaleCostMinor]));
    for (const item of missing) {
      const cost = item.vendorUnitCostMinor ?? costByVariant.get(item.variantId) ?? null;
      prices.set(item.id, {
        price: cost === null ? 0 : Number(cost),
        needsPricing: cost === null,
      });
    }
    return prices;
  }

  private async materializeVendorGroups(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
  ): Promise<OrderVendorGroupView[]> {
    const items = await tx.orderItem.findMany({
      where: { orderId, companyId: actor.companyId, warehouseId: { not: null } },
      select: {
        id: true,
        variantId: true,
        nameSnapshot: true,
        quantity: true,
        price: true,
        warehouseId: true,
        options: true,
      },
    });
    if (items.length === 0) return [];
    const imageByVariant = await this.productImagesByVariant(
      tx,
      actor.companyId,
      items.map((i) => i.variantId),
    );

    const byWarehouse = new Map<string, typeof items>();
    for (const item of items) {
      const warehouseId = item.warehouseId as string; // filtered not-null above
      const bucket = byWarehouse.get(warehouseId);
      if (bucket === undefined) byWarehouse.set(warehouseId, [item]);
      else bucket.push(item);
    }
    const warehouseIds = [...byWarehouse.keys()];

    // Idempotent materialization: insert a group row for any (order, warehouse)
    // pair not already present. A repeat call for the same routing is a no-op.
    await tx.orderVendorGroup.createMany({
      data: warehouseIds.map((warehouseId) =>
        stampForCreate(actor, {
          companyId: actor.companyId,
          orderId,
          warehouseId,
        }),
      ) as Prisma.OrderVendorGroupUncheckedCreateInput[],
      skipDuplicates: true,
    });

    const [order, groupRows, warehouseRows, vendorRows] = await Promise.all([
      tx.order.findFirst({
        where: { id: orderId, companyId: actor.companyId },
        select: { orderNumber: true },
      }),
      tx.orderVendorGroup.findMany({
        where: { orderId, companyId: actor.companyId, warehouseId: { in: warehouseIds } },
        select: { id: true, warehouseId: true, status: true, updatedAt: true },
      }),
      tx.warehouse.findMany({
        where: { id: { in: warehouseIds }, companyId: actor.companyId },
        select: { id: true, name: true, code: true },
      }),
      tx.companyMember.findMany({
        where: {
          companyId: actor.companyId,
          warehouseId: { in: warehouseIds },
          role: "vendor",
          status: "active",
        },
        select: { warehouseId: true, id: true, user: { select: { fullName: true, email: true } } },
      }),
    ]);
    const orderNumber = order === null ? 0 : Number(order.orderNumber);
    const groupByWarehouse = new Map(groupRows.map((g) => [g.warehouseId, g]));
    const warehouseById = new Map(warehouseRows.map((w) => [w.id, w]));
    const vendorByWarehouse = new Map(vendorRows.map((m) => [m.warehouseId as string, m] as const));

    return warehouseIds.map((warehouseId): OrderVendorGroupView => {
      const group = groupByWarehouse.get(warehouseId);
      const warehouse = warehouseById.get(warehouseId);
      const vendor = vendorByWarehouse.get(warehouseId);
      const groupItems = byWarehouse.get(warehouseId) ?? [];
      return {
        id: group?.id ?? warehouseId,
        orderId,
        orderNumber,
        warehouseId,
        warehouseName: warehouse?.name ?? "",
        warehouseCode: warehouse?.code ?? null,
        vendorMemberId: vendor?.id ?? null,
        vendorName: vendor === undefined ? null : (vendor.user.fullName ?? vendor.user.email),
        status: group?.status ?? "new",
        updatedAt: (group?.updatedAt ?? new Date()).toISOString(),
        items: groupItems.map((item) => ({
          id: item.id,
          variantId: item.variantId,
          nameSnapshot: item.nameSnapshot,
          quantity: Number(item.quantity),
          price: Number(item.price),
          imageUrl: imageByVariant.get(item.variantId) ?? null,
          options: parseItemOptions(item.options),
        })),
      };
    });
  }

  // ---- Moving a line to another vendor (2026-12-23) -------------------------

  async listItemVendors(companyId: string, orderId: string): Promise<OrderItemVendorsView | null> {
    return this.tenantTx(companyId, async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, companyId },
        select: { status: true, warehouseId: true },
      });
      if (order === null) return null;
      const items = await tx.orderItem.findMany({
        where: { orderId, companyId },
        select: {
          id: true,
          variantId: true,
          warehouseId: true,
          vendorUnitCostMinor: true,
          variant: { select: { wholesaleCostMinor: true } },
        },
        orderBy: { createdAt: "asc" },
      });
      const imageByVariant = await this.productImagesByVariant(
        tx,
        companyId,
        items.map((i) => i.variantId),
      );
      const lines = items.map((item) => ({
        id: item.id,
        imageUrl: imageByVariant.get(item.variantId) ?? null,
        warehouseId: effectiveWarehouseOf(item, order.warehouseId),
        unpriced: (item.vendorUnitCostMinor ?? item.variant.wholesaleCostMinor) === null,
      }));
      const ids = [
        ...new Set(lines.map((l) => l.warehouseId).filter((id): id is string => id !== null)),
      ];
      const warehouses = await tx.warehouse.findMany({
        where: { id: { in: ids }, companyId },
        select: { id: true, name: true },
      });
      const vendorIds = await this.vendorWarehouseIds(tx, companyId, ids);
      const groups = await tx.orderVendorGroup.findMany({
        where: { orderId, companyId, warehouseId: { in: ids } },
        select: { warehouseId: true, status: true },
      });
      const nameById = new Map(warehouses.map((w) => [w.id, w.name]));
      const statusById = new Map(groups.map((g) => [g.warehouseId, g.status]));
      return {
        transferable: canTransferItems(
          order.status as OrderStatus,
          await this.wasShipped(tx, companyId, orderId),
        ),
        items: lines.map(({ id, imageUrl, warehouseId, unpriced }) => ({
          orderItemId: id,
          imageUrl,
          warehouseId,
          warehouseName: warehouseId === null ? null : (nameById.get(warehouseId) ?? null),
          isVendor: warehouseId !== null && vendorIds.has(warehouseId),
          vendorStatus: warehouseId === null ? null : (statusById.get(warehouseId) ?? null),
          needsWholesalePrice: unpriced && warehouseId !== null && vendorIds.has(warehouseId),
        })),
      };
    });
  }

  async listProcessingProducts(
    companyId: string,
    assigneeId: string | null,
  ): Promise<ProcessingProductsView> {
    return this.tenantTx(companyId, async (tx) => {
      const items = await tx.orderItem.findMany({
        where: {
          companyId,
          order: { status: "processing", ...(assigneeId === null ? {} : { assigneeId }) },
        },
        select: {
          variantId: true,
          nameSnapshot: true,
          quantity: true,
          options: true,
          warehouseId: true,
          order: { select: { id: true, orderNumber: true, warehouseId: true } },
        },
        orderBy: [{ order: { orderNumber: "asc" } }, { id: "asc" }],
      });
      const imageByVariant = await this.productImagesByVariant(tx, companyId, [
        ...new Set(items.map((i) => i.variantId)),
      ]);
      const lines = items.map((item) => ({
        item,
        warehouseId: effectiveWarehouseOf(item, item.order.warehouseId),
      }));
      const ids = [...new Set(lines.flatMap((l) => l.warehouseId ?? []))];
      const warehouses = await tx.warehouse.findMany({
        where: { id: { in: ids }, companyId },
        select: { id: true, name: true },
      });
      const nameById = new Map(warehouses.map((w) => [w.id, w.name]));
      const vendorIds = await this.vendorWarehouseIds(tx, companyId, ids);
      return groupProcessingLines(
        lines.map(({ item, warehouseId }) => ({
          orderId: item.order.id,
          orderNumber: Number(item.order.orderNumber),
          variantId: item.variantId,
          name: item.nameSnapshot,
          imageUrl: imageByVariant.get(item.variantId) ?? null,
          quantity: Number(item.quantity),
          options: parseItemOptions(item.options),
          warehouseId,
          warehouseName: warehouseId === null ? null : (nameById.get(warehouseId) ?? null),
          isVendor: warehouseId !== null && vendorIds.has(warehouseId),
        })),
      );
    });
  }

  async transferOptions(
    companyId: string,
    orderId: string,
    orderItemId: string,
  ): Promise<TransferOptionsView | null> {
    return this.tenantTx(companyId, async (tx) => {
      const item = await tx.orderItem.findFirst({
        where: { id: orderItemId, orderId, companyId },
        select: {
          warehouseId: true,
          vendorUnitCostMinor: true,
          variant: { select: { wholesaleCostMinor: true } },
          order: { select: { warehouseId: true } },
        },
      });
      if (item === null) return null;
      const current = effectiveWarehouseOf(item, item.order.warehouseId);
      const warehouses = await tx.warehouse.findMany({
        where: { companyId, isActive: true, ...(current === null ? {} : { id: { not: current } }) },
        select: {
          id: true,
          name: true,
          vendorMappings: { select: { id: true }, take: 1 },
          vendorMembers: { select: { status: true } },
        },
        orderBy: { name: "asc" },
      });
      const cost = item.vendorUnitCostMinor ?? item.variant.wholesaleCostMinor;
      return {
        currentUnitCostMinor: cost === null ? null : Number(cost),
        targets: warehouses.map((w) => ({
          warehouseId: w.id,
          name: w.name,
          isVendor: w.vendorMappings.length > 0 || w.vendorMembers.length > 0,
          hasAccount: w.vendorMembers.some((m) => m.status === "active"),
        })),
      };
    });
  }

  async transferItem(
    actor: WriteActor,
    orderId: string,
    orderItemId: string,
    input: TransferItemInput,
  ): Promise<TransferItemResult | null> {
    const { companyId } = actor;
    const to = input.toWarehouseId;
    return this.tenantTx(companyId, async (tx) => {
      // The lock status transitions take, so a transfer can't race one.
      const locked = await tx.$queryRaw<
        { status: string; warehouse_id: string | null; order_number: bigint }[]
      >`
        SELECT status, warehouse_id, order_number
          FROM public.orders
         WHERE id = ${orderId}::uuid AND company_id = ${companyId}::uuid
         FOR UPDATE`;
      const order = locked[0];
      if (order === undefined) return null;
      const item = await tx.orderItem.findFirst({
        where: { id: orderItemId, orderId, companyId },
        select: {
          id: true,
          variantId: true,
          quantity: true,
          nameSnapshot: true,
          warehouseId: true,
          vendorUnitCostMinor: true,
          variant: { select: { wholesaleCostMinor: true } },
        },
      });
      if (item === null) return null;

      const status = order.status as OrderStatus;
      if (!canTransferItems(status, await this.wasShipped(tx, companyId, orderId))) {
        throw new TransferNotAllowedError();
      }
      const from = effectiveWarehouseOf(item, order.warehouse_id);
      if (from === to) throw new SameVendorTransferError();
      await this.assertWarehouse(tx, companyId, to, "toWarehouseId");
      const vendorIds = await this.vendorWarehouseIds(
        tx,
        companyId,
        from === null ? [to] : [from, to],
      );
      const unitCost = input.unitCostMinor ?? null;
      if (vendorIds.has(to) && unitCost === null) throw new TransferPriceRequiredError();
      const toUnitCost = vendorIds.has(to) ? unitCost : null;
      const oldCost = item.vendorUnitCostMinor ?? item.variant.wholesaleCostMinor;
      const fromUnitCost =
        from !== null && vendorIds.has(from) && oldCost !== null ? Number(oldCost) : null;

      await this.moveReservation(tx, actor, orderId, item, from, to);
      await tx.orderItem.updateMany({
        where: { id: item.id, companyId },
        data: stampForUpdate(actor, {
          warehouseId: to,
          vendorUnitCostMinor: toUnitCost === null ? null : BigInt(toUnitCost),
        }) as Prisma.OrderItemUncheckedUpdateManyInput,
      });

      // The old vendor keeps the order only while they still have a line on it.
      if (from !== null) {
        const left = await tx.orderItem.count({
          where: { orderId, companyId, warehouseId: from },
        });
        if (left === 0) {
          await tx.orderVendorGroup.deleteMany({
            where: { orderId, companyId, warehouseId: from },
          });
        }
      }
      // A vendor who had already finished their part has something new to do.
      await tx.orderVendorGroup.updateMany({
        where: { orderId, companyId, warehouseId: to },
        data: stampForUpdate(actor, {
          status: "new",
        }) as Prisma.OrderVendorGroupUncheckedUpdateManyInput,
      });
      await this.materializeVendorGroups(tx, actor, orderId);

      const names = await tx.warehouse.findMany({
        where: { id: { in: from === null ? [to] : [from, to] }, companyId },
        select: { id: true, name: true },
      });
      const nameOf = (id: string | null): string | null =>
        names.find((w) => w.id === id)?.name ?? null;
      const egp = (minor: number | null): string =>
        minor === null ? "—" : (minor / 100).toFixed(2);
      const reason = input.reason?.trim() ?? "";
      await this.addActivity(tx, actor, orderId, {
        kind: "vendor_transferred",
        fromValue: nameOf(from),
        toValue: nameOf(to),
        note: [
          item.nameSnapshot,
          ...(fromUnitCost === null && toUnitCost === null
            ? []
            : [`سعر الجملة: ${egp(fromUnitCost)} ← ${egp(toUnitCost)}`]),
          ...(reason === "" ? [] : [reason]),
        ]
          .join("\n")
          .slice(0, 2000),
      });
      return {
        fromWarehouseId: from,
        toWarehouseId: to,
        fromUnitCostMinor: fromUnitCost,
        toUnitCostMinor: toUnitCost,
        orderNumber: Number(order.order_number),
        notifyVendors: shouldNotifyVendorsOfTransfer(status),
      };
    });
  }

  /**
   * Move the stock held for one line. Nothing to do when the order holds none
   * (not processing yet, or stock tracking off). The target is never checked
   * for availability: a transfer is allowed to a vendor who has never stocked
   * the product, and staff decided it knowing that.
   */
  private async moveReservation(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
    item: { readonly variantId: string; readonly quantity: bigint },
    from: string | null,
    to: string,
  ): Promise<void> {
    // Two lines of the same product and quantity hold interchangeable rows.
    const held = await tx.stockReservation.findFirst({
      where: {
        orderId,
        companyId: actor.companyId,
        status: "active",
        variantId: item.variantId,
        quantity: item.quantity,
        ...(from === null ? {} : { warehouseId: from }),
      },
      select: { id: true, warehouseId: true },
    });
    if (held === null || held.warehouseId === to) return;
    // Always lock in the same order, so two opposite transfers can't deadlock.
    const levels = new Map<string, { id: string; onHand: number; committed: number }>();
    for (const warehouseId of [held.warehouseId, to].sort()) {
      levels.set(warehouseId, await this.lockLevel(tx, actor, warehouseId, item.variantId));
    }
    const source = levels.get(held.warehouseId)!;
    const quantity = Number(item.quantity);
    await tx.inventoryStock.updateMany({
      where: { id: source.id },
      data: stampForUpdate(actor, {
        committed: { increment: BigInt(-Math.min(quantity, source.committed)) },
      }) as Prisma.InventoryStockUncheckedUpdateManyInput,
    });
    await tx.inventoryStock.updateMany({
      where: { id: levels.get(to)!.id },
      data: stampForUpdate(actor, {
        committed: { increment: item.quantity },
      }) as Prisma.InventoryStockUncheckedUpdateManyInput,
    });
    await tx.stockReservation.updateMany({
      where: { id: held.id },
      data: stampForUpdate(actor, {
        status: "released",
        releasedAt: new Date(),
      }) as Prisma.StockReservationUncheckedUpdateManyInput,
    });
    await tx.stockReservation.create({
      data: stampForCreate(actor, {
        warehouseId: to,
        variantId: item.variantId,
        quantity: item.quantity,
        orderId,
        status: "active",
      }) as Prisma.StockReservationUncheckedCreateInput,
    });
  }

  /** Whether the order ever left the shelf — `postponed` alone doesn't say. */
  private async wasShipped(tx: Tx, companyId: string, orderId: string): Promise<boolean> {
    const shipped = await tx.orderActivity.findFirst({
      where: { orderId, companyId, kind: "status_changed", toValue: "shipped" },
      select: { id: true },
    });
    return shipped !== null;
  }

  /** Which of `ids` belong to a vendor (mapped in the storefront, or ever joined). */
  private async vendorWarehouseIds(
    tx: Tx,
    companyId: string,
    ids: readonly string[],
  ): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await tx.warehouse.findMany({
      where: {
        id: { in: [...ids] },
        companyId,
        OR: [{ vendorMappings: { some: {} } }, { vendorMembers: { some: {} } }],
      },
      select: { id: true },
    });
    return new Set(rows.map((w) => w.id));
  }

  // ---- Vendor payouts — accruals and reversals ------------------------------

  /**
   * Write one `accrual` per vendor line of an order entering `delivered`, at
   * each variant's wholesale cost right now. A warehouse counts as a vendor's
   * when a storefront vendor is mapped to it or a vendor account was ever
   * scoped to it — not only when that account is active today, so a vendor
   * who has not joined yet (or was suspended) is still owed. Idempotent on
   * the `(order_item_id, kind)` unique index: a retried transition writes
   * nothing twice.
   */
  private async accrueVendorLines(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
    orderWarehouseId: string | null,
  ): Promise<void> {
    const items = await tx.orderItem.findMany({
      where: { orderId, companyId: actor.companyId },
      select: {
        id: true,
        variantId: true,
        nameSnapshot: true,
        quantity: true,
        warehouseId: true,
        vendorUnitCostMinor: true,
        variant: { select: { wholesaleCostMinor: true } },
      },
    });
    const candidates = [
      ...new Set(
        items
          .map((item) => effectiveWarehouseOf(item, orderWarehouseId))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (candidates.length === 0) return;
    const vendorWarehouseIds = await this.vendorWarehouseIds(tx, actor.companyId, candidates);
    const accruals = buildVendorAccruals(
      items.map((item) => {
        // A line moved to another vendor carries that vendor's own price.
        const cost = item.vendorUnitCostMinor ?? item.variant.wholesaleCostMinor;
        return {
          id: item.id,
          variantId: item.variantId,
          nameSnapshot: item.nameSnapshot,
          quantity: Number(item.quantity),
          warehouseId: item.warehouseId,
          wholesaleCostMinor: cost === null ? null : Number(cost),
        };
      }),
      orderWarehouseId,
      vendorWarehouseIds,
    );
    if (accruals.length === 0) return;
    await tx.vendorLedgerEntry.createMany({
      data: accruals.map((a) =>
        stampForCreate(actor, {
          companyId: actor.companyId,
          warehouseId: a.warehouseId,
          kind: "accrual",
          orderId,
          orderItemId: a.orderItemId,
          variantId: a.variantId,
          nameSnapshot: a.nameSnapshot,
          quantity: BigInt(a.quantity),
          unitCostMinor: BigInt(a.unitCostMinor),
          amountMinor: BigInt(a.amountMinor),
          needsPricing: a.needsPricing,
        }),
      ) as Prisma.VendorLedgerEntryCreateManyInput[],
      skipDuplicates: true,
    });
  }

  /**
   * Mirror every accrual of a returned order with a `return_reversal` of the
   * opposite sign — even one already paid out: the reversal is a new open
   * row, so it comes off the vendor's next payout (decision 4). Copies the
   * accrual's frozen line and its `needsPricing` flag, so a still-unpriced
   * pair is completed together when the price arrives. Idempotent like
   * {@link accrueVendorLines}.
   */
  private async reverseVendorAccruals(tx: Tx, actor: WriteActor, orderId: string): Promise<void> {
    const accruals = await tx.vendorLedgerEntry.findMany({
      where: { orderId, companyId: actor.companyId, kind: "accrual" },
      select: {
        warehouseId: true,
        orderItemId: true,
        variantId: true,
        nameSnapshot: true,
        quantity: true,
        unitCostMinor: true,
        amountMinor: true,
        needsPricing: true,
      },
    });
    if (accruals.length === 0) return;
    await tx.vendorLedgerEntry.createMany({
      data: accruals.map((a) =>
        stampForCreate(actor, {
          companyId: actor.companyId,
          warehouseId: a.warehouseId,
          kind: "return_reversal",
          orderId,
          orderItemId: a.orderItemId,
          variantId: a.variantId,
          nameSnapshot: a.nameSnapshot,
          quantity: a.quantity,
          unitCostMinor: a.unitCostMinor,
          amountMinor: -a.amountMinor,
          needsPricing: a.needsPricing,
        }),
      ) as Prisma.VendorLedgerEntryCreateManyInput[],
      skipDuplicates: true,
    });
  }

  // ---- Vendor Accounts, Phase 3 — vendor self-service surface --------------

  async findVendorWarehouseId(companyId: string, userId: string): Promise<string | null> {
    const member = await this.tenantTx(companyId, (tx) =>
      tx.companyMember.findFirst({
        where: { companyId, userId, role: "vendor", status: "active" },
        select: { warehouseId: true },
      }),
    );
    return member?.warehouseId ?? null;
  }

  async listVendorGroupsForWarehouse(
    companyId: string,
    warehouseId: string,
  ): Promise<OrderVendorGroupView[]> {
    return this.tenantTx(companyId, async (tx) => {
      const groups = await tx.orderVendorGroup.findMany({
        where: { companyId, warehouseId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, orderId: true, status: true, updatedAt: true },
      });
      if (groups.length === 0) return [];

      const orderIds = groups.map((g) => g.orderId);
      const [orders, warehouse, items] = await Promise.all([
        tx.order.findMany({
          where: { id: { in: orderIds }, companyId },
          select: { id: true, orderNumber: true },
        }),
        tx.warehouse.findFirst({
          where: { id: warehouseId, companyId },
          select: { name: true, code: true },
        }),
        tx.orderItem.findMany({
          where: { orderId: { in: orderIds }, companyId, warehouseId },
          select: {
            id: true,
            orderId: true,
            variantId: true,
            nameSnapshot: true,
            quantity: true,
            vendorUnitCostMinor: true,
            options: true,
            // No `price`: a vendor sees their wholesale price, never the store's.
          },
        }),
      ]);
      const orderNumberById = new Map(orders.map((o) => [o.id, Number(o.orderNumber)]));
      const itemsByOrder = new Map<string, typeof items>();
      for (const item of items) {
        const bucket = itemsByOrder.get(item.orderId);
        if (bucket === undefined) itemsByOrder.set(item.orderId, [item]);
        else bucket.push(item);
      }
      const imageByVariant = await this.productImagesByVariant(
        tx,
        companyId,
        items.map((i) => i.variantId),
      );
      const unitPrices = await this.vendorUnitPrices(tx, companyId, items);

      return groups.map(
        (group): OrderVendorGroupView => ({
          id: group.id,
          orderId: group.orderId,
          orderNumber: orderNumberById.get(group.orderId) ?? 0,
          warehouseId,
          warehouseName: warehouse?.name ?? "",
          warehouseCode: warehouse?.code ?? null,
          // The caller IS the vendor here — their own identity is already
          // known to them; this read never needs to resolve/return it.
          vendorMemberId: null,
          vendorName: null,
          status: group.status,
          updatedAt: group.updatedAt.toISOString(),
          items: (itemsByOrder.get(group.orderId) ?? []).map((item) => ({
            id: item.id,
            variantId: item.variantId,
            nameSnapshot: item.nameSnapshot,
            quantity: Number(item.quantity),
            price: unitPrices.get(item.id)?.price ?? 0,
            needsPricing: unitPrices.get(item.id)?.needsPricing ?? true,
            imageUrl: imageByVariant.get(item.variantId) ?? null,
            options: parseItemOptions(item.options),
          })),
        }),
      );
    });
  }

  async findVendorGroupById(
    companyId: string,
    groupId: string,
  ): Promise<{
    readonly id: string;
    readonly orderId: string;
    readonly warehouseId: string;
    readonly status: string;
  } | null> {
    return this.tenantTx(companyId, (tx) =>
      tx.orderVendorGroup.findFirst({
        where: { id: groupId, companyId },
        select: { id: true, orderId: true, warehouseId: true, status: true },
      }),
    );
  }

  async updateVendorGroupStatus(
    actor: WriteActor,
    groupId: string,
    fromStatus: string,
    toStatus: string,
  ): Promise<OrderVendorGroupView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const { count } = await tx.orderVendorGroup.updateMany({
        where: { id: groupId, companyId: actor.companyId, status: fromStatus },
        data: stampForUpdate(actor, {
          status: toStatus,
        }) as Prisma.OrderVendorGroupUncheckedUpdateManyInput,
      });
      if (count === 0) return null;

      const group = await tx.orderVendorGroup.findFirstOrThrow({
        where: { id: groupId },
        select: { orderId: true, warehouseId: true, status: true, updatedAt: true },
      });
      const [order, warehouse, items] = await Promise.all([
        tx.order.findFirst({ where: { id: group.orderId }, select: { orderNumber: true } }),
        tx.warehouse.findFirst({
          where: { id: group.warehouseId },
          select: { name: true, code: true },
        }),
        tx.orderItem.findMany({
          where: {
            orderId: group.orderId,
            companyId: actor.companyId,
            warehouseId: group.warehouseId,
          },
          // No `price`: this view goes back to the vendor (wholesale only).
          select: {
            id: true,
            variantId: true,
            nameSnapshot: true,
            quantity: true,
            vendorUnitCostMinor: true,
            options: true,
          },
        }),
      ]);
      const imageByVariant = await this.productImagesByVariant(
        tx,
        actor.companyId,
        items.map((i) => i.variantId),
      );
      const unitPrices = await this.vendorUnitPrices(tx, actor.companyId, items);

      // Vendor Accounts, Phase 6: append to the Parent Order's own activity
      // log too — reuses the existing GET /orders/{id}/activity endpoint and
      // Activities/Timeline tabs the company already has, so "the company can
      // see the history" (the master spec's audit-trail requirement) needs no
      // new read surface. Never touches Order.status itself.
      await this.addActivity(tx, actor, group.orderId, {
        kind: "vendor_status_changed",
        fromValue: fromStatus,
        toValue: toStatus,
        note: warehouse?.name ?? null,
      });

      return {
        id: groupId,
        orderId: group.orderId,
        orderNumber: order === null ? 0 : Number(order.orderNumber),
        warehouseId: group.warehouseId,
        warehouseName: warehouse?.name ?? "",
        warehouseCode: warehouse?.code ?? null,
        vendorMemberId: null,
        vendorName: null,
        status: group.status,
        updatedAt: group.updatedAt.toISOString(),
        items: items.map((item) => ({
          id: item.id,
          variantId: item.variantId,
          nameSnapshot: item.nameSnapshot,
          quantity: Number(item.quantity),
          price: unitPrices.get(item.id)?.price ?? 0,
          needsPricing: unitPrices.get(item.id)?.needsPricing ?? true,
          imageUrl: imageByVariant.get(item.variantId) ?? null,
          options: parseItemOptions(item.options),
        })),
      };
    });
  }

  // ---- internals: tenant tx + views ----------------------------------------

  private tenantTx<T>(companyId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return fn(tx);
    });
  }

  private toListView(row: OrderListRow): OrderListView {
    return {
      id: row.id,
      orderNumber: Number(row.orderNumber),
      customerId: row.customerId,
      customerName: row.customer.name,
      assigneeId: row.assigneeId,
      status: row.status as OrderStatus,
      followUpState: row.followUpState as OrderListView["followUpState"],
      labelId: row.labelId,
      reasonId: row.reasonId,
      governorateId: row.governorateId,
      warehouseId: row.warehouseId,
      itemCount: row._count.items,
      subtotal: Number(row.subtotal),
      shippingFee: Number(row.shippingFee),
      isGiftWrap: row.isGiftWrap,
      giftWrapFeeMinor: Number(row.giftWrapFeeMinor),
      discount: Number(row.discount),
      total: Number(row.total),
      collectedAmount: Number(row.collectedAmount),
      paymentStatus: row.paymentStatus as OrderListView["paymentStatus"],
      salesChannel: (row.salesChannel ?? null) as OrderListView["salesChannel"],
      createdById: row.createdBy,
      source: orderSource(row.salesChannel, row.createdBy),
      statusChangedAt: row.statusChangedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * The snapshot a new order stores. A caller that knows where the order is
   * going (a storefront webhook) says so; otherwise — a staff-created order —
   * the customer's current default address and name are copied, so every new
   * order is pinned to an address from the moment it exists. The address line
   * is copied as its existing encrypted token: same key, nothing decrypted.
   */
  private async resolveDelivery(
    tx: Tx,
    companyId: string,
    data: CreateOrderInput,
  ): Promise<DeliveryColumns> {
    if (data.delivery !== undefined) return this.deliveryColumns(data.delivery);
    // Sequential, not Promise.all: queries on one interactive transaction must
    // not run concurrently.
    const customer = await tx.customer.findFirst({
      where: { id: data.customerId, companyId },
      select: { name: true },
    });
    const address = await tx.customerAddress.findFirst({
      where: { customerId: data.customerId, companyId, isActive: true, isDefault: true },
      select: { lineEncrypted: true, landmark: true, rawCity: true, rawState: true },
    });
    return {
      deliveryName: customer?.name ?? null,
      deliveryLineEncrypted: address?.lineEncrypted ?? null,
      deliveryLandmark: address?.landmark ?? null,
      deliveryRawCity: address?.rawCity ?? null,
      deliveryRawState: address?.rawState ?? null,
      deliveryPhoneEncrypted: null,
    };
  }

  /** Order columns for a delivery snapshot; the line is encrypted here, never stored plaintext. */
  private deliveryColumns(input: DeliverySnapshotInput): DeliveryColumns {
    const text = (value: string | null | undefined): string | null => {
      const trimmed = value?.trim();
      return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
    };
    const line = text(input.line);
    const phone = text(input.phone);
    return {
      deliveryName: text(input.name),
      deliveryLineEncrypted: line === null ? null : encrypt(line, this.config.encryption.key),
      deliveryLandmark: text(input.landmark),
      deliveryRawCity: text(input.rawCity),
      deliveryRawState: text(input.rawState),
      deliveryPhoneEncrypted: phone === null ? null : encrypt(phone, this.config.encryption.key),
    };
  }

  /**
   * The decrypted snapshot, or null when the order has none. Values are read
   * through `?? null` because some rows reach this without the columns
   * selected at all (older fixtures), and an absent column means "no snapshot".
   */
  private toDeliveryView(row: Partial<DeliveryColumns>): DeliverySnapshotView | null {
    const name = row.deliveryName ?? null;
    const token = row.deliveryLineEncrypted ?? null;
    const landmark = row.deliveryLandmark ?? null;
    const rawCity = row.deliveryRawCity ?? null;
    const rawState = row.deliveryRawState ?? null;
    const phoneToken = row.deliveryPhoneEncrypted ?? null;
    if (
      name === null &&
      token === null &&
      landmark === null &&
      rawCity === null &&
      rawState === null &&
      phoneToken === null
    ) {
      return null;
    }
    const open = (value: string | null): string | null => {
      if (value === null) return null;
      try {
        return decrypt(value, this.config.encryption.key);
      } catch {
        // A token under a since-rotated key: show nothing rather than fail the
        // whole order read over one field.
        return null;
      }
    };
    return { name, phone: open(phoneToken), line: open(token), landmark, rawCity, rawState };
  }

  private toDetailView(row: OrderDetailRow): OrderView {
    return {
      ...this.toListView(row),
      notes: row.notes,
      giftWrapType: row.giftWrapType ?? null,
      coupons: parseCoupons(row.coupons),
      items: row.items.map((i) => this.toItemView(i)),
      delivery: this.toDeliveryView(row),
    };
  }

  private toItemView(row: {
    id: string;
    variantId: string;
    warehouseId: string | null;
    nameSnapshot: string;
    quantity: bigint;
    price: bigint;
    costSnapshot: bigint;
    options?: unknown;
    variant: { isPlaceholder: boolean };
  }): OrderItemView {
    return {
      id: row.id,
      variantId: row.variantId,
      warehouseId: row.warehouseId,
      nameSnapshot: row.nameSnapshot,
      quantity: Number(row.quantity),
      price: Number(row.price),
      costSnapshot: Number(row.costSnapshot),
      isPlaceholder: row.variant.isPlaceholder,
      options: parseItemOptions(row.options),
    };
  }

  private toActivityView(row: {
    id: string;
    kind: string;
    fromValue: string | null;
    toValue: string | null;
    note: string | null;
    actorId: string | null;
    createdAt: Date;
  }): OrderActivityView {
    return {
      id: row.id,
      kind: row.kind,
      fromValue: row.fromValue,
      toValue: row.toValue,
      note: row.note,
      actorId: row.actorId,
      createdAt: row.createdAt.toISOString(),
    };
  }

  // ---- internals: numbers, items, money ------------------------------------

  /** Atomically issue the next per-company order number (race-safe upsert). */
  private async issueNumber(tx: Tx, companyId: string): Promise<bigint> {
    const rows = await tx.$queryRaw<{ next_number: bigint }[]>`
      INSERT INTO public.order_sequences (company_id, next_number)
      VALUES (${companyId}::uuid, 2)
      ON CONFLICT (company_id)
      DO UPDATE SET next_number = public.order_sequences.next_number + 1, updated_at = now()
      RETURNING next_number`;
    // The row we just wrote holds the NEXT number; the one we use is one less.
    return rows[0]!.next_number - 1n;
  }

  private async resolveItems(
    tx: Tx,
    companyId: string,
    items: readonly CreateOrderItemInput[],
  ): Promise<ResolvedLine[]> {
    const lines: ResolvedLine[] = [];
    for (const item of items) {
      if (item.quantity <= 0) throw new InvalidAmountError("quantity");
      if (item.price < 0) throw new InvalidAmountError("price");
      const variant = await tx.productVariant.findFirst({
        where: { id: item.variantId, companyId, isActive: true },
        select: { id: true, name: true, averageCost: true, product: { select: { name: true } } },
      });
      if (variant === null) throw new ReferenceNotFoundError("variantId");
      if (item.warehouseId !== undefined && item.warehouseId !== null) {
        await this.assertWarehouse(tx, companyId, item.warehouseId, "items.warehouseId");
      }
      lines.push({
        variantId: variant.id,
        nameSnapshot: `${variant.product.name} — ${variant.name}`,
        quantity: item.quantity,
        price: item.price,
        costSnapshot: Number(variant.averageCost),
        warehouseId: item.warehouseId ?? null,
        ...(item.options === undefined ? {} : { options: item.options }),
      });
    }
    return lines;
  }

  private async insertItems(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
    lines: readonly ResolvedLine[],
  ): Promise<void> {
    for (const line of lines) {
      await tx.orderItem.create({
        data: stampForCreate(actor, {
          orderId,
          variantId: line.variantId,
          warehouseId: line.warehouseId,
          nameSnapshot: line.nameSnapshot,
          quantity: BigInt(line.quantity),
          price: BigInt(line.price),
          costSnapshot: BigInt(line.costSnapshot),
          ...(line.options === undefined ? {} : { options: line.options.map((o) => ({ ...o })) }),
        }) as Prisma.OrderItemUncheckedCreateInput,
      });
    }
  }

  private computeMoney(
    lines: readonly ResolvedLine[],
    shippingFee: number,
    discount: number,
    giftWrapFeeMinor = 0,
  ): {
    subtotal: number;
    shippingFee: number;
    discount: number;
    giftWrapFeeMinor: number;
    total: number;
  } {
    if (shippingFee < 0) throw new InvalidAmountError("shippingFee");
    if (discount < 0) throw new InvalidAmountError("discount");
    if (giftWrapFeeMinor < 0) throw new InvalidAmountError("giftWrapFeeMinor");
    const subtotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
    const total = subtotal + shippingFee + giftWrapFeeMinor - discount;
    if (total < 0) throw new InvalidAmountError("discount");
    return { subtotal, shippingFee, discount, giftWrapFeeMinor, total };
  }

  // ---- internals: stock side effects (decision D2) -------------------------

  /**
   * Run the stock side effect of a transition, feature-gated by the caller
   * (`applyStock`). Reuses the EPIC-9 `SELECT … FOR UPDATE` level lock so
   * concurrent stock writes serialize instead of oversell.
   */
  private async applyStockEffect(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
    orderWarehouseId: string | null,
  ): Promise<void> {
    const effect = stockEffectOf(from, to);
    if (effect === "none") return;

    if (effect === "reserve") {
      const fallbackWarehouseId =
        orderWarehouseId ?? (await this.defaultWarehouse(tx, actor.companyId));
      const items = await tx.orderItem.findMany({
        where: { orderId, companyId: actor.companyId },
        select: { variantId: true, quantity: true, warehouseId: true },
      });

      // Storefront multi-vendor routing (D8): a line's own warehouseId wins
      // over the order's; every manual/CSV/bulk order has none on any line,
      // so every item resolves to the same fallbackWarehouseId exactly as
      // before this feature existed.
      const resolved = items.map((item) => ({
        variantId: item.variantId,
        quantity: Number(item.quantity),
        warehouseId: item.warehouseId ?? fallbackWarehouseId,
      }));

      // Aggregate by (warehouse, variant) — an order can list the same
      // variant across multiple lines (possibly at different warehouses via
      // multi-vendor routing), and availability must be checked against the
      // *total* quantity demanded per warehouse, not each line in isolation.
      interface DemandGroup {
        readonly warehouseId: string;
        readonly variantId: string;
        readonly quantity: number;
      }
      const demand = new Map<string, DemandGroup>();
      for (const item of resolved) {
        const key = `${item.warehouseId}::${item.variantId}`;
        const existing = demand.get(key);
        demand.set(key, {
          warehouseId: item.warehouseId,
          variantId: item.variantId,
          quantity: (existing?.quantity ?? 0) + item.quantity,
        });
      }

      // Check pass: lock every level up front and collect *all* shortages
      // (not just the first) so the caller can surface a complete picture.
      // Nothing is written yet — a shortage anywhere aborts the whole
      // transition atomically, same guarantee as the single-warehouse path.
      const levels = new Map<string, { id: string; onHand: number; committed: number }>();
      const shortages: InsufficientStockError["shortages"] = [];
      for (const [key, group] of demand) {
        const level = await this.lockLevel(tx, actor, group.warehouseId, group.variantId);
        levels.set(key, level);
        const allowOversell = await this.variantOversell(tx, actor.companyId, group.variantId);
        const available = level.onHand - level.committed;
        if (!allowOversell && group.quantity > available) {
          const variant = await tx.productVariant.findFirst({
            where: { id: group.variantId },
            select: { name: true, product: { select: { name: true } } },
          });
          shortages.push({
            variantId: group.variantId,
            variantName: variant?.name ?? group.variantId,
            productName: variant?.product.name ?? "",
            requested: group.quantity,
            available: Math.max(available, 0),
          });
        }
      }
      if (shortages.length > 0) throw new InsufficientStockError(shortages);

      // Apply pass: every group cleared the check, so commit one reservation
      // per original line, each at its own resolved warehouse.
      for (const item of resolved) {
        const key = `${item.warehouseId}::${item.variantId}`;
        const level = levels.get(key)!;
        await tx.inventoryStock.updateMany({
          where: { id: level.id },
          data: stampForUpdate(actor, {
            committed: { increment: BigInt(item.quantity) },
          }) as Prisma.InventoryStockUncheckedUpdateManyInput,
        });
        await tx.stockReservation.create({
          data: stampForCreate(actor, {
            warehouseId: item.warehouseId,
            variantId: item.variantId,
            quantity: BigInt(item.quantity),
            orderId,
            status: "active",
          }) as Prisma.StockReservationUncheckedCreateInput,
        });
      }
      return;
    }

    // ship / release both consume the order's active reservations.
    const reservations = await tx.stockReservation.findMany({
      where: { orderId, companyId: actor.companyId, status: "active" },
      select: { id: true, warehouseId: true, variantId: true, quantity: true },
    });
    for (const res of reservations) {
      const qty = Number(res.quantity);
      const level = await this.lockLevel(tx, actor, res.warehouseId, res.variantId);
      const release = Math.min(qty, level.committed);
      // Shipping never fails on stock: the on-hand decrement is clamped to what
      // the level actually holds, so a level that is short (or already at zero)
      // simply lands on zero instead of tripping the `on_hand >= 0` CHECK and
      // aborting the whole transition. Stock is a record of what left the
      // shelf, not a gate on marking an order shipped.
      const shipped = Math.min(release, level.onHand);
      await tx.inventoryStock.updateMany({
        where: { id: level.id },
        data: stampForUpdate(actor, {
          committed: { increment: BigInt(-release) },
          // `ship` also removes the units from on-hand; `release` leaves on-hand.
          ...(effect === "ship" ? { onHand: { increment: BigInt(-shipped) } } : {}),
        }) as Prisma.InventoryStockUncheckedUpdateManyInput,
      });
      await tx.stockReservation.updateMany({
        where: { id: res.id },
        data: stampForUpdate(actor, {
          status: "released",
          releasedAt: new Date(),
        }) as Prisma.StockReservationUncheckedUpdateManyInput,
      });
    }
  }

  private async lockLevel(
    tx: Tx,
    actor: WriteActor,
    warehouseId: string,
    variantId: string,
  ): Promise<{ id: string; onHand: number; committed: number }> {
    try {
      await tx.inventoryStock.upsert({
        where: { warehouseId_variantId: { warehouseId, variantId } },
        create: stampForCreate(actor, {
          warehouseId,
          variantId,
        }) as Prisma.InventoryStockUncheckedCreateInput,
        update: {},
        select: { id: true },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
        throw error;
      }
    }
    const rows = await tx.$queryRaw<{ id: string; on_hand: bigint; committed: bigint }[]>`
      SELECT id, on_hand, committed
        FROM public.inventory_stock
       WHERE warehouse_id = ${warehouseId}::uuid AND variant_id = ${variantId}::uuid
       FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new ReferenceNotFoundError("variantId");
    return { id: row.id, onHand: Number(row.on_hand), committed: Number(row.committed) };
  }

  private async defaultWarehouse(tx: Tx, companyId: string): Promise<string> {
    const preferred = await tx.warehouse.findFirst({
      where: { companyId, isActive: true, isDefault: true },
      select: { id: true },
    });
    if (preferred !== null) return preferred.id;
    const any = await tx.warehouse.findMany({
      where: { companyId, isActive: true },
      select: { id: true },
      take: 2,
    });
    if (any.length === 1) return any[0]!.id;
    // No default and not exactly one → the caller must set a default warehouse.
    throw new ReferenceNotFoundError("warehouseId");
  }

  private async variantOversell(tx: Tx, companyId: string, variantId: string): Promise<boolean> {
    const found = await tx.productVariant.findFirst({
      where: { id: variantId, companyId },
      select: { product: { select: { allowOversell: true } } },
    });
    return found?.product.allowOversell ?? false;
  }

  // ---- internals: references, kpis, activity, idempotency ------------------

  private async assertCustomer(tx: Tx, companyId: string, customerId: string): Promise<void> {
    const found = await tx.customer.findFirst({
      where: { id: customerId, companyId },
      select: { id: true },
    });
    if (found === null) throw new ReferenceNotFoundError("customerId");
  }

  private async assertReferences(
    tx: Tx,
    companyId: string,
    data: {
      labelId?: string | null;
      reasonId?: string | null;
      governorateId?: string | null;
      assigneeId?: string | null;
      warehouseId?: string | null;
    },
  ): Promise<void> {
    if (data.labelId !== undefined && data.labelId !== null) {
      const found = await tx.orderLabel.findFirst({
        where: { id: data.labelId, companyId },
        select: { id: true },
      });
      if (found === null) throw new ReferenceNotFoundError("labelId");
    }
    if (data.reasonId !== undefined && data.reasonId !== null) {
      const found = await tx.orderReason.findFirst({
        where: { id: data.reasonId, companyId },
        select: { id: true },
      });
      if (found === null) throw new ReferenceNotFoundError("reasonId");
    }
    if (data.governorateId !== undefined && data.governorateId !== null) {
      // Governorates are global reference data (no companyId column) — shared across tenants by design.
      const found = await tx.governorate.findFirst({
        where: { id: data.governorateId },
        select: { id: true },
      });
      if (found === null) throw new ReferenceNotFoundError("governorateId");
    }
    if (data.warehouseId !== undefined && data.warehouseId !== null) {
      await this.assertWarehouse(tx, companyId, data.warehouseId);
    }
  }

  private async assertWarehouse(
    tx: Tx,
    companyId: string,
    id: string,
    field = "warehouseId",
  ): Promise<void> {
    const found = await tx.warehouse.findFirst({
      where: { id, companyId, isActive: true },
      select: { id: true },
    });
    if (found === null) throw new ReferenceNotFoundError(field);
  }

  private async assertAssignee(tx: Tx, companyId: string, userId: string): Promise<void> {
    const found = await tx.companyMember.findFirst({
      where: { companyId, userId, status: "active" },
      select: { id: true },
    });
    if (found === null) throw new ReferenceNotFoundError("assigneeId");
  }

  private async assertCancelReason(
    tx: Tx,
    companyId: string,
    reasonId: string | null | undefined,
  ): Promise<void> {
    if (reasonId === null || reasonId === undefined) throw new ReasonRequiredError();
    const found = await tx.orderReason.findFirst({
      where: { id: reasonId, companyId, kind: { in: ["cancel", "cancellation"] } },
      select: { id: true },
    });
    if (found === null) throw new ReasonRequiredError();
  }

  /**
   * Recompute the customer's derived KPIs from its own orders, in this same
   * transaction (decision D3). `total_spent` is the COD money collected across
   * non-cancelled orders; `orders_count` and `last_order_at` follow suit.
   */
  private async recomputeCustomerKpis(
    tx: Tx,
    companyId: string,
    customerId: string,
  ): Promise<void> {
    const stats = await tx.order.aggregate({
      // Neither a cancelled nor a `test` order is something the customer bought.
      where: { companyId, customerId, status: { notIn: ["cancelled", "test"] } },
      _count: { _all: true },
      _sum: { collectedAmount: true },
      _max: { createdAt: true },
    });
    await tx.customer.updateMany({
      where: { id: customerId, companyId },
      data: {
        ordersCount: stats._count._all,
        totalSpent: stats._sum.collectedAmount ?? 0n,
        lastOrderAt: stats._max.createdAt ?? null,
      } as Prisma.CustomerUncheckedUpdateManyInput,
    });
  }

  private async addActivity(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
    entry: {
      kind: string;
      fromValue?: string | null;
      toValue?: string | null;
      note?: string | null;
    },
  ): Promise<void> {
    await tx.orderActivity.create({
      data: {
        companyId: actor.companyId,
        orderId,
        kind: entry.kind,
        fromValue: entry.fromValue ?? null,
        toValue: entry.toValue ?? null,
        note: entry.note ?? null,
        actorId: actor.actorId,
      } as Prisma.OrderActivityUncheckedCreateInput,
    });
  }

  private async findByIdempotencyKey(
    tx: Tx,
    companyId: string,
    key: string | null | undefined,
  ): Promise<OrderDetailRow | null> {
    if (key === null || key === undefined) return null;
    return tx.order.findFirst({
      where: { companyId, idempotencyKey: key },
      select: ORDER_DETAIL_SELECT,
    });
  }

  private async replayOnKeyConflict(
    tx: Tx,
    companyId: string,
    key: string | null | undefined,
    error: unknown,
  ): Promise<OrderDetailRow | null> {
    if (key === null || key === undefined) return null;
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
      return null;
    }
    if (!String(error.meta?.["target"] ?? "").includes("idempotency")) return null;
    return this.findByIdempotencyKey(tx, companyId, key);
  }

  // ---- internals: cursors + error mapping ----------------------------------

  private buildWhere(
    companyId: string,
    query: ParsedOrderListQuery,
    cursor: DecodedCursor | null,
    includeStatus: boolean,
  ): Prisma.OrderWhereInput {
    const where: Prisma.OrderWhereInput = { companyId };
    if (includeStatus && query.status !== undefined) where.status = query.status;
    if (query.followUpState !== undefined) where.followUpState = query.followUpState;
    if (query.assigneeId !== undefined) where.assigneeId = query.assigneeId;
    if (query.customerId !== undefined) where.customerId = query.customerId;
    if (query.labelId !== undefined) where.labelId = query.labelId;
    if (query.reasonId !== undefined) where.reasonId = query.reasonId;
    if (query.governorateId !== undefined) where.governorateId = query.governorateId;
    if (query.createdAtFrom !== undefined || query.createdAtTo !== undefined) {
      where.createdAt = {
        ...(query.createdAtFrom !== undefined ? { gte: new Date(query.createdAtFrom) } : {}),
        ...(query.createdAtTo !== undefined ? { lte: new Date(query.createdAtTo) } : {}),
      };
    }
    if (query.search !== undefined) {
      if (query.search.kind === "number") {
        where.orderNumber = BigInt(query.search.value);
      } else {
        where.customer = { name: { contains: query.search.term, mode: "insensitive" } };
      }
    }
    if (cursor !== null) where.AND = [this.keysetPredicate(query, cursor)];
    return where;
  }

  private keysetPredicate(
    query: ParsedOrderListQuery,
    cursor: DecodedCursor,
  ): Prisma.OrderWhereInput {
    const primary = query.sort.field;
    const op = query.sort.dir === "asc" ? "gt" : "lt";
    return {
      OR: [
        { [primary]: { [op]: new Date(cursor.p) } },
        { AND: [{ [primary]: new Date(cursor.p) }, { id: { [op]: cursor.t } }] },
      ],
    } as Prisma.OrderWhereInput;
  }

  private toCursor(query: ParsedOrderListQuery, view: OrderListView): CursorValues {
    const p = query.sort.field === "createdAt" ? view.createdAt : view.updatedAt;
    return { p, t: view.id };
  }

  /**
   * Decode a keyset cursor. Both whitelisted order sorts (`createdAt`,
   * `updatedAt`) and the activity cursor use a timestamp primary + id
   * tie-breaker, so one decoder serves them all.
   */
  private decode(raw: string | undefined): DecodedCursor | null {
    if (raw === undefined) return null;
    try {
      const decoded = decodeCursor(raw);
      const p = decoded["p"];
      const t = decoded["t"];
      if (typeof p !== "string" || typeof t !== "string") throw new InvalidListCursorError();
      if (Number.isNaN(Date.parse(p))) throw new InvalidListCursorError();
      return { p, t };
    } catch (error) {
      if (error instanceof InvalidCursorError) throw new InvalidListCursorError();
      throw error;
    }
  }

  private toBulkError(error: unknown): { code: string; message: string } {
    if (error instanceof IllegalTransitionError)
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    if (error instanceof ReasonRequiredError)
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    if (error instanceof InsufficientStockError)
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    if (error instanceof ReferenceNotFoundError)
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    return { code: "INTERNAL", message: "The order could not be updated." };
  }

  private mapWriteError(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String(error.meta?.["target"] ?? "");
      if (target.includes("idempotency")) return new DuplicateOrderError("idempotencyKey");
    }
    return error;
  }
}

/** A resolved order line: the variant plus its frozen snapshot values. */
interface ResolvedLine {
  readonly variantId: string;
  readonly nameSnapshot: string;
  readonly quantity: number;
  readonly price: number;
  readonly costSnapshot: number;
  readonly warehouseId: string | null;
  readonly options?: readonly OrderItemOption[];
}
