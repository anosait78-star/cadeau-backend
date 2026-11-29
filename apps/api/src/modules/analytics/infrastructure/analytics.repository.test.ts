/**
 * Happy-path coverage for the analytics repository (EPIC-14, M14.2): every
 * axis's aggregate read, mocked at the Prisma delegate / `$queryRaw`
 * boundary the same way `finance.repository.test.ts` does. Each
 * `tenantTx` opens with one `$queryRaw` call for `setTenantContext`
 * (mocked away first), then the method's own reads follow.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@cadeau/database";
import { AnalyticsRepository } from "./analytics.repository";

const COMPANY = "11111111-1111-1111-1111-111111111111";

function delegate() {
  return {
    aggregate: vi.fn().mockResolvedValue({ _sum: {}, _count: { _all: 0 } }),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  };
}

function makeRepo() {
  const models = {
    order: delegate(),
    orderItem: delegate(),
    product: delegate(),
    inventoryStock: delegate(),
    expense: delegate(),
    vendorLedgerEntry: delegate(),
  };
  const queryRaw = vi.fn().mockResolvedValue([]);
  const txHost = { $queryRaw: queryRaw, ...models };
  const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(txHost)) };
  return { repo: new AnalyticsRepository(prisma as unknown as PrismaClient), models, queryRaw };
}

const WINDOW = {
  from: new Date("2026-01-01T00:00:00.000Z"),
  to: new Date("2026-01-31T00:00:00.000Z"),
};

describe("AnalyticsRepository — business", () => {
  it("computes current/previous aggregates and the bucketed series", async () => {
    const { repo, models, queryRaw } = makeRepo();
    models.order.aggregate
      .mockResolvedValueOnce({ _count: { _all: 10 }, _sum: { collectedAmount: 100000n } })
      .mockResolvedValueOnce({ _count: { _all: 8 }, _sum: { collectedAmount: 80000n } })
      .mockResolvedValueOnce({ _sum: { total: 150000n } })
      .mockResolvedValueOnce({ _sum: { total: 120000n } });
    queryRaw
      .mockResolvedValueOnce([]) // setTenantContext
      .mockResolvedValueOnce([
        {
          bucket: new Date("2026-01-01T00:00:00.000Z"),
          order_count: 5n,
          collected_minor: 50000n,
          sales_minor: 75000n,
        },
      ]);

    const facts = await repo.getBusinessFacts(COMPANY, WINDOW, "day");

    expect(facts.orderCount).toBe(10);
    expect(facts.collectedMinor).toBe(100000);
    expect(facts.salesMinor).toBe(150000);
    expect(facts.previousOrderCount).toBe(8);
    expect(facts.previousCollectedMinor).toBe(80000);
    expect(facts.previousSalesMinor).toBe(120000);
    expect(facts.series).toEqual([
      {
        bucket: "2026-01-01T00:00:00.000Z",
        orderCount: 5,
        collectedMinor: 50000,
        salesMinor: 75000,
      },
    ]);
  });

  it("leaves cancelled and returned orders out of the sales totals", async () => {
    const { repo, models, queryRaw } = makeRepo();
    models.order.aggregate
      .mockResolvedValueOnce({ _count: { _all: 10 }, _sum: { collectedAmount: 100000n } })
      .mockResolvedValueOnce({ _count: { _all: 8 }, _sum: { collectedAmount: 80000n } })
      .mockResolvedValueOnce({ _sum: { total: 150000n } })
      .mockResolvedValueOnce({ _sum: { total: 120000n } });
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await repo.getBusinessFacts(COMPANY, WINDOW, "day");

    // The order-count/collected aggregates cover every order; only the two
    // sales aggregates filter the void statuses out.
    const wheres = (
      models.order.aggregate.mock.calls as { where: { status?: { notIn: string[] } } }[][]
    ).map((call) => call[0]?.where.status);
    expect(wheres[0]).toBeUndefined();
    expect(wheres[1]).toBeUndefined();
    expect(wheres[2]).toEqual({ notIn: ["cancelled", "returned"] });
    expect(wheres[3]).toEqual({ notIn: ["cancelled", "returned"] });
  });

  it("defaults null sums to zero", async () => {
    const { repo, models, queryRaw } = makeRepo();
    models.order.aggregate
      .mockResolvedValueOnce({ _count: { _all: 0 }, _sum: { collectedAmount: null } })
      .mockResolvedValueOnce({ _count: { _all: 0 }, _sum: { collectedAmount: null } })
      .mockResolvedValueOnce({ _sum: { total: null } })
      .mockResolvedValueOnce({ _sum: { total: null } });
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const facts = await repo.getBusinessFacts(COMPANY, WINDOW, "week");
    expect(facts.collectedMinor).toBe(0);
    expect(facts.salesMinor).toBe(0);
    expect(facts.series).toEqual([]);
  });
});

describe("AnalyticsRepository — products", () => {
  it("maps raw rows into performance rows", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        variant_id: "v1",
        product_id: "p1",
        image_url: "https://cdn.example/widget.png",
        product_name: "Widget",
        variant_name: "Red",
        units_sold: 12n,
        revenue_minor: 60000n,
      },
    ]);

    const rows = await repo.getProductPerformance(COMPANY, WINDOW);
    expect(rows).toEqual([
      {
        variantId: "v1",
        productId: "p1",
        imageUrl: "https://cdn.example/widget.png",
        productName: "Widget",
        variantName: "Red",
        unitsSold: 12,
        revenueMinor: 60000,
      },
    ]);
  });

  it("returns an empty list when there is no activity", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    expect(await repo.getProductPerformance(COMPANY, WINDOW)).toEqual([]);
  });
  it("excludes cancelled and returned orders from product revenue", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await repo.getProductPerformance(COMPANY, WINDOW);

    // The statement filters them out, and carries them as bind values, never inlined.
    const [strings, ...values] = queryRaw.mock.calls[1] as [readonly string[], ...unknown[]];
    expect(strings.join("?")).toContain("o.status NOT IN");
    expect(JSON.stringify(values)).toContain("cancelled");
    expect(JSON.stringify(values)).toContain("returned");
  });
});

describe("AnalyticsRepository — products totals", () => {
  it("counts the catalogue and sums the window's units and revenue", async () => {
    const { repo, models, queryRaw } = makeRepo();
    models.product.count.mockResolvedValueOnce(128).mockResolvedValueOnce(4);
    queryRaw
      .mockResolvedValueOnce([]) // setTenantContext
      .mockResolvedValueOnce([{ units_sold: 342n, revenue_minor: 1132500n }]);

    const totals = await repo.getProductsTotals(COMPANY, WINDOW);

    expect(totals).toEqual({
      activeProducts: 128,
      newProducts: 4,
      unitsSold: 342,
      revenueMinor: 1132500,
    });
  });

  it("reads zeros when nothing sold in the window", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ units_sold: null, revenue_minor: null }]);

    const totals = await repo.getProductsTotals(COMPANY, WINDOW);

    expect(totals.unitsSold).toBe(0);
    expect(totals.revenueMinor).toBe(0);
  });
});

describe("AnalyticsRepository — profitability series", () => {
  it("maps each bucket's collected, COGS and expenses", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        bucket: new Date("2026-01-01T00:00:00.000Z"),
        collected_minor: 100000n,
        cogs_minor: 40000n,
        expenses_minor: 20000n,
      },
      {
        bucket: new Date("2026-01-02T00:00:00.000Z"),
        collected_minor: null,
        cogs_minor: null,
        expenses_minor: 7300n,
      },
    ]);

    const series = await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");

    expect(series).toEqual([
      {
        bucket: "2026-01-01T00:00:00.000Z",
        collectedMinor: 100000,
        cogsMinor: 40000,
        expensesMinor: 20000,
      },
      {
        bucket: "2026-01-02T00:00:00.000Z",
        collectedMinor: 0,
        cogsMinor: 0,
        expensesMinor: 7300,
      },
    ]);
  });
});

describe("AnalyticsRepository — inventory", () => {
  it("computes value/low-stock/out-of-stock from the raw aggregate row", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw
      .mockResolvedValueOnce([]) // setTenantContext
      .mockResolvedValueOnce([
        { value_minor: 500000n, low_stock_count: 2n, out_of_stock_count: 1n },
      ]);
    models.orderItem.aggregate.mockResolvedValueOnce({ _sum: { quantity: 40n } });
    models.inventoryStock.aggregate.mockResolvedValueOnce({ _sum: { onHand: 200n } });

    const facts = await repo.getInventoryFacts(COMPANY, WINDOW);
    expect(facts).toEqual({
      onHandValueMinor: 500000,
      lowStockCount: 2,
      outOfStockCount: 1,
      unitsSoldInWindow: 40,
      totalOnHandUnits: 200,
    });
  });

  it("defaults to zero when the stock query returns no row", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    models.orderItem.aggregate.mockResolvedValueOnce({ _sum: { quantity: null } });
    models.inventoryStock.aggregate.mockResolvedValueOnce({ _sum: { onHand: null } });

    const facts = await repo.getInventoryFacts(COMPANY, WINDOW);
    expect(facts.onHandValueMinor).toBe(0);
    expect(facts.totalOnHandUnits).toBe(0);
  });
});

describe("AnalyticsRepository — vendors", () => {
  it("maps every vendor's sales value, order count and units — zero-sales vendors included", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        warehouse_id: "w1",
        vendor_name: "Nour Crafts",
        order_count: 4n,
        units_sold: 9n,
        revenue_minor: 90000n,
      },
      {
        warehouse_id: "w2",
        vendor_name: "Idle Shop",
        order_count: 0n,
        units_sold: 0n,
        revenue_minor: 0n,
      },
    ]);

    const rows = await repo.getVendorPerformance(COMPANY, WINDOW);
    expect(rows).toEqual([
      {
        vendorId: "w1",
        vendorName: "Nour Crafts",
        orderCount: 4,
        unitsSold: 9,
        revenueMinor: 90000,
      },
      { vendorId: "w2", vendorName: "Idle Shop", orderCount: 0, unitsSold: 0, revenueMinor: 0 },
    ]);
    // Same sales rule as products: cancelled/returned lines never count.
    const sql = (queryRaw.mock.calls[1]?.[0] as TemplateStringsArray).join("?");
    expect(sql).toContain("NOT IN");
    expect(sql).toContain("LEFT JOIN");
  });
});

describe("AnalyticsRepository — staff", () => {
  it("maps raw rows, defaulting an unnamed assignee to Unassigned", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { assignee_id: "u1", assignee_name: "Amina", order_count: 3n, collected_minor: 30000n },
      { assignee_id: null, assignee_name: null, order_count: 1n, collected_minor: 5000n },
    ]);

    const rows = await repo.getStaffPerformance(COMPANY, WINDOW);
    expect(rows).toEqual([
      { assigneeId: "u1", assigneeName: "Amina", orderCount: 3, collectedMinor: 30000 },
      { assigneeId: null, assigneeName: "Unassigned", orderCount: 1, collectedMinor: 5000 },
    ]);
  });
});

describe("AnalyticsRepository — profitability", () => {
  it("computes collected/COGS/expenses from three parallel reads", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]); // setTenantContext
    models.order.aggregate.mockResolvedValueOnce({ _sum: { collectedAmount: 100000n } });
    models.orderItem.findMany.mockResolvedValueOnce([
      { costSnapshot: 1000n, quantity: 5n },
      { costSnapshot: 500n, quantity: 2n },
    ]);
    models.expense.aggregate.mockResolvedValueOnce({ _sum: { amountMinor: 20000n } });

    const facts = await repo.getProfitabilityFacts(COMPANY, WINDOW);
    expect(facts).toEqual({ collectedMinor: 100000, cogsMinor: 6000, expensesMinor: 20000 });
  });

  it("costs vendor lines from the vendor ledger instead of their snapshot", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]); // setTenantContext
    models.order.aggregate.mockResolvedValueOnce({ _sum: { collectedAmount: 100000n } });
    models.orderItem.findMany.mockResolvedValueOnce([
      { id: "own", costSnapshot: 1000n, quantity: 5n },
      { id: "vendor", costSnapshot: 400n, quantity: 2n },
    ]);
    models.expense.aggregate.mockResolvedValueOnce({ _sum: { amountMinor: 0n } });
    models.vendorLedgerEntry.aggregate.mockResolvedValueOnce({ _sum: { amountMinor: 18000n } });
    models.vendorLedgerEntry.findMany.mockResolvedValueOnce([{ orderItemId: "vendor" }]);

    const facts = await repo.getProfitabilityFacts(COMPANY, WINDOW);
    expect(facts.cogsMinor).toBe(5000 + 18000);
  });

  it("keys collected money and COGS on the order's creation, not its last touch", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]);
    models.order.aggregate.mockResolvedValueOnce({ _sum: { collectedAmount: 0n } });
    models.orderItem.findMany.mockResolvedValueOnce([]);
    models.expense.aggregate.mockResolvedValueOnce({ _sum: { amountMinor: 0n } });

    await repo.getProfitabilityFacts(COMPANY, WINDOW);

    /*
     * collectedAmount is a running total on the order row, so keying it on
     * updatedAt would credit an old order's whole lifetime collection to
     * whichever period it was last edited in.
     */
    const range = { gte: WINDOW.from, lte: WINDOW.to };
    expect(models.order.aggregate.mock.calls[0]![0].where).toEqual({
      companyId: COMPANY,
      createdAt: range,
    });
    expect(models.orderItem.findMany.mock.calls[0]![0].where).toEqual({
      companyId: COMPANY,
      order: { createdAt: range },
    });
  });

  it("keys the bucketed series on the order's creation too", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");

    const [strings] = queryRaw.mock.calls[1] as [readonly string[], ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toContain("o.created_at");
    expect(sql).not.toContain("o.updated_at");
  });

  it("defaults to zero with no activity", async () => {
    const { repo, models, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]);
    models.order.aggregate.mockResolvedValueOnce({ _sum: { collectedAmount: null } });
    models.orderItem.findMany.mockResolvedValueOnce([]);
    models.expense.aggregate.mockResolvedValueOnce({ _sum: { amountMinor: null } });

    const facts = await repo.getProfitabilityFacts(COMPANY, WINDOW);
    expect(facts).toEqual({ collectedMinor: 0, cogsMinor: 0, expensesMinor: 0 });
  });
});
