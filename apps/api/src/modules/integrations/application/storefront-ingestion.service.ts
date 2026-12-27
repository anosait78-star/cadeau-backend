import { Inject, Injectable } from "@nestjs/common";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { STOREFRONT_SYNC_SESSION } from "../../../shared/auth/system-principal";
import {
  CUSTOMERS_DIRECTORY,
  type CustomersDirectoryPort,
} from "../../../shared/contracts/customers-directory.port";
import {
  type CreatedWarehouse,
  INVENTORY_ADJUSTMENT,
  type InventoryAdjustmentPort,
} from "../../../shared/contracts/inventory-adjustment.port";
import {
  ORDERS_INGESTION,
  type OrdersIngestionItem,
  type OrdersIngestionPort,
  type OrdersIngestionUpdateInput,
  type IngestionDeliverySnapshot,
} from "../../../shared/contracts/orders-ingestion.port";
import {
  type CatalogProduct,
  type CatalogVariant,
  PRODUCTS_CATALOG,
  type ProductsCatalogPort,
} from "../../../shared/contracts/products-catalog.port";
import { AppErrors, AppException } from "../../../shared/errors/app-exception";
import type {
  NormalizedCustomer,
  NormalizedOrder,
  NormalizedOrderItem,
  NormalizedProduct,
} from "../domain/storefront-adapter.port";
import {
  STOREFRONT_ADAPTER_RESOLVER,
  type StorefrontAdapterResolverPort,
} from "../domain/storefront-adapter-resolver.port";
import type { ResolvedStorefrontConnection } from "../domain/storefront-connection.entity";
import {
  STOREFRONT_CONNECTIONS_REPOSITORY,
  type StorefrontConnectionsRepositoryPort,
} from "../domain/storefront-connections-repository.port";
import {
  STOREFRONT_WEBHOOK_INBOX,
  type StorefrontWebhookInboxPort,
} from "../domain/storefront-webhook-inbox.port";
import {
  VENDOR_WAREHOUSE_MAPPINGS_REPOSITORY,
  type VendorWarehouseMappingsRepositoryPort,
  type VendorMappingNameState,
} from "../domain/vendor-warehouse-mappings-repository.port";
import { VendorProductAdopter } from "./vendor-product-adopter";
import { STOREFRONT_AUDIT, type StorefrontAuditPort } from "../domain/storefront-audit.port";
import {
  DuplicateVendorMappingError,
  NotReprocessableError,
  VendorNotMappedError,
} from "../domain/storefront.errors";

/** What an ingestion route returns for one event. */
export interface IngestResult {
  /** `null` only when `status` is `ignored`: nothing was touched. */
  readonly entityId: string | null;
  readonly status: "created" | "updated" | "duplicate" | "ignored";
}

/** A delivery about a resource the storefront has already deleted. */
const IGNORED: IngestResult = { entityId: null, status: "ignored" };

/** What the vendor auto-registration route returns. */
export interface VendorSyncResult {
  readonly externalVendorId: string;
  readonly warehouseId: string;
  readonly status: "created" | "existing";
}

/** Fields accepted by {@link StorefrontIngestionService.ingestVendor}. */
export interface IngestVendorInput {
  readonly externalVendorId: string;
  readonly vendorName: string;
}

/**
 * Orchestrates the two ingestion pipelines (storefront-integration §D4/D5/D6):
 * payload → {@link StorefrontAdapterPort} → generic contract → the SAME
 * write paths a JWT-authenticated caller uses (`OrdersService.create`,
 * `ProductsService.create`/`createVariant`/`updateVariant`,
 * `InventoryService.adjust`, `CustomersService.list`/`create`). This class
 * owns exactly three things: connection/inbox bookkeeping, payload→command
 * mapping, and system-actor attribution — no order/product/stock/customer
 * business rule is reimplemented here.
 */
@Injectable()
export class StorefrontIngestionService {
  constructor(
    @Inject(STOREFRONT_WEBHOOK_INBOX) private readonly inbox: StorefrontWebhookInboxPort,
    @Inject(STOREFRONT_ADAPTER_RESOLVER) private readonly adapters: StorefrontAdapterResolverPort,
    @Inject(STOREFRONT_CONNECTIONS_REPOSITORY)
    private readonly connections: StorefrontConnectionsRepositoryPort,
    @Inject(ORDERS_INGESTION) private readonly orders: OrdersIngestionPort,
    @Inject(PRODUCTS_CATALOG) private readonly products: ProductsCatalogPort,
    @Inject(INVENTORY_ADJUSTMENT) private readonly inventory: InventoryAdjustmentPort,
    @Inject(CUSTOMERS_DIRECTORY) private readonly customers: CustomersDirectoryPort,
    @Inject(VENDOR_WAREHOUSE_MAPPINGS_REPOSITORY)
    private readonly vendorWarehouses: VendorWarehouseMappingsRepositoryPort,
    @Inject(STOREFRONT_AUDIT) private readonly audit: StorefrontAuditPort,
    private readonly vendorProducts: VendorProductAdopter,
  ) {}

  /**
   * `webhookTopic` is WooCommerce's own `X-WC-Webhook-Topic` header, when the
   * caller (the controller) could read it — `undefined` for a connection/
   * platform with no such header (e.g. `platform: "generic"`). Only an
   * explicit `"order.updated"` enables the update-sync path below; anything
   * else (missing, or `"order.created"` again) keeps the original D7
   * behavior — a re-sent event for an already-processed order is a plain
   * no-op, never guessed into a sync.
   */
  async ingestOrder(
    connection: ResolvedStorefrontConnection,
    raw: unknown,
    webhookTopic?: string,
  ): Promise<IngestResult> {
    const adapter = this.adapters.resolve(connection.platform);
    if (adapter.isDeletedResource?.(raw) === true) return IGNORED;
    const normalized = adapter.parseOrder(raw);
    this.assertOrderShape(normalized);
    return this.ingest(
      connection,
      "order",
      normalized.externalId,
      raw,
      () => this.processOrder(connection, normalized),
      webhookTopic === "order.updated"
        ? (orderId: string) => this.syncOrderUpdate(connection, orderId, normalized)
        : undefined,
    );
  }

  async ingestProduct(
    connection: ResolvedStorefrontConnection,
    raw: unknown,
  ): Promise<IngestResult> {
    const adapter = this.adapters.resolve(connection.platform);
    if (adapter.isDeletedResource?.(raw) === true) return IGNORED;
    const normalized = adapter.parseProduct(raw);
    this.assertProductShape(normalized);
    return this.ingest(
      connection,
      "product",
      normalized.externalId,
      raw,
      () => this.processProduct(connection, normalized),
      (productId: string) => this.syncProductUpdate(connection, productId, normalized),
    );
  }

  /**
   * A product we already synced, sent again — the storefront's
   * `product.updated`. Before 2026-12-09 this was discarded as a duplicate,
   * so nothing a vendor changed after first publishing ever reached the CRM
   * (a duplicated product stayed "… (نسخة)" here after it was renamed).
   *
   * The catalog fields (name, description, image, price, active) follow the
   * storefront. Stock does not: a WooCommerce order fires `product.updated`
   * with the storefront's own decremented count, and the CRM has already
   * deducted that order itself, so re-applying it here would count it twice.
   * The variant must be found by the sku *and* belong to the product this
   * storefront product was first synced as; anything else (the vendor changed
   * the sku, or it now points at another product) is recorded and left for a
   * person rather than guessed at — except who owns it, which does not depend
   * on the sku: skipping that too left products with their old vendor
   * (2026-12-28).
   */
  private async syncProductUpdate(
    connection: ResolvedStorefrontConnection,
    productId: string,
    normalized: NormalizedProduct,
  ): Promise<void> {
    const principal = this.systemPrincipal(connection);
    const variant = await this.products.findVariantBySku(principal, normalized.sku);
    if (variant === null || variant.productId !== productId) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_product.resync_skipped",
        entityType: "product",
        entityId: productId,
        changes: { sku: normalized.sku, externalProductId: normalized.externalId },
      });
      for (const own of await this.products.listVariants(principal, productId)) {
        await this.registerKnownVendorWarehouse(principal, connection, own.id, normalized);
      }
      return;
    }
    const syncedName = await this.updateProductWithUniqueName(principal, productId, normalized);
    await this.products.updateVariant(principal, productId, variant.id, {
      name: syncedName,
      sku: normalized.sku,
      ...(normalized.barcode === undefined ? {} : { barcode: normalized.barcode }),
      sellingPriceMinor: normalized.priceMinor,
      ...(normalized.active === undefined ? {} : { active: normalized.active }),
    });
    await this.registerKnownVendorWarehouse(principal, connection, variant.id, normalized);
  }

  /**
   * Auto-register a storefront vendor as a CRM warehouse (webhook parity
   * with admin-managed mappings, 2026-08-21). Fired by the storefront's own
   * `wcfmmp_new_store_created` hook — covers both admin-added and
   * self-registered vendors, since both paths converge on that hook
   * (discovery, 2026-08-21). Idempotent: replays for an already-mapped
   * vendor (e.g. a WCFM profile update re-firing the hook) return the
   * existing mapping instead of creating a second warehouse.
   */
  async ingestVendor(
    connection: ResolvedStorefrontConnection,
    data: IngestVendorInput,
  ): Promise<VendorSyncResult> {
    const principal = this.systemPrincipal(connection);
    const existing = await this.vendorWarehouses.findNameState(
      connection.companyId,
      connection.connectionId,
      data.externalVendorId,
    );
    if (existing !== null) {
      await this.resyncVendorName(connection, principal, data, existing);
      await this.recordVendorReceived(connection, data, existing.warehouseId);
      return {
        externalVendorId: data.externalVendorId,
        warehouseId: existing.warehouseId,
        status: "existing",
      };
    }
    const warehouse = await this.createWarehouseWithUniqueName(principal, data.vendorName);
    const warehouseId = await this.createMappingOrUseWinner(
      connection,
      principal,
      data.externalVendorId,
      warehouse.id,
      data.vendorName,
    );
    await this.recordVendorReceived(connection, data, warehouseId);
    await this.vendorProducts.adopt(principal, {
      companyId: connection.companyId,
      connectionId: connection.connectionId,
      externalVendorId: data.externalVendorId,
      warehouseId,
    });
    await this.connections.touchLastEventAt(connection.companyId, connection.connectionId);
    return {
      externalVendorId: data.externalVendorId,
      warehouseId,
      status: warehouseId === warehouse.id ? "created" : "existing",
    };
  }

  /**
   * What the storefront actually sent, kept whether or not we acted on it.
   *
   * Vendors arrived under other registrations' names for weeks (2026-10-19)
   * and nothing recorded the payload, so the only way to see what had been
   * sent was to read the warehouse name — which staff had since corrected.
   * The name is business data the CRM already stores as that warehouse's name,
   * so writing it here reveals nothing an audit reader cannot already see.
   */
  private async recordVendorReceived(
    connection: ResolvedStorefrontConnection,
    data: IngestVendorInput,
    warehouseId: string,
  ): Promise<void> {
    await this.audit.record({
      companyId: connection.companyId,
      actorId: null,
      action: "storefront_vendor.received",
      entityType: "warehouse",
      entityId: warehouseId,
      changes: { externalVendorId: data.externalVendorId, vendorName: data.vendorName },
    });
  }

  /**
   * A vendor we already know, sent again.
   *
   * The storefront is the authority on a vendor's name (decided 2026-12-09:
   * a vendor renaming their store must rename the warehouse). What it may not
   * do is undo a correction by merely repeating itself: a send carrying the
   * same name we were last sent changes nothing, so a name staff fixed stays
   * fixed until the vendor actually renames the store again.
   *
   * A mapping from before `lastVendorName` existed carries null; its first
   * send is taken as the vendor's current name, since nothing older recorded
   * one (vendor 1661 renamed its store and the CRM kept the old name).
   */
  private async resyncVendorName(
    connection: ResolvedStorefrontConnection,
    principal: RequestPrincipal,
    data: IngestVendorInput,
    existing: VendorMappingNameState,
  ): Promise<void> {
    if (data.vendorName === existing.lastVendorName) return;

    const current = await this.inventory.getWarehouse(principal, existing.warehouseId);
    if (current.name !== data.vendorName) {
      try {
        await this.inventory.updateWarehouse(principal, existing.warehouseId, {
          name: data.vendorName,
        });
      } catch {
        // Most likely a name another warehouse already holds. Keeping the old
        // name is harmless; failing the vendor's sync over it is not.
        return;
      }
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_vendor.renamed",
        entityType: "warehouse",
        entityId: existing.warehouseId,
        changes: { from: current.name, to: data.vendorName },
      });
    }
    await this.vendorWarehouses.setLastVendorName(
      { companyId: connection.companyId, actorId: principal.userId },
      connection.connectionId,
      data.externalVendorId,
      data.vendorName,
    );
  }

  /** Re-run one `failed` event on demand (management §6.1 reprocess route). */
  async reprocessEvent(
    principal: RequestPrincipal,
    connectionId: string,
    eventId: string,
  ): Promise<IngestResult> {
    const companyId = this.requireTenant(principal);
    const event = await this.inbox.findById(companyId, eventId);
    if (event === null || event.connectionId !== connectionId) {
      throw AppErrors.notFound("Event not found.");
    }
    if (event.status !== "failed") throw new NotReprocessableError();
    const payload = await this.inbox.getPayload(companyId, eventId);
    const connection = await this.connections.findById(companyId, connectionId);
    if (connection === null) throw AppErrors.notFound("Connection not found.");
    await this.inbox.incrementAttempt(companyId, eventId);
    const resolved: ResolvedStorefrontConnection = {
      connectionId,
      companyId,
      platform: connection.platform,
      defaultWarehouseId: connection.defaultWarehouseId,
      actorId: principal.userId,
    };
    const adapter = this.adapters.resolve(resolved.platform);
    const run =
      event.eventType === "order"
        ? () => this.processOrder(resolved, adapter.parseOrder(payload))
        : () => this.processProduct(resolved, adapter.parseProduct(payload));
    try {
      const entityId = await run();
      await this.inbox.markProcessed(companyId, eventId, entityId);
      return { entityId, status: "updated" };
    } catch (error) {
      await this.inbox.markFailed(companyId, eventId, this.errorMessage(error));
      throw error;
    }
  }

  // ---- internals -----------------------------------------------------------

  private async ingest(
    connection: ResolvedStorefrontConnection,
    eventType: "order" | "product",
    externalId: string,
    raw: unknown,
    run: () => Promise<string>,
    syncUpdate?: (internalEntityId: string) => Promise<void>,
  ): Promise<IngestResult> {
    const { event, enqueued } = await this.inbox.enqueue(
      connection.companyId,
      connection.connectionId,
      eventType,
      externalId,
      raw,
    );
    if (!enqueued) {
      // D7: a re-sent event is a no-op once processed; a still-pending/failed
      // row (e.g. the SKU didn't exist yet) is retried in place. The one
      // exception (storefront-order-sync, 2026-09-06): a genuine later
      // `order.updated` delivery for an already-processed order re-syncs a
      // deliberately narrow set of mutable fields (payment/gift-wrap/address)
      // instead of being discarded — `syncUpdate` is only ever provided for
      // that exact case (see `ingestOrder`), never for a plain order
      // re-delivery. Products always re-sync their catalog fields
      // (`syncProductUpdate`, 2026-12-09).
      if (event.status === "processed" && event.internalEntityId !== null) {
        if (syncUpdate !== undefined) {
          if (eventType === "product") {
            await this.inbox.replacePayload(connection.companyId, event.id, raw);
          }
          await this.trySyncUpdate(connection, eventType, event.internalEntityId, syncUpdate);
        }
        return { entityId: event.internalEntityId, status: "duplicate" };
      }
      await this.inbox.incrementAttempt(connection.companyId, event.id);
    }
    try {
      const entityId = await run();
      await this.inbox.markProcessed(connection.companyId, event.id, entityId);
      await this.connections.touchLastEventAt(connection.companyId, connection.connectionId);
      return { entityId, status: enqueued ? "created" : "updated" };
    } catch (error) {
      await this.inbox.markFailed(connection.companyId, event.id, this.errorMessage(error));
      await this.connections.touchLastEventAt(connection.companyId, connection.connectionId);
      throw error;
    }
  }

  /**
   * A re-sync failure must never look like the original order ingestion
   * failed (that order already exists and was already reported `created`) —
   * so it's recorded to the storefront audit log for staff visibility and
   * swallowed, rather than flipping the original event to `failed` or
   * throwing out of the webhook handler.
   */
  private async trySyncUpdate(
    connection: ResolvedStorefrontConnection,
    eventType: "order" | "product",
    internalEntityId: string,
    syncUpdate: (internalEntityId: string) => Promise<void>,
  ): Promise<void> {
    try {
      await syncUpdate(internalEntityId);
    } catch (error) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: `storefront_${eventType}.resync_failed`,
        entityType: eventType,
        entityId: internalEntityId,
        changes: { reason: this.errorMessage(error) },
      });
    }
  }

  private async processOrder(
    connection: ResolvedStorefrontConnection,
    normalized: NormalizedOrder,
  ): Promise<string> {
    const principal = this.systemPrincipal(connection);
    // Multi-vendor routing (discovery report, 2026-08-10) is entirely
    // data-driven, never configuration-driven: it activates only when the
    // order itself carries a vendor id on at least one line. A store with no
    // vendor concept (or a WooCommerce order none of whose lines carry
    // `_vendor_id`) never enters this branch — items resolve exactly as
    // before, one shared warehouse for the whole order.
    const isMultiVendor = normalized.items.some(
      (line) => line.vendorExternalId !== undefined && line.vendorExternalId.length > 0,
    );
    // Resolve EVERY line (sku → variant, and — for a multi-vendor order —
    // vendor → warehouse) before calling `orders.create`. A line whose vendor is
    // missing or not yet mapped, though, no longer fails the order (revised
    // 2026-09-07, replacing the original D6 "atomic all-or-nothing" stance
    // after a real paid order was lost this way): it falls back to the
    // connection's own default warehouse ("مخزن كادو") instead, and the
    // fallback is recorded to the audit log so staff can map the vendor and
    // move the stock later — a wrong-but-visible warehouse beats losing a
    // real, paid customer order outright. Only when even the connection has
    // no default warehouse configured does this remain unresolvable and
    // throw (a real configuration gap, not a per-order one).
    const items: OrdersIngestionItem[] = [];
    const unmappedVendors: string[] = [];
    const placeholderSkus: string[] = [];
    for (const line of normalized.items) {
      const matched = await this.products.findVariantBySku(principal, line.sku);
      // Nothing in the catalogue has this sku. Until 2026-10-14 that threw
      // and lost the order — see {@link placeholderVariantFor}.
      const variant = matched ?? (await this.placeholderVariantFor(principal, line));
      if (matched === null) placeholderSkus.push(line.sku);
      let warehouseId: string | undefined;
      if (isMultiVendor) {
        const mapped =
          line.vendorExternalId !== undefined && line.vendorExternalId.length > 0
            ? await this.vendorWarehouses.findWarehouseId(
                connection.companyId,
                connection.connectionId,
                line.vendorExternalId,
              )
            : null;
        if (mapped !== null) {
          warehouseId = mapped;
        } else if (connection.defaultWarehouseId !== null) {
          warehouseId = connection.defaultWarehouseId;
          unmappedVendors.push(line.vendorExternalId ?? `sku:${line.sku}`);
        } else {
          throw new VendorNotMappedError(line.vendorExternalId ?? line.sku);
        }
      }
      items.push({
        variantId: variant.id,
        quantity: line.quantity,
        price: line.unitPriceMinor,
        ...(warehouseId !== undefined ? { warehouseId } : {}),
        ...(line.options !== undefined ? { options: line.options } : {}),
      });
    }
    const customerId = await this.resolveCustomer(principal, normalized.customer);
    const delivery = this.deliveryFrom(normalized.customer);
    const { order } = await this.orders.create(principal, {
      customerId,
      items,
      // Set here, never offered in the order form: an order that arrived this
      // way is from the shop, and nobody should be able to say otherwise.
      salesChannel: "storefront",
      ...(delivery !== undefined ? { delivery } : {}),
      ...(connection.defaultWarehouseId === null
        ? {}
        : { warehouseId: connection.defaultWarehouseId }),
      ...(normalized.notes === undefined ? {} : { notes: normalized.notes }),
      ...(normalized.coupons === undefined ? {} : { coupons: normalized.coupons }),
      ...(normalized.shippingFeeMinor === undefined
        ? {}
        : { shippingFee: normalized.shippingFeeMinor }),
      ...(normalized.giftWrap === undefined
        ? {}
        : {
            isGiftWrap: true,
            giftWrapFeeMinor: normalized.giftWrap.feeMinor,
            ...(normalized.giftWrap.type === undefined
              ? {}
              : { giftWrapType: normalized.giftWrap.type }),
          }),
      ...(normalized.paidOnline === true ? { markFullyPaid: true } : {}),
    });
    // The phone was missing or unusable and a placeholder stands in for it,
    // so this order exists instead of being rejected (2026-09-12). Recorded
    // PII-free — no phone, typed or synthesized: the storefront event still
    // holds the number exactly as the shopper entered it, which is where
    // staff go to fix the customer.
    if (normalized.customer.phonePlaceholder === true) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_order.placeholder_phone",
        entityType: "order",
        entityId: order.id,
        changes: { customerId, externalOrderId: normalized.externalId },
      });
    }
    // A product the CRM had never heard of now exists, named after the order
    // line that paid for it. Audited per order so staff can find every order
    // that is carrying one, not just the variants themselves.
    if (placeholderSkus.length > 0) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_order.placeholder_product",
        entityType: "order",
        entityId: order.id,
        changes: { skus: placeholderSkus, externalOrderId: normalized.externalId },
      });
    }
    if (unmappedVendors.length > 0) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_order.vendor_fallback_warehouse",
        entityType: "order",
        entityId: order.id,
        changes: { unmappedVendors },
      });
    }
    // Found live (2026-09-07): a `cancelled` WooCommerce order was still
    // being synced in as a normal, active CRM order (`status` was never even
    // read). Cancel it right after creating it rather than skip creating it
    // at all — an audited, visible cancelled order beats a silently-dropped
    // webhook event that looks identical to a genuine failure in the events
    // list.
    if (this.isTerminalCancelledStatus(normalized.status)) {
      await this.cancelAndAudit(connection, principal, order.id, normalized.status);
    }
    // Address sync never fails order creation — a customer/address problem
    // is enrichment, not a reason to lose a real order (storefront-address-
    // sync D2). The order itself is already committed at this point.
    await this.trySyncAddress(connection, customerId, normalized.customer);
    await this.trySyncName(connection, customerId, normalized.customer);
    return order.id;
  }

  /**
   * A later `order.updated` delivery for an already-processed order
   * (`ingest`'s update-sync path) — re-syncs only the fields that can
   * legitimately change after checkout: payment confirmation (a redirect
   * gateway confirming `date_paid` after the order already exists), a
   * gift-wrap choice, a shipping-fee correction, and the delivery address.
   * Deliberately never touches items/pricing/customer identity.
   */
  private async syncOrderUpdate(
    connection: ResolvedStorefrontConnection,
    orderId: string,
    normalized: NormalizedOrder,
  ): Promise<void> {
    const principal = this.systemPrincipal(connection);
    // Refresh the order's own snapshot too: a storefront-side address edit
    // before shipping should move this order, and only this order.
    const delivery = this.deliveryFrom(normalized.customer);
    const update: OrdersIngestionUpdateInput = {
      ...(delivery !== undefined ? { delivery } : {}),
      ...(normalized.shippingFeeMinor === undefined
        ? {}
        : { shippingFee: normalized.shippingFeeMinor }),
      ...(normalized.giftWrap === undefined
        ? {}
        : {
            isGiftWrap: true,
            giftWrapFeeMinor: normalized.giftWrap.feeMinor,
            ...(normalized.giftWrap.type === undefined
              ? {}
              : { giftWrapType: normalized.giftWrap.type }),
          }),
      ...(normalized.paidOnline === true ? { markFullyPaid: true } : {}),
    };
    if (Object.keys(update).length > 0) {
      await this.orders.updateForStorefront(principal, orderId, update);
    }
    // The order was cancelled on the storefront after it was already synced
    // in (e.g. the customer cancelled, or a payment ultimately failed) —
    // cancel it here too, same as the create-time check.
    if (this.isTerminalCancelledStatus(normalized.status)) {
      await this.cancelAndAudit(connection, principal, orderId, normalized.status);
    }
    const customerId = await this.resolveCustomer(principal, normalized.customer);
    await this.trySyncAddress(connection, customerId, normalized.customer);
    await this.trySyncName(connection, customerId, normalized.customer);
  }

  /**
   * Cancel a storefront-cancelled order and make a refusal visible. The CRM
   * legitimately refuses some cancellations (an already-shipped order can't
   * go back), and before 2026-09-12 that refusal — along with a total,
   * every-order failure of this path — was indistinguishable from success
   * because nothing was recorded anywhere. A `skipped` outcome is now an
   * audit row staff can act on.
   */
  private async cancelAndAudit(
    connection: ResolvedStorefrontConnection,
    principal: RequestPrincipal,
    orderId: string,
    storefrontStatus: string | undefined,
  ): Promise<void> {
    const outcome = await this.orders.cancelForStorefront(principal, orderId);
    if (outcome.status === "cancelled") return;
    await this.audit.record({
      companyId: connection.companyId,
      actorId: null,
      action: "storefront_order.cancel_skipped",
      entityType: "order",
      entityId: orderId,
      changes: { storefrontStatus: storefrontStatus ?? null, reason: outcome.reason },
    });
  }

  /**
   * WooCommerce statuses that mean "this order never happened / no longer
   * counts" — never a reason to skip syncing it silently (the webhook event
   * still needs a visible, audited outcome), but a reason to cancel the CRM
   * order right after creating/re-syncing it (storefront-order-sync,
   * 2026-09-07 incident).
   */
  private isTerminalCancelledStatus(status: string | undefined): boolean {
    return status === "cancelled" || status === "failed" || status === "trash";
  }

  /**
   * The delivery snapshot to store on the order (2026-09-13): the storefront's
   * shipping recipient and address, so a gift sent to someone else records
   * THEIR name. Undefined when the storefront sent no address, which lets the
   * orders module fall back to the customer's saved default instead.
   */
  private deliveryFrom(customer: NormalizedCustomer): IngestionDeliverySnapshot | undefined {
    if (customer.address === undefined) return undefined;
    return {
      name: customer.address.recipientName ?? customer.name,
      line: customer.address.line,
      ...(customer.address.recipientPhone === undefined
        ? {}
        : { phone: customer.address.recipientPhone }),
      rawCity: customer.address.city ?? null,
      rawState: customer.address.state ?? null,
    };
  }

  /** Swallow-and-audit, like {@link trySyncAddress}: a name problem must never fail the order. */
  private async trySyncName(
    connection: ResolvedStorefrontConnection,
    customerId: string,
    customer: NormalizedCustomer,
  ): Promise<void> {
    // Billing only: on a gift order the shipping name is the RECIPIENT, and
    // copying it would rename the buyer after whoever they last sent a gift to.
    if (customer.billingName === undefined) return;
    try {
      await this.customers.renameFromStorefront(
        this.systemPrincipal(connection),
        customerId,
        customer.billingName,
      );
    } catch (error) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_customer.name_sync_failed",
        entityType: "customer",
        entityId: customerId,
        changes: { reason: this.errorMessage(error) },
      });
    }
  }

  /** Swallow-and-audit (D2) — same rationale as {@link trySyncUpdate}. */
  private async trySyncAddress(
    connection: ResolvedStorefrontConnection,
    customerId: string,
    customer: NormalizedCustomer,
  ): Promise<void> {
    if (customer.address === undefined) return;
    try {
      await this.customers.upsertStorefrontAddress(this.systemPrincipal(connection), customerId, {
        line: customer.address.line,
        ...(customer.address.city === undefined ? {} : { rawCity: customer.address.city }),
        ...(customer.address.state === undefined ? {} : { rawState: customer.address.state }),
      });
    } catch (error) {
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_customer.address_sync_failed",
        entityType: "customer",
        entityId: customerId,
        changes: { reason: this.errorMessage(error) },
      });
    }
  }

  /**
   * A variant invented so an order could be accepted, for a line whose sku
   * matches nothing in the catalogue.
   *
   * The storefront is the catalogue's source of truth, and it runs ahead of
   * the CRM: a product published on cadeauegypt.com is sellable the same
   * minute, while the CRM only learns of it when a product webhook arrives.
   * When that webhook is down — it was, from 29 Sept to today — orders arrive
   * for products the CRM has never seen, and rejecting them threw away real,
   * paid customer orders (3 of them, before this). So the order wins: the
   * line's own name and price become a variant flagged
   * `isPlaceholder`, the order is created against it like any other, and the
   * UI shows the staff that this product is not really in the CRM yet.
   *
   * Deliberately minimal — a name, the price the customer actually paid, and
   * nothing invented beyond that. No stock, no cost (so profit on this line
   * reads as pure margin until a human fixes it, which is why the flag is
   * surfaced rather than buried), and no vendor: there is nothing in an order
   * line to say who supplies the product.
   *
   * It heals itself. `processProduct` upserts on exactly this `sku`, so when
   * the real product finally syncs it lands on this same variant, fills in
   * the real name/description/image/price and clears the flag — nothing has
   * to be reconciled by hand.
   */
  private async placeholderVariantFor(
    principal: RequestPrincipal,
    line: NormalizedOrderItem,
  ): Promise<CatalogVariant> {
    // Without a name from the storefront there is nothing to call it but its
    // sku, which is still better than no order.
    const name = line.name !== undefined && line.name.length > 0 ? line.name : line.sku;
    const { product, name: productName } = await this.createProductWithUniqueName(principal, {
      externalId: line.sku,
      name,
    });
    return this.products.createVariant(principal, product.id, {
      name: productName,
      sku: line.sku,
      sellingPriceMinor: line.unitPriceMinor,
      isPlaceholder: true,
    });
  }

  private async processProduct(
    connection: ResolvedStorefrontConnection,
    normalized: NormalizedProduct,
  ): Promise<string> {
    const principal = this.systemPrincipal(connection);
    // Upsert keyed on `sku` (unique per company — storefront-integration §7
    // deviation: no `external_id` column exists on products/variants, so sku
    // alone is the stable match key; see the final report for this deviation).
    const existing = await this.products.findVariantBySku(principal, normalized.sku);
    let productId: string;
    let variantId: string;
    if (existing !== null) {
      productId = existing.productId;
      variantId = existing.id;
      const syncedName = await this.updateProductWithUniqueName(principal, productId, normalized);
      await this.products.updateVariant(principal, productId, variantId, {
        name: syncedName,
        sku: normalized.sku,
        ...(normalized.barcode === undefined ? {} : { barcode: normalized.barcode }),
        sellingPriceMinor: normalized.priceMinor,
        ...(normalized.active === undefined ? {} : { active: normalized.active }),
        // This variant was invented from an order line (`placeholderVariantFor`)
        // and the real product has now arrived: everything above is the
        // storefront's own data, so the warning no longer applies.
        ...(existing.isPlaceholder ? { isPlaceholder: false } : {}),
      });
      if (existing.isPlaceholder) {
        await this.audit.record({
          companyId: connection.companyId,
          actorId: null,
          action: "storefront_product.placeholder_completed",
          entityType: "product",
          entityId: productId,
          changes: { sku: normalized.sku, externalProductId: normalized.externalId },
        });
      }
    } else {
      const { product, name } = await this.createProductWithUniqueName(principal, normalized);
      productId = product.id;
      const variant = await this.products.createVariant(principal, productId, {
        name,
        sku: normalized.sku,
        ...(normalized.barcode === undefined ? {} : { barcode: normalized.barcode }),
        sellingPriceMinor: normalized.priceMinor,
      });
      variantId = variant.id;
    }

    // No absolute figure (e.g. WooCommerce manage_stock=false) → skip
    // guessing a quantity; the catalog fields above already synced. Still
    // register the vendor's warehouse (if any) so the product isn't shown
    // as unassigned (products list warehouse column, 2026-08-11).
    if (normalized.stockQuantity !== undefined) {
      await this.syncStock(principal, connection, variantId, normalized.stockQuantity, normalized);
    } else {
      await this.registerKnownVendorWarehouse(principal, connection, variantId, normalized);
    }
    return productId;
  }

  /**
   * No absolute stock figure to sync, but the product carries a vendor id
   * that resolves to a mapped warehouse (multi-vendor routing) — register
   * presence there. Not a quantity claim; purely so the product shows its
   * warehouse instead of "none". Skipped when there's no vendor id, no
   * mapping for it, or a stock row already exists (idempotent).
   *
   * Presence is registered by assigning the warehouse, never by writing a
   * zero-delta adjustment: `stock_adjustments` rejects a delta of zero by
   * check constraint, so that spelling failed for every vendor-routed
   * product and took the whole webhook delivery down with it.
   */
  private async registerKnownVendorWarehouse(
    principal: RequestPrincipal,
    connection: ResolvedStorefrontConnection,
    variantId: string,
    normalized: NormalizedProduct,
  ): Promise<void> {
    const { vendorExternalId } = normalized;
    if (vendorExternalId === undefined || vendorExternalId.length === 0) return;
    const warehouseId = await this.vendorWarehouses.findWarehouseId(
      connection.companyId,
      connection.connectionId,
      vendorExternalId,
    );
    if (warehouseId === null) return;
    const existing = await this.inventory.listStock(principal, {
      warehouseId,
      variantId,
      limit: "1",
    });
    if (existing.data.length > 0) return;
    await this.inventory.setVariantWarehouse(principal, { warehouseId, variantId });
  }

  /**
   * `Product.name` is unique per company (D8), but a storefront's catalog has
   * no such rule — WooCommerce sellers commonly list colour/size variants as
   * separate products and leave the title identical. The first one syncs
   * fine; every later one collides. Rather than let the whole product fail
   * to sync (or relax the uniqueness constraint the rest of the CRM relies
   * on), retry once with the storefront's own external id appended — enough
   * to disambiguate without the user ever seeing a failed sync for this.
   */
  private async createProductWithUniqueName(
    principal: RequestPrincipal,
    normalized: Pick<NormalizedProduct, "name" | "externalId" | "description" | "imageUrl">,
  ): Promise<{ product: CatalogProduct; name: string }> {
    const input = {
      ...(normalized.description === undefined ? {} : { description: normalized.description }),
      ...(normalized.imageUrl === undefined ? {} : { imageUrl: normalized.imageUrl }),
    };
    try {
      const product = await this.products.create(principal, { ...input, name: normalized.name });
      return { product, name: normalized.name };
    } catch (error) {
      if (!this.isNameConflict(error)) throw error;
      const name = `${normalized.name} (${normalized.externalId})`;
      const product = await this.products.create(principal, { ...input, name });
      return { product, name };
    }
  }

  /**
   * The update-side twin of {@link createProductWithUniqueName}, returning the
   * name the product ended up with.
   *
   * `Product.name` is unique per company, and renaming an existing product to
   * the storefront's name can collide with a *different* product that already
   * holds it. That is the normal case for a placeholder: it was invented from
   * an order line and, when its name was taken, was stored as
   * `<name> (<sku>)`. When the real product arrives bearing the plain name, a
   * straight rename 409s — the product stays a placeholder and every later
   * edit on the storefront 409s again (found live, 2026-10-15, on the first
   * sync after the placeholder change shipped).
   *
   * So: try the storefront's name, and on a name conflict fall back to the same
   * `<name> (<externalId>)` the create path uses. Renaming a product to the
   * name it already has is not a conflict, so a re-delivery is idempotent.
   */
  private async updateProductWithUniqueName(
    principal: RequestPrincipal,
    productId: string,
    normalized: NormalizedProduct,
  ): Promise<string> {
    const input = {
      ...(normalized.description === undefined ? {} : { description: normalized.description }),
      ...(normalized.imageUrl === undefined ? {} : { imageUrl: normalized.imageUrl }),
    };
    try {
      await this.products.update(principal, productId, { ...input, name: normalized.name });
      return normalized.name;
    } catch (error) {
      if (!this.isNameConflict(error)) throw error;
      const name = `${normalized.name} (${normalized.externalId})`;
      await this.products.update(principal, productId, { ...input, name });
      return name;
    }
  }

  private isNameConflict(error: unknown): boolean {
    if (!(error instanceof AppException)) return false;
    const response = error.getResponse();
    if (typeof response !== "object" || response === null || !("code" in response)) return false;
    if ((response as { code?: unknown }).code !== "CONFLICT") return false;
    const details = (response as { details?: unknown }).details;
    return (
      Array.isArray(details) && details.some((d) => (d as { field?: unknown })?.field === "name")
    );
  }

  /**
   * A vendor's store name has no uniqueness guarantee on the storefront, but
   * `Warehouse.name` is unique per company — same disambiguation strategy as
   * {@link createProductWithUniqueName}: retry once with a numeric suffix
   * rather than fail the whole vendor registration over a name collision.
   */
  private async createWarehouseWithUniqueName(
    principal: RequestPrincipal,
    vendorName: string,
  ): Promise<CreatedWarehouse> {
    try {
      return await this.inventory.createWarehouse(principal, { name: vendorName });
    } catch (error) {
      if (!this.isNameConflict(error)) throw error;
      let suffix = 2;
      for (;;) {
        try {
          return await this.inventory.createWarehouse(principal, {
            name: `${vendorName} (${suffix})`,
          });
        } catch (retryError) {
          if (!this.isNameConflict(retryError) || suffix >= 50) throw retryError;
          suffix += 1;
        }
      }
    }
  }

  /**
   * Two concurrent auto-registrations for the same new vendor can both pass
   * the "no mapping yet" check before either commits — the DB unique
   * constraint on `(connectionId, externalVendorId)` picks one winner and
   * throws {@link DuplicateVendorMappingError} for the loser. Rather than
   * fail the loser's request (and leave its freshly-created warehouse
   * orphaned but silently unmapped), look up the winner's mapping and return
   * that — same race-recovery shape as {@link resolveCustomer}. The loser's
   * warehouse is left in place for an admin to notice/merge; harmless, not
   * silently discarded.
   */
  private async createMappingOrUseWinner(
    connection: ResolvedStorefrontConnection,
    principal: RequestPrincipal,
    externalVendorId: string,
    warehouseId: string,
    vendorName: string,
  ): Promise<string> {
    try {
      const mapping = await this.vendorWarehouses.create(
        { companyId: connection.companyId, actorId: principal.userId },
        {
          connectionId: connection.connectionId,
          externalVendorId,
          warehouseId,
          lastVendorName: vendorName,
        },
      );
      await this.audit.record({
        companyId: connection.companyId,
        actorId: null,
        action: "storefront_vendor_warehouse_mapping.auto_created",
        entityType: "storefront_vendor_warehouse_mapping",
        entityId: mapping.id,
        changes: { connectionId: connection.connectionId, externalVendorId, warehouseId },
      });
      return mapping.warehouseId;
    } catch (error) {
      if (!(error instanceof DuplicateVendorMappingError)) throw error;
      const winner = await this.vendorWarehouses.findWarehouseId(
        connection.companyId,
        connection.connectionId,
        externalVendorId,
      );
      if (winner === null) throw error;
      return winner;
    }
  }

  /** Absolute stock quantity → a signed adjustment via the existing atomic path (D5). */
  private async syncStock(
    principal: RequestPrincipal,
    connection: ResolvedStorefrontConnection,
    variantId: string,
    stockQuantity: number,
    normalized: NormalizedProduct,
  ): Promise<void> {
    const warehouseId = await this.resolveWarehouseId(
      principal,
      connection,
      normalized.vendorExternalId,
    );
    const page = await this.inventory.listStock(principal, {
      warehouseId,
      variantId,
      limit: "1",
    });
    const onHand = page.data[0]?.onHand ?? 0;
    const delta = stockQuantity - onHand;
    if (delta === 0) return;
    await this.inventory.adjust(principal, {
      warehouseId,
      variantId,
      quantityDelta: delta,
      reason: "storefront_sync",
      note: `Storefront sync (externalId=${normalized.externalId})`,
    });
  }

  private async resolveWarehouseId(
    principal: RequestPrincipal,
    connection: ResolvedStorefrontConnection,
    vendorExternalId?: string,
  ): Promise<string> {
    // A product carrying a vendor id always routes through that vendor's
    // mapping — fail closed (no silent default-warehouse fallback) exactly
    // like the order-line path, so stock is never attributed to the wrong
    // vendor's warehouse (multi-vendor discovery §D4).
    if (vendorExternalId !== undefined && vendorExternalId.length > 0) {
      const mapped = await this.vendorWarehouses.findWarehouseId(
        connection.companyId,
        connection.connectionId,
        vendorExternalId,
      );
      if (mapped === null) throw new VendorNotMappedError(vendorExternalId);
      return mapped;
    }
    if (connection.defaultWarehouseId !== null) return connection.defaultWarehouseId;
    const page = await this.inventory.listWarehouses(principal, { limit: "100", active: "true" });
    const fallback = page.data.find((w) => w.isDefault) ?? page.data[0];
    if (fallback === undefined) {
      throw AppErrors.unprocessable("No warehouse is available to sync stock into.");
    }
    return fallback.id;
  }

  /** Find-or-create by phone, reusing the existing E.164/blind-index path (D6). */
  private async resolveCustomer(
    principal: RequestPrincipal,
    customer: NormalizedCustomer,
  ): Promise<string> {
    const existing = await this.customers.list(principal, { q: customer.phone, limit: "1" });
    const found = existing.data[0];
    if (found !== undefined) return found.id;
    try {
      const { customer: created } = await this.customers.create(principal, {
        name: customer.name,
        phone: customer.phone,
        ...(customer.email === undefined ? {} : { email: customer.email }),
      });
      return created.id;
    } catch (error) {
      // Lost a create race against another concurrent order for the same
      // phone: the winner's row is what we want, not a hard failure.
      if (error instanceof AppException) {
        const payload = error.getResponse() as { code?: string };
        if (payload.code === "CONFLICT") {
          const retry = await this.customers.list(principal, { q: customer.phone, limit: "1" });
          const winner = retry.data[0];
          if (winner !== undefined) return winner.id;
        }
      }
      throw error;
    }
  }

  private systemPrincipal(connection: ResolvedStorefrontConnection): RequestPrincipal {
    if (connection.actorId === null) {
      throw AppErrors.unprocessable(
        "This connection has no attributable admin (its creator's account was removed). Rotate or recreate the connection.",
      );
    }
    return {
      userId: connection.actorId,
      sessionId: STOREFRONT_SYNC_SESSION,
      companyId: connection.companyId,
    };
  }

  private requireTenant(principal: RequestPrincipal): string {
    if (principal.companyId === null) throw AppErrors.forbidden("Select an active company first.");
    return principal.companyId;
  }

  private assertOrderShape(order: NormalizedOrder): void {
    if (typeof order.externalId !== "string" || order.externalId.length === 0) {
      throw AppErrors.badRequest("externalId is required.");
    }
    if (!Array.isArray(order.items) || order.items.length === 0) {
      throw AppErrors.badRequest("items must be a non-empty array.");
    }
  }

  private assertProductShape(product: NormalizedProduct): void {
    if (typeof product.externalId !== "string" || product.externalId.length === 0) {
      throw AppErrors.badRequest("externalId is required.");
    }
    if (typeof product.sku !== "string" || product.sku.length === 0) {
      throw AppErrors.badRequest("sku is required.");
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof AppException) {
      const payload = error.getResponse() as { message?: string };
      return payload.message ?? "Processing failed.";
    }
    if (error instanceof Error) return error.message;
    return "Processing failed.";
  }
}
