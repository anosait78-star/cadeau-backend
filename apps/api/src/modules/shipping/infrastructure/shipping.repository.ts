import { Inject, Injectable } from "@nestjs/common";
import {
  Prisma,
  type PrismaClient,
  setTenantContext,
  stampForCreate,
  stampForUpdate,
} from "@cadeau/database";
import { CARRIER_PORT, type CarrierPort } from "../domain/carrier.port";
import {
  DEFAULT_MANUAL_ORDER_FEE_MINOR,
  type BulkShipmentResult,
  type ShipmentFeeChangeResult,
  type ShippingSettingsView,
  type ShipmentStatusChangeResult,
  type ShipmentView,
  type ShipmentWriteResult,
} from "../domain/shipment.entity";
import {
  canTransition,
  isShippableOrderStatus,
  type ShipmentStatus,
} from "../domain/shipment-status";
import {
  CarrierAuthError,
  CarrierNotConnectedError,
  CarrierRejectedError,
  CarrierUnavailableError,
  CodLimitExceededError,
  CustomerAddressMissingError,
  CustomerAddressNotMappedError,
  DuplicateActiveShipmentError,
  DuplicateShipmentError,
  IllegalTransitionError,
  OrderNotShippableError,
  ReferenceNotFoundError,
} from "../domain/shipping.errors";
import type {
  CreateShipmentInput,
  ShippingRepositoryPort,
  TransitionInput,
  WriteActor,
} from "../domain/shipping-repository.port";
import { SHIPPING_PRISMA_CLIENT } from "./prisma-client.provider";

type Tx = Prisma.TransactionClient;

const SHIPMENT_SELECT = {
  id: true,
  orderId: true,
  carrier: true,
  trackingNumber: true,
  status: true,
  fee: true,
  waybillIssued: true,
  deliveredAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type ShipmentRow = Prisma.ShipmentGetPayload<{ select: typeof SHIPMENT_SELECT }>;

/** Non-terminal shipment statuses — an order may hold at most one at a time. */
const ACTIVE_SHIPMENT_STATUSES: readonly ShipmentStatus[] = ["created", "picked_up", "in_transit"];

/**
 * Prisma-backed shipping repository (EPIC-12). Beyond the usual CRUD it owns:
 *
 * 1. **Tenant isolation** — `setTenantContext` binds RLS for every unit of work.
 * 2. **Carrier dispatch** (decision D1) — calls the injected {@link CarrierPort}
 *    to book/cancel a shipment; today that is always {@link ManualCarrierAdapter}.
 * 3. **Order validation** — locks the order row (`FOR UPDATE`, mirroring the
 *    EPIC-11/EPIC-9 lock idiom) and requires it to be in a shippable status
 *    before a shipment is created.
 * 4. **Shipping cost** — stamps the company's default carrier cost on each new
 *    shipment; it can be edited per shipment. Reports and the cash center cost
 *    it themselves, so the order's `collectedAmount` is never reduced by it.
 *
 * Orders is a sibling module, never imported here — this repository reads/
 * writes the shared `orders`/`order_activities` tables directly under its own
 * tenant transaction, the same idiom the orders repository itself uses for the
 * EPIC-9 inventory tables.
 */
@Injectable()
export class ShippingRepository implements ShippingRepositoryPort {
  constructor(
    @Inject(SHIPPING_PRISMA_CLIENT) private readonly prisma: PrismaClient,
    @Inject(CARRIER_PORT) private readonly carrier: CarrierPort,
  ) {}

  async findById(companyId: string, id: string): Promise<ShipmentView | null> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.shipment.findFirst({ where: { id, companyId }, select: SHIPMENT_SELECT }),
    );
    return row === null ? null : this.toView(row);
  }

  async findByTrackingNumber(
    companyId: string,
    carrier: string,
    trackingNumber: string,
  ): Promise<ShipmentView | null> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.shipment.findFirst({
        where: { companyId, carrier, trackingNumber },
        select: SHIPMENT_SELECT,
      }),
    );
    return row === null ? null : this.toView(row);
  }

  async findLatestByOrderId(companyId: string, orderId: string): Promise<ShipmentView | null> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.shipment.findFirst({
        where: { companyId, orderId },
        orderBy: { createdAt: "desc" },
        select: SHIPMENT_SELECT,
      }),
    );
    return row === null ? null : this.toView(row);
  }

  /**
   * Books a shipment. Split into three short phases so no DB lock is held
   * across the external carrier call (an HTTP round-trip that can take
   * seconds or time out): (1) a brief transaction takes an advisory lock on
   * the order id and validates it's shippable with no active shipment yet,
   * (2) the carrier is called with **no transaction open**, (3) a second
   * short transaction re-validates (closing the narrow race a concurrent
   * request could open between phases 1 and 3) and persists the shipment.
   * If phase 3's re-check fails after the carrier already created a real
   * shipment, the booking is orphaned carrier-side — an accepted trade-off
   * versus holding a row lock for the duration of an outbound HTTP call.
   */
  async create(actor: WriteActor, data: CreateShipmentInput): Promise<ShipmentWriteResult> {
    const early = await this.tenantTx(actor.companyId, async (tx) => {
      const replay = await this.findByIdempotencyKey(tx, actor.companyId, data.idempotencyKey);
      if (replay !== null) return { shipment: this.toView(replay), replayed: true };

      // Transaction-scoped advisory lock: serializes concurrent create calls
      // for the same order without blocking unrelated reads/writes on the
      // `orders` row, and is released automatically at commit.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${data.orderId}))`;
      await this.assertShippable(tx, actor, data.orderId);
      return null;
    });
    if (early !== null) return early;

    const handle = await this.carrier.createShipment({
      companyId: actor.companyId,
      orderId: data.orderId,
      ...(data.carrier !== undefined ? { carrier: data.carrier } : {}),
      ...(data.bostaCityId !== undefined ? { bostaCityId: data.bostaCityId } : {}),
      ...(data.bostaCityName !== undefined ? { bostaCityName: data.bostaCityName } : {}),
      ...(data.bostaDistrictId !== undefined ? { bostaDistrictId: data.bostaDistrictId } : {}),
      ...(data.addressLine !== undefined ? { addressLine: data.addressLine } : {}),
      ...(data.landmark !== undefined ? { landmark: data.landmark } : {}),
      ...(data.notes !== undefined ? { notes: data.notes } : {}),
      ...(data.goodsValue !== undefined ? { goodsValue: data.goodsValue } : {}),
      ...(data.recipientFirstName !== undefined
        ? { recipientFirstName: data.recipientFirstName }
        : {}),
      ...(data.recipientLastName !== undefined
        ? { recipientLastName: data.recipientLastName }
        : {}),
      ...(data.recipientPhone2 !== undefined ? { recipientPhone2: data.recipientPhone2 } : {}),
      ...(data.allowToOpenPackage !== undefined
        ? { allowToOpenPackage: data.allowToOpenPackage }
        : {}),
    });

    return this.tenantTx(actor.companyId, async (tx) => {
      const replay = await this.findByIdempotencyKey(tx, actor.companyId, data.idempotencyKey);
      if (replay !== null) return { shipment: this.toView(replay), replayed: true };

      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${data.orderId}))`;
      const order = await this.assertShippable(tx, actor, data.orderId);

      try {
        const created = await tx.shipment.create({
          data: stampForCreate(actor, {
            orderId: data.orderId,
            carrier: handle.carrier,
            trackingNumber: handle.trackingNumber,
            status: "created",
            fee: await this.initialFee(tx, actor.companyId, order),
            idempotencyKey: data.idempotencyKey ?? null,
          }) as Prisma.ShipmentUncheckedCreateInput,
          select: SHIPMENT_SELECT,
        });
        return { shipment: this.toView(created), replayed: false };
      } catch (error) {
        const raced = await this.replayOnKeyConflict(
          tx,
          actor.companyId,
          data.idempotencyKey,
          error,
        );
        if (raced !== null) return { shipment: this.toView(raced), replayed: true };
        throw this.mapWriteError(error);
      }
    });
  }

  /** Order exists, is shippable, and has no active shipment yet — or throws. */
  private async assertShippable(
    tx: Tx,
    actor: WriteActor,
    orderId: string,
  ): Promise<ShippableOrder> {
    const order = await tx.order.findFirst({
      where: { id: orderId, companyId: actor.companyId },
      select: { status: true, salesChannel: true, shippingFee: true },
    });
    if (order === null) throw new ReferenceNotFoundError("orderId");
    if (!isShippableOrderStatus(order.status)) throw new OrderNotShippableError(order.status);

    const active = await tx.shipment.findFirst({
      where: {
        orderId,
        companyId: actor.companyId,
        status: { in: [...ACTIVE_SHIPMENT_STATUSES] },
      },
      select: { id: true },
    });
    if (active !== null) throw new DuplicateActiveShipmentError();
    return order;
  }

  async bulkCreate(
    actor: WriteActor,
    orders: readonly CreateShipmentInput[],
  ): Promise<{ results: BulkShipmentResult[]; created: ShipmentWriteResult[] }> {
    const results: BulkShipmentResult[] = [];
    const created: ShipmentWriteResult[] = [];
    // Atomic PER ITEM: each shipment create is its own transaction, so one bad
    // order never rolls back the others (api-conventions: bulk reports per-item results).
    for (const order of orders) {
      try {
        const result = await this.create(actor, order);
        results.push({ orderId: order.orderId, ok: true, shipmentId: result.shipment.id });
        created.push(result);
      } catch (error) {
        results.push({ orderId: order.orderId, ok: false, error: this.toBulkError(error) });
      }
    }
    return { results, created };
  }

  async transition(
    actor: WriteActor,
    id: string,
    data: TransitionInput,
  ): Promise<ShipmentStatusChangeResult | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      // Lock the shipment row so concurrent transitions serialize.
      const locked = await tx.$queryRaw<{ id: string; status: string; tracking_number: string }[]>`
        SELECT id, status, tracking_number
          FROM public.shipments
         WHERE id = ${id}::uuid AND company_id = ${actor.companyId}::uuid
         FOR UPDATE`;
      const row = locked[0];
      if (row === undefined) return null;
      const from = row.status as ShipmentStatus;
      const to = data.toStatus;

      if (from === to) throw new IllegalTransitionError(from, to);
      if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);

      if (to === "cancelled")
        await this.carrier.cancelShipment(actor.companyId, row.tracking_number);

      const patch: Record<string, unknown> = { status: to };
      if (to === "delivered") patch["deliveredAt"] = new Date();

      await tx.shipment.updateMany({
        where: { id, companyId: actor.companyId },
        data: stampForUpdate(actor, patch) as Prisma.ShipmentUncheckedUpdateManyInput,
      });
      const full = await tx.shipment.findFirstOrThrow({ where: { id }, select: SHIPMENT_SELECT });
      return { shipment: this.toView(full), fromStatus: from, toStatus: to };
    });
  }

  async issueWaybill(actor: WriteActor, id: string): Promise<ShipmentView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const current = await tx.shipment.findFirst({
        where: { id, companyId: actor.companyId },
        select: { id: true },
      });
      if (current === null) return null;
      await tx.shipment.updateMany({
        where: { id, companyId: actor.companyId },
        data: stampForUpdate(actor, {
          waybillIssued: true,
        }) as Prisma.ShipmentUncheckedUpdateManyInput,
      });
      const full = await tx.shipment.findFirstOrThrow({ where: { id }, select: SHIPMENT_SELECT });
      return this.toView(full);
    });
  }

  // ---- shipping cost ---------------------------------------------------------

  async getSettings(companyId: string): Promise<ShippingSettingsView> {
    return this.tenantTx(companyId, async (tx) => {
      const row = await tx.shippingSettings.findUnique({
        where: { companyId },
        select: { defaultFeeMinor: true, manualOrderFeeMinor: true },
      });
      return {
        defaultFeeMinor: Number(row?.defaultFeeMinor ?? 0),
        manualOrderFeeMinor: Number(row?.manualOrderFeeMinor ?? DEFAULT_MANUAL_ORDER_FEE_MINOR),
      };
    });
  }

  async updateSettings(
    actor: WriteActor,
    data: ShippingSettingsView,
  ): Promise<ShippingSettingsView> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const patch = {
        defaultFeeMinor: BigInt(data.defaultFeeMinor),
        manualOrderFeeMinor: BigInt(data.manualOrderFeeMinor),
        updatedBy: actor.actorId,
      };
      const row = await tx.shippingSettings.upsert({
        where: { companyId: actor.companyId },
        create: { companyId: actor.companyId, ...patch },
        update: patch,
        select: { defaultFeeMinor: true, manualOrderFeeMinor: true },
      });
      return {
        defaultFeeMinor: Number(row.defaultFeeMinor),
        manualOrderFeeMinor: Number(row.manualOrderFeeMinor),
      };
    });
  }

  async updateFee(
    actor: WriteActor,
    id: string,
    feeMinor: number,
  ): Promise<ShipmentFeeChangeResult | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const current = await tx.shipment.findFirst({
        where: { id, companyId: actor.companyId },
        select: { fee: true },
      });
      if (current === null) return null;
      await tx.shipment.updateMany({
        where: { id, companyId: actor.companyId },
        data: stampForUpdate(actor, {
          fee: BigInt(feeMinor),
        }) as Prisma.ShipmentUncheckedUpdateManyInput,
      });
      const full = await tx.shipment.findFirstOrThrow({ where: { id }, select: SHIPMENT_SELECT });
      return { shipment: this.toView(full), fromFeeMinor: Number(current.fee) };
    });
  }

  /**
   * A new shipment's carrier cost. The storefront charges the customer what the
   * carrier charges us, so its orders cost their own shipping price; a free-
   * shipping one is still paid for by us, so it takes the company default, as
   * every staff-entered order does. The default is zero until one is set.
   */
  private async initialFee(tx: Tx, companyId: string, order: ShippableOrder): Promise<bigint> {
    if (order.salesChannel === "storefront" && order.shippingFee > 0n) return order.shippingFee;
    const row = await tx.shippingSettings.findUnique({
      where: { companyId },
      select: { defaultFeeMinor: true },
    });
    return row?.defaultFeeMinor ?? 0n;
  }

  // ---- internals: tenant tx + views -----------------------------------------

  private tenantTx<T>(companyId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return fn(tx);
    });
  }

  private toView(row: ShipmentRow): ShipmentView {
    return {
      id: row.id,
      orderId: row.orderId,
      carrier: row.carrier,
      trackingNumber: row.trackingNumber,
      status: row.status as ShipmentStatus,
      fee: Number(row.fee),
      waybillIssued: row.waybillIssued,
      deliveredAt: row.deliveredAt === null ? null : row.deliveredAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  // ---- internals: idempotency + error mapping -------------------------------

  private async findByIdempotencyKey(
    tx: Tx,
    companyId: string,
    key: string | null | undefined,
  ): Promise<ShipmentRow | null> {
    if (key === null || key === undefined) return null;
    return tx.shipment.findFirst({
      where: { companyId, idempotencyKey: key },
      select: SHIPMENT_SELECT,
    });
  }

  private async replayOnKeyConflict(
    tx: Tx,
    companyId: string,
    key: string | null | undefined,
    error: unknown,
  ): Promise<ShipmentRow | null> {
    if (key === null || key === undefined) return null;
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
      return null;
    }
    if (!String(error.meta?.["target"] ?? "").includes("idempotency")) return null;
    return this.findByIdempotencyKey(tx, companyId, key);
  }

  private toBulkError(error: unknown): { code: string; message: string } {
    if (
      error instanceof OrderNotShippableError ||
      error instanceof DuplicateActiveShipmentError ||
      error instanceof ReferenceNotFoundError ||
      error instanceof CarrierNotConnectedError ||
      error instanceof CustomerAddressMissingError ||
      error instanceof CustomerAddressNotMappedError ||
      error instanceof CodLimitExceededError
    ) {
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    }
    if (error instanceof CarrierAuthError) {
      return {
        code: "UNPROCESSABLE_ENTITY",
        message: `${error.carrier} rejected the API key — reconnect it in settings.`,
      };
    }
    if (error instanceof CarrierRejectedError) {
      return { code: "UNPROCESSABLE_ENTITY", message: error.message };
    }
    if (error instanceof CarrierUnavailableError) {
      return { code: "SERVICE_UNAVAILABLE", message: error.message };
    }
    return { code: "INTERNAL", message: "The shipment could not be created." };
  }

  private mapWriteError(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String(error.meta?.["target"] ?? "");
      if (target.includes("idempotency")) return new DuplicateShipmentError("idempotencyKey");
    }
    return error;
  }
}

/** What pricing a shipment needs to know about its order. */
interface ShippableOrder {
  readonly salesChannel: string | null;
  readonly shippingFee: bigint;
}
