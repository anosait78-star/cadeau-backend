/**
 * A durable, tenant-scoped audit record for a storefront-integration change.
 * `changes` must be PII-free (docs/privacy-model.md §6) — ids and field
 * *names* only, never customer PII (which lives only on the customer/order
 * created via the reused services, behind their own audit gates).
 */
export interface StorefrontAuditRecord {
  readonly companyId: string;
  /** `null` for a system-originated change (ingestion processing). */
  readonly actorId: string | null;
  readonly action:
    | "storefront_connection.created"
    | "storefront_connection.updated"
    | "storefront_connection.key_rotated"
    | "storefront_connection.revoked"
    | "storefront_event.reprocessed"
    | "storefront_vendor_warehouse_mapping.created"
    | "storefront_vendor_warehouse_mapping.auto_created"
    | "storefront_vendor_warehouse_mapping.deleted"
    /** Exactly what the storefront sent for a vendor, kept as evidence (2026-10-19). */
    | "storefront_vendor.received"
    /** The storefront sent a vendor name different from the last one it sent. */
    | "storefront_vendor.renamed"
    /** Historical (before 2026-12-09): a person's rename outranked a re-send. No longer written. */
    | "storefront_vendor.rename_skipped"
    | "storefront_order.resync_failed"
    /** A `product.updated` re-sync threw; the product keeps its earlier fields (2026-12-09). */
    | "storefront_product.resync_failed"
    /** A `product.updated` sku no longer matches the product first synced (2026-12-09). */
    | "storefront_product.resync_skipped"
    | "storefront_order.vendor_fallback_warehouse"
    /** The CRM refused a storefront-reported cancellation (2026-09-12). */
    | "storefront_order.cancel_skipped"
    /** The order's phone was unusable; a placeholder stood in (2026-09-12). */
    | "storefront_order.placeholder_phone"
    /** An order line's sku matched nothing; a placeholder variant stood in (2026-10-14). */
    | "storefront_order.placeholder_product"
    /** The real product arrived and completed a placeholder variant (2026-10-14). */
    | "storefront_product.placeholder_completed"
    | "storefront_customer.address_sync_failed"
    /** Renaming a customer from their latest storefront order failed (2026-09-13). */
    | "storefront_vendor.products_adopted"
    | "storefront_customer.name_sync_failed";
  readonly entityType:
    | "storefront_connection"
    | "warehouse"
    | "storefront_webhook_event"
    | "storefront_vendor_warehouse_mapping"
    | "order"
    | "product"
    | "customer";
  readonly entityId: string;
  readonly changes?: unknown;
}

/**
 * Port for recording storefront-integration changes to the durable,
 * append-only `audit_log` (EPIC-3). Mirrors `ShippingAuditPort` exactly.
 */
export interface StorefrontAuditPort {
  record(record: StorefrontAuditRecord): Promise<void>;
}

/** DI token for {@link StorefrontAuditPort}. */
export const STOREFRONT_AUDIT = Symbol("STOREFRONT_AUDIT");
