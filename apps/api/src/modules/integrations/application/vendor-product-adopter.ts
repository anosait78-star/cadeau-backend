import { Inject, Injectable } from "@nestjs/common";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import {
  INVENTORY_ADJUSTMENT,
  type InventoryAdjustmentPort,
} from "../../../shared/contracts/inventory-adjustment.port";
import {
  PRODUCTS_CATALOG,
  type ProductsCatalogPort,
} from "../../../shared/contracts/products-catalog.port";
import { STOREFRONT_AUDIT, type StorefrontAuditPort } from "../domain/storefront-audit.port";
import {
  STOREFRONT_WEBHOOK_INBOX,
  type StorefrontWebhookInboxPort,
} from "../domain/storefront-webhook-inbox.port";

/** The vendor that was just linked, and the warehouse it was linked to. */
export interface AdoptVendorProductsInput {
  readonly companyId: string;
  readonly connectionId: string;
  readonly externalVendorId: string;
  readonly warehouseId: string;
}

/**
 * Gives a newly linked vendor the products that arrived before the link did.
 *
 * A product whose vendor has no warehouse yet is synced with none, and nothing
 * used to go back for it once the vendor was linked: by 2026-12-28, 248
 * published products were sitting in no warehouse at all. Only variants with
 * no stock row anywhere are touched, so a warehouse chosen by staff is never
 * overridden, and no quantity is ever claimed.
 */
@Injectable()
export class VendorProductAdopter {
  constructor(
    @Inject(STOREFRONT_WEBHOOK_INBOX) private readonly inbox: StorefrontWebhookInboxPort,
    @Inject(PRODUCTS_CATALOG) private readonly products: ProductsCatalogPort,
    @Inject(INVENTORY_ADJUSTMENT) private readonly inventory: InventoryAdjustmentPort,
    @Inject(STOREFRONT_AUDIT) private readonly audit: StorefrontAuditPort,
  ) {}

  /** Never throws: the link itself is already saved and must not look failed. */
  async adopt(principal: RequestPrincipal, input: AdoptVendorProductsInput): Promise<void> {
    let adopted = 0;
    let failed = 0;
    try {
      const productIds = await this.inbox.listProductIdsByVendor(
        input.companyId,
        input.connectionId,
        input.externalVendorId,
      );
      for (const productId of productIds) {
        try {
          if (await this.adoptProduct(principal, productId, input.warehouseId)) adopted += 1;
        } catch {
          // One product deleted since, say, must not cost the vendor the rest.
          failed += 1;
        }
      }
    } catch {
      failed += 1;
    }
    if (adopted === 0 && failed === 0) return;
    await this.audit.record({
      companyId: input.companyId,
      actorId: null,
      action: "storefront_vendor.products_adopted",
      entityType: "warehouse",
      entityId: input.warehouseId,
      changes: { externalVendorId: input.externalVendorId, adopted, failed },
    });
  }

  private async adoptProduct(
    principal: RequestPrincipal,
    productId: string,
    warehouseId: string,
  ): Promise<boolean> {
    let changed = false;
    for (const variant of await this.products.listVariants(principal, productId)) {
      const stock = await this.inventory.listStock(principal, {
        variantId: variant.id,
        limit: "1",
      });
      if (stock.data.length > 0) continue;
      await this.inventory.setVariantWarehouse(principal, { warehouseId, variantId: variant.id });
      changed = true;
    }
    return changed;
  }
}
