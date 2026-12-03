import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilitiesContext,
  type CapabilitiesContextValue,
  type CapabilityRequirement,
} from "@/features/access/capabilities-context";
import { ToastProvider } from "@/components/toast/toast";
import { I18nProvider } from "@/i18n/i18n-provider";
import { FinancePage } from "./finance-page";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function caps(features: string[], permissions: string[], children: ReactNode): ReactNode {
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

function renderPage(features = ["finance"], permissions = ["finance.read", "finance.manage"]) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>{caps(features, permissions, <FinancePage />)}</ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

/**
 * Sets a date field by driving the app's own DatePicker — open the calendar and
 * click a day — since it replaced the native `input[type=date]` a phone renders
 * as an LTR, US-ordered control inside an RTL screen.
 */
async function pickAnyDay(fieldLabel: string): Promise<void> {
  // At the tests' default (mobile) viewport the filters live behind a sheet.
  if (screen.queryByRole("button", { name: fieldLabel }) === null) {
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
  }
  await userEvent.click(screen.getByRole("button", { name: fieldLabel }));
  await userEvent.click(await screen.findByRole("button", { name: "15" }));
}

const YEAR = new Date().getFullYear();

/** The expenses tab's statistics: Ads dominates, spending is up 8% on last year. */
const SUMMARY = {
  year: YEAR,
  monthsElapsed: 9,
  current: { totalMinor: 730000, count: 2, averageMonthlyMinor: 81111 },
  previous: { totalMinor: 676000, count: 3, averageMonthlyMinor: 75111 },
  monthly: Array.from({ length: 12 }, (_, index) => ({
    month: index + 1,
    totalMinor: index === 8 ? 30000 : index === 9 ? 700000 : 0,
  })),
  byCategory: [
    { category: "Ads", totalMinor: 700000, count: 1 },
    { category: "Electricity", totalMinor: 30000, count: 1 },
  ],
};

/** Suppliers is the last tab now — open it and wait for its list. */
async function openSuppliers(): Promise<void> {
  await userEvent.click(screen.getByRole("tab", { name: "Suppliers" }));
  await screen.findByText("Acme Trading");
}

const SUPPLIER = "11111111-1111-1111-1111-111111111111";
const VARIANT = "22222222-2222-2222-2222-222222222222";
const WAREHOUSE = "33333333-3333-3333-3333-333333333333";
const PO = "44444444-4444-4444-4444-444444444444";
const PO_LINE = "66666666-6666-6666-6666-666666666666";

const SUPPLIERS = {
  data: [
    {
      id: SUPPLIER,
      name: "Acme Trading",
      phone: null,
      email: null,
      address: null,
      taxId: null,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

const PRODUCTS = {
  data: [
    {
      id: "p1",
      name: "Mug",
      description: null,
      categoryId: null,
      unitId: null,
      allowOversell: false,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

const VARIANTS = {
  data: [
    {
      id: VARIANT,
      productId: "p1",
      name: "Small",
      sku: "SKU-1",
      barcode: null,
      averageCost: 0,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
};

const WAREHOUSES = {
  data: [
    {
      id: WAREHOUSE,
      name: "Main",
      code: null,
      address: null,
      isDefault: true,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

const PO_LIST = {
  data: [
    {
      id: PO,
      number: 1001,
      supplierId: SUPPLIER,
      status: "ordered",
      expectedDate: null,
      notes: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

const PO_DETAIL = {
  ...PO_LIST.data[0],
  lines: [
    { id: PO_LINE, variantId: VARIANT, quantityOrdered: 10, quantityReceived: 0, unitCost: 500 },
  ],
};

const EMPTY_PAGE = { data: [], page: { limit: 25, nextCursor: null, hasMore: false } };

const SUPPLIER_2 = "77777777-7777-7777-7777-777777777777";
const SUPPLIERS_PAGE_1 = {
  data: SUPPLIERS.data,
  page: { limit: 25, nextCursor: "sup-2", hasMore: true },
};
const SUPPLIERS_PAGE_2 = {
  data: [
    {
      id: SUPPLIER_2,
      name: "Beta Supplies",
      phone: null,
      email: null,
      address: null,
      taxId: null,
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

const EXPENSE_1 = {
  id: "exp-1",
  category: "printing",
  amountMinor: 2500,
  incurredAt: "2026-01-05T00:00:00.000Z",
  notes: "Business cards",
  supplierId: SUPPLIER,
  createdAt: "2026-01-05T00:00:00.000Z",
  updatedAt: "2026-01-05T00:00:00.000Z",
};
const EXPENSE_2 = { ...EXPENSE_1, id: "exp-2", category: "shipping supplies", supplierId: null };
const EXPENSE_PAGE_1 = {
  data: [EXPENSE_1],
  page: { limit: 25, nextCursor: "exp-2", hasMore: true },
};
const EXPENSE_PAGE_2 = {
  data: [EXPENSE_2],
  page: { limit: 25, nextCursor: null, hasMore: false },
};

function buildFetchMock() {
  return vi.fn((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.includes("/products/p1/variants")) return Promise.resolve(json(200, VARIANTS));
    if (url.includes("/products")) return Promise.resolve(json(200, PRODUCTS));
    if (url.includes("/warehouses")) return Promise.resolve(json(200, WAREHOUSES));

    if (url.includes("/finance/suppliers") && method === "POST") {
      return Promise.resolve(
        json(201, { ...SUPPLIERS.data[0], id: "s2", name: "New Co", active: true }),
      );
    }
    if (url.match(/\/finance\/suppliers\/[^/]+$/) && method === "PATCH") {
      return Promise.resolve(json(200, { ...SUPPLIERS.data[0], name: "Acme Renamed" }));
    }
    if (url.match(/\/finance\/suppliers\/[^/]+$/) && method === "DELETE") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (url.includes("/finance/suppliers") && url.includes("cursor=sup-2")) {
      return Promise.resolve(json(200, SUPPLIERS_PAGE_2));
    }
    if (url.includes("/finance/suppliers") && url.includes("q=beta")) {
      return Promise.resolve(json(200, SUPPLIERS_PAGE_2));
    }
    if (url.includes("/finance/suppliers")) return Promise.resolve(json(200, SUPPLIERS_PAGE_1));

    if (url.includes(`/finance/purchase-orders/${PO}/receipts`) && method === "POST") {
      return Promise.resolve(
        json(201, {
          id: "r1",
          poId: PO,
          warehouseId: WAREHOUSE,
          receivedAt: "2026-01-02T00:00:00.000Z",
          lines: [{ id: "rl1", poLineId: PO_LINE, quantity: 10 }],
        }),
      );
    }
    if (url.includes(`/finance/purchase-orders/${PO}/payments`) && method === "POST") {
      return Promise.resolve(
        json(201, {
          id: "pay1",
          poId: PO,
          amountMinor: 5000,
          method: "bank_transfer",
          paidAt: "2026-01-02T00:00:00.000Z",
        }),
      );
    }
    if (url.includes("/finance/purchase-orders") && method === "POST") {
      return Promise.resolve(json(201, PO_DETAIL));
    }
    if (url.match(/\/finance\/purchase-orders\/[^/]+$/) && method === "GET") {
      return Promise.resolve(json(200, PO_DETAIL));
    }
    if (url.includes("/finance/purchase-orders")) return Promise.resolve(json(200, PO_LIST));

    if (url.includes("/finance/expenses/summary")) return Promise.resolve(json(200, SUMMARY));
    if (url.includes("/finance/expenses") && method === "POST") {
      return Promise.resolve(
        json(201, {
          id: "e1",
          category: "office",
          amountMinor: 1000,
          incurredAt: "2026-01-01T00:00:00.000Z",
          notes: null,
          supplierId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    }
    if (url.match(/\/finance\/expenses\/[^/]+$/) && method === "PATCH") {
      return Promise.resolve(json(200, { ...EXPENSE_1, category: "office supplies" }));
    }
    if (url.includes("/finance/expenses") && url.includes("cursor=exp-2")) {
      return Promise.resolve(json(200, EXPENSE_PAGE_2));
    }
    if (url.includes("/finance/expenses")) return Promise.resolve(json(200, EMPTY_PAGE));

    if (url.includes("/finance/reports/cash-center")) {
      return Promise.resolve(
        json(200, {
          collectedMinor: 100000,
          expensesMinor: 20000,
          purchaseOrderPaymentsMinor: 10000,
          refundsMinor: 5000,
          shippingFeesMinor: 3000,
          netCashMinor: 62000,
        }),
      );
    }
    if (url.includes("/finance/reports/pnl")) {
      return Promise.resolve(
        json(200, {
          current: {
            revenueMinor: 100000,
            shippingRevenueMinor: 12300,
            reversalsMinor: 4560,
            vendorDuesMinor: 33300,
            netRevenueMinor: 66700,
            ownCostMinor: 40000,
            cogsMinor: 73300,
            shippingCostMinor: 6500,
            grossProfitMinor: 22200,
            unpricedVendorLines: 3,
            expensesMinor: 20000,
            netIncomeMinor: 40000,
          },
          ...(url.includes("compareFrom")
            ? {
                previous: {
                  revenueMinor: 80000,
                  shippingRevenueMinor: 0,
                  reversalsMinor: 0,
                  vendorDuesMinor: 33300,
                  netRevenueMinor: 46700,
                  ownCostMinor: 30000,
                  cogsMinor: 63300,
                  shippingCostMinor: 6500,
                  grossProfitMinor: 22200,
                  unpricedVendorLines: 3,
                  expensesMinor: 15000,
                  netIncomeMinor: 35000,
                },
              }
            : {}),
        }),
      );
    }

    return Promise.resolve(json(404, { error: { code: "NOT_FOUND", statusCode: 404 } }));
  });
}

describe("FinancePage", () => {
  let fetchMock: ReturnType<typeof buildFetchMock>;

  beforeEach(() => {
    localStorage.setItem("cadeau.locale", "en");
    fetchMock = buildFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:mock"),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hides the whole screen without the feature", () => {
    renderPage([], []);
    expect(screen.getByText("You do not have access to finance.")).toBeInTheDocument();
  });

  // ---- Suppliers -----------------------------------------------------------

  it("opens on expenses, then purchase orders, the cash center, and suppliers", async () => {
    renderPage();
    expect(await screen.findByText("No expenses yet.")).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Expenses",
      "Purchase orders",
      "Cash center & P&L",
      "Suppliers",
    ]);
    expect(screen.getByRole("tab", { name: "Expenses" })).toHaveAttribute("aria-selected", "true");
  });

  it("lists suppliers on their tab", async () => {
    renderPage();
    await openSuppliers();
    expect(screen.getByText("Acme Trading")).toBeInTheDocument();
  });

  it("hides create without the manage permission", async () => {
    renderPage(["finance"], ["finance.read"]);
    await openSuppliers();
    expect(screen.queryByRole("button", { name: "New" })).not.toBeInTheDocument();
  });

  it("creates a supplier", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.type(screen.getByLabelText("Name"), "New Co");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          String(c[0]).includes("/finance/suppliers") && (c[1] as RequestInit)?.method === "POST",
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({ name: "New Co" });
    });
  });

  it("archives a supplier", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          (c) =>
            String(c[0]).includes(`/finance/suppliers/${SUPPLIER}`) &&
            (c[1] as RequestInit)?.method === "DELETE",
        ),
      ).toBe(true);
    });
  });

  it("shows an error state for suppliers and retries", async () => {
    renderPage();
    await screen.findByText("No expenses yet.");
    const baseImpl = fetchMock.getMockImplementation();
    let failNext = true;
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) => {
      if (
        failNext &&
        String(input).includes("/finance/suppliers") &&
        (init?.method ?? "GET") === "GET"
      ) {
        failNext = false;
        return Promise.resolve(json(500, { error: { code: "INTERNAL", statusCode: 500 } }));
      }
      return baseImpl!(input, init);
    });
    await userEvent.click(screen.getByRole("tab", { name: "Suppliers" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Acme Trading")).toBeInTheDocument();
  });

  // ---- Purchase orders -------------------------------------------------------

  it("lists purchase orders, filters by status, and creates one", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Purchase orders" }));
    expect(await screen.findByText("PO number #1001")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(screen.getByLabelText("Supplier", { selector: "#po-create-supplier" }));
    await userEvent.click(await screen.findByRole("option", { name: "Acme Trading" }));
    await userEvent.click(screen.getByLabelText("Variant"));
    await userEvent.click(await screen.findByRole("option", { name: "Mug — Small" }));
    await userEvent.type(screen.getByLabelText("Quantity"), "10");
    await userEvent.type(screen.getByLabelText("Unit cost"), "5.00");
    await userEvent.click(screen.getByRole("button", { name: "Add line" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          String(c[0]) === "http://localhost:3000/v1/finance/purchase-orders" &&
          (c[1] as RequestInit)?.method === "POST",
      );
      expect(call).toBeDefined();
      const headers = (call?.[1] as RequestInit).headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toBeTruthy();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
        supplierId: SUPPLIER,
        lines: [{ variantId: VARIANT, quantityOrdered: 10, unitCost: 500 }],
      });
    });
  });

  it("receives a purchase order into a warehouse", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Purchase orders" }));
    await screen.findByText("PO number #1001");
    await userEvent.click(screen.getByRole("button", { name: "Receive" }));
    await userEvent.click(screen.getByLabelText("Warehouse"));
    await userEvent.click(await screen.findByRole("option", { name: "Main" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find((c) =>
        String(c[0]).includes(`/finance/purchase-orders/${PO}/receipts`),
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
        warehouseId: WAREHOUSE,
        lines: [{ poLineId: PO_LINE, quantity: 10 }],
      });
    });
  });

  it("records a payment against a purchase order", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Purchase orders" }));
    await screen.findByText("PO number #1001");
    await userEvent.click(screen.getByRole("button", { name: "Record payment" }));
    await userEvent.type(screen.getByLabelText("Amount"), "50.00");
    const payButtons = screen.getAllByRole("button", { name: "Record payment" });
    await userEvent.click(payButtons[payButtons.length - 1] as HTMLElement);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find((c) =>
        String(c[0]).includes(`/finance/purchase-orders/${PO}/payments`),
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
        amountMinor: 5000,
      });
    });
  });

  // ---- Expenses (the default tab) ---------------------------------------------

  it("shows the year's expense statistics and charts, and reloads them for another year", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Expenses" }));
    expect(await screen.findByText("Top expense category")).toBeInTheDocument();
    expect(screen.getAllByText("Ads").length).toBeGreaterThan(0);
    // Ads is 95.9% of the total, shown on the card and in the breakdown.
    expect(screen.getAllByText("95.9%").length).toBeGreaterThan(0);
    // Total and average are both up 8%; the count is down a third.
    expect(screen.getAllByText("+8%").length).toBeGreaterThan(0);
    expect(screen.getByText("-33%")).toBeInTheDocument();
    expect(screen.getAllByText("7,300.00").length).toBeGreaterThan(0);

    await userEvent.selectOptions(screen.getByLabelText("Year"), String(YEAR - 1));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) =>
          String(c[0]).includes(`/finance/expenses/summary?year=${YEAR - 1}`),
        ),
      ).toBe(true),
    );
  });

  it("records an expense from the dialog", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Expenses" }));
    expect(await screen.findByText("No expenses yet.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add expense" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(
      within(dialog).getByLabelText("Category", { selector: "#expense-category" }),
      "office",
    );
    await userEvent.type(within(dialog).getByLabelText("Amount"), "10.00");
    // Date defaults to today (already a valid value); the DatePicker is
    // calendar-only, and the assertion below doesn't check incurredAt.
    await userEvent.type(within(dialog).getByLabelText("Notes"), "Printer paper");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          String(c[0]) === "http://localhost:3000/v1/finance/expenses" &&
          (c[1] as RequestInit)?.method === "POST",
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
        category: "office",
        notes: "Printer paper",
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("closes the expense dialog on cancel without saving", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Expenses" }));
    await screen.findByText("No expenses yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add expense" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(
      fetchMock.mock.calls.some(
        (c) =>
          String(c[0]).includes("/finance/expenses") && (c[1] as RequestInit)?.method === "POST",
      ),
    ).toBe(false);
  });

  it("lists expenses, loads a second page, and edits one — with no way to delete", async () => {
    const baseImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) =>
      String(input).endsWith("/finance/expenses") && (init?.method ?? "GET") === "GET"
        ? Promise.resolve(json(200, EXPENSE_PAGE_1))
        : baseImpl!(input, init),
    );
    renderPage();
    expect(await screen.findByText("printing")).toBeInTheDocument();
    expect(screen.getByText("Business cards")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("shipping supplies")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Edit printing expense" }));
    const dialog = await screen.findByRole("dialog");
    const categoryInput = within(dialog).getByLabelText("Category", {
      selector: "#expense-category",
    }) as HTMLInputElement;
    expect(categoryInput.value).toBe("printing");
    await userEvent.clear(categoryInput);
    await userEvent.type(categoryInput, "office supplies");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          String(c[0]).includes("/finance/expenses/exp-1") &&
          (c[1] as RequestInit)?.method === "PATCH",
      );
      expect(call).toBeDefined();
    });
  });

  it("shows an error state for expenses and retries", async () => {
    const baseImpl = fetchMock.getMockImplementation();
    let failNext = true;
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (failNext && url.endsWith("/finance/expenses") && method === "GET") {
        failNext = false;
        return Promise.resolve(json(500, { error: { code: "INTERNAL", statusCode: 500 } }));
      }
      return baseImpl!(input, init);
    });
    renderPage();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No expenses yet.")).toBeInTheDocument();
  });

  // ---- Suppliers (extra coverage) ---------------------------------------------

  it("edits a supplier", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    expect(nameInput.value).toBe("Acme Trading");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Acme Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          String(c[0]).includes(`/finance/suppliers/${SUPPLIER}`) &&
          (c[1] as RequestInit)?.method === "PATCH",
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
        name: "Acme Renamed",
      });
    });
  });

  it("cancels editing a supplier", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Acme Trading")).toBeInTheDocument();
  });

  it("filters suppliers by search text and the active-only toggle", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByLabelText("Active only"));
    await userEvent.type(screen.getByLabelText("Search by name…"), "beta");
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          (c) => String(c[0]).includes("/finance/suppliers") && String(c[0]).includes("q=beta"),
        ),
      ).toBe(true);
    });
    expect(await screen.findByText("Beta Supplies")).toBeInTheDocument();
  });

  it("loads a second page of suppliers", async () => {
    renderPage();
    await openSuppliers();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Beta Supplies")).toBeInTheDocument();
  });

  it("shows a save-failed notice when creating a supplier fails", async () => {
    renderPage();
    await openSuppliers();
    const baseImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/finance/suppliers") && method === "POST") {
        return Promise.resolve(json(500, { error: { code: "INTERNAL", statusCode: 500 } }));
      }
      return baseImpl!(input, init);
    });
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.type(screen.getByLabelText("Name"), "Failing Co");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Could not save. Please try again.")).toBeInTheDocument();
  });

  it("renders the reports tab and loads the cash center / P&L summary", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Cash center & P&L" }));
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Cash center")).toBeInTheDocument();
    expect(await screen.findByText("Profit & loss")).toBeInTheDocument();
  });

  it("shows shipping revenue and reversals as their own P&L lines", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Cash center & P&L" }));
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Shipping revenue")).toBeInTheDocument();
    expect(screen.getByText("Returned or cancelled after ready")).toBeInTheDocument();
    expect(screen.getByText("123.00")).toBeInTheDocument();
    expect(screen.getByText("45.60")).toBeInTheDocument();
  });

  it("shows what vendors take, what is left, and gross profit", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Cash center & P&L" }));
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Owed to vendors")).toBeInTheDocument();
    expect(screen.getByText("333.00")).toBeInTheDocument();
    expect(screen.getByText("Net revenue")).toBeInTheDocument();
    expect(screen.getByText("667.00")).toBeInTheDocument();
    expect(screen.getByText("Shipping cost")).toBeInTheDocument();
    expect(screen.getByText("65.00")).toBeInTheDocument();
    expect(screen.getByText("Gross profit")).toBeInTheDocument();
    expect(screen.getByText("222.00")).toBeInTheDocument();
    // Gross profit ÷ net revenue, net profit ÷ net revenue, gross ÷ order value.
    expect(screen.getByText("33.28%")).toBeInTheDocument();
    expect(screen.getByText("59.97%")).toBeInTheDocument();
    expect(screen.getByText("22.2%")).toBeInTheDocument();
    expect(screen.getByText(/3 vendor items have no wholesale price/)).toBeInTheDocument();
  });

  it("loads a comparison range and shows the previous period", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Cash center & P&L" }));
    // The comparison is requested whenever both compare dates are set; which
    // days they are is the mocked response's business, not this test's.
    await pickAnyDay("Compare from");
    await pickAnyDay("Compare to");
    // Load runs the report rather than filtering it, so it lives outside the
    // sheet — which has to be dismissed to reach it.
    await userEvent.keyboard("{Escape}");
    await userEvent.click(await screen.findByRole("button", { name: "Load" }));
    expect(await screen.findByText("Previous period")).toBeInTheDocument();
  });

  it("shows a save-failed notice when loading reports fails", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: "Cash center & P&L" }));
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(json(500, { error: { code: "INTERNAL", statusCode: 500 } })),
    );
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Could not save. Please try again.")).toBeInTheDocument();
  });
});
