import { getConfig } from "@cadeau/config";
import { describe, expect, it, vi } from "vitest";
import { encodeCursor, Prisma, type PrismaClient } from "@cadeau/database";
import {
  IllegalTransitionError,
  InsufficientStockError,
  OrderItemsLockedError,
  PaymentStatusMismatchError,
  ReasonRequiredError,
  OrderHasDependentsError,
  OrderNotTestError,
  SameVendorTransferError,
  TransferNotAllowedError,
  TransferPriceRequiredError,
} from "../domain/orders.errors";
import { orderSource, OrdersRepository } from "./orders.repository";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const ACTOR = "22222222-2222-2222-2222-222222222222";
const CUSTOMER = "44444444-4444-4444-4444-444444444444";
const DATE = new Date("2026-01-02T03:04:05.000Z");

const actor = { companyId: COMPANY, actorId: ACTOR };

function detailRow(extra: Record<string, unknown> = {}) {
  return {
    id: "o1",
    orderNumber: 1042n,
    customerId: CUSTOMER,
    assigneeId: null,
    status: "new",
    followUpState: "none",
    labelId: null,
    reasonId: null,
    governorateId: null,
    warehouseId: null,
    subtotal: 30000n,
    shippingFee: 5000n,
    isGiftWrap: false,
    giftWrapFeeMinor: 0n,
    discount: 0n,
    total: 35000n,
    collectedAmount: 0n,
    paymentStatus: "unpaid",
    statusChangedAt: DATE,
    createdAt: DATE,
    updatedAt: DATE,
    customer: { name: "Sara" },
    _count: { items: 1 },
    notes: null,
    items: [
      {
        id: "i1",
        variantId: "v1",
        nameSnapshot: "T — L",
        quantity: 2n,
        price: 15000n,
        costSnapshot: 8000n,
        variant: { isPlaceholder: false },
      },
    ],
    ...extra,
  };
}

function makeRepo() {
  // Configurable state for the FOR UPDATE order lock and the stock level.
  const lock = {
    status: "new",
    missing: false,
    warehouseId: null as string | null,
    total: 100000n,
    collectedAmount: 100000n,
  };
  const level = { onHand: 10n, committed: 0n };
  const models = {
    order: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      findFirstOrThrow: vi.fn().mockResolvedValue(detailRow()),
      create: vi.fn().mockResolvedValue({ id: "o1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      delete: vi.fn().mockResolvedValue({ id: "o1" }),
      groupBy: vi.fn().mockResolvedValue([{ status: "new", _count: { _all: 3 } }]),
      aggregate: vi.fn().mockResolvedValue({
        _count: { _all: 1 },
        _sum: { collectedAmount: 0n },
        _max: { createdAt: DATE },
      }),
    },
    orderItem: {
      create: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([{ variantId: "v1", quantity: 2n }]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    orderActivity: {
      create: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    orderVendorGroup: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      findFirstOrThrow: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    customer: {
      findFirst: vi.fn().mockResolvedValue({ id: CUSTOMER }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    productVariant: {
      findFirst: vi.fn().mockResolvedValue({
        id: "v1",
        name: "L",
        averageCost: 8000n,
        product: { name: "T", allowOversell: false },
      }),
      // Vendor Accounts, Phase 7: resolves each item's product image. Empty
      // by default (every item's imageUrl falls back to null) — tests that
      // care about a real image override this per-call.
      findMany: vi.fn().mockResolvedValue([]),
    },
    orderLabel: { findFirst: vi.fn().mockResolvedValue({ id: "l1" }) },
    // A create with no explicit delivery copies the customer's default address
    // onto the order (2026-09-13). None by default; tests override per call.
    customerAddress: { findFirst: vi.fn().mockResolvedValue(null) },
    orderReason: { findFirst: vi.fn().mockResolvedValue({ id: "r1" }) },
    governorate: { findFirst: vi.fn().mockResolvedValue({ id: "g1" }) },
    companyMember: {
      findFirst: vi.fn().mockResolvedValue({ id: "m1" }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    warehouse: {
      findFirst: vi.fn().mockResolvedValue({ id: "w1" }),
      findMany: vi.fn().mockResolvedValue([{ id: "w1" }]),
    },
    inventoryStock: {
      upsert: vi.fn().mockResolvedValue({ id: "lvl1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    stockReservation: {
      create: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi
        .fn()
        .mockResolvedValue([{ id: "res1", warehouseId: "w1", variantId: "v1", quantity: 2n }]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    vendorLedgerEntry: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    // What may still point at an order a delete must not orphan.
    shipment: { count: vi.fn().mockResolvedValue(0) },
    invoice: { count: vi.fn().mockResolvedValue(0) },
    refund: { count: vi.fn().mockResolvedValue(0) },
  };
  const queryRaw = vi.fn((strings: TemplateStringsArray) => {
    const sql = strings.join(" ");
    if (sql.includes("order_sequences")) return Promise.resolve([{ next_number: 2n }]);
    if (sql.includes("FROM public.orders")) {
      return Promise.resolve(
        lock.missing
          ? []
          : [
              {
                id: "o1",
                status: lock.status,
                customer_id: CUSTOMER,
                warehouse_id: lock.warehouseId,
                order_number: 1042n,
                total: lock.total,
                collected_amount: lock.collectedAmount,
              },
            ],
      );
    }
    if (sql.includes("inventory_stock")) {
      return Promise.resolve([{ id: "lvl1", on_hand: level.onHand, committed: level.committed }]);
    }
    return Promise.resolve([]);
  });
  const txHost = { $queryRaw: queryRaw, ...models };
  const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(txHost)) };
  const repo = new OrdersRepository(prisma as unknown as PrismaClient, getConfig() as never);
  return { repo, models, queryRaw, lock, level };
}

const CREATE = {
  customerId: CUSTOMER,
  items: [{ variantId: "v1", quantity: 2, price: 15000 }],
  shippingFee: 5000,
};

describe("orderSource (who entered the order)", () => {
  it("marks a storefront-synced order as storefront, whoever created_by names", () => {
    expect(orderSource("storefront", "admin-who-connected-the-shop")).toBe("storefront");
  });
  it("marks an order keyed in by a team member as staff — form, CSV or paste alike", () => {
    expect(orderSource(null, "u1")).toBe("staff");
    expect(orderSource("whatsapp", "u1")).toBe("staff");
  });
  it("marks an old order with no creator recorded as unknown", () => {
    expect(orderSource(null, null)).toBe("unknown");
  });
});

describe("OrdersRepository — recordStorefrontCancelHeld", () => {
  const actor = { companyId: COMPANY, actorId: "u1" };

  it("writes one activity under the order lock and says it was the first", async () => {
    const { repo, models, queryRaw } = makeRepo();
    expect(await repo.recordStorefrontCancelHeld(actor, "o1")).toBe(true);
    expect(queryRaw.mock.calls.some(([sql]) => sql.join(" ").includes("FOR UPDATE"))).toBe(true);
    expect(models.orderActivity.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ orderId: "o1", kind: "storefront_cancel_held" }),
    });
  });

  it("writes nothing when it is already recorded", async () => {
    const { repo, models } = makeRepo();
    models.orderActivity.findFirst.mockResolvedValueOnce({ id: "a1" });
    expect(await repo.recordStorefrontCancelHeld(actor, "o1")).toBe(false);
    expect(models.orderActivity.create).not.toHaveBeenCalled();
  });
});

describe("OrdersRepository — creatorNames", () => {
  it("names each member by full name, falling back to email, in one tenant read", async () => {
    const { repo, models } = makeRepo();
    models.companyMember.findMany.mockResolvedValueOnce([
      { userId: "u1", user: { fullName: "Mona Adel", email: "mona@x.test" } },
      { userId: "u2", user: { fullName: "  ", email: "omar@x.test" } },
      { userId: "u3", user: { fullName: null, email: "nour@x.test" } },
    ]);
    expect(await repo.creatorNames(COMPANY, ["u1", "u2", "u3", "gone"])).toEqual({
      u1: "Mona Adel",
      u2: "omar@x.test",
      u3: "nour@x.test",
    });
    expect(models.companyMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: COMPANY, userId: { in: ["u1", "u2", "u3", "gone"] } },
      }),
    );
  });

  it("skips the read entirely for no ids", async () => {
    const { repo, models } = makeRepo();
    expect(await repo.creatorNames(COMPANY, [])).toEqual({});
    expect(models.companyMember.findMany).not.toHaveBeenCalled();
  });
});

describe("OrdersRepository — deleteTestOrder", () => {
  it("locks the order, deletes it, and recomputes the customer's KPIs", async () => {
    const { repo, models, queryRaw, lock } = makeRepo();
    lock.status = "test";
    expect(await repo.deleteTestOrder(actor, "o1")).toBe(true);
    const lockSql = queryRaw.mock.calls
      .map(([s]) => (s as TemplateStringsArray).join(" "))
      .find((sql) => sql.includes("FROM public.orders"));
    expect(lockSql).toContain("FOR UPDATE");
    expect(models.order.delete).toHaveBeenCalledWith({ where: { id: "o1" } });
    expect(models.customer.updateMany).toHaveBeenCalled();
  });

  it("returns false for an order not in this company", async () => {
    const { repo, models, lock } = makeRepo();
    lock.missing = true;
    expect(await repo.deleteTestOrder(actor, "o1")).toBe(false);
    expect(models.order.delete).not.toHaveBeenCalled();
  });

  it("refuses any order that is not a test — re-checked under the lock", async () => {
    const { repo, models, lock } = makeRepo();
    lock.status = "cancelled";
    await expect(repo.deleteTestOrder(actor, "o1")).rejects.toBeInstanceOf(OrderNotTestError);
    expect(models.order.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["shipment", "shipment"],
    ["invoice", "invoice"],
    ["refund", "refund"],
    ["vendorLedgerEntry", "vendor_ledger"],
  ] as const)(
    "refuses while a %s still points at it, naming what blocks",
    async (model, blocker) => {
      const { repo, models, lock } = makeRepo();
      lock.status = "test";
      (models[model] as { count: ReturnType<typeof vi.fn> }).count.mockResolvedValueOnce(1);
      const error = await repo.deleteTestOrder(actor, "o1").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OrderHasDependentsError);
      expect((error as OrderHasDependentsError).blocker).toBe(blocker);
      expect(models.order.delete).not.toHaveBeenCalled();
    },
  );
});

describe("OrdersRepository — create", () => {
  it("issues a per-company number, freezes the cost snapshot, and computes money", async () => {
    const { repo, models, queryRaw } = makeRepo();
    const { order } = await repo.create(actor, CREATE);

    // Number issued from the sequence (next=2 ⇒ used 1042 from detailRow, issued value = 1).
    expect(queryRaw).toHaveBeenCalled();
    const orderData = models.order.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(orderData["orderNumber"]).toBe(1n);
    expect(orderData["subtotal"]).toBe(30000n); // 2 × 15000
    expect(orderData["total"]).toBe(35000n); // + 5000 shipping

    // The line freezes the variant's averageCost as the COGS snapshot.
    const itemData = models.orderItem.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(itemData["costSnapshot"]).toBe(8000n);

    // KPIs recomputed for the customer in the same transaction — never
    // counting a cancelled or a test order.
    expect(models.customer.updateMany).toHaveBeenCalled();
    expect(models.order.aggregate.mock.calls[0]![0].where.status).toEqual({
      notIn: ["cancelled", "test"],
    });
    expect(order.id).toBe("o1");
  });

  it("rejects an empty order", async () => {
    const { repo } = makeRepo();
    await expect(repo.create(actor, { customerId: CUSTOMER, items: [] })).rejects.toBeInstanceOf(
      Error,
    );
  });

  it("replays an existing idempotency key without writing", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(detailRow());
    const result = await repo.create(actor, { ...CREATE, idempotencyKey: "k1" });
    expect(result.replayed).toBe(true);
    expect(models.order.create).not.toHaveBeenCalled();
  });

  it("rejects a missing variant reference", async () => {
    const { repo, models } = makeRepo();
    models.productVariant.findFirst.mockResolvedValueOnce(null);
    await expect(repo.create(actor, CREATE)).rejects.toMatchObject({ field: "variantId" });
  });

  it("persists warehouseId, collectedAmount and paymentStatus when supplied", async () => {
    const { repo, models } = makeRepo();
    await repo.create(actor, {
      ...CREATE,
      warehouseId: "w1",
      collectedAmount: 35000,
      paymentStatus: "paid",
    });
    const orderData = models.order.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(orderData["warehouseId"]).toBe("w1");
    expect(orderData["collectedAmount"]).toBe(35000n);
    expect(orderData["paymentStatus"]).toBe("paid");
  });

  it("defaults collectedAmount to 0 and paymentStatus to unpaid when omitted", async () => {
    const { repo, models } = makeRepo();
    await repo.create(actor, CREATE);
    const orderData = models.order.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(orderData["warehouseId"]).toBeNull();
    expect(orderData["collectedAmount"]).toBe(0n);
    expect(orderData["paymentStatus"]).toBe("unpaid");
  });

  it.each([
    ["paid", 100],
    ["unpaid", 100],
    ["partial", 0],
    ["partial", 35000],
  ] as const)(
    "rejects paymentStatus %s with an inconsistent collectedAmount %d",
    async (paymentStatus, collectedAmount) => {
      const { repo } = makeRepo();
      await expect(
        repo.create(actor, { ...CREATE, paymentStatus, collectedAmount }),
      ).rejects.toBeInstanceOf(PaymentStatusMismatchError);
    },
  );

  it("rejects a collectedAmount greater than the order total", async () => {
    const { repo } = makeRepo();
    await expect(repo.create(actor, { ...CREATE, collectedAmount: 99999 })).rejects.toMatchObject({
      field: "collectedAmount",
    });
  });

  it("rejects an unknown warehouseId", async () => {
    const { repo, models } = makeRepo();
    models.warehouse.findFirst.mockResolvedValueOnce(null);
    await expect(repo.create(actor, { ...CREATE, warehouseId: "ghost" })).rejects.toMatchObject({
      field: "warehouseId",
    });
  });
});

describe("OrdersRepository — transition", () => {
  it("reserves stock on new → processing (feature applied)", async () => {
    const { repo, models } = makeRepo();
    const change = await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });
    expect(change?.fromStatus).toBe("new");
    expect(change?.toStatus).toBe("processing");
    // committed rose and a reservation was written against the order.
    expect(models.inventoryStock.updateMany).toHaveBeenCalled();
    const resData = models.stockReservation.create.mock.calls[0]![0].data as Record<
      string,
      unknown
    >;
    expect(resData["orderId"]).toBe("o1");
    expect(resData["quantity"]).toBe(2n);
    // Activity + KPI recompute happened.
    expect(models.orderActivity.create).toHaveBeenCalled();
    expect(models.customer.updateMany).toHaveBeenCalled();
  });

  it("releases the reservation (no on-hand change) on a pre-ship cancel", async () => {
    const { repo, models, lock, level } = makeRepo();
    lock.status = "processing";
    level.committed = 2n;
    await repo.transition(actor, "o1", {
      toStatus: "cancelled",
      applyStock: true,
      reasonId: "r1",
    });
    const update = models.inventoryStock.updateMany.mock.calls[0]![0].data as Record<
      string,
      unknown
    >;
    expect(update["committed"]).toEqual({ increment: -2n });
    expect(update["onHand"]).toBeUndefined(); // release leaves on-hand alone
  });

  it("skips stock when the feature is not applied", async () => {
    const { repo, models } = makeRepo();
    await repo.transition(actor, "o1", { toStatus: "processing", applyStock: false });
    expect(models.stockReservation.create).not.toHaveBeenCalled();
    expect(models.inventoryStock.updateMany).not.toHaveBeenCalled();
  });

  it("decrements on-hand and releases the reservation on ship", async () => {
    const { repo, models, lock, level } = makeRepo();
    lock.status = "ready";
    level.committed = 2n; // the order's reservation is live
    await repo.transition(actor, "o1", { toStatus: "shipped", applyStock: true });
    const update = models.inventoryStock.updateMany.mock.calls[0]![0].data as Record<
      string,
      unknown
    >;
    expect(update["onHand"]).toEqual({ increment: -2n });
    expect(update["committed"]).toEqual({ increment: -2n });
    expect(models.stockReservation.updateMany).toHaveBeenCalled();
  });

  it("rejects an illegal transition", async () => {
    const { repo } = makeRepo();
    await expect(
      repo.transition(actor, "o1", { toStatus: "delivered", applyStock: false }),
    ).rejects.toBeInstanceOf(IllegalTransitionError);
  });

  it("requires a cancel reason", async () => {
    const { repo, models } = makeRepo();
    models.orderReason.findFirst.mockResolvedValue(null);
    await expect(
      repo.transition(actor, "o1", { toStatus: "cancelled", applyStock: false, reasonId: null }),
    ).rejects.toBeInstanceOf(ReasonRequiredError);
  });

  it("blocks a reservation that would oversell", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValue([{ variantId: "v1", quantity: 999n }]);
    await expect(
      repo.transition(actor, "o1", { toStatus: "processing", applyStock: true }),
    ).rejects.toBeInstanceOf(InsufficientStockError);
  });

  it("returns null when the order is absent", async () => {
    const { repo, lock } = makeRepo();
    lock.missing = true;
    const change = await repo.transition(actor, "missing", {
      toStatus: "processing",
      applyStock: false,
    });
    expect(change).toBeNull();
  });

  describe("vendor payouts — accruals and reversals", () => {
    function deliveredLines() {
      return [
        {
          id: "i-vendor",
          variantId: "v1",
          nameSnapshot: "Mug — Red",
          quantity: 2n,
          warehouseId: "w-vendor",
          variant: { wholesaleCostMinor: 9000n },
        },
        {
          id: "i-unpriced",
          variantId: "v2",
          nameSnapshot: "Plate",
          quantity: 1n,
          warehouseId: "w-vendor",
          variant: { wholesaleCostMinor: null },
        },
        {
          id: "i-own",
          variantId: "v3",
          nameSnapshot: "House item",
          quantity: 1n,
          warehouseId: "w-own",
          variant: { wholesaleCostMinor: 100n },
        },
      ];
    }

    it("accrues each vendor line when the order enters completed", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      models.orderItem.findMany.mockResolvedValueOnce(deliveredLines());
      models.warehouse.findMany.mockResolvedValueOnce([{ id: "w-vendor" }]);
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });

      const where = models.warehouse.findMany.mock.calls[0]![0].where as Record<string, unknown>;
      expect(where["id"]).toEqual({ in: ["w-vendor", "w-own"] });
      expect(where["OR"]).toEqual([
        { vendorMappings: { some: {} } },
        { vendorMembers: { some: {} } },
      ]);

      const call = models.vendorLedgerEntry.createMany.mock.calls[0]![0];
      expect(call.skipDuplicates).toBe(true);
      expect(call.data).toEqual([
        expect.objectContaining({
          companyId: COMPANY,
          warehouseId: "w-vendor",
          kind: "accrual",
          orderId: "o1",
          orderItemId: "i-vendor",
          quantity: 2n,
          unitCostMinor: 9000n,
          amountMinor: 18000n,
          needsPricing: false,
          createdBy: ACTOR,
        }),
        expect.objectContaining({
          orderItemId: "i-unpriced",
          unitCostMinor: 0n,
          amountMinor: 0n,
          needsPricing: true,
        }),
      ]);
    });

    it("owes a transferred line at its own price, not the product's", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      models.orderItem.findMany.mockResolvedValueOnce([
        { ...deliveredLines()[0], vendorUnitCostMinor: 7000n },
      ]);
      models.warehouse.findMany.mockResolvedValueOnce([{ id: "w-vendor" }]);
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });
      expect(models.vendorLedgerEntry.createMany.mock.calls[0]![0].data).toEqual([
        expect.objectContaining({ unitCostMinor: 7000n, amountMinor: 14000n, needsPricing: false }),
      ]);
    });

    it("falls back to the order's warehouse for unrouted lines", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      lock.warehouseId = "w-vendor";
      models.orderItem.findMany.mockResolvedValueOnce([
        { ...deliveredLines()[0]!, warehouseId: null },
      ]);
      models.warehouse.findMany.mockResolvedValueOnce([{ id: "w-vendor" }]);
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });
      const data = models.vendorLedgerEntry.createMany.mock.calls[0]![0].data as Record<
        string,
        unknown
      >[];
      expect(data.map((d) => d["warehouseId"])).toEqual(["w-vendor"]);
    });

    it("writes nothing when no line comes from a vendor warehouse", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      models.orderItem.findMany.mockResolvedValueOnce([deliveredLines()[2]!]);
      models.warehouse.findMany.mockResolvedValueOnce([]);
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });
      expect(models.vendorLedgerEntry.createMany).not.toHaveBeenCalled();
    });

    it("skips the vendor lookup when no line has a warehouse at all", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      models.orderItem.findMany.mockResolvedValueOnce([
        { ...deliveredLines()[0]!, warehouseId: null },
      ]);
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });
      expect(models.warehouse.findMany).not.toHaveBeenCalled();
      expect(models.vendorLedgerEntry.createMany).not.toHaveBeenCalled();
    });

    it("mirrors every accrual with a reversal on a return after delivery", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      models.vendorLedgerEntry.findMany.mockResolvedValueOnce([
        {
          warehouseId: "w-vendor",
          orderItemId: "i-vendor",
          variantId: "v1",
          nameSnapshot: "Mug — Red",
          quantity: 2n,
          unitCostMinor: 9000n,
          amountMinor: 18000n,
          needsPricing: false,
        },
      ]);
      await repo.transition(actor, "o1", { toStatus: "returned", applyStock: false });
      expect(models.vendorLedgerEntry.findMany.mock.calls[0]![0].where).toEqual({
        orderId: "o1",
        companyId: COMPANY,
        kind: "accrual",
      });
      const call = models.vendorLedgerEntry.createMany.mock.calls[0]![0];
      expect(call.skipDuplicates).toBe(true);
      expect(call.data).toEqual([
        expect.objectContaining({
          kind: "return_reversal",
          orderItemId: "i-vendor",
          quantity: 2n,
          unitCostMinor: 9000n,
          amountMinor: -18000n,
          needsPricing: false,
        }),
      ]);
    });

    it("writes no reversal for an order that never accrued", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "completed";
      await repo.transition(actor, "o1", { toStatus: "returned", applyStock: false });
      expect(models.vendorLedgerEntry.createMany).not.toHaveBeenCalled();
    });

    it("leaves the ledger alone on a return before delivery", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "shipped";
      await repo.transition(actor, "o1", { toStatus: "returned", applyStock: false });
      expect(models.vendorLedgerEntry.findMany).not.toHaveBeenCalled();
      expect(models.vendorLedgerEntry.createMany).not.toHaveBeenCalled();
    });

    it("owes nothing when the order is only delivered", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "shipped";
      models.orderItem.findMany.mockResolvedValueOnce(deliveredLines());
      models.warehouse.findMany.mockResolvedValueOnce([{ id: "w-vendor" }]);
      await repo.transition(actor, "o1", { toStatus: "delivered", applyStock: false });
      expect(models.vendorLedgerEntry.createMany).not.toHaveBeenCalled();
    });
  });

  describe("completing an order (2026-12-10)", () => {
    it("records the outstanding balance as collected", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      lock.total = 100000n;
      lock.collectedAmount = 50000n;
      const change = await repo.transition(actor, "o1", {
        toStatus: "completed",
        applyStock: false,
      });

      expect(change?.collectedDelta).toBe(50000);
      const patch = models.order.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
      expect(patch["collectedAmount"]).toBe(100000n);
      expect(patch["paymentStatus"]).toBe("paid");
      const kinds = models.orderActivity.create.mock.calls.map(
        ([arg]) => (arg as { data: { kind: string } }).data.kind,
      );
      expect(kinds).toContain("payment");
    });

    it("collects nothing more on an order already fully paid", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      const change = await repo.transition(actor, "o1", {
        toStatus: "completed",
        applyStock: false,
      });

      expect(change?.collectedDelta).toBe(0);
      const patch = models.order.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
      expect(patch["collectedAmount"]).toBeUndefined();
    });

    it("shows the order's vendor groups as completed", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "delivered";
      await repo.transition(actor, "o1", { toStatus: "completed", applyStock: false });
      const call = models.orderVendorGroup.updateMany.mock.calls[0]![0];
      expect(call.where).toEqual({ orderId: "o1", companyId: COMPANY });
      expect(call.data).toMatchObject({ status: "completed" });
    });

    it("leaves the money alone on any other transition", async () => {
      const { repo, models, lock } = makeRepo();
      lock.status = "shipped";
      lock.collectedAmount = 0n;
      const change = await repo.transition(actor, "o1", {
        toStatus: "delivered",
        applyStock: false,
      });
      expect(change?.collectedDelta).toBe(0);
      expect(models.orderVendorGroup.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("vendor group activation (Vendor Accounts, Phase 3)", () => {
    it("materializes vendor groups when entering processing, even with stock coupling off", async () => {
      const { repo, models } = makeRepo();
      // First call: applyStockEffect is skipped (applyStock: false), so the
      // ONLY orderItem.findMany call belongs to the materialization step.
      models.orderItem.findMany.mockResolvedValueOnce([
        {
          id: "i1",
          variantId: "v1",
          nameSnapshot: "A",
          quantity: 1n,
          price: 1000n,
          warehouseId: "w1",
        },
        {
          id: "i2",
          variantId: "v2",
          nameSnapshot: "B",
          quantity: 1n,
          price: 1000n,
          warehouseId: "w2",
        },
      ]);
      await repo.transition(actor, "o1", { toStatus: "processing", applyStock: false });
      expect(models.orderVendorGroup.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({ orderId: "o1", warehouseId: "w1" }),
            expect.objectContaining({ orderId: "o1", warehouseId: "w2" }),
          ]),
          skipDuplicates: true,
        }),
      );
    });

    it("materializes vendor groups alongside stock coupling when both are on", async () => {
      const { repo, models } = makeRepo();
      models.orderItem.findMany
        .mockResolvedValueOnce([{ variantId: "v1", quantity: 2n, warehouseId: null }]) // applyStockEffect
        .mockResolvedValueOnce([
          {
            id: "i1",
            variantId: "v1",
            nameSnapshot: "A",
            quantity: 2n,
            price: 1000n,
            warehouseId: "w1",
          },
        ]); // materializeVendorGroups
      await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });
      expect(models.stockReservation.create).toHaveBeenCalled(); // stock coupling still ran
      expect(models.orderVendorGroup.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ orderId: "o1", warehouseId: "w1" })],
        }),
      );
    });

    it("is a no-op for a non-multi-vendor order (no items carry a warehouseId)", async () => {
      const { repo, models } = makeRepo();
      models.orderItem.findMany.mockResolvedValueOnce([]); // materialize's own query finds nothing
      await repo.transition(actor, "o1", { toStatus: "processing", applyStock: false });
      expect(models.orderVendorGroup.createMany).not.toHaveBeenCalled();
    });

    it("does not run for a transition that does not enter processing", async () => {
      const { repo, models } = makeRepo();
      await repo.transition(actor, "o1", { toStatus: "confirming", applyStock: false });
      expect(models.orderVendorGroup.createMany).not.toHaveBeenCalled();
    });
  });

  it("reserves stock against the order's stored warehouseId instead of the default", async () => {
    const { repo, models, lock } = makeRepo();
    lock.warehouseId = "w2";
    await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });
    const resData = models.stockReservation.create.mock.calls[0]![0].data as Record<
      string,
      unknown
    >;
    expect(resData["warehouseId"]).toBe("w2");
    // The default-warehouse lookup is skipped entirely when the order carries its own.
    expect(models.warehouse.findFirst).not.toHaveBeenCalled();
  });

  // ---- storefront multi-vendor routing (each order item may carry its own warehouseId) ----

  it("reserves each line at its own per-item warehouseId, not the order's single warehouse", async () => {
    const { repo, models, lock } = makeRepo();
    lock.warehouseId = "w-order-default";
    models.orderItem.findMany.mockResolvedValue([
      { variantId: "v1", quantity: 2n, warehouseId: "w-A" },
      { variantId: "v2", quantity: 3n, warehouseId: "w-B" },
    ]);

    await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });

    expect(models.stockReservation.create).toHaveBeenCalledTimes(2);
    const warehouseIds = models.stockReservation.create.mock.calls.map(
      (call) => (call[0] as { data: Record<string, unknown> }).data["warehouseId"],
    );
    expect(warehouseIds.sort()).toEqual(["w-A", "w-B"]);
    // Neither line used the order's own warehouse — both had their own override.
    expect(warehouseIds).not.toContain("w-order-default");
  });

  it("falls back to the order's single warehouseId for any line with no override — manual/CSV orders are untouched", async () => {
    const { repo, models, lock } = makeRepo();
    lock.warehouseId = "w-order-default";
    // No warehouseId on the item at all — exactly what every non-storefront order looks like.
    models.orderItem.findMany.mockResolvedValue([{ variantId: "v1", quantity: 2n }]);

    await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });

    const resData = models.stockReservation.create.mock.calls[0]![0].data as Record<
      string,
      unknown
    >;
    expect(resData["warehouseId"]).toBe("w-order-default");
  });

  it("is atomic across warehouses: a shortage on ANY line's warehouse creates NO reservations at all", async () => {
    const { repo, models, level } = makeRepo();
    // Shared mocked stock level is short for the demanded quantity.
    level.onHand = 1n;
    level.committed = 0n;
    models.orderItem.findMany.mockResolvedValue([
      { variantId: "v1", quantity: 2n, warehouseId: "w-A" },
      { variantId: "v2", quantity: 1n, warehouseId: "w-B" },
    ]);

    await expect(
      repo.transition(actor, "o1", { toStatus: "processing", applyStock: true }),
    ).rejects.toBeInstanceOf(InsufficientStockError);

    // Neither line's warehouse — including the one that actually had enough
    // stock — was committed or reserved. Check-then-apply, never partial.
    expect(models.stockReservation.create).not.toHaveBeenCalled();
    expect(models.inventoryStock.updateMany).not.toHaveBeenCalled();
  });

  it("aggregates demand for the same variant at the same warehouse across multiple lines before checking availability", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValue([
      { variantId: "v1", quantity: 6n, warehouseId: "w-A" },
      { variantId: "v1", quantity: 6n, warehouseId: "w-A" },
    ]);

    // Shared mocked level has onHand=10n — 6+6=12 exceeds it, so this must
    // shortage even though neither individual line does on its own.
    await expect(
      repo.transition(actor, "o1", { toStatus: "processing", applyStock: true }),
    ).rejects.toBeInstanceOf(InsufficientStockError);
  });
});

describe("OrdersRepository — assign, bulk, activity, list", () => {
  it("assigns an order and logs it", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce({ id: "o1", assigneeId: null });
    const order = await repo.assign(actor, "o1", ACTOR);
    expect(order?.id).toBe("o1");
    expect(models.orderActivity.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ kind: "assigned" }) }),
    );
  });

  it("reports per-item results in a bulk transition", async () => {
    const { repo } = makeRepo();
    const { results, changes } = await repo.bulkTransition(actor, ["o1"], {
      toStatus: "processing",
      applyStock: false,
    });
    expect(results).toEqual([{ orderId: "o1", ok: true }]);
    expect(changes).toHaveLength(1);
  });

  it("marks a not-found order in a bulk assign", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValue(null);
    const results = await repo.bulkAssign(actor, ["missing"], null);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("computes status counts", async () => {
    const { repo } = makeRepo();
    const counts = await repo.statusCounts(COMPANY, { sort: { field: "createdAt", dir: "desc" } });
    expect(counts.new).toBe(3);
    expect(counts.processing).toBe(0);
  });

  it("lists activity, or null when the order is absent", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce({ id: "o1" });
    expect(await repo.listActivity(COMPANY, "o1", undefined, undefined)).not.toBeNull();
    models.order.findFirst.mockResolvedValueOnce(null);
    expect(await repo.listActivity(COMPANY, "missing", undefined, undefined)).toBeNull();
  });

  it("returns a keyset page from list", async () => {
    const { repo, models } = makeRepo();
    models.order.findMany.mockResolvedValue([detailRow()]);
    const page = await repo.list(COMPANY, { sort: { field: "createdAt", dir: "desc" } });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]!.orderNumber).toBe(1042);
  });

  it("applies every filter, a number search, and a cursor", async () => {
    const { repo, models } = makeRepo();
    models.order.findMany.mockResolvedValue([detailRow()]);
    const cursor = encodeCursor({ p: "2026-01-01T00:00:00.000Z", t: "o0" });
    await repo.list(COMPANY, {
      sort: { field: "updatedAt", dir: "asc" },
      cursor,
      search: { kind: "number", value: 1042 },
      status: "processing",
      followUpState: "pending",
      assigneeId: "a1",
      customerId: CUSTOMER,
      labelId: "l1",
      reasonId: "r1",
      governorateId: "g1",
      createdAtFrom: "2026-01-01T00:00:00.000Z",
      createdAtTo: "2026-02-01T00:00:00.000Z",
    });
    const where = models.order.findMany.mock.calls[0]![0].where as Record<string, unknown>;
    expect(where["status"]).toBe("processing");
    expect(where["orderNumber"]).toBe(1042n);
    expect(where["AND"]).toBeDefined(); // the keyset predicate
  });

  it("applies a text search over the customer name", async () => {
    const { repo, models } = makeRepo();
    await repo.list(COMPANY, {
      sort: { field: "createdAt", dir: "desc" },
      search: { kind: "text", term: "Sara" },
    });
    const where = models.order.findMany.mock.calls[0]![0].where as Record<string, unknown>;
    expect(where["customer"]).toEqual({ name: { contains: "Sara", mode: "insensitive" } });
  });

  it("rejects a malformed cursor", async () => {
    const { repo } = makeRepo();
    await expect(
      repo.list(COMPANY, { sort: { field: "createdAt", dir: "desc" }, cursor: "@@bad@@" }),
    ).rejects.toBeInstanceOf(Error);
  });
});

describe("OrdersRepository — update", () => {
  const current = {
    id: "o1",
    customerId: CUSTOMER,
    status: "new",
    subtotal: 30000n,
    shippingFee: 5000n,
    isGiftWrap: false,
    giftWrapFeeMinor: 0n,
    discount: 0n,
    total: 35000n,
    collectedAmount: 0n,
  };

  it("returns null for a missing order", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(null);
    expect(await repo.update(actor, "missing", { notes: "x" })).toBeNull();
  });

  it("derives paymentStatus and recomputes KPIs on a collection", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(current);
    await repo.update(actor, "o1", { collectedAmount: 35000 });
    const data = models.order.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data["collectedAmount"]).toBe(35000n);
    expect(data["paymentStatus"]).toBe("paid");
    expect(models.customer.updateMany).toHaveBeenCalled();
  });

  it("replaces the item set and recomputes the subtotal", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(current);
    await repo.update(actor, "o1", { items: [{ variantId: "v1", quantity: 3, price: 10000 }] });
    expect(models.orderItem.deleteMany).toHaveBeenCalled();
    const data = models.order.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data["subtotal"]).toBe(30000n); // 3 × 10000
  });

  it.each(["delivered", "completed", "returned", "exchanged"])(
    "refuses to replace the lines of a %s order",
    async (status) => {
      const { repo, models } = makeRepo();
      models.order.findFirst.mockResolvedValueOnce({ ...current, status });
      await expect(
        repo.update(actor, "o1", { items: [{ variantId: "v1", quantity: 1, price: 1 }] }),
      ).rejects.toBeInstanceOf(OrderItemsLockedError);
      expect(models.orderItem.deleteMany).not.toHaveBeenCalled();
    },
  );

  it("still allows non-line edits on a delivered order", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce({ ...current, status: "delivered" });
    await repo.update(actor, "o1", { notes: "left at the door" });
    expect(models.order.updateMany).toHaveBeenCalled();
  });

  it("rejects an empty item replacement", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(current);
    await expect(repo.update(actor, "o1", { items: [] })).rejects.toBeInstanceOf(Error);
  });

  it("records a note and reason on a cancel transition", async () => {
    const { repo, models } = makeRepo();
    await repo.transition(actor, "o1", {
      toStatus: "cancelled",
      applyStock: false,
      reasonId: "r1",
      note: "customer changed mind",
    });
    const activity = models.orderActivity.create.mock.calls.find(
      (c) => (c[0].data as Record<string, unknown>)["kind"] === "status_changed",
    );
    expect((activity![0].data as Record<string, unknown>)["note"]).toBe("customer changed mind");
    const orderUpdate = models.order.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
    expect(orderUpdate["reasonId"]).toBe("r1");
  });
});

function uniqueViolation(target: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "6",
    meta: { target },
  });
}

describe("OrdersRepository — reference + edge branches", () => {
  it("rejects a missing label reference", async () => {
    const { repo, models } = makeRepo();
    models.orderLabel.findFirst.mockResolvedValue(null);
    await expect(repo.create(actor, { ...CREATE, labelId: "l9" })).rejects.toMatchObject({
      field: "labelId",
    });
  });

  it("rejects a discount that drives the total negative", async () => {
    const { repo } = makeRepo();
    await expect(repo.create(actor, { ...CREATE, discount: 40000 })).rejects.toMatchObject({
      field: "discount",
    });
  });

  it("replays on a concurrent idempotency-key race", async () => {
    const { repo, models } = makeRepo();
    models.order.create.mockRejectedValueOnce(uniqueViolation("orders_idempotency_key"));
    models.order.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(detailRow());
    const result = await repo.create(actor, { ...CREATE, idempotencyKey: "k1" });
    expect(result.replayed).toBe(true);
  });

  it("falls back to the single warehouse when none is default", async () => {
    const { repo, models } = makeRepo();
    models.warehouse.findFirst.mockResolvedValue(null); // no default
    models.warehouse.findMany.mockResolvedValue([{ id: "only" }]);
    const change = await repo.transition(actor, "o1", { toStatus: "processing", applyStock: true });
    expect(change?.toStatus).toBe("processing");
  });

  it("requires a resolvable warehouse to reserve", async () => {
    const { repo, models } = makeRepo();
    models.warehouse.findFirst.mockResolvedValue(null);
    models.warehouse.findMany.mockResolvedValue([]); // none at all
    await expect(
      repo.transition(actor, "o1", { toStatus: "processing", applyStock: true }),
    ).rejects.toMatchObject({ field: "warehouseId" });
  });

  it("rejects assigning to a non-member", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce({ id: "o1", assigneeId: null });
    models.companyMember.findFirst.mockResolvedValue(null);
    await expect(repo.assign(actor, "o1", "ghost")).rejects.toMatchObject({ field: "assigneeId" });
  });

  it("maps an illegal transition to a per-item bulk error", async () => {
    const { repo } = makeRepo();
    const { results } = await repo.bulkTransition(actor, ["o1"], {
      toStatus: "delivered",
      applyStock: false,
    });
    expect(results[0]).toMatchObject({ ok: false, error: { code: "UNPROCESSABLE_ENTITY" } });
  });
});

describe("OrdersRepository — listVendorGroups (Vendor Accounts, Phase 2)", () => {
  it("returns an empty array when no items are warehouse-routed (every order today)", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValueOnce([]);
    const groups = await repo.listVendorGroups(actor, "o1");
    expect(groups).toEqual([]);
    expect(models.orderVendorGroup.createMany).not.toHaveBeenCalled();
  });

  it("groups items by warehouse and upserts one group row per warehouse", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValueOnce([
      {
        id: "i1",
        variantId: "v1",
        nameSnapshot: "A",
        quantity: 1n,
        price: 1000n,
        warehouseId: "w1",
      },
      {
        id: "i2",
        variantId: "v2",
        nameSnapshot: "B",
        quantity: 2n,
        price: 2000n,
        warehouseId: "w2",
      },
      {
        id: "i3",
        variantId: "v3",
        nameSnapshot: "C",
        quantity: 3n,
        price: 3000n,
        warehouseId: "w1",
      },
    ]);
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", warehouseId: "w1", status: "new", updatedAt: DATE },
      { id: "g2", warehouseId: "w2", status: "new", updatedAt: DATE },
    ]);
    models.warehouse.findMany.mockResolvedValueOnce([
      { id: "w1", name: "Store A", code: "A" },
      { id: "w2", name: "Store B", code: null },
    ]);

    const groups = await repo.listVendorGroups(actor, "o1");

    expect(models.orderVendorGroup.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ orderId: "o1", warehouseId: "w1" }),
          expect.objectContaining({ orderId: "o1", warehouseId: "w2" }),
        ]),
        skipDuplicates: true,
      }),
    );
    expect(groups).toHaveLength(2);
    const groupA = groups.find((g) => g.warehouseId === "w1");
    expect(groupA).toMatchObject({ id: "g1", warehouseName: "Store A", warehouseCode: "A" });
    expect(groupA?.items.map((i) => i.id).sort()).toEqual(["i1", "i3"]);
    const groupB = groups.find((g) => g.warehouseId === "w2");
    expect(groupB).toMatchObject({ id: "g2", warehouseName: "Store B", warehouseCode: null });
    expect(groupB?.items.map((i) => i.id)).toEqual(["i2"]);
  });

  it("is idempotent: a second read does not duplicate group rows", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValue([
      {
        id: "i1",
        variantId: "v1",
        nameSnapshot: "A",
        quantity: 1n,
        price: 1000n,
        warehouseId: "w1",
      },
    ]);
    await repo.listVendorGroups(actor, "o1");
    await repo.listVendorGroups(actor, "o1");
    // createMany is called with skipDuplicates both times — the DB-level
    // uniqueness (order_id, warehouse_id) is what actually prevents a
    // duplicate; this asserts the repository always asks for that guarantee.
    for (const call of models.orderVendorGroup.createMany.mock.calls) {
      expect((call[0] as { skipDuplicates: boolean }).skipDuplicates).toBe(true);
    }
  });

  it("resolves the vendor's name when a member has joined that warehouse", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValueOnce([
      {
        id: "i1",
        variantId: "v1",
        nameSnapshot: "A",
        quantity: 1n,
        price: 1000n,
        warehouseId: "w1",
      },
    ]);
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", warehouseId: "w1", status: "new", updatedAt: DATE },
    ]);
    models.warehouse.findMany.mockResolvedValueOnce([{ id: "w1", name: "Store A", code: null }]);
    models.companyMember.findMany.mockResolvedValueOnce([
      { warehouseId: "w1", id: "member1", user: { fullName: "Vendor One", email: "v1@test.dev" } },
    ]);

    const groups = await repo.listVendorGroups(actor, "o1");
    expect(groups[0]).toMatchObject({ vendorMemberId: "member1", vendorName: "Vendor One" });
  });

  it("leaves the vendor identity null when no vendor has joined the warehouse yet", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValueOnce([
      {
        id: "i1",
        variantId: "v1",
        nameSnapshot: "A",
        quantity: 1n,
        price: 1000n,
        warehouseId: "w1",
      },
    ]);
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", warehouseId: "w1", status: "new", updatedAt: DATE },
    ]);
    models.warehouse.findMany.mockResolvedValueOnce([{ id: "w1", name: "Store A", code: null }]);
    models.companyMember.findMany.mockResolvedValueOnce([]);

    const groups = await repo.listVendorGroups(actor, "o1");
    expect(groups[0]).toMatchObject({ vendorMemberId: null, vendorName: null });
  });
});

describe("OrdersRepository — moving a line to another vendor", () => {
  function setup(status = "processing") {
    const h = makeRepo();
    h.lock.status = status;
    h.models.orderItem.findFirst.mockResolvedValue({
      id: "i1",
      variantId: "v1",
      quantity: 2n,
      nameSnapshot: "Mug",
      warehouseId: "wA",
      vendorUnitCostMinor: null,
      variant: { wholesaleCostMinor: 9000n },
    });
    // Both are vendors, unless a test says otherwise; the last call names them.
    h.models.warehouse.findMany.mockResolvedValue([
      { id: "wA", name: "Store A" },
      { id: "wB", name: "Store B" },
    ]);
    h.models.orderItem.findMany.mockResolvedValue([]);
    return h;
  }
  const input = { toWarehouseId: "wB", unitCostMinor: 9500, reason: "نفد عند التاجر" };

  it("moves the line with its new price and logs who, from, to and why", async () => {
    const { repo, models } = setup();
    expect(await repo.transferItem(actor, "o1", "i1", input)).toEqual({
      fromWarehouseId: "wA",
      toWarehouseId: "wB",
      fromUnitCostMinor: 9000,
      toUnitCostMinor: 9500,
      orderNumber: 1042,
      notifyVendors: true,
    });
    expect(models.orderItem.updateMany.mock.calls[0]![0].data).toMatchObject({
      warehouseId: "wB",
      vendorUnitCostMinor: 9500n,
      updatedBy: ACTOR,
    });
    const activity = models.orderActivity.create.mock.calls[0]![0].data;
    expect(activity).toMatchObject({
      kind: "vendor_transferred",
      fromValue: "Store A",
      toValue: "Store B",
    });
    expect(activity.note).toContain("90.00 ← 95.00");
    expect(activity.note).toContain("نفد عند التاجر");
  });

  it("moves the held stock too, even though the target has none", async () => {
    const { repo, models, level } = setup();
    level.onHand = 0n;
    level.committed = 2n;
    models.stockReservation.findFirst.mockResolvedValueOnce({ id: "res1", warehouseId: "wA" });
    await repo.transferItem(actor, "o1", "i1", input);
    const committed = models.inventoryStock.updateMany.mock.calls.map((c) => c[0].data.committed);
    expect(committed).toEqual([{ increment: -2n }, { increment: 2n }]);
    expect(models.stockReservation.updateMany.mock.calls[0]![0]).toMatchObject({
      where: { id: "res1" },
      data: { status: "released" },
    });
    expect(models.stockReservation.create.mock.calls[0]![0].data).toMatchObject({
      warehouseId: "wB",
      quantity: 2n,
      status: "active",
    });
  });

  it("touches no stock when the order holds none", async () => {
    const { repo, models } = setup("new");
    const moved = await repo.transferItem(actor, "o1", "i1", input);
    expect(moved?.notifyVendors).toBe(false);
    expect(models.inventoryStock.updateMany).not.toHaveBeenCalled();
    expect(models.stockReservation.create).not.toHaveBeenCalled();
  });

  it("drops the old vendor's group only when nothing of theirs is left", async () => {
    const empty = setup();
    await empty.repo.transferItem(actor, "o1", "i1", input);
    expect(empty.models.orderVendorGroup.deleteMany).toHaveBeenCalledWith({
      where: { orderId: "o1", companyId: COMPANY, warehouseId: "wA" },
    });

    const kept = setup();
    kept.models.orderItem.count.mockResolvedValueOnce(1);
    await kept.repo.transferItem(actor, "o1", "i1", input);
    expect(kept.models.orderVendorGroup.deleteMany).not.toHaveBeenCalled();
  });

  it("puts a target vendor who had already finished back to new", async () => {
    const { repo, models } = setup();
    await repo.transferItem(actor, "o1", "i1", input);
    expect(models.orderVendorGroup.updateMany.mock.calls[0]![0]).toMatchObject({
      where: { orderId: "o1", warehouseId: "wB" },
      data: { status: "new" },
    });
  });

  it("needs a price for a vendor, and drops it for the company's own warehouse", async () => {
    const priced = setup();
    await expect(
      priced.repo.transferItem(actor, "o1", "i1", { toWarehouseId: "wB" }),
    ).rejects.toBeInstanceOf(TransferPriceRequiredError);

    const own = setup();
    own.models.warehouse.findMany.mockResolvedValueOnce([{ id: "wA" }]); // wB is not a vendor
    const moved = await own.repo.transferItem(actor, "o1", "i1", input);
    expect(moved?.toUnitCostMinor).toBeNull();
    expect(own.models.orderItem.updateMany.mock.calls[0]![0].data.vendorUnitCostMinor).toBeNull();
  });

  it("refuses once the order shipped, even when postponed afterwards", async () => {
    const shipped = setup("shipped");
    await expect(shipped.repo.transferItem(actor, "o1", "i1", input)).rejects.toBeInstanceOf(
      TransferNotAllowedError,
    );
    const postponed = setup("postponed");
    postponed.models.orderActivity.findFirst.mockResolvedValueOnce({ id: "a1" });
    await expect(postponed.repo.transferItem(actor, "o1", "i1", input)).rejects.toBeInstanceOf(
      TransferNotAllowedError,
    );
    expect(postponed.models.orderItem.updateMany).not.toHaveBeenCalled();
  });

  it("refuses the vendor who already has it, and an unknown line", async () => {
    const same = setup();
    await expect(
      same.repo.transferItem(actor, "o1", "i1", { toWarehouseId: "wA", unitCostMinor: 1 }),
    ).rejects.toBeInstanceOf(SameVendorTransferError);
    const missing = setup();
    missing.models.orderItem.findFirst.mockResolvedValueOnce(null);
    expect(await missing.repo.transferItem(actor, "o1", "i9", input)).toBeNull();
  });

  it("names each line's vendor, falling back to the order's own warehouse", async () => {
    const { repo, models } = makeRepo();
    const unpriced = { vendorUnitCostMinor: null, variant: { wholesaleCostMinor: null } };
    models.order.findFirst.mockResolvedValueOnce({ status: "ready", warehouseId: "wOwn" });
    models.orderItem.findMany.mockResolvedValueOnce([
      { id: "i1", variantId: "v1", warehouseId: "wA", ...unpriced },
      { id: "i2", variantId: "v2", warehouseId: null, ...unpriced },
      { id: "i3", variantId: "v1", warehouseId: "wA", ...unpriced, vendorUnitCostMinor: 5n },
    ]);
    models.warehouse.findMany
      .mockResolvedValueOnce([
        { id: "wA", name: "Store A" },
        { id: "wOwn", name: "Cadeau" },
      ])
      .mockResolvedValueOnce([{ id: "wA" }]);
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { warehouseId: "wA", status: "processing" },
    ]);
    expect(await repo.listItemVendors(COMPANY, "o1")).toEqual({
      transferable: true,
      items: [
        {
          orderItemId: "i1",
          imageUrl: null,
          warehouseId: "wA",
          warehouseName: "Store A",
          isVendor: true,
          vendorStatus: "processing",
          needsWholesalePrice: true,
        },
        {
          orderItemId: "i2",
          imageUrl: null,
          warehouseId: "wOwn",
          warehouseName: "Cadeau",
          isVendor: false,
          vendorStatus: null,
          needsWholesalePrice: false,
        },
        expect.objectContaining({ orderItemId: "i3", needsWholesalePrice: false }),
      ],
    });
  });

  it("lists what every processing order needs, only one person's when asked", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findMany.mockResolvedValueOnce([
      {
        variantId: "v1",
        nameSnapshot: "Mug",
        quantity: 2,
        options: [{ label: "Engraving", value: "Rania" }],
        warehouseId: null,
        order: { id: "o1", orderNumber: 7n, warehouseId: "wA" },
      },
    ]);
    models.warehouse.findMany
      .mockResolvedValueOnce([{ id: "wA", name: "Store A" }])
      .mockResolvedValueOnce([{ id: "wA" }]);
    expect(await repo.listProcessingProducts(COMPANY, "me")).toEqual({
      orderCount: 1,
      unitCount: 2,
      products: [
        {
          variantId: "v1",
          name: "Mug",
          imageUrl: null,
          warehouseId: "wA",
          warehouseName: "Store A",
          isVendor: true,
          quantity: 2,
          orders: [
            {
              orderId: "o1",
              orderNumber: 7,
              quantity: 2,
              options: [{ label: "Engraving", value: "Rania" }],
            },
          ],
        },
      ],
    });
    expect(models.orderItem.findMany.mock.calls[0]?.[0].where).toEqual({
      companyId: COMPANY,
      order: { status: "processing", assigneeId: "me" },
    });
  });

  it("offers every other active warehouse and the current price", async () => {
    const { repo, models } = makeRepo();
    models.orderItem.findFirst.mockResolvedValueOnce({
      warehouseId: "wA",
      vendorUnitCostMinor: 8000n,
      variant: { wholesaleCostMinor: 9000n },
      order: { warehouseId: null },
    });
    models.warehouse.findMany.mockResolvedValueOnce([
      { id: "wB", name: "B", vendorMappings: [{ id: "m" }], vendorMembers: [] },
      { id: "wC", name: "C", vendorMappings: [], vendorMembers: [{ status: "active" }] },
      { id: "wOwn", name: "Cadeau", vendorMappings: [], vendorMembers: [] },
    ]);
    expect(await repo.transferOptions(COMPANY, "o1", "i1")).toEqual({
      currentUnitCostMinor: 8000,
      targets: [
        { warehouseId: "wB", name: "B", isVendor: true, hasAccount: false },
        { warehouseId: "wC", name: "C", isVendor: true, hasAccount: true },
        { warehouseId: "wOwn", name: "Cadeau", isVendor: false, hasAccount: false },
      ],
    });
    expect(models.warehouse.findMany.mock.calls[0]![0].where).toMatchObject({
      isActive: true,
      id: { not: "wA" },
    });
  });
});

describe("OrdersRepository — vendor self-service (Vendor Accounts, Phase 3)", () => {
  it("findVendorWarehouseId resolves an active vendor's warehouse", async () => {
    const { repo, models } = makeRepo();
    models.companyMember.findFirst.mockResolvedValueOnce({ warehouseId: "w1" });
    expect(await repo.findVendorWarehouseId(COMPANY, ACTOR)).toBe("w1");
  });

  it("findVendorWarehouseId returns null for a non-vendor caller", async () => {
    const { repo, models } = makeRepo();
    models.companyMember.findFirst.mockResolvedValueOnce(null);
    expect(await repo.findVendorWarehouseId(COMPANY, ACTOR)).toBeNull();
  });

  it("listVendorGroupsForWarehouse returns an empty array when nothing has been activated yet", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.findMany.mockResolvedValueOnce([]);
    expect(await repo.listVendorGroupsForWarehouse(COMPANY, "w1")).toEqual([]);
  });

  it("listVendorGroupsForWarehouse lists groups across orders, newest first, with items", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", orderId: "o1", status: "new", updatedAt: DATE },
      { id: "g2", orderId: "o2", status: "processing", updatedAt: DATE },
    ]);
    models.order.findMany.mockResolvedValueOnce([
      { id: "o1", orderNumber: 1001n },
      { id: "o2", orderNumber: 1002n },
    ]);
    models.warehouse.findFirst.mockResolvedValueOnce({ name: "Store A", code: "A" });
    models.orderItem.findMany.mockResolvedValueOnce([
      { id: "i1", orderId: "o1", variantId: "v1", nameSnapshot: "A", quantity: 1n, price: 1000n },
      { id: "i2", orderId: "o2", variantId: "v2", nameSnapshot: "B", quantity: 2n, price: 2000n },
    ]);

    const groups = await repo.listVendorGroupsForWarehouse(COMPANY, "w1");
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      id: "g1",
      orderId: "o1",
      orderNumber: 1001,
      warehouseName: "Store A",
      status: "new",
    });
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["i1"]);
    expect(groups[1]).toMatchObject({
      id: "g2",
      orderId: "o2",
      orderNumber: 1002,
      status: "processing",
    });
  });

  it("listVendorGroupsForWarehouse prices each item at its wholesale cost, never the store price", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", orderId: "o1", status: "new", updatedAt: DATE },
    ]);
    models.order.findMany.mockResolvedValueOnce([{ id: "o1", orderNumber: 1001n }]);
    models.warehouse.findFirst.mockResolvedValueOnce({ name: "Store A", code: "A" });
    models.orderItem.findMany.mockResolvedValueOnce([
      { id: "i1", orderId: "o1", variantId: "v1", nameSnapshot: "A", quantity: 1n },
      { id: "i2", orderId: "o1", variantId: "v2", nameSnapshot: "B", quantity: 2n },
      { id: "i3", orderId: "o1", variantId: "v3", nameSnapshot: "C", quantity: 1n },
    ]);
    // i1: frozen by the vendor ledger; i2: not accrued yet → the variant's
    // current wholesale cost; i3: nobody priced it yet.
    models.vendorLedgerEntry.findMany.mockResolvedValueOnce([
      { orderItemId: "i1", unitCostMinor: 600n, needsPricing: false },
    ]);
    models.productVariant.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "v2", wholesaleCostMinor: 1500n },
      { id: "v3", wholesaleCostMinor: null },
    ]);

    const groups = await repo.listVendorGroupsForWarehouse(COMPANY, "w1");
    const items = new Map(groups[0]?.items.map((i) => [i.id, i]));
    expect(items.get("i1")).toMatchObject({ price: 600, needsPricing: false });
    expect(items.get("i2")).toMatchObject({ price: 1500, needsPricing: false });
    expect(items.get("i3")).toMatchObject({ price: 0, needsPricing: true });
    // The store's sell price is never even read for a vendor.
    const itemQuery = models.orderItem.findMany.mock.calls[0]?.[0] as { select: object };
    expect(itemQuery.select).not.toHaveProperty("price");
  });

  it("listVendorGroupsForWarehouse resolves each item's product image, or null when it has none (Phase 7)", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.findMany.mockResolvedValueOnce([
      { id: "g1", orderId: "o1", status: "new", updatedAt: DATE },
    ]);
    models.order.findMany.mockResolvedValueOnce([{ id: "o1", orderNumber: 1001n }]);
    models.warehouse.findFirst.mockResolvedValueOnce({ name: "Store A", code: "A" });
    models.orderItem.findMany.mockResolvedValueOnce([
      { id: "i1", orderId: "o1", variantId: "v1", nameSnapshot: "A", quantity: 1n, price: 1000n },
      { id: "i2", orderId: "o1", variantId: "v2", nameSnapshot: "B", quantity: 1n, price: 1000n },
    ]);
    models.productVariant.findMany.mockResolvedValueOnce([
      { id: "v1", product: { imageUrl: "https://cdn.example/t.jpg" } },
      { id: "v2", product: { imageUrl: null } },
    ]);

    const groups = await repo.listVendorGroupsForWarehouse(COMPANY, "w1");
    const byId = new Map(groups[0]?.items.map((i) => [i.id, i.imageUrl]));
    expect(byId.get("i1")).toBe("https://cdn.example/t.jpg");
    expect(byId.get("i2")).toBeNull();
  });

  it("findVendorGroupById returns null when unknown in this tenant", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.findFirst.mockResolvedValueOnce(null);
    expect(await repo.findVendorGroupById(COMPANY, "g9")).toBeNull();
  });

  it("updateVendorGroupStatus advances the status when the guard matches", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.updateMany.mockResolvedValueOnce({ count: 1 });
    models.orderVendorGroup.findFirstOrThrow.mockResolvedValueOnce({
      orderId: "o1",
      warehouseId: "w1",
      status: "processing",
      updatedAt: DATE,
    });
    models.order.findFirst.mockResolvedValueOnce({ orderNumber: 1042n });
    models.warehouse.findFirst.mockResolvedValueOnce({ name: "Store A", code: null });
    models.orderItem.findMany.mockResolvedValueOnce([]);

    const updated = await repo.updateVendorGroupStatus(actor, "g1", "new", "processing");
    expect(updated).toMatchObject({ id: "g1", status: "processing", orderNumber: 1042 });
    // A vendor's status change must not echo back the store's sell price.
    const itemQuery = models.orderItem.findMany.mock.calls[0]?.[0] as { select: object };
    expect(itemQuery.select).not.toHaveProperty("price");
    expect(models.orderVendorGroup.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "g1", companyId: COMPANY, status: "new" }),
      }),
    );
    // Audit Trail review (Phase 6): appended to the Parent Order's own
    // activity log, reusing the existing GET /orders/{id}/activity endpoint.
    expect(models.orderActivity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderId: "o1",
          kind: "vendor_status_changed",
          fromValue: "new",
          toValue: "processing",
          note: "Store A",
        }),
      }),
    );
  });

  it("updateVendorGroupStatus returns null when the guarded status no longer matches (concurrent change)", async () => {
    const { repo, models } = makeRepo();
    models.orderVendorGroup.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.updateVendorGroupStatus(actor, "g1", "new", "processing")).toBeNull();
    expect(models.orderVendorGroup.findFirstOrThrow).not.toHaveBeenCalled();
  });
});

// Keeps the Prisma import referenced for the error-shape helper parity.
void Prisma;

describe("OrdersRepository — what the shopper chose (2026-12-27)", () => {
  const options = [{ label: "الاسم", value: "رانيا" }];

  it("stores line options, the wrap type, and the recipient phone encrypted, and reads them back", async () => {
    const { repo, models } = makeRepo();
    await repo.create(actor, {
      customerId: CUSTOMER,
      items: [{ variantId: "v1", quantity: 1, price: 15000, options }],
      isGiftWrap: true,
      giftWrapType: "فاخر",
      delivery: { name: "Mona", phone: "+201112223334", line: "5 Tahrir St" },
    });

    expect(models.orderItem.create.mock.calls[0]![0].data).toMatchObject({ options });
    const stored = models.order.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(stored["giftWrapType"]).toBe("فاخر");
    expect(String(stored["deliveryPhoneEncrypted"])).not.toContain("1112223334");

    const [line] = detailRow().items;
    models.order.findFirst.mockResolvedValueOnce(
      detailRow({ ...stored, orderNumber: 1042n, items: [{ ...line, options }] }),
    );
    const read = await repo.findById(COMPANY, "o1");
    expect(read?.delivery?.phone).toBe("+201112223334");
    expect(read?.giftWrapType).toBe("فاخر");
    expect(read?.items[0]?.options).toEqual(options);
  });

  it("records a coupon without taking it off the total a second time", async () => {
    const { repo, models } = makeRepo();
    const coupons = [{ code: "blackfri20", discountMinor: 10000 }];
    await repo.create(actor, {
      customerId: CUSTOMER,
      items: [{ variantId: "v1", quantity: 1, price: 40000 }],
      coupons,
    });
    expect(models.order.create.mock.calls[0]![0].data).toMatchObject({
      coupons,
      discount: 0n,
      total: 40000n,
    });
    models.order.findFirst.mockResolvedValueOnce(detailRow({ coupons }));
    expect((await repo.findById(COMPANY, "o1"))?.coupons).toEqual(coupons);
  });

  it("keeps the shopper's text when staff edit the order's items", async () => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValueOnce(detailRow());
    models.orderItem.findMany.mockResolvedValueOnce([{ variantId: "v1", options }]);
    await repo.update(actor, "o1", { items: [{ variantId: "v1", quantity: 3, price: 10000 }] });
    expect(models.orderItem.create.mock.calls[0]![0].data).toMatchObject({ options, quantity: 3n });
  });
});
