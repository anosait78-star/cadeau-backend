import { describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import type { AnalyticsService } from "../application/analytics.service";
import type {
  BusinessSummary,
  InventorySummary,
  ProductsSummary,
  ProfitabilitySummary,
  StaffSummary,
} from "../domain/analytics.entity";
import { AnalyticsController } from "./analytics.controller";

const principal: RequestPrincipal = {
  userId: "22222222-2222-2222-2222-222222222222",
  sessionId: "s",
  companyId: "11111111-1111-1111-1111-111111111111",
};

function business(): BusinessSummary {
  return {
    orderCount: 10,
    collectedMinor: 100000,
    averageOrderValueMinor: 10000,
    orderCountDeltaPct: 12.5,
    salesMinor: 120000,
    collectedDeltaPct: null,
    salesDeltaPct: null,
    series: [
      {
        bucket: "2026-01-01T00:00:00.000Z",
        orderCount: 10,
        collectedMinor: 100000,
        salesMinor: 120000,
      },
    ],
    granularity: "day",
  };
}

function products(): ProductsSummary {
  return {
    top: [
      {
        variantId: "v1",
        productId: "p1",
        imageUrl: null,
        productName: "P1",
        variantName: "V1",
        unitsSold: 5,
        revenueMinor: 5000,
      },
    ],
    bottom: [],
    totals: {
      activeProducts: 12,
      newProducts: 2,
      unitsSold: 5,
      revenueMinor: 5000,
      averagePriceMinor: 1000,
    },
    previous: {
      activeProducts: 10,
      newProducts: 1,
      unitsSold: 4,
      revenueMinor: 4000,
      averagePriceMinor: 1000,
    },
  };
}

function inventory(): InventorySummary {
  return { onHandValueMinor: 500000, lowStockCount: 2, outOfStockCount: 1, turnoverSignal: 0.25 };
}

function staff(): StaffSummary {
  return {
    rows: [{ assigneeId: "u1", assigneeName: "Amina", orderCount: 3, collectedMinor: 30000 }],
  };
}

function profitability(): ProfitabilitySummary {
  return {
    current: {
      revenueMinor: 100000,
      cogsMinor: 40000,
      vendorDuesMinor: 10000,
      netRevenueMinor: 90000,
      shippingCostMinor: 0,
      grossProfitMinor: 60000,
      expensesMinor: 20000,
      netIncomeMinor: 40000,
      ownCostMinor: 0,
      unpricedVendorLines: 0,
    },
    previous: {
      revenueMinor: 80000,
      cogsMinor: 30000,
      vendorDuesMinor: 10000,
      netRevenueMinor: 70000,
      shippingCostMinor: 0,
      grossProfitMinor: 50000,
      expensesMinor: 20000,
      netIncomeMinor: 30000,
      ownCostMinor: 0,
      unpricedVendorLines: 0,
    },
    netIncomeDeltaPct: 33.33,
    series: [],
    granularity: "day",
  };
}

type ServiceMock = { [K in keyof AnalyticsService]: ReturnType<typeof vi.fn> };

function makeService(): ServiceMock {
  return {
    getBusiness: vi.fn().mockResolvedValue(business()),
    getProducts: vi.fn().mockResolvedValue(products()),
    getInventory: vi.fn().mockResolvedValue(inventory()),
    getStaff: vi.fn().mockResolvedValue(staff()),
    getVendors: vi.fn().mockResolvedValue({
      rows: [
        { vendorId: "w1", vendorName: "Nour", orderCount: 4, unitsSold: 9, revenueMinor: 90000 },
      ],
    }),
    getCoupons: vi.fn().mockResolvedValue({
      rows: [{ code: "cadx21", orderCount: 6, discountMinor: 67960, salesMinor: 329740 }],
      couponOrderCount: 6,
      storeOrderCount: 20,
      discountMinor: 67960,
    }),
    getProfitability: vi.fn().mockResolvedValue(profitability()),
    exportAxis: vi.fn().mockResolvedValue({
      filename: "analytics-business-2026-01-01-2026-01-31.csv",
      contentType: "text/csv; charset=utf-8",
      body: "metric,orderCount\r\n",
    }),
  } as unknown as ServiceMock;
}

function makeResponse(): Response & {
  status: ReturnType<typeof vi.fn>;
  setHeader: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
} {
  const res = { status: vi.fn(), setHeader: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    setHeader: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
  };
}

describe("AnalyticsController", () => {
  it("renders the business axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.business(principal, {});
    expect(service.getBusiness).toHaveBeenCalledWith(principal, {});
    expect(dto.orderCount).toBe(10);
    expect(dto.series).toHaveLength(1);
  });

  it("renders the products axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.products(principal, {});
    expect(service.getProducts).toHaveBeenCalledWith(principal, {});
    expect(dto.top).toHaveLength(1);
  });

  it("renders the inventory axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.inventory(principal, {});
    expect(service.getInventory).toHaveBeenCalledWith(principal, {});
    expect(dto.turnoverSignal).toBe(0.25);
  });

  it("renders the staff axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.staff(principal, {});
    expect(service.getStaff).toHaveBeenCalledWith(principal, {});
    expect(dto.rows).toHaveLength(1);
  });

  it("renders the vendors axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.vendors(principal, {});
    expect(service.getVendors).toHaveBeenCalledWith(principal, {});
    expect(dto.rows[0]).toEqual({
      vendorId: "w1",
      vendorName: "Nour",
      orderCount: 4,
      unitsSold: 9,
      revenueMinor: 90000,
    });
  });

  it("renders the coupons axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.coupons(principal, {});
    expect(service.getCoupons).toHaveBeenCalledWith(principal, {});
    expect(dto).toEqual({
      rows: [{ code: "cadx21", orderCount: 6, discountMinor: 67960, salesMinor: 329740 }],
      couponOrderCount: 6,
      storeOrderCount: 20,
      discountMinor: 67960,
    });
  });

  it.each(["vendors", "coupons"] as const)("guards the %s axis with analytics.read", (axis) => {
    const handler = AnalyticsController.prototype[axis];
    const staffHandler = AnalyticsController.prototype.staff;
    const guardKeys = Reflect.getMetadataKeys(staffHandler).filter(
      // Everything but the route path and the OpenAPI docs: guards, capability, method.
      (key: unknown) => typeof key === "string" && !key.startsWith("swagger/") && key !== "path",
    );
    expect(guardKeys.length).toBeGreaterThan(0);
    for (const key of guardKeys) {
      expect(Reflect.getMetadata(key, handler)).toEqual(Reflect.getMetadata(key, staffHandler));
    }
  });

  it("renders the profitability axis", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const dto = await controller.profitability(principal, {});
    expect(service.getProfitability).toHaveBeenCalledWith(principal, {});
    expect(dto.current.netIncomeMinor).toBe(40000);
  });

  it("streams the export as a CSV attachment", async () => {
    const service = makeService();
    const controller = new AnalyticsController(service as unknown as AnalyticsService);
    const res = makeResponse();
    await controller.export(principal, { axis: "business" }, res);

    expect(service.exportAxis).toHaveBeenCalledWith(principal, { axis: "business" });
    expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "text/csv; charset=utf-8");
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Disposition",
      'attachment; filename="analytics-business-2026-01-01-2026-01-31.csv"',
    );
    expect(res.send).toHaveBeenCalledWith("metric,orderCount\r\n");
  });
});
