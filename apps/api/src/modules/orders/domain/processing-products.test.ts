import { describe, expect, it } from "vitest";
import { groupProcessingLines, type ProcessingLine } from "./processing-products";

const line = (extra: Partial<ProcessingLine>): ProcessingLine => ({
  orderId: "o1",
  orderNumber: 1,
  variantId: "v1",
  name: "Mug",
  imageUrl: null,
  quantity: 1,
  options: [],
  warehouseId: "wB",
  warehouseName: "B",
  isVendor: true,
  ...extra,
});

describe("groupProcessingLines", () => {
  it("totals a product across orders, keeping each order's wording apart", () => {
    const options = [{ label: "Engraving", value: "Rania" }];
    const view = groupProcessingLines([
      line({ options }),
      line({ orderId: "o2", orderNumber: 2, quantity: 3 }),
    ]);
    expect(view).toMatchObject({ orderCount: 2, unitCount: 4 });
    expect(view.products).toHaveLength(1);
    expect(view.products[0]).toMatchObject({
      quantity: 4,
      orders: [
        { orderNumber: 1, quantity: 1, options },
        { orderNumber: 2, quantity: 3, options: [] },
      ],
    });
  });

  it("splits a product by who prepares it, vendors by name and none last", () => {
    const view = groupProcessingLines([
      line({ warehouseId: null, warehouseName: null, isVendor: false }),
      line({}),
      line({ warehouseId: "wA", warehouseName: "A" }),
    ]);
    expect(view.products.map((p) => p.warehouseName)).toEqual(["A", "B", null]);
    expect(view.orderCount).toBe(1);
  });

  it("is empty with nothing to prepare", () => {
    expect(groupProcessingLines([])).toEqual({ orderCount: 0, unitCount: 0, products: [] });
  });
});
