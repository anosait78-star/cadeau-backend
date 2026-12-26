import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent, DomainEventType } from "../../../shared/events/event-catalog";
import type { EventBusPort, EventHandler } from "../../../shared/events/event-bus.port";
import type { Clock } from "../../../shared/time/clock";
import type { CustomerMessagingPort } from "../domain/customer-messaging.port";
import type { DeliveryQueuePort } from "../domain/delivery-queue.port";
import type { MessagingFactsPort } from "../domain/messaging-facts.port";
import type { NotificationsAuditPort } from "../domain/notifications-audit.port";
import type { NotificationsRepositoryPort } from "../domain/notifications-repository.port";
import type { OrderFactsPort } from "../domain/order-facts.port";
import { NotificationDispatchService } from "./notification-dispatch.service";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const ASSIGNEE = "22222222-2222-2222-2222-222222222222";
const ORDER = "33333333-3333-3333-3333-333333333333";
const OWNER = "44444444-4444-4444-4444-444444444444";
const THREAD = "88888888-8888-8888-8888-888888888888";
const VENDOR = "99999999-9999-9999-9999-999999999999";
const ACTOR = "actor1";
const CUSTOMER_NAME = "Layla Hassan";

function createdEvent(actorId: string | null = ACTOR): DomainEvent<"order.created"> {
  return {
    type: "order.created",
    companyId: COMPANY,
    actorId,
    occurredAt: 1_700_000_000_000,
    payload: { orderId: ORDER },
  };
}

function statusChangedEvent(): DomainEvent<"order.status_changed"> {
  return {
    type: "order.status_changed",
    companyId: COMPANY,
    actorId: "actor1",
    occurredAt: 1_700_000_000_000,
    payload: { orderId: ORDER, fromStatus: "processing", toStatus: "shipped" },
  };
}

function paymentCollectedEvent(): DomainEvent<"payment.collected"> {
  return {
    type: "payment.collected",
    companyId: COMPANY,
    actorId: "actor1",
    occurredAt: 1_700_000_000_000,
    payload: { orderId: ORDER, amountMinor: 1500 },
  };
}

function enteredProcessingEvent(): DomainEvent<"order.status_changed"> {
  return {
    type: "order.status_changed",
    companyId: COMPANY,
    actorId: "actor1",
    occurredAt: 1_700_000_000_000,
    payload: { orderId: ORDER, fromStatus: "new", toStatus: "processing" },
  };
}

function messageCreatedEvent(
  senderKind: "vendor" | "staff",
  actorId: string | null = ACTOR,
): DomainEvent<"message.created"> {
  return {
    type: "message.created",
    companyId: COMPANY,
    actorId,
    occurredAt: 1_700_000_000_000,
    payload: { threadId: THREAD, warehouseId: "w1", senderKind, preview: "hi there" },
  };
}

interface Harness {
  service: NotificationDispatchService;
  handlers: Map<DomainEventType, EventHandler<DomainEventType>>;
  repo: { [K in keyof NotificationsRepositoryPort]: ReturnType<typeof vi.fn> };
  audit: { record: ReturnType<typeof vi.fn> };
  deliveryQueue: { [K in keyof DeliveryQueuePort]: ReturnType<typeof vi.fn> };
  customerMessaging: { send: ReturnType<typeof vi.fn> };
  events: { publish: ReturnType<typeof vi.fn> };
  orderFacts: {
    findById: ReturnType<typeof vi.fn>;
    listVendorGroupRecipients: ReturnType<typeof vi.fn>;
    listNewOrderRecipients: ReturnType<typeof vi.fn>;
  };
  messagingFacts: {
    findThreadVendor: ReturnType<typeof vi.fn>;
    listMessagingManageRecipients: ReturnType<typeof vi.fn>;
    listWarehouseVendorUsers: ReturnType<typeof vi.fn>;
    listPermissionHolders: ReturnType<typeof vi.fn>;
  };
}

function makeHarness(assigneeId: string | null = ASSIGNEE): Harness {
  const handlers = new Map<DomainEventType, EventHandler<DomainEventType>>();
  const events = {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn((type: DomainEventType, handler: EventHandler<DomainEventType>) => {
      handlers.set(type, handler);
      return () => handlers.delete(type);
    }),
  };
  const repo = {
    list: vi.fn(),
    markRead: vi.fn(),
    create: vi.fn().mockResolvedValue({
      id: "n1",
      type: "order.status_changed",
      title: "t",
      body: "b",
      payload: {},
      readAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    getPreferences: vi.fn(),
    isChannelEnabled: vi.fn().mockResolvedValue(true),
    upsertPreferences: vi.fn(),
    listActiveSubscriptions: vi.fn().mockResolvedValue([{ id: "sub1" }]),
    registerSubscription: vi.fn(),
    deleteSubscription: vi.fn(),
    deleteSubscriptionById: vi.fn(),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const deliveryQueue = {
    enqueue: vi.fn().mockResolvedValue(undefined),
    claimBatch: vi.fn(),
    markProcessed: vi.fn(),
    markFailed: vi.fn(),
  };
  const customerMessaging = { send: vi.fn().mockResolvedValue({ sent: false }) };
  const orderFacts = {
    findById: vi.fn().mockResolvedValue({
      assigneeId,
      orderNumber: 42n,
      customerName: CUSTOMER_NAME,
      totalMinor: 25_000,
    }),
    listVendorGroupRecipients: vi.fn().mockResolvedValue([]),
    listNewOrderRecipients: vi.fn().mockResolvedValue([OWNER]),
  };
  const messagingFacts = {
    findThreadVendor: vi.fn().mockResolvedValue({ vendorUserId: VENDOR }),
    listMessagingManageRecipients: vi.fn().mockResolvedValue([OWNER]),
    listWarehouseVendorUsers: vi.fn().mockResolvedValue([VENDOR]),
    listPermissionHolders: vi.fn().mockResolvedValue([OWNER]),
  };
  const clock: Clock = { now: () => 1_700_000_000_000 };

  const service = new NotificationDispatchService(
    events as unknown as EventBusPort,
    repo as unknown as NotificationsRepositoryPort,
    audit as unknown as NotificationsAuditPort,
    deliveryQueue as unknown as DeliveryQueuePort,
    customerMessaging as unknown as CustomerMessagingPort,
    orderFacts as unknown as OrderFactsPort,
    messagingFacts as unknown as MessagingFactsPort,
    clock,
  );
  return {
    service,
    handlers,
    repo,
    audit,
    deliveryQueue,
    customerMessaging,
    events,
    orderFacts,
    messagingFacts,
  };
}

describe("NotificationDispatchService", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
    h.service.onModuleInit();
  });

  it("subscribes to order.created, order.status_changed, payment.collected and message.created on init", () => {
    expect(h.handlers.has("order.created")).toBe(true);
    expect(h.handlers.has("order.status_changed")).toBe(true);
    expect(h.handlers.has("payment.collected")).toBe(true);
    expect(h.handlers.has("message.created")).toBe(true);
  });

  it("unsubscribes on destroy", () => {
    h.service.onModuleDestroy();
    expect(h.handlers.size).toBe(0);
  });

  describe("order.created", () => {
    it("notifies the standing new-order audience (owners + orders.manage holders)", async () => {
      h = makeHarness(null);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER, "manager1"]);

      await h.handlers.get("order.created")?.(createdEvent());

      expect(h.orderFacts.listNewOrderRecipients).toHaveBeenCalledWith(COMPANY, ACTOR);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({ type: "order.created" }),
      );
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "manager1",
        expect.objectContaining({ type: "order.created" }),
      );
      expect(h.repo.create).toHaveBeenCalledTimes(2);
    });

    it("carries the customer, order number and total in the payload", async () => {
      h = makeHarness(null);
      h.service.onModuleInit();
      await h.handlers.get("order.created")?.(createdEvent());
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({
          payload: {
            orderId: ORDER,
            orderNumber: 42,
            customerName: CUSTOMER_NAME,
            totalMinor: 25_000,
          },
        }),
      );
      const input = h.repo.create.mock.calls[0]?.[2] as { body: string };
      expect(input.body).toContain(CUSTOMER_NAME);
    });

    it("adds the assignee to the audience without duplicating an already-listed recipient", async () => {
      h = makeHarness(OWNER);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER, "manager1"]);
      await h.handlers.get("order.created")?.(createdEvent());
      const recipients = h.repo.create.mock.calls.map((call) => call[1] as string);
      expect(recipients.sort()).toEqual([OWNER, "manager1"].sort());
    });

    it("includes an assignee who is not in the standing audience", async () => {
      h = makeHarness(ASSIGNEE);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER]);
      await h.handlers.get("order.created")?.(createdEvent());
      const recipients = h.repo.create.mock.calls.map((call) => call[1] as string);
      expect(recipients.sort()).toEqual([ASSIGNEE, OWNER].sort());
    });

    it("excludes no one for a system action (storefront sync, actorId null)", async () => {
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER]);
      await h.handlers.get("order.created")?.(createdEvent(null));
      expect(h.orderFacts.listNewOrderRecipients).toHaveBeenCalledWith(COMPANY, null);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({ type: "order.created" }),
      );
    });

    it("never notifies the actor about their own order", async () => {
      h = makeHarness(ACTOR);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER]);
      await h.handlers.get("order.created")?.(createdEvent(ACTOR));
      const recipients = h.repo.create.mock.calls.map((call) => call[1] as string);
      expect(recipients).toEqual([OWNER]);
    });

    it("is a silent no-op when the order cannot be found", async () => {
      h.orderFacts.findById.mockResolvedValueOnce(null);
      await h.handlers.get("order.created")?.(createdEvent());
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("does not message the end customer on creation", async () => {
      await h.handlers.get("order.created")?.(createdEvent());
      expect(h.customerMessaging.send).not.toHaveBeenCalled();
    });
  });

  describe("order.status_changed", () => {
    it("creates a notification, audits, emits, queues deliveries, and messages the customer", async () => {
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        ASSIGNEE,
        expect.objectContaining({ type: "order.status_changed" }),
      );
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "notification.created", entityId: "n1" }),
      );
      expect(h.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: "notification.created" }),
      );
      expect(h.deliveryQueue.enqueue).toHaveBeenCalledWith(COMPANY, "n1", "sub1");
      expect(h.customerMessaging.send).toHaveBeenCalledWith({
        companyId: COMPANY,
        orderId: ORDER,
        template: "order_status_changed",
        params: { toStatus: "shipped" },
      });
    });

    it("never messages the customer when an order is marked a test", async () => {
      const event = statusChangedEvent();
      await h.handlers.get("order.status_changed")?.({
        ...event,
        payload: { ...event.payload, fromStatus: "new", toStatus: "test" },
      });
      // The team still hears about it; the customer must not.
      expect(h.repo.create).toHaveBeenCalled();
      expect(h.customerMessaging.send).not.toHaveBeenCalled();
    });

    it("keeps a status change to the assignee, without asking for the wider audience", async () => {
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.orderFacts.listNewOrderRecipients).not.toHaveBeenCalled();
      expect(h.repo.create).toHaveBeenCalledTimes(1);
    });

    it("falls back to owners and orders.manage holders when the order has no assignee", async () => {
      h = makeHarness(null);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER, "manager1"]);
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.orderFacts.listNewOrderRecipients).toHaveBeenCalledWith(COMPANY, ACTOR);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({ type: "order.status_changed" }),
      );
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "manager1",
        expect.objectContaining({ type: "order.status_changed" }),
      );
      expect(h.deliveryQueue.enqueue).toHaveBeenCalledTimes(2);
      // The end customer hears about the change once, however many staff do.
      expect(h.customerMessaging.send).toHaveBeenCalledTimes(1);
    });

    it("is a silent no-op when the order cannot be found", async () => {
      h.orderFacts.findById.mockResolvedValueOnce(null);
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("does not create a row when both channels are disabled for the recipient", async () => {
      h.repo.isChannelEnabled.mockResolvedValue(false);
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("skips queuing deliveries when webPush is disabled but inApp is enabled", async () => {
      h.repo.isChannelEnabled.mockImplementation((_c, _p, _t, channel: string) =>
        Promise.resolve(channel === "inApp"),
      );
      await h.handlers.get("order.status_changed")?.(statusChangedEvent());
      expect(h.repo.create).toHaveBeenCalled();
      expect(h.deliveryQueue.enqueue).not.toHaveBeenCalled();
    });

    it("swallows a dispatch failure instead of throwing (subscriber isolation)", async () => {
      h.repo.create.mockRejectedValueOnce(new Error("db down"));
      await expect(
        h.handlers.get("order.status_changed")?.(statusChangedEvent()),
      ).resolves.toBeUndefined();
    });
  });

  describe("order.storefront_cancel_held", () => {
    const held = (): DomainEvent<"order.storefront_cancel_held"> => ({
      type: "order.storefront_cancel_held",
      companyId: COMPANY,
      actorId: null,
      occurredAt: 1_700_000_000_000,
      payload: { orderId: ORDER, collectedMinor: 222_700 },
    });

    it("tells the owners/managers and the assignee, once each, and never the customer", async () => {
      const h = makeHarness();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER, ASSIGNEE]);
      h.service.onModuleInit();
      await h.handlers.get("order.storefront_cancel_held")?.(held());
      expect(h.repo.create.mock.calls.map((c) => c[1] as string)).toEqual([OWNER, ASSIGNEE]);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({
          type: "order.storefront_cancel_held",
          payload: {
            orderId: ORDER,
            orderNumber: 42,
            customerName: CUSTOMER_NAME,
            amountMinor: 222_700,
          },
        }),
      );
      expect(h.customerMessaging.send).not.toHaveBeenCalled();
    });

    it("is a no-op when the order is gone", async () => {
      const h = makeHarness();
      h.orderFacts.findById.mockResolvedValueOnce(null);
      h.service.onModuleInit();
      await h.handlers.get("order.storefront_cancel_held")?.(held());
      expect(h.repo.create).not.toHaveBeenCalled();
    });
  });

  describe("order_item.vendor_transferred", () => {
    const transferred = (
      notifyVendors: boolean,
      fromWarehouseId: string | null = "wA",
    ): DomainEvent<"order_item.vendor_transferred"> => ({
      type: "order_item.vendor_transferred",
      companyId: COMPANY,
      actorId: ACTOR,
      occurredAt: 1_700_000_000_000,
      payload: {
        orderId: ORDER,
        orderNumber: 1042,
        orderItemId: "i1",
        fromWarehouseId,
        toWarehouseId: "wB",
        notifyVendors,
      },
    });

    it("tells the new vendor to prepare and the old one to stop, naming neither to the other", async () => {
      h.messagingFacts.listWarehouseVendorUsers.mockImplementation((_c: string, w: string) =>
        Promise.resolve([w === "wA" ? "vendorA" : "vendorB"]),
      );
      await h.handlers.get("order_item.vendor_transferred")?.(transferred(true));
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "vendorB",
        expect.objectContaining({
          type: "order_vendor_group.assigned",
          payload: { orderId: ORDER, orderNumber: 1042, warehouseId: "wB" },
        }),
      );
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "vendorA",
        expect.objectContaining({
          type: "order_vendor_group.unassigned",
          payload: { orderId: ORDER, orderNumber: 1042, warehouseId: "wA" },
        }),
      );
    });

    it("stays quiet before the order has reached the vendors", async () => {
      await h.handlers.get("order_item.vendor_transferred")?.(transferred(false));
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("has no old vendor to tell when the line had no warehouse", async () => {
      h.messagingFacts.listWarehouseVendorUsers.mockResolvedValue(["vendorB"]);
      await h.handlers.get("order_item.vendor_transferred")?.(transferred(true, null));
      expect(h.repo.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("order.status_changed → processing (Vendor Accounts, Phase 5)", () => {
    it("notifies each vendor who has a group on this order, with only their own ids", async () => {
      h.orderFacts.listVendorGroupRecipients.mockResolvedValueOnce([
        { orderVendorGroupId: "g1", warehouseId: "w1", vendorUserId: "vendorA" },
        { orderVendorGroupId: "g2", warehouseId: "w2", vendorUserId: "vendorB" },
      ]);
      await h.handlers.get("order.status_changed")?.(enteredProcessingEvent());

      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "vendorA",
        expect.objectContaining({
          type: "order_vendor_group.assigned",
          payload: { orderId: ORDER, orderVendorGroupId: "g1", warehouseId: "w1" },
        }),
      );
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "vendorB",
        expect.objectContaining({
          type: "order_vendor_group.assigned",
          payload: { orderId: ORDER, orderVendorGroupId: "g2", warehouseId: "w2" },
        }),
      );
      // Never both vendors' ids in the same call — one notification per vendor.
      const calls = h.repo.create.mock.calls.filter(
        (c) => (c[2] as { type: string }).type === "order_vendor_group.assigned",
      );
      expect(calls).toHaveLength(2);
    });

    it("skips a group with no vendor joined yet (valid state, not an error)", async () => {
      h.orderFacts.listVendorGroupRecipients.mockResolvedValueOnce([]);
      await h.handlers.get("order.status_changed")?.(enteredProcessingEvent());
      expect(h.repo.create).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ type: "order_vendor_group.assigned" }),
      );
    });

    it("still notifies vendors even when the order has no assignee", async () => {
      h = makeHarness(null);
      h.service.onModuleInit();
      h.orderFacts.listVendorGroupRecipients.mockResolvedValueOnce([
        { orderVendorGroupId: "g1", warehouseId: "w1", vendorUserId: "vendorA" },
      ]);
      await h.handlers.get("order.status_changed")?.(enteredProcessingEvent());
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "vendorA",
        expect.objectContaining({ type: "order_vendor_group.assigned" }),
      );
    });

    it("does not run the vendor fan-out for a transition that isn't into processing", async () => {
      await h.handlers.get("order.status_changed")?.(statusChangedEvent()); // -> "shipped"
      expect(h.orderFacts.listVendorGroupRecipients).not.toHaveBeenCalled();
    });
  });

  describe("payment.collected", () => {
    it("creates a notification for the order's assignee", async () => {
      await h.handlers.get("payment.collected")?.(paymentCollectedEvent());
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        ASSIGNEE,
        expect.objectContaining({ type: "payment.collected" }),
      );
      expect(h.customerMessaging.send).not.toHaveBeenCalled();
    });

    it("falls back to owners and orders.manage holders when the order has no assignee", async () => {
      h = makeHarness(null);
      h.service.onModuleInit();
      h.orderFacts.listNewOrderRecipients.mockResolvedValueOnce([OWNER]);
      await h.handlers.get("payment.collected")?.(paymentCollectedEvent());
      expect(h.orderFacts.listNewOrderRecipients).toHaveBeenCalledWith(COMPANY, ACTOR);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({ type: "payment.collected" }),
      );
    });

    it("is a silent no-op when the order cannot be found", async () => {
      h.orderFacts.findById.mockResolvedValueOnce(null);
      await h.handlers.get("payment.collected")?.(paymentCollectedEvent());
      expect(h.repo.create).not.toHaveBeenCalled();
    });
  });

  describe("message.created", () => {
    it("notifies every messaging.manage holder when a vendor wrote", async () => {
      h.messagingFacts.listMessagingManageRecipients.mockResolvedValueOnce([OWNER, "manager1"]);
      await h.handlers.get("message.created")?.(messageCreatedEvent("vendor"));

      expect(h.messagingFacts.listMessagingManageRecipients).toHaveBeenCalledWith(COMPANY, ACTOR);
      expect(h.messagingFacts.findThreadVendor).not.toHaveBeenCalled();
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        OWNER,
        expect.objectContaining({
          type: "message.received",
          payload: { threadId: THREAD, preview: "hi there" },
        }),
      );
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "manager1",
        expect.objectContaining({ type: "message.received" }),
      );
      expect(h.repo.create).toHaveBeenCalledTimes(2);
    });

    it("notifies the thread's vendor when staff wrote", async () => {
      await h.handlers.get("message.created")?.(messageCreatedEvent("staff"));

      expect(h.messagingFacts.findThreadVendor).toHaveBeenCalledWith(COMPANY, THREAD);
      expect(h.messagingFacts.listMessagingManageRecipients).not.toHaveBeenCalled();
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        VENDOR,
        expect.objectContaining({
          type: "message.received",
          payload: { threadId: THREAD, preview: "hi there" },
        }),
      );
      expect(h.repo.create).toHaveBeenCalledTimes(1);
    });

    it("never puts the preview in the stored title/body fallback", async () => {
      await h.handlers.get("message.created")?.(messageCreatedEvent("staff"));
      const input = h.repo.create.mock.calls[0]?.[2] as { title: string; body: string };
      expect(input.title).not.toContain("hi there");
      expect(input.body).not.toContain("hi there");
    });

    it("is a silent no-op when the thread cannot be found", async () => {
      h.messagingFacts.findThreadVendor.mockResolvedValueOnce(null);
      await h.handlers.get("message.created")?.(messageCreatedEvent("staff"));
      expect(h.repo.create).not.toHaveBeenCalled();
    });

    it("never notifies the actor about their own message", async () => {
      h.messagingFacts.findThreadVendor.mockResolvedValueOnce({ vendorUserId: ACTOR });
      await h.handlers.get("message.created")?.(messageCreatedEvent("staff", ACTOR));
      expect(h.repo.create).not.toHaveBeenCalled();
    });
  });

  describe("vendor payouts", () => {
    const PAYOUT = "77777777-7777-7777-7777-777777777777";
    const base = { companyId: COMPANY, actorId: ACTOR, occurredAt: 1_700_000_000_000 };

    it("tells the vendor's accounts a payout is waiting for them", async () => {
      h.messagingFacts.listWarehouseVendorUsers.mockResolvedValueOnce([VENDOR, "vendor2"]);
      await h.handlers.get("vendor_payout.requested")?.({
        ...base,
        type: "vendor_payout.requested",
        payload: { payoutId: PAYOUT, warehouseId: "w1", amountMinor: 18000 },
      });
      expect(h.messagingFacts.listWarehouseVendorUsers).toHaveBeenCalledWith(COMPANY, "w1");
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        VENDOR,
        expect.objectContaining({
          type: "vendor_payout.requested",
          payload: { payoutId: PAYOUT, amountMinor: 18000 },
        }),
      );
      expect(h.repo.create).toHaveBeenCalledTimes(2);
    });

    it("tells the company side when the vendor confirmed", async () => {
      h.messagingFacts.listPermissionHolders.mockResolvedValueOnce([OWNER, "finance1"]);
      await h.handlers.get("vendor_payout.confirmed")?.({
        ...base,
        actorId: VENDOR,
        type: "vendor_payout.confirmed",
        payload: {
          payoutId: PAYOUT,
          warehouseId: "w1",
          amountMinor: 18000,
          confirmationKind: "vendor",
        },
      });
      expect(h.messagingFacts.listPermissionHolders).toHaveBeenCalledWith(
        COMPANY,
        "vendor_payouts.manage",
        VENDOR,
      );
      expect(h.messagingFacts.listWarehouseVendorUsers).not.toHaveBeenCalled();
      expect(h.repo.create).toHaveBeenCalledTimes(2);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        "finance1",
        expect.objectContaining({ type: "vendor_payout.confirmed" }),
      );
    });

    it("tells the vendor when a manager confirmed on their behalf", async () => {
      await h.handlers.get("vendor_payout.confirmed")?.({
        ...base,
        type: "vendor_payout.confirmed",
        payload: {
          payoutId: PAYOUT,
          warehouseId: "w1",
          amountMinor: 18000,
          confirmationKind: "forced",
        },
      });
      expect(h.messagingFacts.listPermissionHolders).not.toHaveBeenCalled();
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        VENDOR,
        expect.objectContaining({ type: "vendor_payout.confirmed" }),
      );
    });

    it("tells the vendor a payout was withdrawn, never the actor", async () => {
      h.messagingFacts.listWarehouseVendorUsers.mockResolvedValueOnce([VENDOR, ACTOR]);
      await h.handlers.get("vendor_payout.cancelled")?.({
        ...base,
        type: "vendor_payout.cancelled",
        payload: { payoutId: PAYOUT, warehouseId: "w1" },
      });
      expect(h.repo.create).toHaveBeenCalledTimes(1);
      expect(h.repo.create).toHaveBeenCalledWith(
        COMPANY,
        VENDOR,
        expect.objectContaining({ type: "vendor_payout.cancelled", payload: { payoutId: PAYOUT } }),
      );
    });
  });
});
