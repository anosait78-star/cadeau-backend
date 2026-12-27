import { describe, expect, it, vi } from "vitest";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import type { InventoryAdjustmentPort } from "../../../shared/contracts/inventory-adjustment.port";
import type { ProductsCatalogPort } from "../../../shared/contracts/products-catalog.port";
import type { StorefrontAuditPort } from "../domain/storefront-audit.port";
import type { StorefrontWebhookInboxPort } from "../domain/storefront-webhook-inbox.port";
import { VendorProductAdopter } from "./vendor-product-adopter";

const PRINCIPAL: RequestPrincipal = { userId: "u", sessionId: "s", companyId: "co-1" };
const INPUT = {
  companyId: "co-1",
  connectionId: "conn-1",
  externalVendorId: "1708",
  warehouseId: "wh-new",
};

function harness(productIds: string[], stocked: string[] = []) {
  const inbox = { listProductIdsByVendor: vi.fn().mockResolvedValue(productIds) };
  const products = {
    listVariants: vi.fn((_p: unknown, id: string) => Promise.resolve([{ id: `v-${id}` }])),
  };
  const inventory = {
    listStock: vi.fn((_p: unknown, q: { variantId: string }) =>
      Promise.resolve({ data: stocked.includes(q.variantId) ? [{ onHand: 0 }] : [] }),
    ),
    setVariantWarehouse: vi.fn().mockResolvedValue(undefined),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const adopter = new VendorProductAdopter(
    inbox as unknown as StorefrontWebhookInboxPort,
    products as unknown as ProductsCatalogPort,
    inventory as unknown as InventoryAdjustmentPort,
    audit as unknown as StorefrontAuditPort,
  );
  return { adopter, inbox, products, inventory, audit };
}

describe("VendorProductAdopter", () => {
  it("assigns products that have no warehouse, and leaves ones that do", async () => {
    const h = harness(["p1", "p2"], ["v-p2"]);

    await h.adopter.adopt(PRINCIPAL, INPUT);

    expect(h.inbox.listProductIdsByVendor).toHaveBeenCalledWith("co-1", "conn-1", "1708");
    expect(h.inventory.setVariantWarehouse.mock.calls.map((c) => c[1])).toEqual([
      { warehouseId: "wh-new", variantId: "v-p1" },
    ]);
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "storefront_vendor.products_adopted",
        changes: { externalVendorId: "1708", adopted: 1, failed: 0 },
      }),
    );
  });

  it("carries on past a product that fails, and says so", async () => {
    const h = harness(["gone", "p2"]);
    h.products.listVariants.mockRejectedValueOnce(new Error("Product not found."));

    await h.adopter.adopt(PRINCIPAL, INPUT);

    expect(h.inventory.setVariantWarehouse).toHaveBeenCalledTimes(1);
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { externalVendorId: "1708", adopted: 1, failed: 1 } }),
    );
  });

  it("never throws, and records nothing for a vendor with no products", async () => {
    const quiet = harness([]);
    await quiet.adopter.adopt(PRINCIPAL, INPUT);
    expect(quiet.audit.record).not.toHaveBeenCalled();

    const broken = harness([]);
    broken.inbox.listProductIdsByVendor.mockRejectedValue(new Error("db down"));
    await expect(broken.adopter.adopt(PRINCIPAL, INPUT)).resolves.toBeUndefined();
  });
});
