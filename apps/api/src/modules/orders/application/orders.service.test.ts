import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeysetPage } from "@cadeau/database";
import type { AccessResolverService } from "../../../shared/access/access-resolver.service";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { STOREFRONT_SYNC_SESSION } from "../../../shared/auth/system-principal";
import { AppException } from "../../../shared/errors/app-exception";
import type { OrderListView, OrderView, StatusChangeResult } from "../domain/order.entity";
import type { ProductsCatalogPort } from "../../../shared/contracts/products-catalog.port";
import type { OrdersAuditPort } from "../domain/orders-audit.port";
import type { OrdersRepositoryPort } from "../domain/orders-repository.port";
import {
  DuplicateOrderError,
  TransferNotAllowedError,
  TransferPriceRequiredError,
  IllegalTransitionError,
  InvalidListCursorError,
  PaymentStatusMismatchError,
  ReasonRequiredError,
  OrderHasDependentsError,
} from "../domain/orders.errors";
import { OrdersService } from "./orders.service";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const USER = "22222222-2222-2222-2222-222222222222";
const ORDER = "33333333-3333-3333-3333-333333333333";
const CANCEL_REASON = "44444444-4444-4444-4444-444444444444";
const CUSTOMER = "44444444-4444-4444-4444-444444444444";

/** The employee who keyed the fixture order in. */
const STAFF = "44444444-4444-4444-4444-444444444444";

function principal(overrides: Partial<RequestPrincipal> = {}): RequestPrincipal {
  return { userId: USER, sessionId: "s", companyId: COMPANY, ...overrides };
}

function order(extra: Partial<OrderView> = {}): OrderView {
  return {
    id: ORDER,
    orderNumber: 1042,
    customerId: CUSTOMER,
    customerName: "Sara",
    assigneeId: null,
    status: "new",
    followUpState: "none",
    labelId: null,
    reasonId: null,
    governorateId: null,
    warehouseId: null,
    itemCount: 1,
    subtotal: 30000,
    shippingFee: 5000,
    isGiftWrap: false,
    giftWrapFeeMinor: 0,
    discount: 0,
    total: 35000,
    collectedAmount: 0,
    paymentStatus: "unpaid",
    salesChannel: null,
    createdById: STAFF,
    source: "staff",
    statusChangedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    notes: null,
    giftWrapType: null,
    coupons: [],
    items: [
      {
        id: "i1",
        variantId: "v1",
        warehouseId: null,
        nameSnapshot: "T — L",
        quantity: 2,
        price: 15000,
        costSnapshot: 8000,
        isPlaceholder: false,
        options: [],
      },
    ],
    ...extra,
  };
}

const MOVED = {
  fromWarehouseId: "wA",
  toWarehouseId: "wB",
  fromUnitCostMinor: 9000,
  toUnitCostMinor: 9500,
  orderNumber: 1042,
  notifyVendors: true,
};

function emptyPage(): KeysetPage<OrderListView> {
  return { data: [], page: { limit: 25, nextCursor: null, hasMore: false } };
}

interface Harness {
  service: OrdersService;
  repo: { [K in keyof OrdersRepositoryPort]: ReturnType<typeof vi.fn> };
  audit: { record: ReturnType<typeof vi.fn> };
  events: { publish: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
  access: { resolve: ReturnType<typeof vi.fn> };
  products: { setMissingWholesaleCost: ReturnType<typeof vi.fn> };
}

function makeHarness(features: string[] = ["orders", "inventory"]): Harness {
  const change: StatusChangeResult = {
    order: order({ status: "processing" }),
    fromStatus: "new",
    toStatus: "processing",
    collectedDelta: 0,
  };
  const repo = {
    list: vi.fn().mockResolvedValue(emptyPage()),
    statusCounts: vi.fn().mockResolvedValue({}),
    findById: vi.fn().mockResolvedValue(order()),
    create: vi.fn().mockResolvedValue({ order: order(), replayed: false }),
    update: vi.fn().mockResolvedValue(order()),
    transition: vi.fn().mockResolvedValue(change),
    monthlyNumbers: vi.fn().mockResolvedValue([]),
    ensureStorefrontCancelReasonId: vi.fn().mockResolvedValue(CANCEL_REASON),
    recordStorefrontCancelHeld: vi.fn().mockResolvedValue(true),
    assign: vi.fn().mockResolvedValue(order({ assigneeId: USER })),
    bulkTransition: vi
      .fn()
      .mockResolvedValue({ results: [{ orderId: ORDER, ok: true }], changes: [change] }),
    bulkAssign: vi.fn().mockResolvedValue([{ orderId: ORDER, ok: true }]),
    listActivity: vi
      .fn()
      .mockResolvedValue({ data: [], page: { limit: 25, nextCursor: null, hasMore: false } }),
    listVendorGroups: vi.fn().mockResolvedValue([]),
    listItemVendors: vi.fn().mockResolvedValue({ transferable: true, items: [] }),
    listProcessingProducts: vi.fn().mockResolvedValue({}),
    transferOptions: vi.fn().mockResolvedValue({ currentUnitCostMinor: 9000, targets: [] }),
    transferItem: vi.fn().mockResolvedValue(MOVED),
    findVendorWarehouseId: vi.fn().mockResolvedValue(null),
    listVendorGroupsForWarehouse: vi.fn().mockResolvedValue([]),
    findVendorGroupById: vi.fn().mockResolvedValue(null),
    updateVendorGroupStatus: vi.fn().mockResolvedValue(null),
    creatorNames: vi.fn().mockResolvedValue({ [STAFF]: "Mona Staff" }),
    deleteTestOrder: vi.fn().mockResolvedValue(true),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const events = { publish: vi.fn().mockResolvedValue(undefined), subscribe: vi.fn() };
  // Default: unrestricted (Owner/Manager-equivalent) caller — sees every order,
  // not just ones assigned to them. Tests exercising the restricted-visibility
  // path override this with `access.resolve.mockResolvedValueOnce(...)`.
  const access = {
    resolve: vi.fn().mockResolvedValue({ features, permissions: ["orders.assign"] }),
  };
  const clock = { now: (): number => 1_700_000_000_000 };
  const products = {
    setMissingWholesaleCost: vi.fn().mockResolvedValue({ applied: true, wholesaleCostMinor: 9000 }),
  };
  const service = new OrdersService(
    repo as unknown as OrdersRepositoryPort,
    audit as unknown as OrdersAuditPort,
    events,
    clock,
    access as unknown as AccessResolverService,
    products as unknown as ProductsCatalogPort,
  );
  return { service, repo, audit, events, access, products };
}

describe("OrdersService", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("requires an active tenant", async () => {
    await expect(h.service.list(principal({ companyId: null }), {})).rejects.toBeInstanceOf(
      AppException,
    );
  });

  it("lists processing products company-wide, or only the caller's own orders", async () => {
    await h.service.listProcessingProducts(principal());
    expect(h.repo.listProcessingProducts).toHaveBeenLastCalledWith(COMPANY, null);
    h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: ["orders.read"] });
    await h.service.listProcessingProducts(principal());
    expect(h.repo.listProcessingProducts).toHaveBeenLastCalledWith(COMPANY, USER);
  });

  describe("setItemWholesalePrice", () => {
    const line = (isVendor: boolean) => ({
      transferable: false,
      items: [{ orderItemId: "i1", isVendor }],
    });

    it("prices a vendor line's product", async () => {
      h.repo.listItemVendors.mockResolvedValueOnce(line(true));
      expect(await h.service.setItemWholesalePrice(principal(), ORDER, "i1", 9000)).toEqual({
        applied: true,
        wholesaleCostMinor: 9000,
      });
      expect(h.products.setMissingWholesaleCost).toHaveBeenCalledWith(
        expect.objectContaining({ userId: USER }),
        "v1",
        9000,
      );
    });

    it("refuses the company's own product, and an unknown line", async () => {
      h.repo.listItemVendors.mockResolvedValueOnce(line(false));
      await expect(
        h.service.setItemWholesalePrice(principal(), ORDER, "i1", 9000),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        h.service.setItemWholesalePrice(principal(), ORDER, "i9", 9000),
      ).rejects.toMatchObject({ status: 404 });
      expect(h.products.setMissingWholesaleCost).not.toHaveBeenCalled();
    });
  });

  describe("transferItem", () => {
    const input = { toWarehouseId: "wB", unitCostMinor: 9500 };

    it("moves the line, then audits both vendors and prices and tells subscribers", async () => {
      const view = await h.service.transferItem(principal(), ORDER, "i1", input);
      expect(view).toEqual({ transferable: true, items: [] });
      expect(h.repo.transferItem).toHaveBeenCalledWith(
        { companyId: COMPANY, actorId: USER },
        ORDER,
        "i1",
        input,
      );
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "order.item_transferred",
          entityId: ORDER,
          changes: {
            orderItemId: "i1",
            fromWarehouseId: "wA",
            toWarehouseId: "wB",
            fromUnitCostMinor: 9000,
            toUnitCostMinor: 9500,
          },
        }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "order_item.vendor_transferred",
          payload: {
            orderId: ORDER,
            orderNumber: 1042,
            orderItemId: "i1",
            fromWarehouseId: "wA",
            toWarehouseId: "wB",
            notifyVendors: true,
          },
        }),
      );
    });

    it.each([new TransferNotAllowedError(), new TransferPriceRequiredError()])(
      "answers a refused transfer with 422 and records nothing (%s)",
      async (error) => {
        h.repo.transferItem.mockRejectedValueOnce(error);
        await expect(h.service.transferItem(principal(), ORDER, "i1", input)).rejects.toMatchObject(
          { status: 422 },
        );
        expect(h.audit.record).not.toHaveBeenCalled();
        expect(h.events.publish).not.toHaveBeenCalled();
      },
    );

    it("is a 404 for a line that is not on the order", async () => {
      h.repo.transferItem.mockResolvedValueOnce(null);
      h.repo.transferOptions.mockResolvedValueOnce(null);
      await expect(h.service.transferItem(principal(), ORDER, "i9", input)).rejects.toMatchObject({
        status: 404,
      });
      await expect(h.service.transferOptions(principal(), ORDER, "i9")).rejects.toMatchObject({
        status: 404,
      });
    });

    it("hides an order the caller may not see", async () => {
      h.access.resolve.mockResolvedValue({ features: ["orders"], permissions: ["orders.manage"] });
      h.repo.findById.mockResolvedValue(order({ assigneeId: STAFF }));
      await expect(h.service.transferItem(principal(), ORDER, "i1", input)).rejects.toMatchObject({
        status: 404,
      });
      expect(h.repo.transferItem).not.toHaveBeenCalled();
    });
  });

  describe("deleteTestOrder", () => {
    it("deletes a test order and leaves an audit trail naming it", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ status: "test" }));
      await h.service.deleteTestOrder(principal(), ORDER);
      expect(h.repo.deleteTestOrder).toHaveBeenCalledWith(
        { companyId: COMPANY, actorId: USER },
        ORDER,
      );
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "order.deleted",
          entityType: "order",
          entityId: ORDER,
          changes: expect.objectContaining({ orderNumber: 1042, customerName: "Sara" }),
        }),
      );
    });

    it("is a 404 for an unknown order", async () => {
      h.repo.findById.mockResolvedValueOnce(null);
      await expect(h.service.deleteTestOrder(principal(), ORDER)).rejects.toMatchObject({
        status: 404,
      });
      expect(h.repo.deleteTestOrder).not.toHaveBeenCalled();
    });

    it("refuses anything but a test order with a 422", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ status: "cancelled" }));
      await expect(h.service.deleteTestOrder(principal(), ORDER)).rejects.toMatchObject({
        status: 422,
      });
      expect(h.repo.deleteTestOrder).not.toHaveBeenCalled();
    });

    it("explains a blocked delete with a 409 naming the blocker", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ status: "test" }));
      h.repo.deleteTestOrder.mockRejectedValueOnce(new OrderHasDependentsError("shipment"));
      await expect(h.service.deleteTestOrder(principal(), ORDER)).rejects.toMatchObject({
        status: 409,
      });
      expect(h.audit.record).not.toHaveBeenCalled();
    });
  });

  describe("who entered the order (createdBy)", () => {
    const manager = { features: ["orders"], permissions: ["orders.assign", "orders.view_creator"] };
    const agent = { features: ["orders"], permissions: ["orders.assign"] };

    it("shows the employee's name to a manager, on the detail view", async () => {
      h.access.resolve.mockResolvedValue(manager);
      const view = await h.service.getOne(principal(), ORDER);
      expect(view.createdBy).toEqual({ id: STAFF, name: "Mona Staff" });
      expect(h.repo.creatorNames).toHaveBeenCalledWith(COMPANY, [STAFF]);
    });

    it("shows it on every list row too, resolving names in one read", async () => {
      h.access.resolve.mockResolvedValue(manager);
      h.repo.list.mockResolvedValueOnce({
        ...emptyPage(),
        data: [
          order(),
          order({ id: "o2" }),
          order({ id: "o3", createdById: null, source: "unknown" }),
        ],
      });
      const page = await h.service.list(principal(), {});
      expect(page.data.map((o) => o.createdBy)).toEqual([
        { id: STAFF, name: "Mona Staff" },
        { id: STAFF, name: "Mona Staff" },
        null,
      ]);
      expect(h.repo.creatorNames).toHaveBeenCalledTimes(1);
      expect(h.repo.creatorNames).toHaveBeenCalledWith(COMPANY, [STAFF]);
    });

    it("never names anyone for a storefront order — it was not keyed in by staff", async () => {
      h.access.resolve.mockResolvedValue(manager);
      h.repo.findById.mockResolvedValueOnce(
        order({ source: "storefront", salesChannel: "storefront" }),
      );
      const view = await h.service.getOne(principal(), ORDER);
      expect(view.createdBy).toBeNull();
      expect(view.source).toBe("storefront");
    });

    it("hides it entirely from a caller without orders.view_creator", async () => {
      h.access.resolve.mockResolvedValue(agent);
      const view = await h.service.getOne(principal(), ORDER);
      expect(view).not.toHaveProperty("createdBy");
      expect(h.repo.creatorNames).not.toHaveBeenCalled();
    });

    it("falls back to null when the creator is no longer a member", async () => {
      h.access.resolve.mockResolvedValue(manager);
      h.repo.creatorNames.mockResolvedValueOnce({});
      const view = await h.service.getOne(principal(), ORDER);
      expect(view.createdBy).toEqual({ id: STAFF, name: null });
    });
  });

  describe("create", () => {
    const body = { customerId: CUSTOMER, items: [{ variantId: "v1", quantity: 2, price: 15000 }] };

    it("audits and emits order.created on a fresh create", async () => {
      await h.service.create(principal(), body);
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "order.created", entityType: "order" }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: "order.created" }),
      );
    });

    it("emits a storefront-synced order with no actor, but still audits the connection's admin", async () => {
      await h.service.create(principal({ sessionId: STOREFRONT_SYNC_SESSION }), body);
      // The event must not name the admin, or notifications skip them as "their own action".
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: "order.created", actorId: null }),
      );
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "order.created", actorId: USER }),
      );
    });

    it("emits a person's order with them as the actor", async () => {
      await h.service.create(principal(), body);
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: "order.created", actorId: USER }),
      );
    });

    it("writes nothing on an idempotent replay", async () => {
      h.repo.create.mockResolvedValueOnce({ order: order(), replayed: true });
      await h.service.create(principal(), body);
      expect(h.audit.record).not.toHaveBeenCalled();
      expect(h.events.publish).not.toHaveBeenCalled();
    });

    it("maps a duplicate idempotency key to 409", async () => {
      h.repo.create.mockRejectedValueOnce(new DuplicateOrderError());
      await expect(h.service.create(principal(), body)).rejects.toMatchObject({ status: 409 });
    });

    it("maps a paymentStatus/collectedAmount mismatch to 422", async () => {
      h.repo.create.mockRejectedValueOnce(new PaymentStatusMismatchError());
      await expect(h.service.create(principal(), body)).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("transition", () => {
    it("passes applyStock=true when the inventory feature is enabled", async () => {
      await h.service.transition(principal(), ORDER, { toStatus: "processing" });
      expect(h.repo.transition).toHaveBeenCalledWith(
        expect.anything(),
        ORDER,
        expect.objectContaining({ applyStock: true }),
      );
    });

    it("passes applyStock=false when inventory is off for the company", async () => {
      h = makeHarness(["orders"]);
      await h.service.transition(principal(), ORDER, { toStatus: "processing" });
      expect(h.repo.transition).toHaveBeenCalledWith(
        expect.anything(),
        ORDER,
        expect.objectContaining({ applyStock: false }),
      );
    });

    it("audits and emits order.status_changed", async () => {
      await h.service.transition(principal(), ORDER, { toStatus: "processing" });
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "order.status_changed" }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "order.status_changed",
          payload: expect.objectContaining({ fromStatus: "new", toStatus: "processing" }),
        }),
      );
    });

    it("audits and emits payment.collected when completing collects the balance", async () => {
      h.repo.transition.mockResolvedValueOnce({
        order: order({ status: "completed", collectedAmount: 100000, paymentStatus: "paid" }),
        fromStatus: "delivered",
        toStatus: "completed",
        collectedDelta: 50000,
      });
      await h.service.transition(principal(), ORDER, { toStatus: "completed" });
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "order.payment_collected",
          changes: { amountMinor: 50000 },
        }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "payment.collected",
          payload: expect.objectContaining({ amountMinor: 50000 }),
        }),
      );
    });

    it("emits no payment.collected for a transition that collected nothing", async () => {
      await h.service.transition(principal(), ORDER, { toStatus: "processing" });
      const paymentEmit = h.events.publish.mock.calls.find(([e]) => e.type === "payment.collected");
      expect(paymentEmit).toBeUndefined();
    });

    it("maps an illegal transition to 422", async () => {
      h.repo.transition.mockRejectedValueOnce(new IllegalTransitionError("new", "delivered"));
      await expect(
        h.service.transition(principal(), ORDER, { toStatus: "delivered" }),
      ).rejects.toMatchObject({ status: 422 });
    });

    it("maps a missing cancel reason to 422", async () => {
      h.repo.transition.mockRejectedValueOnce(new ReasonRequiredError());
      await expect(
        h.service.transition(principal(), ORDER, { toStatus: "cancelled" }),
      ).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("monthlyNumbers (orders board `50/5` label)", () => {
    const OTHER = "55555555-5555-5555-5555-555555555555";

    it("returns each visible order's number within its month", async () => {
      h.repo.monthlyNumbers.mockResolvedValueOnce([
        { id: ORDER, assigneeId: null, monthlyNumber: 5 },
      ]);
      await expect(h.service.monthlyNumbers(principal(), ORDER)).resolves.toEqual({ [ORDER]: 5 });
      expect(h.repo.monthlyNumbers).toHaveBeenCalledWith(COMPANY, [ORDER]);
    });

    it("leaves out orders a restricted caller cannot see, as getOne does", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      h.repo.monthlyNumbers.mockResolvedValueOnce([
        { id: ORDER, assigneeId: USER, monthlyNumber: 5 },
        { id: OTHER, assigneeId: null, monthlyNumber: 6 },
      ]);
      await expect(h.service.monthlyNumbers(principal(), `${ORDER},${OTHER}`)).resolves.toEqual({
        [ORDER]: 5,
      });
    });

    it("rejects a non-UUID id and an oversized batch before touching the database", async () => {
      await expect(h.service.monthlyNumbers(principal(), "not-a-uuid")).rejects.toBeInstanceOf(
        AppException,
      );
      const tooMany = Array.from(
        { length: 101 },
        (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
      ).join(",");
      await expect(h.service.monthlyNumbers(principal(), tooMany)).rejects.toBeInstanceOf(
        AppException,
      );
      expect(h.repo.monthlyNumbers).not.toHaveBeenCalled();
    });

    it("answers an empty or missing id list with nothing, without a query", async () => {
      await expect(h.service.monthlyNumbers(principal(), undefined)).resolves.toEqual({});
      expect(h.repo.monthlyNumbers).not.toHaveBeenCalled();
    });
  });

  describe("cancelForStorefront (storefront-order-sync, 2026-09-07 incident)", () => {
    it("cancels the order via the normal transition path", async () => {
      await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toEqual({
        status: "cancelled",
      });
      expect(h.repo.transition).toHaveBeenCalledWith(
        expect.anything(),
        ORDER,
        expect.objectContaining({ toStatus: "cancelled" }),
      );
    });

    /**
     * The 2026-09-12 regression: cancelling *requires* a `cancel`-kind reason
     * (`requiresReason` → `assertCancelReason`), this method passed none, and
     * a bare `catch {}` ate the resulting `ReasonRequiredError` — so every
     * storefront cancellation silently did nothing. Asserting the reason is
     * actually supplied is the whole point of this test.
     */
    it("supplies the reserved cancel reason, without which the repository refuses", async () => {
      await h.service.cancelForStorefront(principal(), ORDER);
      expect(h.repo.ensureStorefrontCancelReasonId).toHaveBeenCalledWith(COMPANY);
      expect(h.repo.transition).toHaveBeenCalledWith(
        expect.anything(),
        ORDER,
        expect.objectContaining({ toStatus: "cancelled", reasonId: CANCEL_REASON }),
      );
    });

    it("reports an already-cancelled order as cancelled without transitioning", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ status: "cancelled" }));
      await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toEqual({
        status: "cancelled",
      });
      expect(h.repo.transition).not.toHaveBeenCalled();
    });

    it("reports skipped — never throws — when cancelling is an illegal transition", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ status: "shipped" }));
      await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toEqual({
        status: "skipped",
        reason: 'Cancelling is not a legal transition from "shipped".',
      });
      expect(h.repo.transition).not.toHaveBeenCalled();
    });

    /**
     * The counterpart to the regression above: a failure that is *not* an
     * expected refusal must surface, not be swallowed into a false success.
     */
    it("propagates an unexpected transition failure instead of swallowing it", async () => {
      h.repo.transition.mockRejectedValueOnce(new ReasonRequiredError());
      await expect(h.service.cancelForStorefront(principal(), ORDER)).rejects.toBeInstanceOf(
        AppException,
      );
    });

    describe("when money is recorded on the order (order 305, 2026-12-25)", () => {
      const paid = (extra = {}) =>
        order({ status: "processing", collectedAmount: 222700, paymentStatus: "paid", ...extra });

      it.each([222700, 100])("keeps the order and alerts staff (collected %i)", async (amount) => {
        h.repo.findById.mockResolvedValueOnce(paid({ collectedAmount: amount }));
        await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toEqual({
          status: "skipped",
          reason: "The order has a collected payment; left for staff to review.",
        });
        expect(h.repo.transition).not.toHaveBeenCalled();
        expect(h.repo.recordStorefrontCancelHeld).toHaveBeenCalledWith(
          expect.objectContaining({ companyId: COMPANY }),
          ORDER,
        );
        expect(h.events.publish).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: "order.storefront_cancel_held",
            companyId: COMPANY,
            payload: { orderId: ORDER, collectedMinor: amount },
          }),
        );
      });

      it("does not alert again when the store repeats the same cancellation", async () => {
        h.repo.findById.mockResolvedValueOnce(paid());
        h.repo.recordStorefrontCancelHeld.mockResolvedValueOnce(false);
        await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toMatchObject({
          status: "skipped",
        });
        expect(h.events.publish).not.toHaveBeenCalled();
      });

      it("raises no alert for an order that could not be cancelled anyway", async () => {
        h.repo.findById.mockResolvedValueOnce(paid({ status: "shipped" }));
        await h.service.cancelForStorefront(principal(), ORDER);
        expect(h.repo.recordStorefrontCancelHeld).not.toHaveBeenCalled();
        expect(h.events.publish).not.toHaveBeenCalled();
      });
    });

    it("reports skipped when the order doesn't exist", async () => {
      h.repo.findById.mockResolvedValueOnce(null);
      await expect(h.service.cancelForStorefront(principal(), ORDER)).resolves.toEqual({
        status: "skipped",
        reason: "Order not found.",
      });
      expect(h.repo.transition).not.toHaveBeenCalled();
    });
  });

  describe("update", () => {
    it("emits payment.collected when the collected amount rises", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ collectedAmount: 0 }));
      h.repo.update.mockResolvedValueOnce(order({ collectedAmount: 35000, paymentStatus: "paid" }));
      await h.service.update(principal(), ORDER, { collectedAmount: 35000 });
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "payment.collected",
          payload: expect.objectContaining({ amountMinor: 35000 }),
        }),
      );
    });

    it("does not emit payment.collected when money did not change", async () => {
      h.repo.findById.mockResolvedValueOnce(order({ collectedAmount: 10000 }));
      h.repo.update.mockResolvedValueOnce(order({ collectedAmount: 10000 }));
      await h.service.update(principal(), ORDER, { notes: "hi" });
      const paymentEmit = h.events.publish.mock.calls.find(([e]) => e.type === "payment.collected");
      expect(paymentEmit).toBeUndefined();
    });

    it("throws 404 when the order to update is absent", async () => {
      h.repo.findById.mockResolvedValueOnce(null);
      await expect(h.service.update(principal(), ORDER, { notes: "x" })).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  describe("assign", () => {
    it("audits and emits order.assigned", async () => {
      await h.service.assign(principal(), ORDER, USER);
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "order.assigned" }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "order.assigned",
          payload: { orderId: ORDER, assigneeId: USER },
        }),
      );
    });
  });

  describe("bulk", () => {
    it("emits one status_changed per successful item", async () => {
      const results = await h.service.bulkTransition(principal(), [ORDER], {
        toStatus: "processing",
      });
      expect(results).toEqual([{ orderId: ORDER, ok: true }]);
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: "order.status_changed" }),
      );
    });

    it("audits + emits order.assigned per successful bulk assign, skipping failures", async () => {
      h.repo.bulkAssign.mockResolvedValueOnce([
        { orderId: ORDER, ok: true },
        { orderId: "x", ok: false, error: { code: "NOT_FOUND", message: "no" } },
      ]);
      await h.service.bulkAssign(principal(), [ORDER, "x"], USER);
      const assignEmits = h.events.publish.mock.calls.filter(([e]) => e.type === "order.assigned");
      expect(assignEmits).toHaveLength(1);
    });
  });

  describe("smart-paste + import", () => {
    it("parses pasted text deterministically without touching the repo", () => {
      const draft = h.service.parse(principal(), "Name: Sara\n01001234567\n2 x Shirt");
      expect(draft.name).toBe("Sara");
      expect(draft.phone).toBe("+201001234567");
      expect(draft.items).toEqual([{ name: "Shirt", quantity: 2 }]);
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("imports CSV rows, reporting a per-row result", async () => {
      h.repo.create.mockResolvedValue({ order: order(), replayed: false });
      const csv = "customer,variant,qty,price\n" + `${CUSTOMER},v1,2,15000\n,v2,1,1000`;
      const { results } = await h.service.importOrders(principal(), csv, {
        customerId: "customer",
        variantId: "variant",
        quantity: "qty",
        price: "price",
      });
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ row: 1, ok: true });
      expect(results[1]).toMatchObject({ row: 2, ok: false }); // missing customer
    });

    it("records a per-row failure when a create throws", async () => {
      h.repo.create.mockRejectedValueOnce(new IllegalTransitionError("new", "x"));
      const csv = "customer,variant,qty,price\n" + `${CUSTOMER},v1,2,15000`;
      const { results } = await h.service.importOrders(principal(), csv, {
        customerId: "customer",
        variantId: "variant",
        quantity: "qty",
        price: "price",
      });
      expect(results[0]).toMatchObject({ row: 1, ok: false });
    });
  });

  describe("reads", () => {
    it("getOne throws 404 when absent", async () => {
      h.repo.findById.mockResolvedValueOnce(null);
      await expect(h.service.getOne(principal(), ORDER)).rejects.toMatchObject({ status: 404 });
    });

    it("returns status counts", async () => {
      h.repo.statusCounts.mockResolvedValueOnce({ new: 2 });
      expect(await h.service.statusCounts(principal(), {})).toEqual({ new: 2 });
    });

    it("listActivity throws 404 when the order is absent", async () => {
      h.repo.listActivity.mockResolvedValueOnce(null);
      await expect(
        h.service.listActivity(principal(), ORDER, undefined, undefined),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("listVendorGroups throws 404 when the order is absent", async () => {
      h.repo.findById.mockResolvedValueOnce(null);
      await expect(h.service.listVendorGroups(principal(), ORDER)).rejects.toMatchObject({
        status: 404,
      });
      expect(h.repo.listVendorGroups).not.toHaveBeenCalled();
    });

    it("listVendorGroups delegates to the repository and audits/emits nothing (Vendor Accounts, Phase 2)", async () => {
      h.repo.findById.mockResolvedValueOnce(order());
      h.repo.listVendorGroups.mockResolvedValueOnce([
        {
          id: "g1",
          warehouseId: "w1",
          warehouseName: "Main",
          warehouseCode: null,
          vendorMemberId: null,
          vendorName: null,
          status: "new",
          items: [],
        },
      ]);
      const groups = await h.service.listVendorGroups(principal(), ORDER);
      expect(groups).toHaveLength(1);
      expect(h.repo.listVendorGroups).toHaveBeenCalledWith(
        { companyId: COMPANY, actorId: USER },
        ORDER,
      );
      expect(h.audit.record).not.toHaveBeenCalled();
      expect(h.events.publish).not.toHaveBeenCalled();
    });

    it("listMyVendorGroups returns an empty list for a caller with no vendor membership", async () => {
      h.repo.findVendorWarehouseId.mockResolvedValueOnce(null);
      const groups = await h.service.listMyVendorGroups(principal());
      expect(groups).toEqual([]);
      expect(h.repo.listVendorGroupsForWarehouse).not.toHaveBeenCalled();
    });

    it("listMyVendorGroups delegates to the repository for the caller's warehouse", async () => {
      h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
      h.repo.listVendorGroupsForWarehouse.mockResolvedValueOnce([{ id: "g1" }]);
      const groups = await h.service.listMyVendorGroups(principal());
      expect(groups).toEqual([{ id: "g1" }]);
      expect(h.repo.listVendorGroupsForWarehouse).toHaveBeenCalledWith(COMPANY, "w1");
    });

    it("rejects an invalid list query with 400", async () => {
      await expect(h.service.list(principal(), { sort: "bogus" })).rejects.toMatchObject({
        status: 400,
      });
    });

    it("maps a bad cursor from the repository to 400", async () => {
      h.repo.list.mockRejectedValueOnce(new InvalidListCursorError());
      await expect(h.service.list(principal(), { cursor: "x" })).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  describe("visibility scoping (EPIC-15: orders.assign)", () => {
    const OTHER_USER = "55555555-5555-5555-5555-555555555555";

    it("list forces assigneeId to the caller when they lack orders.assign", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      await h.service.list(principal(), { assigneeId: OTHER_USER });
      expect(h.repo.list).toHaveBeenCalledWith(
        COMPANY,
        expect.objectContaining({
          assigneeId: USER,
        }),
      );
    });

    it("list leaves the query untouched when the caller holds orders.assign", async () => {
      await h.service.list(principal(), { assigneeId: OTHER_USER });
      expect(h.repo.list).toHaveBeenCalledWith(
        COMPANY,
        expect.objectContaining({
          assigneeId: OTHER_USER,
        }),
      );
    });

    it("getOne 404s when the caller lacks orders.assign and isn't the assignee", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      h.repo.findById.mockResolvedValueOnce(order({ assigneeId: OTHER_USER }));
      await expect(h.service.getOne(principal(), ORDER)).rejects.toMatchObject({ status: 404 });
    });

    it("listVendorGroups 404s when the caller lacks orders.assign and isn't the assignee (same rule as getOne)", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      h.repo.findById.mockResolvedValueOnce(order({ assigneeId: OTHER_USER }));
      await expect(h.service.listVendorGroups(principal(), ORDER)).rejects.toMatchObject({
        status: 404,
      });
      expect(h.repo.listVendorGroups).not.toHaveBeenCalled();
    });

    it("getOne succeeds for the assignee even without orders.assign", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      h.repo.findById.mockResolvedValueOnce(order({ assigneeId: USER }));
      await expect(h.service.getOne(principal(), ORDER)).resolves.toMatchObject({
        assigneeId: USER,
      });
    });

    it("transition 404s a member trying to act on an order not assigned to them", async () => {
      h.access.resolve.mockResolvedValueOnce({ features: ["orders"], permissions: [] });
      h.repo.findById.mockResolvedValueOnce(order({ assigneeId: OTHER_USER }));
      await expect(
        h.service.transition(principal(), ORDER, { toStatus: "processing" }),
      ).rejects.toMatchObject({ status: 404 });
      expect(h.repo.transition).not.toHaveBeenCalled();
    });

    it("bulkTransition drops ids the caller can't see into not-found results", async () => {
      // Two calls happen under the hood (feature-flag read + visibility check) —
      // persist the restricted grant across both.
      h.access.resolve.mockResolvedValue({ features: ["orders"], permissions: [] });
      h.repo.findById.mockResolvedValueOnce(order({ id: "other", assigneeId: OTHER_USER }));
      h.repo.bulkTransition.mockResolvedValueOnce({ results: [], changes: [] });
      const results = await h.service.bulkTransition(principal(), ["other"], {
        toStatus: "processing",
      });
      expect(results).toEqual([
        { orderId: "other", ok: false, error: { code: "NOT_FOUND", message: "Order not found." } },
      ]);
      expect(h.repo.bulkTransition).toHaveBeenCalledWith(expect.anything(), [], expect.anything());
    });
  });
});

describe("OrdersService — updateMyVendorGroupStatus (Vendor Accounts, Phase 3)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("404s when the caller has no active vendor membership at all", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce(null);
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "processing"),
    ).rejects.toMatchObject({ status: 404 });
    expect(h.repo.findVendorGroupById).not.toHaveBeenCalled();
  });

  it("404s when the group belongs to a different warehouse (never leaks existence)", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w2",
      status: "new",
    });
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "processing"),
    ).rejects.toMatchObject({ status: 404 });
    expect(h.repo.updateVendorGroupStatus).not.toHaveBeenCalled();
  });

  it("404s when the group id does not exist in this tenant", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce(null);
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g9", "processing"),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("422s an invalid toStatus value", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "new",
    });
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "not-a-status"),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("lets a vendor skip ahead — a packed-and-handed-over order goes straight to delivered", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "new",
    });
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      orderNumber: 1042,
      warehouseId: "w1",
      warehouseName: "Main",
      warehouseCode: null,
      vendorMemberId: null,
      vendorName: null,
      status: "delivered",
      items: [],
    });

    const updated = await h.service.updateMyVendorGroupStatus(principal(), "g1", "delivered");

    expect(updated.status).toBe("delivered");
    expect(h.repo.updateVendorGroupStatus).toHaveBeenCalledWith(
      { companyId: COMPANY, actorId: USER },
      "g1",
      "new",
      "delivered",
    );
  });

  it("422s re-setting the status the group is already in", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "ready",
    });
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "ready"),
    ).rejects.toMatchObject({ status: 422 });
    expect(h.repo.updateVendorGroupStatus).not.toHaveBeenCalled();
  });

  it("422s moving backward", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "processing",
    });
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "new"),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("409s when the group already moved past the expected status (concurrent change)", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "new",
    });
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce(null);
    await expect(
      h.service.updateMyVendorGroupStatus(principal(), "g1", "processing"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("advances the status, records an audit row, and publishes the event", async () => {
    h.repo.findVendorWarehouseId.mockResolvedValueOnce("w1");
    h.repo.findVendorGroupById.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      warehouseId: "w1",
      status: "new",
    });
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce({
      id: "g1",
      orderId: "o1",
      orderNumber: 1042,
      warehouseId: "w1",
      warehouseName: "Main",
      warehouseCode: null,
      vendorMemberId: null,
      vendorName: null,
      status: "processing",
      items: [],
    });

    const updated = await h.service.updateMyVendorGroupStatus(principal(), "g1", "processing");

    expect(updated.status).toBe("processing");
    expect(h.repo.updateVendorGroupStatus).toHaveBeenCalledWith(
      { companyId: COMPANY, actorId: USER },
      "g1",
      "new",
      "processing",
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "order_vendor_group.status_changed",
        entityType: "order_vendor_group",
        entityId: "g1",
        changes: {
          orderId: "o1",
          warehouseId: "w1",
          from: "new",
          to: "processing",
          override: false,
        },
      }),
    );
    expect(h.events.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "order_vendor_group.status_changed",
        payload: {
          orderId: "o1",
          orderVendorGroupId: "g1",
          warehouseId: "w1",
          fromStatus: "new",
          toStatus: "processing",
          override: false,
        },
      }),
    );
  });
});

describe("OrdersService — overrideVendorGroupStatus (manager correction)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  const group = (status: string) => ({
    id: "g1",
    orderId: "o1",
    warehouseId: "w1",
    status,
  });

  const moved = (status: string) => ({
    id: "g1",
    orderId: "o1",
    orderNumber: 1042,
    warehouseId: "w1",
    warehouseName: "Main",
    warehouseCode: null,
    vendorMemberId: null,
    vendorName: null,
    status,
    items: [],
  });

  it("404s when the group id does not exist in this tenant", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(null);
    await expect(
      h.service.overrideVendorGroupStatus(principal(), "o1", "g9", "new"),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("404s when the group belongs to a different order than the one in the path", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce({ ...group("delivered"), orderId: "other" });
    await expect(
      h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "new"),
    ).rejects.toMatchObject({ status: 404 });
    expect(h.repo.updateVendorGroupStatus).not.toHaveBeenCalled();
  });

  it("422s an unrecognized toStatus", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(group("new"));
    await expect(
      h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "not-a-status"),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("422s a no-op, so the audit trail never carries an empty transition", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(group("ready"));
    await expect(
      h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "ready"),
    ).rejects.toMatchObject({ status: 422 });
    expect(h.repo.updateVendorGroupStatus).not.toHaveBeenCalled();
  });

  it("409s when the group moved off the expected status first (concurrent change)", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(group("delivered"));
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce(null);
    await expect(
      h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "ready"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("does not need the caller to be a vendor at all", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(group("delivered"));
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce(moved("processing"));

    await h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "processing");

    expect(h.repo.findVendorWarehouseId).not.toHaveBeenCalled();
  });

  it("moves a group backward and marks the change as an override", async () => {
    h.repo.findVendorGroupById.mockResolvedValueOnce(group("delivered"));
    h.repo.updateVendorGroupStatus.mockResolvedValueOnce(moved("new"));

    const updated = await h.service.overrideVendorGroupStatus(principal(), "o1", "g1", "new");

    expect(updated.status).toBe("new");
    expect(h.repo.updateVendorGroupStatus).toHaveBeenCalledWith(
      { companyId: COMPANY, actorId: USER },
      "g1",
      "delivered",
      "new",
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "order_vendor_group.status_changed",
        entityId: "g1",
        changes: {
          orderId: "o1",
          warehouseId: "w1",
          from: "delivered",
          to: "new",
          override: true,
        },
      }),
    );
    expect(h.events.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "order_vendor_group.status_changed",
        payload: {
          orderId: "o1",
          orderVendorGroupId: "g1",
          warehouseId: "w1",
          fromStatus: "delivered",
          toStatus: "new",
          override: true,
        },
      }),
    );
  });
});
