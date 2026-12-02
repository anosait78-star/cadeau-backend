import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilitiesContext,
  type CapabilitiesContextValue,
  type CapabilityRequirement,
} from "@/features/access/capabilities-context";
import { I18nProvider } from "@/i18n/i18n-provider";
import { VendorDetailPage } from "./vendor-detail-page";

const WH = "11111111-1111-1111-1111-111111111111";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function caps(permissions: string[], children: ReactNode): ReactNode {
  const features = ["inventory", "products", "vendor_payouts"];
  const value: CapabilitiesContextValue = {
    status: "ready",
    features,
    permissions,
    isSuperAdmin: false,
    has: (req: CapabilityRequirement) =>
      (req.feature === undefined || features.includes(req.feature)) &&
      (req.permission === undefined || permissions.includes(req.permission)),
    reload: () => Promise.resolve(),
  };
  return <CapabilitiesContext value={value}>{children}</CapabilitiesContext>;
}

const ALL = ["inventory.read", "products.read", "vendor_payouts.read"];

function renderPage(permissions = ALL): void {
  render(
    <I18nProvider>
      <MemoryRouter initialEntries={[`/vendor-warehouses/${WH}`]}>
        {caps(
          permissions,
          <Routes>
            <Route path="/vendor-warehouses/:warehouseId" element={<VendorDetailPage />} />
          </Routes>,
        )}
      </MemoryRouter>
    </I18nProvider>,
  );
}

const BALANCE = {
  warehouseId: WH,
  warehouseName: "Nour Crafts",
  vendorName: "Nour",
  owedMinor: 30000,
  pendingMinor: 20000,
  paidMinor: 100000,
  needsPricingCount: 0,
  pendingPayoutId: null,
};

const PRODUCTS = {
  data: [
    {
      id: "p1",
      name: "Clay Mug",
      imageUrl: null,
      wholesaleCostMinor: 9000,
      sellingPriceMinor: 15000,
      availableQuantity: 12,
    },
    {
      id: "p2",
      name: "Vase",
      imageUrl: null,
      wholesaleCostMinor: null,
      sellingPriceMinor: 40000,
      availableQuantity: 0,
    },
  ],
};

const WAREHOUSES = {
  data: [
    {
      id: WH,
      name: "Nour Crafts",
      code: null,
      address: null,
      isDefault: false,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

describe("VendorDetailPage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.setItem("cadeau.locale", "en");
    fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes(`/vendor-payouts/vendors/${WH}`)) return Promise.resolve(json(200, BALANCE));
      if (url.includes(`/products/by-warehouse/${WH}`)) return Promise.resolve(json(200, PRODUCTS));
      if (url.includes("/warehouses")) return Promise.resolve(json(200, WAREHOUSES));
      return Promise.resolve(json(404, {}));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows how much we bought from the vendor, and how much of it is paid", async () => {
    renderPage();
    expect(await screen.findByText("Nour Crafts")).toBeInTheDocument();
    // bought = owed 300 + pending 200 + paid 1,000
    expect(await screen.findByText("1,500.00")).toBeInTheDocument();
    expect(screen.getByText("1,000.00")).toBeInTheDocument();
  });

  it("counts the vendor's products and lists them only when asked", async () => {
    renderPage();
    const toggle = await screen.findByRole("button", { name: /Products \(2\)/ });
    expect(screen.queryByText("Clay Mug")).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByText("Clay Mug")).toBeInTheDocument();
    expect(screen.getByText("90.00")).toBeInTheDocument(); // wholesale
    expect(screen.getByText("150.00")).toBeInTheDocument(); // store price
  });

  it("leaves the purchase figure out without vendor_payouts.read", async () => {
    renderPage(["inventory.read", "products.read"]);
    await screen.findByRole("button", { name: /Products \(2\)/ });
    expect(screen.queryByText("1,500.00")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/vendor-payouts/"))).toBe(false);
  });
});
