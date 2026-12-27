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

    // The order-count/collected aggregates cover every REAL order (a test
    // order is never business); the two sales aggregates also drop the void
    // statuses — cancelled, returned and test.
    const wheres = (
      models.order.aggregate.mock.calls as { where: { status?: { notIn: string[] } } }[][]
    ).map((call) => call[0]?.where.status);
    expect(wheres[0]).toEqual({ not: "test" });
    expect(wheres[1]).toEqual({ not: "test" });
    expect(wheres[2]).toEqual({ notIn: ["cancelled", "returned", "test"] });
    expect(wheres[3]).toEqual({ notIn: ["cancelled", "returned", "test"] });
    // The bucketed series leaves test orders out of its count too.
    const [seriesSql, ...seriesValues] = queryRaw.mock.calls[1] as [
      readonly string[],
      ...unknown[],
    ];
    expect(seriesSql.join("?")).toContain("status <>");
    expect(JSON.stringify(seriesValues)).toContain("test");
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
    expect(JSON.stringify(values)).toContain("test");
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
  it("maps each bucket's recognised revenue, COGS and expenses", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        bucket: new Date("2026-01-01T00:00:00.000Z"),
        revenue_minor: 100000n,
        cogs_minor: 40000n,
        vendor_minor: 30000n,
        shipping_cost_minor: 6500n,
        expenses_minor: 20000n,
      },
      {
        bucket: new Date("2026-01-02T00:00:00.000Z"),
        revenue_minor: null,
        cogs_minor: null,
        expenses_minor: 7300n,
      },
    ]);

    const series = await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");

    expect(series).toEqual([
      {
        bucket: "2026-01-01T00:00:00.000Z",
        revenueMinor: 100000,
        cogsMinor: 40000,
        vendorDuesMinor: 30000,
        shippingCostMinor: 6500,
        expensesMinor: 20000,
        unpricedVendorLines: 0,
      },
      {
        bucket: "2026-01-02T00:00:00.000Z",
        revenueMinor: 0,
        cogsMinor: 0,
        vendorDuesMinor: 0,
        shippingCostMinor: 0,
        expensesMinor: 7300,
        unpricedVendorLines: 0,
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

describe("AnalyticsRepository — coupons", () => {
  it("maps each coupon and the order totals", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw
      .mockResolvedValueOnce([]) // setTenantContext
      .mockResolvedValueOnce([
        { code: "happynewyear20", order_count: 7n, discount_minor: 266540n, sales_minor: 1246560n },
      ])
      .mockResolvedValueOnce([{ store_orders: 150n, coupon_orders: 7n }]);
    expect(await repo.getCouponUsage(COMPANY, WINDOW)).toEqual({
      rows: [
        {
          code: "happynewyear20",
          orderCount: 7,
          discountMinor: 266540,
          salesMinor: 1246560,
        },
      ],
      couponOrderCount: 7,
      storeOrderCount: 150,
      discountMinor: 266540,
    });
  });

  it("leaves cancelled, returned and test orders out, and stays in the window", async () => {
    const { repo, queryRaw } = makeRepo();
    await repo.getCouponUsage(COMPANY, WINDOW);
    const reads = queryRaw.mock.calls.slice(1);
    expect(reads).toHaveLength(2);
    for (const call of reads) {
      const bound = JSON.stringify(call.slice(1));
      for (const value of ["cancelled", "returned", "test", COMPANY])
        expect(bound).toContain(value);
      expect(call).toContain(WINDOW.from);
      expect(call).toContain(WINDOW.to);
    }
  });

  it("answers zeros for a window with no orders", async () => {
    const { repo } = makeRepo();
    expect(await repo.getCouponUsage(COMPANY, WINDOW)).toEqual({
      rows: [],
      couponOrderCount: 0,
      storeOrderCount: 0,
      discountMinor: 0,
    });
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
    expect(JSON.stringify(queryRaw.mock.calls[1]?.slice(1))).toContain("test");
  });
});

describe("AnalyticsRepository — staff (test orders)", () => {
  it("never credits a test order to anyone", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await repo.getStaffPerformance(COMPANY, WINDOW);
    const [strings, ...values] = queryRaw.mock.calls[1] as [readonly string[], ...unknown[]];
    expect(strings.join("?")).toContain("o.status <>");
    expect(JSON.stringify(values)).toContain("test");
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
  /*
   * Same rule as the finance P&L (2026-12-02): an order's revenue and cost
   * count when it first becomes READY, and come back out — together — in the
   * period it is later cancelled, returned or marked a test. Collected cash
   * plays no part. Expenses and vendor-ledger adjustments count by their date.
   */
  function bucketsSql(queryRaw: ReturnType<typeof makeRepo>["queryRaw"]): {
    sql: string;
    values: string;
  } {
    const call = queryRaw.mock.calls.find(([strings]) =>
      (strings as TemplateStringsArray).join("?").includes("ready_at"),
    )!;
    return {
      sql: (call[0] as TemplateStringsArray).join("?"),
      values: JSON.stringify(call.slice(1)),
    };
  }

  it("sums the window's buckets into one period", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        bucket: new Date("2026-01-01"),
        revenue_minor: 60000n,
        cogs_minor: 20000n,
        vendor_minor: 12000n,
        shipping_cost_minor: 3000n,
        expenses_minor: 5000n,
        unpriced_lines: 2n,
      },
      {
        bucket: new Date("2026-02-01"),
        revenue_minor: 40000n,
        cogs_minor: 15000n,
        vendor_minor: 5000n,
        shipping_cost_minor: null,
        expenses_minor: null,
        unpriced_lines: 1n,
      },
    ]);
    const facts = await repo.getProfitabilityFacts(COMPANY, WINDOW);
    expect(facts).toEqual({
      revenueMinor: 100000,
      cogsMinor: 35000,
      vendorDuesMinor: 17000,
      shippingCostMinor: 3000,
      expensesMinor: 5000,
      unpricedVendorLines: 3,
    });
  });

  it("recognises at ready and reverses on cancelled/returned/test, never reading collected cash", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");
    const { sql, values } = bucketsSql(queryRaw);
    expect(sql).toContain("order_activities");
    expect(sql).toContain("undone_at");
    expect(sql).not.toContain("collected_amount");
    expect(values).toContain("ready");
    for (const undo of ["cancelled", "returned", "test"]) expect(values).toContain(undo);
  });

  it("costs vendor lines at wholesale and own lines at their snapshot, never twice", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");
    const { sql } = bucketsSql(queryRaw);
    expect(sql).toContain("wholesale_cost_minor");
    expect(sql).toContain("cost_snapshot");
    // Accruals are already in the order cost; only adjustments are added by date.
    expect(sql).toContain("v.kind = 'adjustment'");
  });

  it("counts unpriced vendor lines the way the finance P&L does", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");
    const { sql } = bucketsSql(queryRaw);
    expect(sql).toContain("v.needs_pricing");
    expect(sql).toContain("COALESCE(oi.vendor_unit_cost_minor, pv.wholesale_cost_minor) IS NULL");
    // A manual order's vendor sits on the order, not on its lines.
    expect(sql).toContain("COALESCE(oi.warehouse_id, r.warehouse_id)");
    // A reversed order is no longer one to price.
    expect(sql).toContain("undone_at IS NULL");
  });

  it("costs shipments by creation date, skipping cancelled ones and test orders", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await repo.getProfitabilitySeries(COMPANY, WINDOW, "day");
    const { sql } = bucketsSql(queryRaw);
    expect(sql).toContain("public.shipments");
    expect(sql).toContain("sh.status <> 'cancelled'");
    expect(sql).toContain("o.status <> 'test'");
  });

  it("defaults to zero with no activity", async () => {
    const { repo, queryRaw } = makeRepo();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    expect(await repo.getProfitabilityFacts(COMPANY, WINDOW)).toEqual({
      revenueMinor: 0,
      cogsMinor: 0,
      vendorDuesMinor: 0,
      shippingCostMinor: 0,
      expensesMinor: 0,
      unpricedVendorLines: 0,
    });
  });
});
