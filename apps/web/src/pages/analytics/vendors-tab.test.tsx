import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/i18n-provider";
import { VendorsTab } from "./vendors-tab";

const getVendorsAnalytics = vi.fn();
vi.mock("@/features/analytics/analytics-api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getVendorsAnalytics: (...args: unknown[]) => getVendorsAnalytics(...args) as unknown,
}));

const WINDOW = { from: "2026-11-01T00:00:00.000Z", to: "2026-11-27T23:59:59.999Z" };

function renderTab(): void {
  localStorage.setItem("cadeau.locale", "en");
  render(
    <MemoryRouter>
      <I18nProvider>
        <VendorsTab window={WINDOW} />
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe("VendorsTab", () => {
  beforeEach(() => {
    getVendorsAnalytics.mockReset();
    getVendorsAnalytics.mockResolvedValue({
      rows: [
        {
          vendorId: "w1",
          vendorName: "Big Seller",
          orderCount: 2,
          unitsSold: 5,
          revenueMinor: 90000,
        },
        {
          vendorId: "w2",
          vendorName: "Many Orders",
          orderCount: 9,
          unitsSold: 9,
          revenueMinor: 30000,
        },
        { vendorId: "w3", vendorName: "Idle Shop", orderCount: 0, unitsSold: 0, revenueMinor: 0 },
      ],
    });
  });

  it("asks the API for the picked period", async () => {
    renderTab();
    await screen.findAllByText("Big Seller");
    expect(getVendorsAnalytics).toHaveBeenCalledWith(WINDOW);
  });

  it("ranks by sales value by default, and by order count on request", async () => {
    renderTab();
    await screen.findByText("Big Seller");
    const top = screen.getByRole("region", { name: "Top-selling vendors" });
    const bottom = screen.getByRole("region", { name: "Lowest-selling vendors" });
    expect(within(top).getAllByRole("row")[1]).toHaveTextContent("Big Seller");
    expect(within(bottom).getAllByRole("row")[1]).toHaveTextContent("Idle Shop");

    fireEvent.click(screen.getByRole("radio", { name: "By orders" }));
    expect(within(top).getAllByRole("row")[1]).toHaveTextContent("Many Orders");
  });

  it("shows a load error instead of empty rankings", async () => {
    getVendorsAnalytics.mockRejectedValue(new Error("boom"));
    renderTab();
    expect(await screen.findByText(/could not load/i)).toBeInTheDocument();
  });
});
