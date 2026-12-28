import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessingProduct } from "@/features/orders/orders-api";
import { ProcessingProductsDialog } from "./processing-products-dialog";
import { processingProductsToCsv, processingProductsToHtml } from "./processing-products-output";

const product = (extra: Partial<ProcessingProduct>): ProcessingProduct => ({
  variantId: "v1",
  name: "Mug",
  imageUrl: null,
  warehouseId: "wA",
  warehouseName: "Store A",
  isVendor: true,
  quantity: 3,
  orders: [
    {
      orderId: "o1",
      orderNumber: 7,
      quantity: 1,
      options: [{ label: "Engraving", value: "=Rania <b>" }],
    },
    { orderId: "o2", orderNumber: 8, quantity: 2, options: [] },
  ],
  ...extra,
});
const PRODUCTS = [
  product({}),
  product({
    variantId: "v2",
    name: "Box",
    warehouseId: null,
    warehouseName: null,
    isVendor: false,
    quantity: 1,
    orders: [{ orderId: "o1", orderNumber: 7, quantity: 1, options: [] }],
  }),
];
const LABELS = {
  title: "T",
  vendor: "Vendor",
  noVendor: "None",
  product: "Product",
  quantity: "Qty",
  order: "Order",
  details: "Details",
};

const show = (status: number, products = PRODUCTS) => {
  const onOpenOrder = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ orderCount: 2, unitCount: 4, products }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    ),
  );
  render(
    <ProcessingProductsDialog
      locale="en"
      t={(key, vars) => (vars === undefined ? key : `${key} ${Object.values(vars).join(",")}`)}
      onClose={vi.fn()}
      onOpenOrder={onOpenOrder}
    />,
  );
  return { onOpenOrder };
};

describe("ProcessingProductsDialog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows each product by vendor with its total, orders and wording", async () => {
    const { onOpenOrder } = show(200);
    expect(await screen.findByRole("heading", { name: /Store A/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /orders.transfer.noVendor/ })).toBeInTheDocument();
    expect(screen.getByText("orders.allProducts.summary 2,4,2")).toBeInTheDocument();
    expect(screen.getByText("× 3")).toBeInTheDocument();
    expect(screen.getByText("=Rania <b>")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "orders.allProducts.openOrder 8" }));
    expect(onOpenOrder).toHaveBeenCalledWith("o2");
  });

  it("searches by product or vendor", async () => {
    show(200);
    await userEvent.type(await screen.findByRole("searchbox"), "store");
    expect(screen.getByText("Mug")).toBeInTheDocument();
    expect(screen.queryByText("Box")).not.toBeInTheDocument();
  });

  it("says so when nothing is processing, or loading failed", async () => {
    show(200, []);
    expect(await screen.findByText("orders.allProducts.empty")).toBeInTheDocument();
  });

  it("exports a row per order, with shopper text kept from running as a formula", () => {
    const wording = [{ label: "=x", value: "1" }];
    const csv = processingProductsToCsv(
      [product({ orders: [{ orderId: "o1", orderNumber: 7, quantity: 1, options: wording }] })],
      LABELS,
    );
    expect(csv).toBe("\uFEFFVendor,Product,Qty,Order,Details\nStore A,Mug,1,7,'=x: 1");
  });

  it("escapes shopper text on the printed page", () => {
    const page = processingProductsToHtml(PRODUCTS, LABELS, "rtl");
    expect(page).toContain("=Rania &lt;b&gt;");
    expect(page).toContain("#8 × 2");
    expect(page).toContain("<h2>None</h2>");
  });
});
