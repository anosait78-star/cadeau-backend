import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/i18n-provider";
import { CouponsTab } from "./coupons-tab";

const getCouponsAnalytics = vi.fn();
vi.mock("@/features/analytics/analytics-api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCouponsAnalytics: (...args: unknown[]) => getCouponsAnalytics(...args) as unknown,
}));

const WINDOW = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-27T23:59:59.999Z" };

function renderTab(): void {
  localStorage.setItem("cadeau.locale", "en");
  render(
    <I18nProvider>
      <CouponsTab window={WINDOW} />
    </I18nProvider>,
  );
}
const firstRow = (): HTMLElement => screen.getAllByRole("row")[1] as HTMLElement;

describe("CouponsTab", () => {
  beforeEach(() => {
    getCouponsAnalytics.mockReset();
    getCouponsAnalytics.mockResolvedValue({
      rows: [
        { code: "cadx23", orderCount: 1, discountMinor: 15100, salesMinor: 68400 },
        { code: "hesham 1", orderCount: 1, discountMinor: 2750000, salesMinor: 300000 },
        { code: "happynewyear20", orderCount: 7, discountMinor: 266540, salesMinor: 1246560 },
        { code: "cadx21", orderCount: 6, discountMinor: 67960, salesMinor: 329740 },
      ],
      couponOrderCount: 14,
      storeOrderCount: 56,
      discountMinor: 3084500,
    });
  });

  it("names the most used coupon and the share of store orders", async () => {
    renderTab();
    const top = await screen.findByTestId("top-coupon");
    expect(top).toHaveTextContent("happynewyear20");
    expect(screen.getByText("25% of store orders")).toBeInTheDocument();
    expect(getCouponsAnalytics).toHaveBeenCalledWith(WINDOW);
  });

  it("ranks by orders by default, and by discount or sales on request", async () => {
    renderTab();
    await screen.findByRole("table");
    expect(firstRow()).toHaveTextContent("happynewyear20");
    // Equal use: the one that cost more comes first.
    expect(screen.getAllByRole("row")[3]).toHaveTextContent("hesham 1");
    fireEvent.click(screen.getByRole("radio", { name: "By discount" }));
    expect(firstRow()).toHaveTextContent("hesham 1");
    // The headline stays the most *used* coupon, whatever the table is sorted by.
    expect(screen.getByTestId("top-coupon")).toHaveTextContent("happynewyear20");
    fireEvent.click(screen.getByRole("radio", { name: "By sales" }));
    expect(firstRow()).toHaveTextContent("happynewyear20");
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(5);
  });

  it("says so when no coupon was used in the period", async () => {
    getCouponsAnalytics.mockResolvedValue({
      rows: [],
      couponOrderCount: 0,
      storeOrderCount: 0,
      discountMinor: 0,
    });
    renderTab();
    expect(await screen.findByText("No coupons were used in this period.")).toBeInTheDocument();
    expect(screen.getByText("0% of store orders")).toBeInTheDocument();
  });

  it("shows a load error instead of an empty ranking", async () => {
    getCouponsAnalytics.mockRejectedValue(new Error("boom"));
    renderTab();
    expect(await screen.findByText(/could not load/i)).toBeInTheDocument();
  });
});
