import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CustomerOrder } from "@/features/customers/customers-api";
import { I18nProvider } from "@/i18n/i18n-provider";
import { CustomerOrderCard } from "./customer-order-card";

function order(extra: Partial<CustomerOrder> = {}): CustomerOrder {
  return {
    id: "o1",
    orderNumber: 1042,
    status: "delivered",
    subtotal: 32000,
    shippingFee: 5000,
    discount: 2000,
    total: 35000,
    collectedAmount: 35000,
    createdAt: "2026-11-01T10:00:00.000Z",
    review: null,
    items: [
      { id: "i1", name: "Mug — Red", quantity: 2, unitPrice: 10000, lineTotal: 20000 },
      { id: "i2", name: "Card", quantity: 1, unitPrice: 12000, lineTotal: 12000 },
    ],
    ...extra,
  };
}

function renderCard(o: CustomerOrder): void {
  localStorage.setItem("cadeau.locale", "en");
  render(
    <I18nProvider>
      <CustomerOrderCard order={o} />
    </I18nProvider>,
  );
}

describe("CustomerOrderCard", () => {
  it("starts collapsed, then shows each line's quantity, unit price and total", () => {
    renderCard(order());
    expect(screen.queryByText("Mug — Red")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /#1042/ }));
    expect(screen.getByText("Mug — Red")).toBeInTheDocument();
    expect(screen.getByText("Card")).toBeInTheDocument();
    expect(screen.getByText("100.00")).toBeInTheDocument(); // unit price
    expect(screen.getByText("200.00")).toBeInTheDocument(); // line total
    expect(screen.getByText("320.00")).toBeInTheDocument(); // subtotal
    expect(screen.getByText("50.00")).toBeInTheDocument(); // shipping
    expect(screen.getAllByText("350.00").length).toBeGreaterThan(0); // total
  });

  it("says so when an order has no lines", () => {
    renderCard(order({ items: [] }));
    fireEvent.click(screen.getByRole("button", { name: /#1042/ }));
    expect(screen.getByText("No products on this order.")).toBeInTheDocument();
  });
});
