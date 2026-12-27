import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderDetail } from "@/features/orders/orders-api";
import { I18nProvider } from "@/i18n/i18n-provider";
import { OrderItemsSection } from "./order-items-section";

vi.mock("@/components/access/permission-gate", () => ({
  PermissionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const DETAIL = {
  id: "o1",
  status: "processing",
  items: [
    {
      id: "i1",
      variantId: "v1",
      nameSnapshot: "Mug",
      quantity: 1,
      price: 15000,
      costSnapshot: 0,
      isPlaceholder: false,
      options: [{ label: "Engraving", value: "Rania" }],
    },
  ],
} as unknown as OrderDetail;

const line = (warehouseId: string, warehouseName: string) => ({
  orderItemId: "i1",
  imageUrl: null,
  warehouseId,
  warehouseName,
  isVendor: true,
  vendorStatus: "new",
});

describe("OrderItemsSection", () => {
  let transferable: boolean;
  let imageUrl: string | null;
  let transfer: () => Response;
  let fetchMock: ReturnType<typeof vi.fn>;
  const onNotify = vi.fn();
  const onTransferred = vi.fn();

  beforeEach(() => {
    transferable = true;
    imageUrl = null;
    transfer = () => json(200, { transferable: true, data: [line("wB", "Store B")] });
    fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/item-vendors"))
        return Promise.resolve(
          json(200, { transferable, data: [{ ...line("wA", "Store A"), imageUrl }] }),
        );
      if (url.endsWith("/transfer-options"))
        return Promise.resolve(
          json(200, {
            currentUnitCostMinor: 9000,
            targets: [
              { warehouseId: "wB", name: "Store B", isVendor: true, hasAccount: false },
              { warehouseId: "wOwn", name: "Cadeau", isVendor: false, hasAccount: false },
            ],
          }),
        );
      if (url.endsWith("/items/i1/transfer")) return Promise.resolve(transfer());
      return Promise.resolve(json(404, {}));
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const show = (): void => {
    render(
      <I18nProvider>
        <OrderItemsSection
          detail={DETAIL}
          locale="en"
          t={(key) => key}
          onNotify={onNotify}
          onTransferred={onTransferred}
          renderBadge={() => null}
        />
      </I18nProvider>,
    );
  };
  const open = async (target: string): Promise<void> => {
    await userEvent.click(await screen.findByRole("button", { name: /orders.transfer.action/ }));
    await userEvent.click(await screen.findByRole("combobox", { name: "orders.transfer.to" }));
    await userEvent.click(await screen.findByRole("option", { name: new RegExp(target) }));
  };
  const sentBody = (): unknown => {
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/items/i1/transfer"));
    return JSON.parse((call?.[1] as RequestInit).body as string);
  };

  it("shows what the shopper wrote on the product", async () => {
    show();
    expect(await screen.findByText("Rania")).toBeInTheDocument();
    expect(screen.getByText(/Engraving/)).toBeInTheDocument();
  });

  it("enlarges a product's picture", async () => {
    imageUrl = "https://cdn.example.com/mug.jpg";
    show();
    await userEvent.click(await screen.findByRole("button", { name: "productImage.enlarge" }));
    expect(screen.getByRole("dialog", { name: "Mug" }).querySelector("img")).toHaveAttribute(
      "src",
      imageUrl,
    );
  });

  it("shows no enlarge button for a product without a picture", async () => {
    show();
    expect(await screen.findByText("Store A")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "productImage.enlarge" })).not.toBeInTheDocument();
  });

  it("moves a product to another vendor at the price typed", async () => {
    show();
    expect(await screen.findByText("Store A")).toBeInTheDocument();
    await open("Store B");
    const price = screen.getByRole("spinbutton");
    expect(price).toHaveValue(90); // the current vendor's price, ready to confirm
    expect(screen.getByText("orders.transfer.noAccount")).toBeInTheDocument();
    await userEvent.clear(price);
    expect(screen.getByRole("button", { name: "orders.transfer.confirm" })).toBeDisabled();
    await userEvent.type(price, "95.5");
    await userEvent.click(screen.getByRole("button", { name: "orders.transfer.confirm" }));

    expect(await screen.findByText("Store B")).toBeInTheDocument();
    expect(sentBody()).toEqual({ toWarehouseId: "wB", unitCostMinor: 9550, reason: null });
    expect(onNotify).toHaveBeenCalledWith("orders.transfer.done");
    expect(onTransferred).toHaveBeenCalledOnce();
  });

  it("warns when the vendor would be paid more than the customer pays", async () => {
    show();
    await open("Store B");
    const price = screen.getByRole("spinbutton");
    await userEvent.clear(price);
    await userEvent.type(price, "151");
    expect(screen.getByText("orders.transfer.overPrice")).toBeInTheDocument();
  });

  it("asks for no price when moving to the company's own warehouse", async () => {
    show();
    await open("Cadeau");
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "orders.transfer.confirm" }));
    await waitFor(() => expect(onTransferred).toHaveBeenCalled());
    expect(sentBody()).toMatchObject({ toWarehouseId: "wOwn", unitCostMinor: null });
  });

  it("shows the server's own reason when it refuses", async () => {
    transfer = () =>
      json(422, { error: { code: "UNPROCESSABLE_ENTITY", message: "بعد شحن الطلب" } });
    show();
    await open("Store B");
    await userEvent.click(screen.getByRole("button", { name: "orders.transfer.confirm" }));
    expect(await screen.findByText("بعد شحن الطلب")).toBeInTheDocument();
    expect(onTransferred).not.toHaveBeenCalled();
  });

  it("offers no transfer once the order shipped", async () => {
    transferable = false;
    show();
    expect(await screen.findByText("orders.transfer.locked")).toBeInTheDocument();
    expect(screen.getByText("Store A")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
