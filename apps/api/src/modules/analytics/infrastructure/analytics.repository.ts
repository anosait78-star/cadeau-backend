import { Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient, setTenantContext } from "@cadeau/database";
import type { Granularity } from "../domain/analytics-query";
import type { AnalyticsRepositoryPort, Window } from "../domain/analytics-repository.port";
import type {
  CouponsSummary,
  BusinessRawFacts,
  InventoryRawFacts,
  ProductPerformanceRow,
  ProductsRawTotals,
  ProfitabilityPeriodFacts,
  ProfitabilityPointFacts,
  SparklinePoint,
  StaffPerformanceRow,
  VendorPerformanceRow,
} from "../domain/analytics.entity";
import { precedingWindow } from "../domain/analytics-query";
import { ANALYTICS_PRISMA_CLIENT } from "./prisma-client.provider";

type Tx = Prisma.TransactionClient;

/** Postgres `date_trunc` unit for each granularity — whitelisted, never built from raw input (D6). */
const TRUNC_UNIT: Record<Granularity, string> = {
  day: "day",
  week: "week",
  month: "month",
};

/**
 * Order states whose lines never count as sales: money that came back or was
 * never taken. Product revenue and unit counts exclude them (2026-09-14
 * decision) — a cancelled order is not a sale of its lines. `test`
 * (2026-12-02) is an order placed only to try the system out.
 *
 * Mirrors the orders module's NON_COUNTING_STATUSES; not imported, as
 * modules never import each other (no-cross-feature-imports).
 */
const VOID_ORDER_STATUSES = ["cancelled", "returned", "test"];

/**
 * A test order is never business at all: unlike a cancelled one it is left
 * out even of the order count and the collected cash.
 */
const TEST_STATUS = "test";

/** Profitability (2026-12-02): an order's revenue counts once it enters this status… */
const RECOGNISE_STATUS = "ready";
/** …and comes back out when it later enters one of these. */
const REVERSE_STATUSES = ["cancelled", "returned", "test"];
/** Older orders with no `ready` history row, already past it, count at creation. */
const PAST_READY_STATUSES = ["ready", "shipped", "delivered", "completed", "exchanged", "returned"];

interface SeriesRow {
  readonly bucket: Date;
  readonly order_count: bigint;
  readonly collected_minor: bigint | null;
  readonly sales_minor: bigint | null;
}

interface ProductRow {
  readonly variant_id: string;
  readonly product_id: string;
  readonly image_url: string | null;
  readonly product_name: string;
  readonly variant_name: string;
  readonly units_sold: bigint | null;
  readonly revenue_minor: bigint | null;
}

interface ProductTotalsRow {
  readonly units_sold: bigint | null;
  readonly revenue_minor: bigint | null;
}

interface ProfitabilityBucketRow {
  readonly bucket: Date;
  readonly revenue_minor: bigint | null;
  readonly cogs_minor: bigint | null;
  readonly vendor_minor: bigint | null;
  readonly shipping_cost_minor: bigint | null;
  readonly expenses_minor: bigint | null;
  readonly unpriced_lines?: bigint | null;
}

interface VendorRow {
  readonly warehouse_id: string;
  readonly vendor_name: string;
  readonly order_count: bigint;
  readonly units_sold: bigint | null;
  readonly revenue_minor: bigint | null;
}

interface CouponRow {
  readonly code: string;
  readonly order_count: bigint;
  readonly discount_minor: bigint;
  readonly sales_minor: bigint;
}

interface StaffRow {
  readonly assignee_id: string | null;
  readonly assignee_name: string | null;
  readonly order_count: bigint;
  readonly collected_minor: bigint | null;
}

/**
 * Prisma-backed reads for the five analytics axes (EPIC-14, M14.2). Every
 * method binds the tenant via `setTenantContext` (RLS, ADR-0001) then reads
 * directly from tables owned by other modules — the same pattern finance's
 * `reports.controller.ts`/repository uses for its computed cash-center/P&L
 * reads (domain-map.md §5). Grouped/bucketed reads use a whitelisted raw
 * query (`TRUNC_UNIT`); every other read is a plain Prisma aggregate.
 */
@Injectable()
export class AnalyticsRepository implements AnalyticsRepositoryPort {
  constructor(@Inject(ANALYTICS_PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async getBusinessFacts(
    companyId: string,
    window: Window,
    granularity: Granularity,
  ): Promise<BusinessRawFacts> {
    return this.tenantTx(companyId, async (tx) => {
      const previous = precedingWindow(window.from, window.to);

      const [current, previousAgg, currentSales, previousSales, seriesRows] = await Promise.all([
        tx.order.aggregate({
          where: {
            companyId,
            createdAt: { gte: window.from, lte: window.to },
            status: { not: TEST_STATUS },
          },
          _count: { _all: true },
          _sum: { collectedAmount: true },
        }),
        tx.order.aggregate({
          where: {
            companyId,
            createdAt: { gte: previous.from, lte: previous.to },
            status: { not: TEST_STATUS },
          },
          _count: { _all: true },
          _sum: { collectedAmount: true },
        }),
        // Expected revenue: what the orders are worth, paid or not, minus the
        // ones that will never be paid (same exclusion as product revenue).
        tx.order.aggregate({
          where: {
            companyId,
            createdAt: { gte: window.from, lte: window.to },
            status: { notIn: VOID_ORDER_STATUSES },
          },
          _sum: { total: true },
        }),
        tx.order.aggregate({
          where: {
            companyId,
            createdAt: { gte: previous.from, lte: previous.to },
            status: { notIn: VOID_ORDER_STATUSES },
          },
          _sum: { total: true },
        }),
        tx.$queryRaw<SeriesRow[]>`
          SELECT date_trunc(${TRUNC_UNIT[granularity]}, created_at) AS bucket,
                 count(*)::bigint AS order_count,
                 sum(collected_amount)::bigint AS collected_minor,
                 sum(total) FILTER (
                   WHERE status <> ALL (${VOID_ORDER_STATUSES})
                 )::bigint AS sales_minor
            FROM public.orders
           WHERE company_id = ${companyId}::uuid
             AND created_at BETWEEN ${window.from} AND ${window.to}
             AND status <> ${TEST_STATUS}
           GROUP BY bucket
           ORDER BY bucket`,
      ]);

      const series: SparklinePoint[] = seriesRows.map((row) => ({
        bucket: row.bucket.toISOString(),
        orderCount: Number(row.order_count),
        collectedMinor: Number(row.collected_minor ?? 0n),
        salesMinor: Number(row.sales_minor ?? 0n),
      }));

      return {
        orderCount: current._count._all,
        collectedMinor: Number(current._sum.collectedAmount ?? 0n),
        salesMinor: Number(currentSales._sum.total ?? 0n),
        previousOrderCount: previousAgg._count._all,
        previousCollectedMinor: Number(previousAgg._sum.collectedAmount ?? 0n),
        previousSalesMinor: Number(previousSales._sum.total ?? 0n),
        series,
      };
    });
  }

  async getProductPerformance(
    companyId: string,
    window: Window,
  ): Promise<readonly ProductPerformanceRow[]> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await tx.$queryRaw<ProductRow[]>`
        SELECT oi.variant_id AS variant_id,
               p.id AS product_id,
               p.image_url AS image_url,
               p.name AS product_name,
               v.name AS variant_name,
               sum(oi.quantity)::bigint AS units_sold,
               sum(oi.price * oi.quantity)::bigint AS revenue_minor
          FROM public.order_items oi
          JOIN public.orders o ON o.id = oi.order_id
          JOIN public.product_variants v ON v.id = oi.variant_id
          JOIN public.products p ON p.id = v.product_id
         WHERE oi.company_id = ${companyId}::uuid
           AND oi.created_at BETWEEN ${window.from} AND ${window.to}
           AND o.status NOT IN (${Prisma.join(VOID_ORDER_STATUSES)})
         GROUP BY oi.variant_id, p.id, p.image_url, p.name, v.name
         ORDER BY revenue_minor DESC`;

      return rows.map((row) => ({
        variantId: row.variant_id,
        productId: row.product_id,
        imageUrl: row.image_url,
        productName: row.product_name,
        variantName: row.variant_name,
        unitsSold: Number(row.units_sold ?? 0n),
        revenueMinor: Number(row.revenue_minor ?? 0n),
      }));
    });
  }

  async getProductsTotals(companyId: string, window: Window): Promise<ProductsRawTotals> {
    return this.tenantTx(companyId, async (tx) => {
      const [activeProducts, newProducts, sold] = await Promise.all([
        tx.product.count({ where: { companyId, isActive: true } }),
        tx.product.count({
          where: { companyId, createdAt: { gte: window.from, lte: window.to } },
        }),
        tx.$queryRaw<ProductTotalsRow[]>`
          SELECT sum(oi.quantity)::bigint AS units_sold,
                 sum(oi.price * oi.quantity)::bigint AS revenue_minor
            FROM public.order_items oi
            JOIN public.orders o ON o.id = oi.order_id
           WHERE oi.company_id = ${companyId}::uuid
             AND oi.created_at BETWEEN ${window.from} AND ${window.to}
             AND o.status NOT IN (${Prisma.join(VOID_ORDER_STATUSES)})`,
      ]);

      const totals = sold[0];
      return {
        activeProducts,
        newProducts,
        unitsSold: Number(totals?.units_sold ?? 0n),
        revenueMinor: Number(totals?.revenue_minor ?? 0n),
      };
    });
  }

  async getInventoryFacts(companyId: string, window: Window): Promise<InventoryRawFacts> {
    return this.tenantTx(companyId, async (tx) => {
      const [stockRows, unitsSold, onHandUnits] = await Promise.all([
        tx.$queryRaw<
          { value_minor: bigint | null; low_stock_count: bigint; out_of_stock_count: bigint }[]
        >`
          SELECT sum(s.on_hand * v.average_cost)::bigint AS value_minor,
                 count(*) FILTER (WHERE s.available > 0 AND s.available <= s.reorder_point)::bigint
                   AS low_stock_count,
                 count(*) FILTER (WHERE s.available <= 0)::bigint AS out_of_stock_count
            FROM public.inventory_stock s
            JOIN public.product_variants v ON v.id = s.variant_id
           WHERE s.company_id = ${companyId}::uuid`,
        tx.orderItem.aggregate({
          where: { companyId, createdAt: { gte: window.from, lte: window.to } },
          _sum: { quantity: true },
        }),
        tx.inventoryStock.aggregate({ where: { companyId }, _sum: { onHand: true } }),
      ]);

      const row = stockRows[0];
      return {
        onHandValueMinor: Number(row?.value_minor ?? 0n),
        lowStockCount: Number(row?.low_stock_count ?? 0n),
        outOfStockCount: Number(row?.out_of_stock_count ?? 0n),
        unitsSoldInWindow: Number(unitsSold._sum.quantity ?? 0n),
        totalOnHandUnits: Number(onHandUnits._sum.onHand ?? 0n),
      };
    });
  }

  async getStaffPerformance(
    companyId: string,
    window: Window,
  ): Promise<readonly StaffPerformanceRow[]> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await tx.$queryRaw<StaffRow[]>`
        SELECT o.assignee_id AS assignee_id,
               pr.full_name AS assignee_name,
               count(*)::bigint AS order_count,
               sum(o.collected_amount)::bigint AS collected_minor
          FROM public.orders o
          LEFT JOIN public.profiles pr ON pr.id = o.assignee_id
         WHERE o.company_id = ${companyId}::uuid
           AND o.created_at BETWEEN ${window.from} AND ${window.to}
           AND o.status <> ${TEST_STATUS}
         GROUP BY o.assignee_id, pr.full_name
         ORDER BY collected_minor DESC NULLS LAST`;

      return rows.map((row) => ({
        assigneeId: row.assignee_id,
        assigneeName: row.assignee_name ?? "Unassigned",
        orderCount: Number(row.order_count),
        collectedMinor: Number(row.collected_minor ?? 0n),
      }));
    });
  }

  /**
   * Every vendor's sales in the window (see {@link VendorPerformanceRow}).
   * Starts from the vendor warehouses and LEFT JOINs their order lines, so a
   * vendor that sold nothing still appears (at zero) — needed for an honest
   * "lowest sellers" ranking. Lines are windowed on their own `created_at`
   * and voided orders excluded, exactly like {@link getProductPerformance}.
   */
  async getVendorPerformance(
    companyId: string,
    window: Window,
  ): Promise<readonly VendorPerformanceRow[]> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await tx.$queryRaw<VendorRow[]>`
        SELECT w.id AS warehouse_id,
               w.name AS vendor_name,
               count(DISTINCT oi.order_id)::bigint AS order_count,
               coalesce(sum(oi.quantity), 0)::bigint AS units_sold,
               coalesce(sum(oi.price * oi.quantity), 0)::bigint AS revenue_minor
          FROM public.warehouses w
          LEFT JOIN (
                public.order_items oi
                JOIN public.orders o
                  ON o.id = oi.order_id
                 AND o.status NOT IN (${Prisma.join(VOID_ORDER_STATUSES)})
               )
            ON COALESCE(oi.warehouse_id, o.warehouse_id) = w.id
           AND oi.company_id = w.company_id
           AND oi.created_at BETWEEN ${window.from} AND ${window.to}
         WHERE w.company_id = ${companyId}::uuid
           AND (
                 EXISTS (SELECT 1 FROM public.company_members m WHERE m.warehouse_id = w.id)
              OR EXISTS (
                   SELECT 1 FROM public.storefront_connection_vendor_warehouses s
                    WHERE s.warehouse_id = w.id
                 )
               )
         GROUP BY w.id, w.name
         ORDER BY revenue_minor DESC, w.name ASC`;

      return rows.map((row) => ({
        vendorId: row.warehouse_id,
        vendorName: row.vendor_name,
        orderCount: Number(row.order_count),
        unitsSold: Number(row.units_sold ?? 0n),
        revenueMinor: Number(row.revenue_minor ?? 0n),
      }));
    });
  }

  /**
   * Coupon use, grouped per order first so an order's total is counted once
   * for a code however many entries carry it. An order with a coupon came
   * from the store even if staff later relabelled its channel, so it counts
   * as a store order either way.
   */
  async getCouponUsage(companyId: string, window: Window): Promise<CouponsSummary> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await tx.$queryRaw<CouponRow[]>`
        WITH used AS (
          SELECT o.id,
                 o.total,
                 lower(c.value ->> 'code') AS code,
                 sum((c.value ->> 'discountMinor')::bigint) AS discount
            FROM public.orders o
           CROSS JOIN LATERAL jsonb_array_elements(o.coupons) AS c(value)
           WHERE o.company_id = ${companyId}::uuid
             AND o.created_at BETWEEN ${window.from} AND ${window.to}
             AND o.status NOT IN (${Prisma.join(VOID_ORDER_STATUSES)})
             AND c.value ->> 'code' IS NOT NULL
           GROUP BY o.id, o.total, lower(c.value ->> 'code')
        )
        SELECT code,
               count(*)::bigint AS order_count,
               coalesce(sum(discount), 0)::bigint AS discount_minor,
               coalesce(sum(total), 0)::bigint AS sales_minor
          FROM used
         GROUP BY code
         ORDER BY order_count DESC, discount_minor DESC, code ASC`;
      const totals = await tx.$queryRaw<{ store_orders: bigint; coupon_orders: bigint }[]>`
        SELECT count(*) FILTER (
                 WHERE o.sales_channel = 'storefront' OR jsonb_array_length(o.coupons) > 0
               )::bigint AS store_orders,
               count(*) FILTER (WHERE jsonb_array_length(o.coupons) > 0)::bigint AS coupon_orders
          FROM public.orders o
         WHERE o.company_id = ${companyId}::uuid
           AND o.created_at BETWEEN ${window.from} AND ${window.to}
           AND o.status NOT IN (${Prisma.join(VOID_ORDER_STATUSES)})`;

      const usage = rows.map((row) => ({
        code: row.code,
        orderCount: Number(row.order_count),
        discountMinor: Number(row.discount_minor),
        salesMinor: Number(row.sales_minor),
      }));
      return {
        rows: usage,
        couponOrderCount: Number(totals[0]?.coupon_orders ?? 0n),
        storeOrderCount: Number(totals[0]?.store_orders ?? 0n),
        discountMinor: usage.reduce((sum, row) => sum + row.discountMinor, 0),
      };
    });
  }

  /**
   * The window's profitability, summed from the same buckets as
   * {@link getProfitabilitySeries} — one rule for both (see there).
   */
  async getProfitabilityFacts(
    companyId: string,
    window: Window,
  ): Promise<ProfitabilityPeriodFacts> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await this.profitabilityBuckets(tx, companyId, window, "month");
      let revenueMinor = 0;
      let cogsMinor = 0;
      let vendorDuesMinor = 0;
      let shippingCostMinor = 0;
      let expensesMinor = 0;
      let unpricedVendorLines = 0;
      for (const row of rows) {
        revenueMinor += Number(row.revenue_minor ?? 0n);
        cogsMinor += Number(row.cogs_minor ?? 0n);
        vendorDuesMinor += Number(row.vendor_minor ?? 0n);
        shippingCostMinor += Number(row.shipping_cost_minor ?? 0n);
        expensesMinor += Number(row.expenses_minor ?? 0n);
        unpricedVendorLines += Number(row.unpriced_lines ?? 0n);
      }
      return {
        revenueMinor,
        cogsMinor,
        vendorDuesMinor,
        shippingCostMinor,
        expensesMinor,
        unpricedVendorLines,
      };
    });
  }

  async getProfitabilitySeries(
    companyId: string,
    window: Window,
    granularity: Granularity,
  ): Promise<readonly ProfitabilityPointFacts[]> {
    return this.tenantTx(companyId, async (tx) => {
      const rows = await this.profitabilityBuckets(tx, companyId, window, granularity);
      return rows.map((row) => ({
        bucket: row.bucket.toISOString(),
        revenueMinor: Number(row.revenue_minor ?? 0n),
        cogsMinor: Number(row.cogs_minor ?? 0n),
        vendorDuesMinor: Number(row.vendor_minor ?? 0n),
        shippingCostMinor: Number(row.shipping_cost_minor ?? 0n),
        expensesMinor: Number(row.expenses_minor ?? 0n),
        unpricedVendorLines: Number(row.unpriced_lines ?? 0n),
      }));
    });
  }

  /**
   * Profitability per bucket (2026-12-02) — the same rule as the finance P&L:
   *
   * - An order is RECOGNISED, revenue (subtotal − discount + gift wrap +
   *   shipping) and cost together, when it first enters `ready` (from the
   *   status history; an older order already past `ready` with no such row
   *   falls back to its creation date).
   * - It is REVERSED, both together, in the bucket where it later first
   *   enters `cancelled`, `returned` or `test`.
   * - A line in a vendor warehouse costs its wholesale price (frozen by the
   *   vendor ledger, else the variant's current one); any other line its
   *   frozen `cost_snapshot`. Vendor accruals are therefore already costed;
   *   only manual vendor-ledger adjustments are added, by their own date.
   * - Vendor cost is also returned on its own, to show revenue net of vendors.
   * - Vendor lines with no wholesale price (the ledger's `needs_pricing`, else no
   *   price on the variant) are counted, as the P&L counts them: they cost zero,
   *   so profit reads high until they are priced. Reversed orders are left out.
   * - Shipments cost their `fee` by creation date, returned ones included;
   *   cancelled shipments and test orders are left out.
   * - Expenses count by `incurred_at`.
   *
   * Collected cash plays no part: that is the cash center's job.
   */
  private profitabilityBuckets(
    tx: Tx,
    companyId: string,
    window: Window,
    granularity: Granularity,
  ): Promise<ProfitabilityBucketRow[]> {
    const unit = TRUNC_UNIT[granularity];
    return tx.$queryRaw<ProfitabilityBucketRow[]>`
      WITH recognised AS (
        SELECT o.id, o.warehouse_id,
               (o.subtotal - o.discount + o.gift_wrap_fee_minor + o.shipping_fee) AS revenue,
               COALESCE(
                 (SELECT min(a.created_at) FROM public.order_activities a
                   WHERE a.order_id = o.id AND a.kind = 'status_changed'
                     AND a.to_value = ${RECOGNISE_STATUS}),
                 CASE WHEN o.status IN (${Prisma.join(PAST_READY_STATUSES)})
                      THEN o.created_at END
               ) AS ready_at
          FROM public.orders o
         WHERE o.company_id = ${companyId}::uuid
           AND o.created_at <= ${window.to}
      ),
      facts AS (
        SELECT r.revenue, r.ready_at,
               (SELECT min(a.created_at) FROM public.order_activities a
                 WHERE a.order_id = r.id AND a.kind = 'status_changed'
                   AND a.to_value IN (${Prisma.join(REVERSE_STATUSES)})
                   AND a.created_at >= r.ready_at) AS undone_at,
               c.vendor_cost AS vendor, c.vendor_cost + c.own_cost AS cost,
               c.unpriced
          FROM recognised r
          LEFT JOIN LATERAL (
            SELECT COALESCE(sum(l.unit_cost * l.quantity) FILTER (WHERE l.is_vendor), 0) AS vendor_cost,
                   COALESCE(sum(l.cost_snapshot * l.quantity) FILTER (WHERE NOT l.is_vendor), 0) AS own_cost,
                   count(*) FILTER (WHERE l.is_vendor AND l.unpriced) AS unpriced
              FROM (
                SELECT oi.quantity, oi.cost_snapshot,
                       (EXISTS (SELECT 1 FROM public.company_members m
                                 WHERE m.warehouse_id = COALESCE(oi.warehouse_id, r.warehouse_id))
                        OR EXISTS (SELECT 1 FROM public.storefront_connection_vendor_warehouses s
                                    WHERE s.warehouse_id = COALESCE(oi.warehouse_id, r.warehouse_id))) AS is_vendor,
                       COALESCE(
                         (SELECT v.unit_cost_minor FROM public.vendor_ledger_entries v
                           WHERE v.order_item_id = oi.id AND v.kind = 'accrual'
                           LIMIT 1),
                         oi.vendor_unit_cost_minor,
                         pv.wholesale_cost_minor) AS unit_cost,
                       COALESCE(
                         (SELECT v.needs_pricing FROM public.vendor_ledger_entries v
                           WHERE v.order_item_id = oi.id AND v.kind = 'accrual'
                           LIMIT 1),
                         COALESCE(oi.vendor_unit_cost_minor, pv.wholesale_cost_minor) IS NULL) AS unpriced
                  FROM public.order_items oi
                  JOIN public.product_variants pv ON pv.id = oi.variant_id
                 WHERE oi.order_id = r.id
              ) l
          ) c ON true
         WHERE r.ready_at IS NOT NULL
      )
      SELECT bucket,
             sum(revenue_minor)::bigint AS revenue_minor,
             sum(cogs_minor)::bigint AS cogs_minor,
             sum(vendor_minor)::bigint AS vendor_minor,
             sum(shipping_cost_minor)::bigint AS shipping_cost_minor,
             sum(expenses_minor)::bigint AS expenses_minor,
             sum(unpriced_lines)::bigint AS unpriced_lines
        FROM (
          SELECT date_trunc(${unit}, ready_at) AS bucket,
                 revenue AS revenue_minor, cost AS cogs_minor, vendor AS vendor_minor,
                 0::bigint AS shipping_cost_minor, 0::bigint AS expenses_minor,
                 CASE WHEN undone_at IS NULL THEN unpriced ELSE 0 END AS unpriced_lines
            FROM facts
           WHERE ready_at BETWEEN ${window.from} AND ${window.to}
          UNION ALL
          SELECT date_trunc(${unit}, undone_at) AS bucket,
                 -revenue, -cost, -vendor, 0::bigint, 0::bigint, 0::bigint
            FROM facts
           WHERE undone_at BETWEEN ${window.from} AND ${window.to}
          UNION ALL
          SELECT date_trunc(${unit}, v.created_at) AS bucket,
                 0::bigint, v.amount_minor, v.amount_minor, 0::bigint, 0::bigint, 0::bigint
            FROM public.vendor_ledger_entries v
           WHERE v.company_id = ${companyId}::uuid
             AND v.kind = 'adjustment'
             AND v.created_at BETWEEN ${window.from} AND ${window.to}
          UNION ALL
          SELECT date_trunc(${unit}, sh.created_at) AS bucket,
                 0::bigint, 0::bigint, 0::bigint, sh.fee, 0::bigint, 0::bigint
            FROM public.shipments sh
            JOIN public.orders o ON o.id = sh.order_id
           WHERE sh.company_id = ${companyId}::uuid
             AND sh.status <> 'cancelled'
             AND o.status <> 'test'
             AND sh.created_at BETWEEN ${window.from} AND ${window.to}
          UNION ALL
          SELECT date_trunc(${unit}, e.incurred_at) AS bucket,
                 0::bigint, 0::bigint, 0::bigint, 0::bigint, e.amount_minor, 0::bigint
            FROM public.expenses e
           WHERE e.company_id = ${companyId}::uuid
             AND e.incurred_at BETWEEN ${window.from} AND ${window.to}
        ) parts
       GROUP BY bucket
       ORDER BY bucket`;
  }

  private tenantTx<T>(companyId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return fn(tx);
    });
  }
}
