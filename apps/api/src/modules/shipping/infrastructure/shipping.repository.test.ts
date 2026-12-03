import { Prisma, type PrismaClient } from "@cadeau/database";
import { describe, expect, it, vi } from "vitest";
import type { CarrierPort } from "../domain/carrier.port";
import {
  DuplicateActiveShipmentError,
  IllegalTransitionError,
  OrderNotShippableError,
  ReferenceNotFoundError,
} from "../domain/shipping.errors";
import { ShippingRepository } from "./shipping.repository";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const ACTOR = "22222222-2222-2222-2222-222222222222";
const ORDER = "33333333-3333-3333-3333-333333333333";
const DATE = new Date("2026-01-02T03:04:05.000Z");

const actor = { companyId: COMPANY, actorId: ACTOR };

function uniqueViolation(target: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "6",
    meta: { target },
  });
}

function shipmentRow(extra: Record<string, unknown> = {}) {
  return {
    id: "s1",
    orderId: ORDER,
    carrier: "manual",
    trackingNumber: "MAN-ABC123",
    status: "created",
    fee: 0n,
    waybillIssued: false,
    deliveredAt: null,
    createdAt: DATE,
    updatedAt: DATE,
    ...extra,
  };
}

function makeCarrier() {
  return {
    name: "manual" as const,
    createShipment: vi.fn().mockResolvedValue({ trackingNumber: "MAN-ABC123", carrier: "manual" }),
    getTracking: vi.fn(),
    generateWaybill: vi.fn().mockResolvedValue({ trackingNumber: "MAN-ABC123", carrier: "manual" }),
    cancelShipment: vi.fn().mockResolvedValue(undefined),
  };
}

/** Configurable state for the two `FOR UPDATE` locks (order, shipment). */
function makeRepo(
  options: {
    orderStatus?: string;
    orderMissing?: boolean;
    shipmentStatus?: string;
    shipmentMissing?: boolean;
  } = {},
) {
  const state = {
    orderStatus: options.orderStatus ?? "ready",
    orderMissing: options.orderMissing ?? false,
    shipmentStatus: options.shipmentStatus ?? "created",
    shipmentMissing: options.shipmentMissing ?? false,
  };
  const models = {
    shipment: {
      findFirst: vi.fn().mockResolvedValue(null),
      findFirstOrThrow: vi.fn().mockResolvedValue(shipmentRow({ status: state.shipmentStatus })),
      create: vi.fn().mockResolvedValue(shipmentRow()),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    order: {
      findFirst: vi
        .fn()
        .mockResolvedValue(state.orderMissing ? null : { status: state.orderStatus }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    orderActivity: {
      create: vi.fn().mockResolvedValue({}),
    },
    shippingSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockImplementation((args) => Promise.resolve(args.create)),
    },
  };
  const queryRaw = vi.fn((strings: TemplateStringsArray) => {
    const sql = strings.join(" ");
    if (sql.includes("FROM public.orders")) {
      return Promise.resolve(state.orderMissing ? [] : [{ id: ORDER, status: state.orderStatus }]);
    }
    if (sql.includes("FROM public.shipments")) {
      return Promise.resolve(
        state.shipmentMissing
          ? []
          : [
              {
                id: "s1",
                status: state.shipmentStatus,
                order_id: ORDER,
                tracking_number: "MAN-ABC123",
              },
            ],
      );
    }
    return Promise.resolve([]);
  });
  const txHost = { $queryRaw: queryRaw, $executeRaw: vi.fn().mockResolvedValue(0), ...models };
  const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(txHost)) };
  const carrier = makeCarrier();
  const repo = new ShippingRepository(
    prisma as unknown as PrismaClient,
    carrier as unknown as CarrierPort,
  );
  return { repo, models, queryRaw, carrier, state };
}

describe("ShippingRepository — findById / findByTrackingNumber / findLatestByOrderId", () => {
  it("returns null when absent", async () => {
    const { repo } = makeRepo();
    expect(await repo.findById(COMPANY, "missing")).toBeNull();
    expect(await repo.findByTrackingNumber(COMPANY, "manual", "MAN-XXX")).toBeNull();
    expect(await repo.findLatestByOrderId(COMPANY, ORDER)).toBeNull();
  });

  it("finds the most recent shipment for an order", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow());
    const view = await repo.findLatestByOrderId(COMPANY, ORDER);
    expect(view?.orderId).toBe(ORDER);
    expect(models.shipment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { companyId: COMPANY, orderId: ORDER } }),
    );
  });

  it("maps a found row to a view", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow({ fee: 2500n }));
    const view = await repo.findById(COMPANY, "s1");
    expect(view).toMatchObject({ id: "s1", fee: 2500, carrier: "manual" });
  });

  it("maps a found row by tracking number to a view", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow());
    const view = await repo.findByTrackingNumber(COMPANY, "manual", "MAN-ABC123");
    expect(view?.id).toBe("s1");
  });
});

describe("ShippingRepository — create", () => {
  it("books the carrier and inserts the shipment", async () => {
    const { repo, models, carrier } = makeRepo({ orderStatus: "ready" });
    const { shipment, replayed } = await repo.create(actor, { orderId: ORDER });
    expect(carrier.createShipment).toHaveBeenCalledWith({ companyId: COMPANY, orderId: ORDER });
    const data = models.shipment.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data["orderId"]).toBe(ORDER);
    expect(data["carrier"]).toBe("manual");
    expect(data["trackingNumber"]).toBe("MAN-ABC123");
    expect(replayed).toBe(false);
    expect(shipment.id).toBe("s1");
  });

  it("rejects when the order does not exist", async () => {
    const { repo } = makeRepo({ orderMissing: true });
    await expect(repo.create(actor, { orderId: ORDER })).rejects.toBeInstanceOf(
      ReferenceNotFoundError,
    );
  });

  it("rejects when the order is not in a shippable status", async () => {
    const { repo } = makeRepo({ orderStatus: "new" });
    await expect(repo.create(actor, { orderId: ORDER })).rejects.toBeInstanceOf(
      OrderNotShippableError,
    );
  });

  it("rejects a second active shipment for the same order", async () => {
    const { repo, models } = makeRepo({ orderStatus: "shipped" });
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow({ status: "in_transit" }));
    await expect(repo.create(actor, { orderId: ORDER })).rejects.toBeInstanceOf(
      DuplicateActiveShipmentError,
    );
  });

  it("replays an existing idempotency key without booking a new carrier shipment", async () => {
    const { repo, models, carrier } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow());
    const result = await repo.create(actor, { orderId: ORDER, idempotencyKey: "k1" });
    expect(result.replayed).toBe(true);
    expect(carrier.createShipment).not.toHaveBeenCalled();
    expect(models.shipment.create).not.toHaveBeenCalled();
  });

  it("treats a P2002 race on the idempotency key as a replay", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst
      .mockResolvedValueOnce(null) // phase 1 pre-check: no replay yet
      .mockResolvedValueOnce(null) // phase 1 active-shipment check: none held
      .mockResolvedValueOnce(null) // phase 3 pre-check: still no replay
      .mockResolvedValueOnce(null) // phase 3 active-shipment check: still none held
      .mockResolvedValueOnce(shipmentRow()); // post-race replay lookup: the concurrent insert won
    models.shipment.create.mockRejectedValueOnce(uniqueViolation("shipments_idempotency_key"));
    const result = await repo.create(actor, { orderId: ORDER, idempotencyKey: "k1" });
    expect(result.replayed).toBe(true);
  });

  it("propagates an unrelated P2002 error unchanged (not idempotency-related)", async () => {
    const { repo, models } = makeRepo();
    models.shipment.create.mockRejectedValueOnce(
      uniqueViolation("shipments_company_carrier_tracking_key"),
    );
    await expect(repo.create(actor, { orderId: ORDER, idempotencyKey: "k1" })).rejects.toThrow(
      "Unique constraint failed",
    );
  });

  it("propagates a non-P2002 write error unchanged", async () => {
    const { repo, models } = makeRepo();
    models.shipment.create.mockRejectedValueOnce(new Error("db exploded"));
    await expect(repo.create(actor, { orderId: ORDER })).rejects.toThrow("db exploded");
  });
});

describe("ShippingRepository — bulkCreate", () => {
  it("is atomic per order: one bad order does not fail the others", async () => {
    const { repo } = makeRepo({ orderStatus: "new" }); // not shippable → every item fails
    const { results, created } = await repo.bulkCreate(actor, [{ orderId: ORDER }]);
    expect(results).toEqual([
      {
        orderId: ORDER,
        ok: false,
        error: { code: "UNPROCESSABLE_ENTITY", message: expect.any(String) },
      },
    ]);
    expect(created).toHaveLength(0);
  });

  it("bulk-reports a duplicate-active-shipment error", async () => {
    const { repo, models } = makeRepo({ orderStatus: "shipped" });
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow({ status: "in_transit" }));
    const { results } = await repo.bulkCreate(actor, [{ orderId: ORDER }]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "UNPROCESSABLE_ENTITY" } });
  });

  it("bulk-reports a reference-not-found error", async () => {
    const { repo } = makeRepo({ orderMissing: true });
    const { results } = await repo.bulkCreate(actor, [{ orderId: ORDER }]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "UNPROCESSABLE_ENTITY" } });
  });

  it("falls back to an INTERNAL bulk error for an unrecognized failure", async () => {
    const { repo, carrier } = makeRepo({ orderStatus: "ready" });
    carrier.createShipment.mockRejectedValueOnce(new Error("carrier down"));
    const { results } = await repo.bulkCreate(actor, [{ orderId: ORDER }]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
  });
});

describe("ShippingRepository — transition", () => {
  it("transitions status without side effects for an ordinary move", async () => {
    const { repo, models } = makeRepo({ shipmentStatus: "created" });
    const change = await repo.transition(actor, "s1", { toStatus: "picked_up" });
    expect(change).not.toBeNull();
    expect(change?.fromStatus).toBe("created");
    expect(change?.toStatus).toBe("picked_up");
    expect(models.shipment.updateMany).toHaveBeenCalled();
  });

  it("returns null for a missing shipment", async () => {
    const { repo } = makeRepo({ shipmentMissing: true });
    expect(await repo.transition(actor, "missing", { toStatus: "picked_up" })).toBeNull();
  });

  it("rejects an illegal transition", async () => {
    const { repo } = makeRepo({ shipmentStatus: "created" });
    await expect(repo.transition(actor, "s1", { toStatus: "delivered" })).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
  });

  it("rejects a transition to the same status", async () => {
    const { repo } = makeRepo({ shipmentStatus: "created" });
    await expect(repo.transition(actor, "s1", { toStatus: "created" })).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
  });

  it("maps a non-null deliveredAt to an ISO string", async () => {
    const { repo, models } = makeRepo({ shipmentStatus: "in_transit" });
    models.shipment.findFirstOrThrow.mockResolvedValueOnce(
      shipmentRow({ status: "delivered", deliveredAt: DATE }),
    );
    const change = await repo.transition(actor, "s1", { toStatus: "delivered" });
    expect(change?.shipment.deliveredAt).toBe(DATE.toISOString());
  });

  it("calls the carrier to cancel on a cancel transition", async () => {
    const { repo, carrier } = makeRepo({ shipmentStatus: "created" });
    await repo.transition(actor, "s1", { toStatus: "cancelled" });
    expect(carrier.cancelShipment).toHaveBeenCalledWith(COMPANY, "MAN-ABC123");
  });

  it("leaves the order's collected amount alone on delivery: the cash center costs the fee", async () => {
    const { repo, models } = makeRepo({ shipmentStatus: "in_transit" });
    await repo.transition(actor, "s1", { toStatus: "delivered" });
    expect(models.order.updateMany).not.toHaveBeenCalled();
    expect(models.orderActivity.create).not.toHaveBeenCalled();
  });
});

describe("ShippingRepository — shipping cost", () => {
  it("stamps the company's default cost on a new shipment", async () => {
    const { repo, models } = makeRepo();
    models.shippingSettings.findUnique.mockResolvedValueOnce({ defaultFeeMinor: 6_500n });
    await repo.create(actor, { orderId: ORDER });
    expect(models.shipment.create.mock.calls[0]![0].data.fee).toBe(6_500n);
  });

  it.each([
    { channel: "storefront", shippingFee: 7_500n, fee: 7_500n, why: "its own shipping price" },
    { channel: "storefront", shippingFee: 0n, fee: 6_500n, why: "the default on free shipping" },
    { channel: "whatsapp", shippingFee: 8_000n, fee: 6_500n, why: "the default" },
    { channel: null, shippingFee: 8_000n, fee: 6_500n, why: "the default" },
  ])("costs a $channel order's shipment at $why", async ({ channel, shippingFee, fee }) => {
    const { repo, models } = makeRepo();
    models.order.findFirst.mockResolvedValue({
      status: "ready",
      salesChannel: channel,
      shippingFee,
    });
    models.shippingSettings.findUnique.mockResolvedValue({ defaultFeeMinor: 6_500n });
    await repo.create(actor, { orderId: ORDER });
    expect(models.shipment.create.mock.calls[0]![0].data.fee).toBe(fee);
  });

  it("stamps zero while no default is set", async () => {
    const { repo, models } = makeRepo();
    await repo.create(actor, { orderId: ORDER });
    expect(models.shipment.create.mock.calls[0]![0].data.fee).toBe(0n);
  });

  it("reads the settings: cost 0 and manual-order price 80 EGP until the company sets them", async () => {
    const { repo, models } = makeRepo();
    expect(await repo.getSettings(COMPANY)).toEqual({
      defaultFeeMinor: 0,
      manualOrderFeeMinor: 8000,
    });
    models.shippingSettings.findUnique.mockResolvedValueOnce({
      defaultFeeMinor: 6_500n,
      manualOrderFeeMinor: 0n,
    });
    expect(await repo.getSettings(COMPANY)).toEqual({
      defaultFeeMinor: 6500,
      manualOrderFeeMinor: 0,
    });
  });

  it("saves the default cost for the company, touching no existing shipment", async () => {
    const { repo, models } = makeRepo();
    const next = { defaultFeeMinor: 7000, manualOrderFeeMinor: 9000 };
    expect(await repo.updateSettings(actor, next)).toEqual(next);
    const call = models.shippingSettings.upsert.mock.calls[0]![0];
    expect(call.where).toEqual({ companyId: COMPANY });
    expect(call.update).toEqual({
      defaultFeeMinor: 7000n,
      manualOrderFeeMinor: 9000n,
      updatedBy: ACTOR,
    });
    expect(models.shipment.updateMany).not.toHaveBeenCalled();
  });

  it("edits one shipment's cost and reports the old one", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce({ fee: 6_500n });
    models.shipment.findFirstOrThrow.mockResolvedValueOnce(shipmentRow({ fee: 8_000n }));
    const change = await repo.updateFee(actor, "s1", 8000);
    expect(change?.fromFeeMinor).toBe(6500);
    expect(change?.shipment.fee).toBe(8000);
    const call = models.shipment.updateMany.mock.calls[0]![0];
    expect(call.where).toEqual({ id: "s1", companyId: COMPANY });
    expect(call.data.fee).toBe(8_000n);
  });

  it("returns null when the shipment to edit is missing", async () => {
    const { repo, models } = makeRepo();
    expect(await repo.updateFee(actor, "missing", 8000)).toBeNull();
    expect(models.shipment.updateMany).not.toHaveBeenCalled();
  });
});

describe("ShippingRepository — issueWaybill", () => {
  it("flips the waybillIssued flag", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(shipmentRow());
    const shipment = await repo.issueWaybill(actor, "s1");
    expect(shipment).not.toBeNull();
    const patch = models.shipment.updateMany.mock.calls[0]![0].data as Record<string, unknown>;
    expect(patch["waybillIssued"]).toBe(true);
  });

  it("returns null for a missing shipment", async () => {
    const { repo, models } = makeRepo();
    models.shipment.findFirst.mockResolvedValueOnce(null);
    expect(await repo.issueWaybill(actor, "missing")).toBeNull();
  });
});
