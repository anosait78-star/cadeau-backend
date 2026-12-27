import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomersDirectoryPort } from "../../../shared/contracts/customers-directory.port";
import type { InventoryAdjustmentPort } from "../../../shared/contracts/inventory-adjustment.port";
import type { OrdersIngestionPort } from "../../../shared/contracts/orders-ingestion.port";
import type { ProductsCatalogPort } from "../../../shared/contracts/products-catalog.port";
import { AppErrors, AppException } from "../../../shared/errors/app-exception";
import type { StorefrontAdapterResolverPort } from "../domain/storefront-adapter-resolver.port";
import type { StorefrontAuditPort } from "../domain/storefront-audit.port";
import type { StorefrontAdapterPort } from "../domain/storefront-adapter.port";
import type { ResolvedStorefrontConnection } from "../domain/storefront-connection.entity";
import type { StorefrontConnectionsRepositoryPort } from "../domain/storefront-connections-repository.port";
import type { StorefrontWebhookInboxPort } from "../domain/storefront-webhook-inbox.port";
import type { VendorWarehouseMappingsRepositoryPort } from "../domain/vendor-warehouse-mappings-repository.port";
import { DuplicateVendorMappingError, VendorNotMappedError } from "../domain/storefront.errors";
import type { VendorProductAdopter } from "./vendor-product-adopter";
import { StorefrontIngestionService } from "./storefront-ingestion.service";

const CONNECTION: ResolvedStorefrontConnection = {
  connectionId: "conn-1",
  companyId: "co-1",
  platform: "generic",
  defaultWarehouseId: "wh-1",
  actorId: "user-1",
};

function emptyPage<T>(): { data: T[]; page: { limit: number; nextCursor: null; hasMore: false } } {
  return { data: [], page: { limit: 25, nextCursor: null, hasMore: false } };
}

function makeHarness() {
  const inbox = {
    enqueue: vi.fn(),
    markProcessed: vi.fn().mockResolvedValue(undefined),
    markFailed: vi.fn().mockResolvedValue(undefined),
    findById: vi.fn(),
    getPayload: vi.fn(),
    incrementAttempt: vi.fn().mockResolvedValue(undefined),
    replacePayload: vi.fn().mockResolvedValue(undefined),
    list: vi.fn(),
  };
  const adapter: StorefrontAdapterPort = {
    parseOrder: vi.fn((raw) => raw) as StorefrontAdapterPort["parseOrder"],
    parseProduct: vi.fn((raw) => raw) as StorefrontAdapterPort["parseProduct"],
  };
  const adapters: StorefrontAdapterResolverPort = { resolve: vi.fn().mockReturnValue(adapter) };
  const connections = {
    list: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    rotateKey: vi.fn(),
    revoke: vi.fn(),
    findActiveByKeyPrefix: vi.fn(),
    touchLastEventAt: vi.fn().mockResolvedValue(undefined),
  };
  const orders = {
    create: vi.fn(),
    updateForStorefront: vi.fn(),
    cancelForStorefront: vi.fn().mockResolvedValue({ status: "cancelled" }),
  };
  const products = {
    findVariantBySku: vi.fn(),
    listVariants: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    createVariant: vi.fn(),
    updateVariant: vi.fn(),
  };
  const inventory = {
    listStock: vi.fn(),
    listWarehouses: vi.fn(),
    adjust: vi.fn(),
    setVariantWarehouse: vi.fn(),
    createWarehouse: vi.fn(),
    getWarehouse: vi.fn(),
    updateWarehouse: vi.fn(),
  };
  const customers = {
    list: vi.fn(),
    create: vi.fn(),
    upsertStorefrontAddress: vi.fn().mockResolvedValue(undefined),
    renameFromStorefront: vi.fn().mockResolvedValue(undefined),
  };
  const vendorWarehouses = {
    findWarehouseId: vi.fn(),
    findNameState: vi.fn().mockResolvedValue(null),
    setLastVendorName: vi.fn().mockResolvedValue(undefined),
    list: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const vendorProducts = { adopt: vi.fn().mockResolvedValue(undefined) };

  const service = new StorefrontIngestionService(
    inbox as unknown as StorefrontWebhookInboxPort,
    adapters,
    connections as unknown as StorefrontConnectionsRepositoryPort,
    orders as unknown as OrdersIngestionPort,
    products as unknown as ProductsCatalogPort,
    inventory as unknown as InventoryAdjustmentPort,
    customers as unknown as CustomersDirectoryPort,
    vendorWarehouses as unknown as VendorWarehouseMappingsRepositoryPort,
    audit as unknown as StorefrontAuditPort,
    vendorProducts as unknown as VendorProductAdopter,
  );
  return {
    service,
    inbox,
    adapter,
    adapters,
    connections,
    orders,
    products,
    inventory,
    customers,
    vendorWarehouses,
    audit,
    vendorProducts,
  };
}

const ORDER_PAYLOAD = {
  externalId: "ext-order-1",
  placedAt: "2026-08-08T10:00:00Z",
  customer: { name: "Ahmed", phone: "+201001234567" },
  items: [{ sku: "SKU-1", quantity: 2, unitPriceMinor: 15000 }],
};

const MULTI_VENDOR_ORDER_PAYLOAD = {
  externalId: "ext-order-mv-1",
  placedAt: "2026-08-08T10:00:00Z",
  customer: { name: "Ahmed", phone: "+201001234567" },
  items: [
    { sku: "SKU-A", quantity: 1, unitPriceMinor: 10000, vendorExternalId: "vendor-A" },
    { sku: "SKU-B", quantity: 2, unitPriceMinor: 5000, vendorExternalId: "vendor-B" },
  ],
};

const PRODUCT_PAYLOAD = {
  externalId: "ext-product-1",
  name: "Mug",
  sku: "SKU-1",
  priceMinor: 15000,
  stockQuantity: 10,
};

describe("StorefrontIngestionService deleted-resource deliveries (2026-12-23)", () => {
  // Orders permanently deleted on the store made WooCommerce send its own 404
  // body; six refusals in a row auto-disabled the whole `order.updated` hook.
  it.each(["ingestOrder", "ingestProduct"] as const)(
    "%s acknowledges a deleted resource without parsing or recording it",
    async (method) => {
      const h = makeHarness();
      h.adapter.isDeletedResource = vi.fn().mockReturnValue(true);

      const result = await h.service[method](CONNECTION, { code: "gone" });

      expect(result).toEqual({ entityId: null, status: "ignored" });
      expect(h.adapter.parseOrder).not.toHaveBeenCalled();
      expect(h.adapter.parseProduct).not.toHaveBeenCalled();
      expect(h.inbox.enqueue).not.toHaveBeenCalled();
    },
  );
});

describe("StorefrontIngestionService.ingestOrder", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });

  it("creates an order end-to-end via the reused ports: resolves sku, finds/creates the customer, calls orders.create", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    const result = await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(result).toEqual({ entityId: "order-1", status: "created" });
    expect(h.products.findVariantBySku).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", companyId: "co-1" }),
      "SKU-1",
    );
    expect(h.customers.list).toHaveBeenCalledWith(expect.anything(), {
      q: "+201001234567",
      limit: "1",
    });
    expect(h.customers.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "Ahmed", phone: "+201001234567" }),
    );
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customerId: "cust-1",
        warehouseId: "wh-1",
        items: [{ variantId: "variant-1", quantity: 2, price: 15000 }],
      }),
    );
    expect(h.inbox.markProcessed).toHaveBeenCalledWith("co-1", "evt-1", "order-1");
    expect(h.connections.touchLastEventAt).toHaveBeenCalledWith("co-1", "conn-1");
  });

  it("cancels an order right after creating it when the storefront reports it cancelled (incident, 2026-09-07)", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, { ...ORDER_PAYLOAD, status: "cancelled" });

    expect(h.orders.cancelForStorefront).toHaveBeenCalledWith(expect.anything(), "order-1");
  });

  /**
   * The CRM legitimately refuses some cancellations (an already-shipped
   * order). Before 2026-09-12 that refusal — and, as it turned out, a total
   * failure of the cancel path — left no trace at all; now it is an audit
   * row staff can act on.
   */
  it("audits a cancellation the CRM refused, instead of letting it pass unnoticed", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });
    h.orders.cancelForStorefront.mockResolvedValue({
      status: "skipped",
      reason: 'Cancelling is not a legal transition from "shipped".',
    });

    await h.service.ingestOrder(CONNECTION, { ...ORDER_PAYLOAD, status: "cancelled" });

    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_order.cancel_skipped",
        entityType: "order",
        entityId: "order-1",
        changes: {
          storefrontStatus: "cancelled",
          reason: 'Cancelling is not a legal transition from "shipped".',
        },
      }),
    );
  });

  /**
   * Policy, 2026-09-12: an unusable phone must never cost the order. The
   * order is created against a placeholder customer, and the audit row is
   * what tells staff to go fix it — PII-free, so the number itself stays in
   * the storefront event where it already lives.
   */
  it("audits an order whose phone had to be replaced by a placeholder", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, {
      ...ORDER_PAYLOAD,
      customer: { name: "Ahmed", phone: "+9990000031638", phonePlaceholder: true },
    });

    expect(h.orders.create).toHaveBeenCalled();
    const recorded = h.audit.record.mock.calls.map((c) => c[0].action);
    expect(recorded).toContain("storefront_order.placeholder_phone");
    const row = h.audit.record.mock.calls.find(
      (c) => c[0].action === "storefront_order.placeholder_phone",
    )?.[0];
    // PII-free (privacy-model §6): the row carries ids, never the number.
    const serialized = JSON.stringify(row.changes);
    expect(serialized).not.toContain("+999");
    expect(serialized.replace(/[^0-9]/g, "").length).toBeLessThan(7);
  });

  /**
   * 2026-09-13. A gift: the order records who it is going TO (the shipping
   * recipient) so a later address change can't re-route it, while the
   * customer record is renamed after who is BUYING (billing).
   */
  it("pins the order to the storefront's recipient and address, and renames the buyer from billing", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({
      data: [{ id: "cust-1" }],
      page: { limit: 1, nextCursor: null, hasMore: false },
    });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, {
      ...ORDER_PAYLOAD,
      customer: {
        name: "Ahmed Ali",
        billingName: "Ahmed Ali",
        phone: "+201001234567",
        address: {
          line: "5 Tahrir St",
          city: "Dokki",
          state: "Giza",
          recipientName: "Mona Hassan",
        },
      },
    });

    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        delivery: { name: "Mona Hassan", line: "5 Tahrir St", rawCity: "Dokki", rawState: "Giza" },
      }),
    );
    expect(h.customers.renameFromStorefront).toHaveBeenCalledWith(
      expect.anything(),
      "cust-1",
      "Ahmed Ali",
    );
  });

  it("passes the shopper's options, recipient phone and wrap type to the order (2026-12-27)", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });
    const options = [{ label: "تفاصيل", value: "رانيا" }];

    await h.service.ingestOrder(CONNECTION, {
      ...ORDER_PAYLOAD,
      items: [{ ...ORDER_PAYLOAD.items[0], options }],
      giftWrap: { feeMinor: 20000, type: "فاخر" },
      customer: {
        ...ORDER_PAYLOAD.customer,
        address: { line: "5 Tahrir St", recipientPhone: "+201112223334" },
      },
    });

    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        items: [expect.objectContaining({ options })],
        giftWrapType: "فاخر",
        delivery: expect.objectContaining({ phone: "+201112223334" }),
      }),
    );
  });

  it("audits a failed rename instead of failing the order", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({
      data: [{ id: "cust-1" }],
      page: { limit: 1, nextCursor: null, hasMore: false },
    });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });
    h.customers.renameFromStorefront.mockRejectedValueOnce(new Error("boom"));

    await expect(
      h.service.ingestOrder(CONNECTION, {
        ...ORDER_PAYLOAD,
        customer: { name: "Ahmed", billingName: "Ahmed", phone: "+201001234567" },
      }),
    ).resolves.toMatchObject({ entityId: "order-1" });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "storefront_customer.name_sync_failed" }),
    );
  });

  it("never cancels an order for an ordinary status (processing/completed/etc)", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, { ...ORDER_PAYLOAD, status: "processing" });

    expect(h.orders.cancelForStorefront).not.toHaveBeenCalled();
  });

  it("reuses an existing customer found by phone instead of creating a duplicate", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({ data: [{ id: "existing-cust" }], page: emptyPage().page });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(h.customers.create).not.toHaveBeenCalled();
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ customerId: "existing-cust" }),
    );
  });

  // 2026-10-14: an order is never rejected over a product the CRM has not
  // heard of. The unknown sku becomes a flagged placeholder variant and the
  // order goes through against it.
  it("accepts an order whose sku is unknown, via a placeholder variant", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-new" });
    h.products.createVariant.mockResolvedValue({
      id: "variant-new",
      productId: "product-new",
      isPlaceholder: true,
    });
    h.customers.list.mockResolvedValue(emptyPage());
    h.customers.create.mockResolvedValue({ customer: { id: "cust-1" }, replayed: false });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(h.products.createVariant).toHaveBeenCalledWith(
      expect.anything(),
      "product-new",
      expect.objectContaining({ sku: "SKU-1", isPlaceholder: true }),
    );
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        items: [expect.objectContaining({ variantId: "variant-new" })],
      }),
    );
    expect(h.inbox.markFailed).not.toHaveBeenCalled();
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "storefront_order.placeholder_product" }),
    );
  });

  it("returns duplicate without reprocessing when the event was already processed", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });

    const result = await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(result).toEqual({ entityId: "order-existing", status: "duplicate" });
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.products.findVariantBySku).not.toHaveBeenCalled();
  });

  it("does NOT resync an already-processed order when no webhookTopic is given (D7 unchanged)", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(h.orders.updateForStorefront).not.toHaveBeenCalled();
  });

  it("does NOT resync a re-sent 'order.created' delivery for an already-processed order", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD, "order.created");

    expect(h.orders.updateForStorefront).not.toHaveBeenCalled();
  });

  it("re-syncs payment/gift-wrap/shipping onto an already-processed order on 'order.updated'", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });
    h.customers.list.mockResolvedValue({ data: [{ id: "existing-cust" }], page: emptyPage().page });

    const result = await h.service.ingestOrder(
      CONNECTION,
      {
        ...ORDER_PAYLOAD,
        shippingFeeMinor: 8000,
        giftWrap: { feeMinor: 20000 },
        paidOnline: true,
      },
      "order.updated",
    );

    expect(result).toEqual({ entityId: "order-existing", status: "duplicate" });
    expect(h.orders.updateForStorefront).toHaveBeenCalledWith(expect.anything(), "order-existing", {
      shippingFee: 8000,
      isGiftWrap: true,
      giftWrapFeeMinor: 20000,
      markFullyPaid: true,
    });
    // The order itself is never re-created/re-priced on a resync.
    expect(h.orders.create).not.toHaveBeenCalled();
  });

  it("cancels an already-synced order when a later order.updated reports it cancelled", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });
    h.customers.list.mockResolvedValue({ data: [{ id: "existing-cust" }], page: emptyPage().page });

    await h.service.ingestOrder(
      CONNECTION,
      { ...ORDER_PAYLOAD, status: "cancelled" },
      "order.updated",
    );

    expect(h.orders.cancelForStorefront).toHaveBeenCalledWith(expect.anything(), "order-existing");
  });

  it("records a resync failure to the audit log without throwing or failing the original event", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "processed", internalEntityId: "order-existing" },
      enqueued: false,
    });
    h.customers.list.mockResolvedValue({ data: [{ id: "existing-cust" }], page: emptyPage().page });
    h.orders.updateForStorefront.mockRejectedValue(new Error("boom"));

    const result = await h.service.ingestOrder(
      CONNECTION,
      { ...ORDER_PAYLOAD, paidOnline: true },
      "order.updated",
    );

    expect(result).toEqual({ entityId: "order-existing", status: "duplicate" });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_order.resync_failed",
        entityId: "order-existing",
      }),
    );
    expect(h.inbox.markFailed).not.toHaveBeenCalled();
  });

  it("retries a previously-failed event in place rather than treating it as a duplicate", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "failed", internalEntityId: null },
      enqueued: false,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({ data: [{ id: "cust-1" }], page: emptyPage().page });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    const result = await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(result).toEqual({ entityId: "order-1", status: "updated" });
    expect(h.inbox.incrementAttempt).toHaveBeenCalledWith("co-1", "evt-1");
  });

  it("resolves a create-race on the customer phone by finding the winner instead of failing", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list
      .mockResolvedValueOnce(emptyPage())
      .mockResolvedValueOnce({ data: [{ id: "winner-cust" }], page: emptyPage().page });
    h.customers.create.mockRejectedValue(AppErrors.conflict("Phone already in use."));
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ customerId: "winner-cust" }),
    );
  });

  it("fails closed when the connection has no attributable actor", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    const orphaned: ResolvedStorefrontConnection = { ...CONNECTION, actorId: null };

    await expect(h.service.ingestOrder(orphaned, ORDER_PAYLOAD)).rejects.toBeInstanceOf(
      AppException,
    );
    expect(h.inbox.markFailed).toHaveBeenCalled();
  });

  it("does not consult the vendor mapping at all for a plain (non-multi-vendor) order — regression guard", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({ data: [{ id: "cust-1" }], page: emptyPage().page });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    await h.service.ingestOrder(CONNECTION, ORDER_PAYLOAD);

    expect(h.vendorWarehouses.findWarehouseId).not.toHaveBeenCalled();
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ items: [{ variantId: "variant-1", quantity: 2, price: 15000 }] }),
    );
  });
});

describe("StorefrontIngestionService.ingestOrder — multi-vendor routing", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.customers.list.mockResolvedValue({ data: [{ id: "cust-1" }], page: emptyPage().page });
  });

  it("routes each line to its own vendor's mapped warehouse, in one order", async () => {
    h.products.findVariantBySku.mockImplementation((_p: unknown, sku: string) =>
      Promise.resolve(
        sku === "SKU-A"
          ? { id: "variant-A", productId: "product-A" }
          : { id: "variant-B", productId: "product-B" },
      ),
    );
    h.vendorWarehouses.findWarehouseId.mockImplementation(
      (_co: string, _conn: string, vendorId: string) =>
        Promise.resolve(vendorId === "vendor-A" ? "wh-A" : "wh-B"),
    );
    h.orders.create.mockResolvedValue({ order: { id: "order-mv-1" }, replayed: false });

    const result = await h.service.ingestOrder(CONNECTION, MULTI_VENDOR_ORDER_PAYLOAD);

    expect(result).toEqual({ entityId: "order-mv-1", status: "created" });
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        items: [
          { variantId: "variant-A", quantity: 1, price: 10000, warehouseId: "wh-A" },
          { variantId: "variant-B", quantity: 2, price: 5000, warehouseId: "wh-B" },
        ],
      }),
    );
  });

  it("falls back to the connection's default warehouse — and audits it — when one vendor has no mapping (revised 2026-09-07: a real order is never lost over this)", async () => {
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-x", productId: "product-x" });
    // vendor-A resolves, vendor-B does not.
    h.vendorWarehouses.findWarehouseId.mockImplementation(
      (_co: string, _conn: string, vendorId: string) =>
        Promise.resolve(vendorId === "vendor-A" ? "wh-A" : null),
    );
    h.orders.create.mockResolvedValue({ order: { id: "order-mv-1" }, replayed: false });

    const result = await h.service.ingestOrder(CONNECTION, MULTI_VENDOR_ORDER_PAYLOAD);

    expect(result).toEqual({ entityId: "order-mv-1", status: "created" });
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        items: [
          { variantId: "variant-x", quantity: 1, price: 10000, warehouseId: "wh-A" },
          // CONNECTION.defaultWarehouseId ("wh-1") — never left unresolved.
          { variantId: "variant-x", quantity: 2, price: 5000, warehouseId: "wh-1" },
        ],
      }),
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_order.vendor_fallback_warehouse",
        entityId: "order-mv-1",
        changes: { unmappedVendors: ["vendor-B"] },
      }),
    );
  });

  it("falls back to the default warehouse when one line in a multi-vendor order carries no vendor id at all", async () => {
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-x", productId: "product-x" });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-A");
    h.orders.create.mockResolvedValue({ order: { id: "order-mv-1" }, replayed: false });
    const payload = {
      ...MULTI_VENDOR_ORDER_PAYLOAD,
      items: [
        { sku: "SKU-A", quantity: 1, unitPriceMinor: 10000, vendorExternalId: "vendor-A" },
        { sku: "SKU-B", quantity: 2, unitPriceMinor: 5000 }, // no vendorExternalId
      ],
    };

    const result = await h.service.ingestOrder(CONNECTION, payload);

    expect(result).toEqual({ entityId: "order-mv-1", status: "created" });
    expect(h.orders.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        items: [
          { variantId: "variant-x", quantity: 1, price: 10000, warehouseId: "wh-A" },
          { variantId: "variant-x", quantity: 2, price: 5000, warehouseId: "wh-1" },
        ],
      }),
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { unmappedVendors: ["sku:SKU-B"] } }),
    );
  });

  it("still fails — nothing to fall back to — when the connection has no default warehouse either", async () => {
    const connectionWithNoDefault = { ...CONNECTION, defaultWarehouseId: null };
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-x", productId: "product-x" });
    h.vendorWarehouses.findWarehouseId.mockImplementation(
      (_co: string, _conn: string, vendorId: string) =>
        Promise.resolve(vendorId === "vendor-A" ? "wh-A" : null),
    );

    await expect(
      h.service.ingestOrder(connectionWithNoDefault, MULTI_VENDOR_ORDER_PAYLOAD),
    ).rejects.toBeInstanceOf(VendorNotMappedError);
    expect(h.orders.create).not.toHaveBeenCalled();
  });

  it("succeeds on reprocess once the admin creates the missing mapping (retry after mapping)", async () => {
    // First delivery: vendor-B unmapped, no default warehouse configured either.
    const connectionWithNoDefault = { ...CONNECTION, defaultWarehouseId: null };
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-x", productId: "product-x" });
    h.vendorWarehouses.findWarehouseId.mockImplementation(
      (_co: string, _conn: string, vendorId: string) =>
        Promise.resolve(vendorId === "vendor-A" ? "wh-A" : null),
    );
    await expect(
      h.service.ingestOrder(connectionWithNoDefault, MULTI_VENDOR_ORDER_PAYLOAD),
    ).rejects.toBeInstanceOf(VendorNotMappedError);
    expect(h.orders.create).not.toHaveBeenCalled();

    // Admin creates the mapping; the same event is reprocessed.
    h.inbox.findById.mockResolvedValue({
      id: "evt-1",
      connectionId: "conn-1",
      eventType: "order",
      status: "failed",
    });
    h.inbox.getPayload.mockResolvedValue(MULTI_VENDOR_ORDER_PAYLOAD);
    h.connections.findById.mockResolvedValue({
      id: "conn-1",
      platform: "generic",
      defaultWarehouseId: "wh-1",
    });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-B"); // now mapped
    h.orders.create.mockResolvedValue({ order: { id: "order-mv-1" }, replayed: false });

    const principal = { userId: "admin-1", sessionId: "s", companyId: "co-1" };
    const result = await h.service.reprocessEvent(principal, "conn-1", "evt-1");

    expect(result).toEqual({ entityId: "order-mv-1", status: "updated" });
    expect(h.orders.create).toHaveBeenCalled();
  });
});

describe("StorefrontIngestionService.ingestProduct", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });

  it("creates a new product+variant and syncs stock via an inventory adjustment when no existing sku matches", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listStock.mockResolvedValue(emptyPage());
    h.inventory.adjust.mockResolvedValue(undefined);

    const result = await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

    expect(result).toEqual({ entityId: "product-1", status: "created" });
    expect(h.products.create).toHaveBeenCalledWith(expect.anything(), { name: "Mug" });
    expect(h.products.createVariant).toHaveBeenCalledWith(
      expect.anything(),
      "product-1",
      expect.objectContaining({ sku: "SKU-1", sellingPriceMinor: 15000 }),
    );
    // averageCost is never referenced anywhere in the ingestion pipeline.
    expect(h.products.createVariant.mock.calls[0]?.[2]).not.toHaveProperty("averageCost");
    expect(h.inventory.adjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        warehouseId: "wh-1",
        variantId: "variant-1",
        quantityDelta: 10,
        reason: "storefront_sync",
      }),
    );
  });

  describe("a product.updated for a product already synced (2026-12-09)", () => {
    beforeEach(() => {
      h.inbox.enqueue.mockResolvedValue({
        event: { id: "evt-1", status: "processed", internalEntityId: "product-1" },
        enqueued: false,
      });
    });

    it("applies the storefront's new name, price and description instead of discarding it", async () => {
      // A vendor duplicated a product ("… (نسخة)") and renamed it afterwards;
      // the CRM kept the copy's name because the update was a "duplicate".
      h.products.findVariantBySku.mockResolvedValue({
        id: "variant-1",
        productId: "product-1",
        isPlaceholder: false,
      });

      const result = await h.service.ingestProduct(CONNECTION, {
        ...PRODUCT_PAYLOAD,
        name: "Renamed Mug",
        priceMinor: 20000,
        description: "new",
      });

      expect(result).toEqual({ entityId: "product-1", status: "duplicate" });
      expect(h.products.update).toHaveBeenCalledWith(expect.anything(), "product-1", {
        name: "Renamed Mug",
        description: "new",
      });
      expect(h.products.updateVariant).toHaveBeenCalledWith(
        expect.anything(),
        "product-1",
        "variant-1",
        expect.objectContaining({ name: "Renamed Mug", sellingPriceMinor: 20000 }),
      );
    });

    it("leaves stock alone — the CRM already deducted the order behind the storefront's count", async () => {
      h.products.findVariantBySku.mockResolvedValue({
        id: "variant-1",
        productId: "product-1",
        isPlaceholder: false,
      });

      await h.service.ingestProduct(CONNECTION, { ...PRODUCT_PAYLOAD, stockQuantity: 3 });

      expect(h.inventory.adjust).not.toHaveBeenCalled();
    });

    it("records and skips when the sku no longer belongs to the product first synced", async () => {
      h.products.findVariantBySku.mockResolvedValue(null);

      const result = await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

      expect(result.status).toBe("duplicate");
      expect(h.products.update).not.toHaveBeenCalled();
      expect(h.products.create).not.toHaveBeenCalled();
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "storefront_product.resync_skipped" }),
      );
    });

    it("still moves the product to its new vendor when the sku was changed (2026-12-28)", async () => {
      h.products.findVariantBySku.mockResolvedValue(null);
      h.products.listVariants.mockResolvedValue([{ id: "variant-1" }]);
      h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-B");
      h.inventory.listStock.mockResolvedValue(emptyPage());
      const payload = { ...PRODUCT_PAYLOAD, sku: "NEW", vendorExternalId: "vendor-B" };

      await h.service.ingestProduct(CONNECTION, payload);

      expect(h.products.listVariants).toHaveBeenCalledWith(expect.anything(), "product-1");
      expect(h.inventory.setVariantWarehouse).toHaveBeenCalledWith(expect.anything(), {
        warehouseId: "wh-B",
        variantId: "variant-1",
      });
      expect(h.products.updateVariant).not.toHaveBeenCalled();
      // Kept, so a vendor linked later is given what they own now.
      expect(h.inbox.replacePayload).toHaveBeenCalledWith("co-1", "evt-1", payload);
    });

    it("never fails the delivery when the re-sync throws", async () => {
      h.products.findVariantBySku.mockRejectedValue(new Error("db down"));

      const result = await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

      expect(result.status).toBe("duplicate");
      expect(h.inbox.markFailed).not.toHaveBeenCalled();
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: "storefront_product.resync_failed" }),
      );
    });
  });

  it("retries product creation with the external id appended when the name collides with an existing product", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create
      .mockRejectedValueOnce(
        AppErrors.conflict("A record with this name already exists.", [
          { field: "name", messages: ["A record with this name already exists."] },
        ]),
      )
      .mockResolvedValueOnce({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listStock.mockResolvedValue(emptyPage());

    const result = await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

    expect(result).toEqual({ entityId: "product-1", status: "created" });
    expect(h.products.create).toHaveBeenCalledTimes(2);
    expect(h.products.create).toHaveBeenNthCalledWith(1, expect.anything(), { name: "Mug" });
    expect(h.products.create).toHaveBeenNthCalledWith(2, expect.anything(), {
      name: "Mug (ext-product-1)",
    });
    expect(h.products.createVariant).toHaveBeenCalledWith(
      expect.anything(),
      "product-1",
      expect.objectContaining({ name: "Mug (ext-product-1)", sku: "SKU-1" }),
    );
  });

  // Found live 2026-10-15: a placeholder invented from an order line is stored
  // as `<name> (<sku>)` when its plain name is taken. When the real product
  // arrives with the plain name, a straight rename 409s and the product stays a
  // placeholder forever.
  describe("when an existing product is renamed onto a name another product holds", () => {
    const conflict = () =>
      AppErrors.conflict("A record with this name already exists.", [
        { field: "name", messages: ["A record with this name already exists."] },
      ]);

    beforeEach(() => {
      h.inbox.enqueue.mockResolvedValue({
        event: { id: "evt-1", status: "pending", internalEntityId: null },
        enqueued: true,
      });
      h.products.findVariantBySku.mockResolvedValue({
        id: "variant-1",
        productId: "product-1",
        isPlaceholder: true,
      });
      h.products.updateVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
      h.inventory.listStock.mockResolvedValue(emptyPage());
    });

    it("retries with the external id appended instead of failing the delivery", async () => {
      h.products.update
        .mockRejectedValueOnce(conflict())
        .mockResolvedValueOnce({ id: "product-1" });

      await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

      expect(h.products.update).toHaveBeenCalledTimes(2);
      expect(h.products.update).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        "product-1",
        expect.objectContaining({ name: "Mug" }),
      );
      expect(h.products.update).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        "product-1",
        expect.objectContaining({ name: "Mug (ext-product-1)" }),
      );
      expect(h.inbox.markFailed).not.toHaveBeenCalled();
    });

    it("gives the variant the name the product ended up with, and still clears the placeholder flag", async () => {
      h.products.update
        .mockRejectedValueOnce(conflict())
        .mockResolvedValueOnce({ id: "product-1" });

      await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

      expect(h.products.updateVariant).toHaveBeenCalledWith(
        expect.anything(),
        "product-1",
        "variant-1",
        expect.objectContaining({ name: "Mug (ext-product-1)", isPlaceholder: false }),
      );
    });

    it("does not rename at all when the name is free", async () => {
      h.products.update.mockResolvedValue({ id: "product-1" });

      await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

      expect(h.products.update).toHaveBeenCalledTimes(1);
      expect(h.products.updateVariant).toHaveBeenCalledWith(
        expect.anything(),
        "product-1",
        "variant-1",
        expect.objectContaining({ name: "Mug" }),
      );
    });

    it("does not swallow an update failure that is not a name conflict", async () => {
      h.products.update.mockRejectedValue(AppErrors.badRequest("Something else went wrong."));

      await expect(h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD)).rejects.toThrow(
        "Something else went wrong.",
      );
      expect(h.products.update).toHaveBeenCalledTimes(1);
    });
  });

  it("does not retry when products.create fails for a reason other than a name conflict", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockRejectedValue(AppErrors.badRequest("Something else went wrong."));

    await expect(h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD)).rejects.toThrow(
      "Something else went wrong.",
    );
    expect(h.products.create).toHaveBeenCalledTimes(1);
  });

  it("passes imageUrl through to products.create when the payload carries one", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listStock.mockResolvedValue(emptyPage());

    await h.service.ingestProduct(CONNECTION, {
      ...PRODUCT_PAYLOAD,
      imageUrl: "https://cadeauegypt.com/wp-content/uploads/mug.jpg",
    });

    expect(h.products.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ imageUrl: "https://cadeauegypt.com/wp-content/uploads/mug.jpg" }),
    );
  });

  it("still creates the product+variant but skips the stock-sync step when stockQuantity is undefined (manage_stock=false)", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });

    const { stockQuantity: _omit, ...payloadWithoutStock } = PRODUCT_PAYLOAD;
    const result = await h.service.ingestProduct(CONNECTION, payloadWithoutStock);

    expect(result).toEqual({ entityId: "product-1", status: "created" });
    expect(h.products.create).toHaveBeenCalledWith(expect.anything(), { name: "Mug" });
    expect(h.inventory.listStock).not.toHaveBeenCalled();
    expect(h.inventory.adjust).not.toHaveBeenCalled();
    expect(h.inventory.setVariantWarehouse).not.toHaveBeenCalled();
  });

  it("registers the vendor's mapped warehouse by assigning it — never a zero-delta adjustment the database rejects", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-vendor-A");
    h.inventory.listStock.mockResolvedValue(emptyPage());

    const { stockQuantity: _omit, ...payloadWithoutStock } = PRODUCT_PAYLOAD;
    await h.service.ingestProduct(CONNECTION, {
      ...payloadWithoutStock,
      vendorExternalId: "vendor-A",
    });

    expect(h.vendorWarehouses.findWarehouseId).toHaveBeenCalledWith("co-1", "conn-1", "vendor-A");
    expect(h.inventory.listStock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ warehouseId: "wh-vendor-A", variantId: "variant-1" }),
    );
    expect(h.inventory.setVariantWarehouse).toHaveBeenCalledWith(expect.anything(), {
      warehouseId: "wh-vendor-A",
      variantId: "variant-1",
    });
    // `stock_adjustments` has CHECK (quantity_delta <> 0): registering
    // presence through `adjust` raises a 23514 and fails the delivery.
    expect(h.inventory.adjust).not.toHaveBeenCalled();
  });

  it("does not register a warehouse when the vendor id has no mapping, and does not throw", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue(null);

    const { stockQuantity: _omit, ...payloadWithoutStock } = PRODUCT_PAYLOAD;
    const result = await h.service.ingestProduct(CONNECTION, {
      ...payloadWithoutStock,
      vendorExternalId: "vendor-unmapped",
    });

    expect(result).toEqual({ entityId: "product-1", status: "created" });
    expect(h.inventory.listStock).not.toHaveBeenCalled();
    expect(h.inventory.adjust).not.toHaveBeenCalled();
    expect(h.inventory.setVariantWarehouse).not.toHaveBeenCalled();
  });

  it("does not re-register (or spam the adjustment history) when a stock row already exists for that variant+warehouse", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-vendor-A");
    h.inventory.listStock.mockResolvedValue({ data: [{ onHand: 0 }], page: emptyPage().page });

    const { stockQuantity: _omit, ...payloadWithoutStock } = PRODUCT_PAYLOAD;
    await h.service.ingestProduct(CONNECTION, {
      ...payloadWithoutStock,
      vendorExternalId: "vendor-A",
    });

    expect(h.inventory.adjust).not.toHaveBeenCalled();
  });

  it("updates an existing product+variant when the sku already resolves, and skips the adjustment when stock already matches", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.products.update.mockResolvedValue({ id: "product-1" });
    h.products.updateVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listStock.mockResolvedValue({
      data: [{ onHand: 10 }],
      page: emptyPage().page,
    });

    const result = await h.service.ingestProduct(CONNECTION, PRODUCT_PAYLOAD);

    expect(result).toEqual({ entityId: "product-1", status: "created" });
    expect(h.products.update).toHaveBeenCalled();
    expect(h.products.updateVariant).toHaveBeenCalled();
    expect(h.inventory.adjust).not.toHaveBeenCalled();
  });

  it("falls back to the company's default warehouse when the connection has none set", async () => {
    const connectionNoWarehouse: ResolvedStorefrontConnection = {
      ...CONNECTION,
      defaultWarehouseId: null,
    };
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listWarehouses.mockResolvedValue({
      data: [
        { id: "wh-default", isDefault: true },
        { id: "wh-other", isDefault: false },
      ],
      page: emptyPage().page,
    });
    h.inventory.listStock.mockResolvedValue(emptyPage());

    await h.service.ingestProduct(connectionNoWarehouse, PRODUCT_PAYLOAD);

    expect(h.inventory.adjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ warehouseId: "wh-default" }),
    );
  });

  it("routes stock into the vendor's mapped warehouse when the product carries a vendor id", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.inventory.listStock.mockResolvedValue(emptyPage());
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-vendor-A");

    await h.service.ingestProduct(CONNECTION, { ...PRODUCT_PAYLOAD, vendorExternalId: "vendor-A" });

    expect(h.vendorWarehouses.findWarehouseId).toHaveBeenCalledWith("co-1", "conn-1", "vendor-A");
    expect(h.inventory.adjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ warehouseId: "wh-vendor-A" }),
    );
  });

  it("fails closed when the product's vendor has no warehouse mapping on this connection", async () => {
    h.inbox.enqueue.mockResolvedValue({
      event: { id: "evt-1", status: "pending", internalEntityId: null },
      enqueued: true,
    });
    h.products.findVariantBySku.mockResolvedValue(null);
    h.products.create.mockResolvedValue({ id: "product-1" });
    h.products.createVariant.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.vendorWarehouses.findWarehouseId.mockResolvedValue(null);

    await expect(
      h.service.ingestProduct(CONNECTION, { ...PRODUCT_PAYLOAD, vendorExternalId: "vendor-A" }),
    ).rejects.toBeInstanceOf(VendorNotMappedError);
    expect(h.inventory.adjust).not.toHaveBeenCalled();
  });
});

describe("StorefrontIngestionService.ingestVendor", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });

  it("creates a warehouse and mapping for a brand-new vendor", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue(null);
    h.inventory.createWarehouse.mockResolvedValue({ id: "wh-new", name: "Ahmed Store" });
    h.vendorWarehouses.create.mockResolvedValue({
      id: "map-1",
      connectionId: "conn-1",
      externalVendorId: "vendor-A",
      warehouseId: "wh-new",
    });

    const result = await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Ahmed Store",
    });

    expect(result).toEqual({
      externalVendorId: "vendor-A",
      warehouseId: "wh-new",
      status: "created",
    });
    expect(h.inventory.createWarehouse).toHaveBeenCalledWith(expect.anything(), {
      name: "Ahmed Store",
    });
    expect(h.vendorWarehouses.create).toHaveBeenCalledWith(
      { companyId: "co-1", actorId: "user-1" },
      {
        connectionId: "conn-1",
        externalVendorId: "vendor-A",
        warehouseId: "wh-new",
        lastVendorName: "Ahmed Store",
      },
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "storefront_vendor_warehouse_mapping.auto_created" }),
    );
    expect(h.connections.touchLastEventAt).toHaveBeenCalledWith("co-1", "conn-1");
    expect(h.vendorProducts.adopt).toHaveBeenCalledWith(expect.anything(), {
      companyId: "co-1",
      connectionId: "conn-1",
      externalVendorId: "vendor-A",
      warehouseId: "wh-new",
    });
  });

  it("is idempotent: an already-mapped vendor returns the existing warehouse without creating anything", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-existing",
      lastVendorName: "Ahmed Store",
    });

    const result = await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Ahmed Store",
    });

    expect(result).toEqual({
      externalVendorId: "vendor-A",
      warehouseId: "wh-existing",
      status: "existing",
    });
    expect(h.inventory.createWarehouse).not.toHaveBeenCalled();
    expect(h.vendorWarehouses.create).not.toHaveBeenCalled();
  });

  it("retries with a disambiguated name when the vendor's store name collides with an existing warehouse", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue(null);
    h.inventory.createWarehouse
      .mockRejectedValueOnce(
        AppErrors.conflict("A warehouse with this name already exists.", [
          { field: "name", messages: ["taken"] },
        ]),
      )
      .mockResolvedValueOnce({ id: "wh-new", name: "Ahmed Store (2)" });
    h.vendorWarehouses.create.mockResolvedValue({
      id: "map-1",
      connectionId: "conn-1",
      externalVendorId: "vendor-A",
      warehouseId: "wh-new",
    });

    const result = await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Ahmed Store",
    });

    expect(result.status).toBe("created");
    expect(h.inventory.createWarehouse).toHaveBeenNthCalledWith(2, expect.anything(), {
      name: "Ahmed Store (2)",
    });
  });

  it("recovers from a create-race by returning the winner's mapping instead of failing", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue(null); // pre-check: no mapping yet
    h.vendorWarehouses.findWarehouseId.mockResolvedValue("wh-winner"); // recovery after the race
    h.inventory.createWarehouse.mockResolvedValue({ id: "wh-mine", name: "Ahmed Store" });
    h.vendorWarehouses.create.mockRejectedValue(new DuplicateVendorMappingError());

    const result = await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Ahmed Store",
    });

    expect(result).toEqual({
      externalVendorId: "vendor-A",
      warehouseId: "wh-winner",
      status: "existing",
    });
    expect(h.audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "storefront_vendor_warehouse_mapping.auto_created" }),
    );
  });

  it("records exactly what the storefront sent, whether or not it was acted on", async () => {
    // Vendors arrived under other registrations' names for weeks with nothing
    // recording the payload, so the only account of it was a warehouse name
    // staff had since corrected.
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-existing",
      lastVendorName: "Ahmed Store",
    });

    await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Ahmed Store",
    });

    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_vendor.received",
        entityId: "wh-existing",
        changes: { externalVendorId: "vendor-A", vendorName: "Ahmed Store" },
      }),
    );
  });

  it("renames the warehouse when the storefront sends a new name and nobody had touched it", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-1",
      lastVendorName: "shouaagancy@gmail.com",
    });
    h.inventory.getWarehouse.mockResolvedValue({ id: "wh-1", name: "shouaagancy@gmail.com" });
    h.inventory.updateWarehouse.mockResolvedValue({ id: "wh-1", name: "Top Max" });

    await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Top Max",
    });

    expect(h.inventory.updateWarehouse).toHaveBeenCalledWith(expect.anything(), "wh-1", {
      name: "Top Max",
    });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_vendor.renamed",
        changes: { from: "shouaagancy@gmail.com", to: "Top Max" },
      }),
    );
    expect(h.vendorWarehouses.setLastVendorName).toHaveBeenCalledWith(
      { companyId: "co-1", actorId: "user-1" },
      "conn-1",
      "vendor-A",
      "Top Max",
    );
  });

  it("follows a vendor who renames their store, even over a name a person had set", async () => {
    // Decided 2026-12-09: the storefront is the authority on a vendor's name.
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-1",
      lastVendorName: "shouaagancy@gmail.com",
    });
    h.inventory.getWarehouse.mockResolvedValue({ id: "wh-1", name: "Top Max" });
    h.inventory.updateWarehouse.mockResolvedValue({ id: "wh-1", name: "donna" });

    await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "donna",
    });

    expect(h.inventory.updateWarehouse).toHaveBeenCalledWith(expect.anything(), "wh-1", {
      name: "donna",
    });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_vendor.renamed",
        changes: { from: "Top Max", to: "donna" },
      }),
    );
    expect(h.vendorWarehouses.setLastVendorName).toHaveBeenCalled();
  });

  it("does not undo a person's correction when the storefront merely repeats the last name", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-1",
      lastVendorName: "shouaagancy@gmail.com",
    });

    await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "shouaagancy@gmail.com",
    });

    expect(h.inventory.getWarehouse).not.toHaveBeenCalled();
    expect(h.inventory.updateWarehouse).not.toHaveBeenCalled();
  });

  it("renames a mapping made before the last-sent name was recorded", async () => {
    // Vendor 1661 renamed "musk holder" to "Hamel El Musk"; its mapping
    // predates lastVendorName, and the CRM kept the old name (2026-12-09).
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-old",
      lastVendorName: null,
    });
    h.inventory.getWarehouse.mockResolvedValue({ id: "wh-old", name: "musk holder" });
    h.inventory.updateWarehouse.mockResolvedValue({ id: "wh-old", name: "Hamel El Musk" });

    await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "Hamel El Musk",
    });

    expect(h.inventory.updateWarehouse).toHaveBeenCalledWith(expect.anything(), "wh-old", {
      name: "Hamel El Musk",
    });
    expect(h.vendorWarehouses.setLastVendorName).toHaveBeenCalledWith(
      expect.anything(),
      "conn-1",
      "vendor-A",
      "Hamel El Musk",
    );
  });

  it("only records the name when the warehouse already carries it", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-old",
      lastVendorName: null,
    });
    h.inventory.getWarehouse.mockResolvedValue({ id: "wh-old", name: "Same" });

    await h.service.ingestVendor(CONNECTION, { externalVendorId: "vendor-A", vendorName: "Same" });

    expect(h.inventory.updateWarehouse).not.toHaveBeenCalled();
    expect(h.vendorWarehouses.setLastVendorName).toHaveBeenCalled();
  });

  it("keeps the vendor's sync successful when the new name is already taken", async () => {
    h.vendorWarehouses.findNameState.mockResolvedValue({
      warehouseId: "wh-1",
      lastVendorName: "old",
    });
    h.inventory.getWarehouse.mockResolvedValue({ id: "wh-1", name: "old" });
    h.inventory.updateWarehouse.mockRejectedValue(
      AppErrors.conflict("A warehouse with this name already exists."),
    );

    const result = await h.service.ingestVendor(CONNECTION, {
      externalVendorId: "vendor-A",
      vendorName: "taken",
    });

    expect(result.status).toBe("existing");
    expect(h.audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "storefront_vendor.renamed" }),
    );
  });
});

describe("StorefrontIngestionService.reprocessEvent", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });

  const principal = { userId: "admin-1", sessionId: "s", companyId: "co-1" };

  it("re-runs a failed order event and marks it processed", async () => {
    h.inbox.findById.mockResolvedValue({
      id: "evt-1",
      connectionId: "conn-1",
      eventType: "order",
      status: "failed",
    });
    h.inbox.getPayload.mockResolvedValue(ORDER_PAYLOAD);
    h.connections.findById.mockResolvedValue({ id: "conn-1", defaultWarehouseId: "wh-1" });
    h.products.findVariantBySku.mockResolvedValue({ id: "variant-1", productId: "product-1" });
    h.customers.list.mockResolvedValue({ data: [{ id: "cust-1" }], page: emptyPage().page });
    h.orders.create.mockResolvedValue({ order: { id: "order-1" }, replayed: false });

    const result = await h.service.reprocessEvent(principal, "conn-1", "evt-1");

    expect(result).toEqual({ entityId: "order-1", status: "updated" });
    expect(h.inbox.markProcessed).toHaveBeenCalledWith("co-1", "evt-1", "order-1");
  });

  it("rejects reprocessing a non-failed event", async () => {
    h.inbox.findById.mockResolvedValue({
      id: "evt-1",
      connectionId: "conn-1",
      status: "processed",
    });
    await expect(h.service.reprocessEvent(principal, "conn-1", "evt-1")).rejects.toThrow(
      "Only a failed event can be reprocessed.",
    );
  });

  it("404s when the event does not belong to the given connection", async () => {
    h.inbox.findById.mockResolvedValue({
      id: "evt-1",
      connectionId: "other-conn",
      status: "failed",
    });
    await expect(h.service.reprocessEvent(principal, "conn-1", "evt-1")).rejects.toMatchObject({
      status: 404,
    });
  });
});
