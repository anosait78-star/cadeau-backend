import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsOptional, IsString } from "class-validator";
import {
  ANALYTICS_AXES,
  GRANULARITIES,
  type AnalyticsAxis,
  type Granularity,
} from "../../domain/analytics-query";
import type {
  CouponsSummary,
  CouponUsageRow,
  BusinessSummary,
  InventorySummary,
  ProductPerformanceRow,
  ProductsSummary,
  ProductsTotals,
  ProfitabilityPeriod,
  ProfitabilityPoint,
  ProfitabilitySummary,
  SparklinePoint,
  StaffPerformanceRow,
  StaffSummary,
  VendorPerformanceRow,
  VendorsSummary,
} from "../../domain/analytics.entity";

/** Shared query params for every `GET /v1/analytics/*` axis. */
export class AnalyticsWindowQueryDto {
  @ApiPropertyOptional({
    description: "ISO-8601 start of the window (default: 30 days before `to`).",
  })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({ description: "ISO-8601 end of the window (default: now)." })
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({
    enum: GRANULARITIES,
    description: "Sparkline bucket size (default: day).",
  })
  @IsOptional()
  @IsIn(GRANULARITIES)
  granularity?: Granularity;
}

/** One bucketed point on a sparkline series. */
export class SparklinePointDto {
  @ApiProperty({ example: "2026-07-01T00:00:00.000Z" })
  bucket!: string;

  @ApiProperty({ example: 12 })
  orderCount!: number;

  @ApiProperty({ example: 450000, description: "Integer minor units." })
  collectedMinor!: number;

  @ApiProperty({ example: 620000, description: "Integer minor units." })
  salesMinor!: number;

  static from(point: SparklinePoint): SparklinePointDto {
    const dto = new SparklinePointDto();
    dto.bucket = point.bucket;
    dto.orderCount = point.orderCount;
    dto.collectedMinor = point.collectedMinor;
    dto.salesMinor = point.salesMinor;
    return dto;
  }
}

/** Business KPI summary + deltas + sparkline (`GET /v1/analytics/business`). */
export class BusinessSummaryDto {
  @ApiProperty({ example: 42 })
  orderCount!: number;

  @ApiProperty({ example: 1500000, description: "Integer minor units." })
  collectedMinor!: number;

  @ApiProperty({
    example: 2100000,
    description:
      "Expected revenue: orders placed in the window at their full total, paid or not, excluding cancelled and returned. Integer minor units.",
  })
  salesMinor!: number;

  @ApiProperty({ example: 35714, description: "Integer minor units." })
  averageOrderValueMinor!: number;

  @ApiPropertyOptional({ example: 12.5, nullable: true })
  orderCountDeltaPct!: number | null;

  @ApiPropertyOptional({ example: -3.2, nullable: true })
  collectedDeltaPct!: number | null;

  @ApiPropertyOptional({ example: 8.4, nullable: true })
  salesDeltaPct!: number | null;

  @ApiProperty({ type: [SparklinePointDto] })
  series!: SparklinePointDto[];

  @ApiProperty({ enum: GRANULARITIES })
  granularity!: Granularity;

  static from(view: BusinessSummary): BusinessSummaryDto {
    const dto = new BusinessSummaryDto();
    dto.orderCount = view.orderCount;
    dto.collectedMinor = view.collectedMinor;
    dto.salesMinor = view.salesMinor;
    dto.averageOrderValueMinor = view.averageOrderValueMinor;
    dto.orderCountDeltaPct = view.orderCountDeltaPct;
    dto.collectedDeltaPct = view.collectedDeltaPct;
    dto.salesDeltaPct = view.salesDeltaPct;
    dto.series = view.series.map(SparklinePointDto.from);
    dto.granularity = view.granularity;
    return dto;
  }
}

/** One variant's performance in the window. */
export class ProductPerformanceRowDto {
  @ApiProperty() variantId!: string;
  @ApiProperty() productId!: string;
  @ApiPropertyOptional({ nullable: true, description: "The parent product’s display image." })
  imageUrl!: string | null;
  @ApiProperty() productName!: string;
  @ApiProperty() variantName!: string;
  @ApiProperty({ example: 120 }) unitsSold!: number;
  @ApiProperty({ example: 600000, description: "Integer minor units." }) revenueMinor!: number;

  static from(row: ProductPerformanceRow): ProductPerformanceRowDto {
    const dto = new ProductPerformanceRowDto();
    dto.variantId = row.variantId;
    dto.productId = row.productId;
    dto.imageUrl = row.imageUrl;
    dto.productName = row.productName;
    dto.variantName = row.variantName;
    dto.unitsSold = row.unitsSold;
    dto.revenueMinor = row.revenueMinor;
    return dto;
  }
}

/** Catalogue + sales headline numbers for one window. */
export class ProductsTotalsDto {
  @ApiProperty({ example: 128, description: "Active products in the catalogue right now." })
  activeProducts!: number;

  @ApiProperty({ example: 4, description: "Products created inside the window." })
  newProducts!: number;

  @ApiProperty({ example: 342 }) unitsSold!: number;
  @ApiProperty({ example: 1132500, description: "Integer minor units." }) revenueMinor!: number;
  @ApiProperty({ example: 33100, description: "Integer minor units." }) averagePriceMinor!: number;

  static from(view: ProductsTotals): ProductsTotalsDto {
    const dto = new ProductsTotalsDto();
    dto.activeProducts = view.activeProducts;
    dto.newProducts = view.newProducts;
    dto.unitsSold = view.unitsSold;
    dto.revenueMinor = view.revenueMinor;
    dto.averagePriceMinor = view.averagePriceMinor;
    return dto;
  }
}

/** Top/bottom performers (`GET /v1/analytics/products`). */
export class ProductsSummaryDto {
  @ApiProperty({ type: [ProductPerformanceRowDto] })
  top!: ProductPerformanceRowDto[];

  @ApiProperty({ type: [ProductPerformanceRowDto] })
  bottom!: ProductPerformanceRowDto[];

  @ApiProperty({ type: ProductsTotalsDto })
  totals!: ProductsTotalsDto;

  @ApiProperty({ type: ProductsTotalsDto, description: "The preceding window of equal length." })
  previous!: ProductsTotalsDto;

  static from(view: ProductsSummary): ProductsSummaryDto {
    const dto = new ProductsSummaryDto();
    dto.top = view.top.map(ProductPerformanceRowDto.from);
    dto.bottom = view.bottom.map(ProductPerformanceRowDto.from);
    dto.totals = ProductsTotalsDto.from(view.totals);
    dto.previous = ProductsTotalsDto.from(view.previous);
    return dto;
  }
}

/** Stock health summary (`GET /v1/analytics/inventory`). */
export class InventorySummaryDto {
  @ApiProperty({ example: 4200000, description: "Integer minor units (Σ onHand × averageCost)." })
  onHandValueMinor!: number;

  @ApiProperty({ example: 3 })
  lowStockCount!: number;

  @ApiProperty({ example: 1 })
  outOfStockCount!: number;

  @ApiPropertyOptional({
    example: 0.35,
    nullable: true,
    description: "Units sold in the window ÷ current on-hand units — an approximate signal.",
  })
  turnoverSignal!: number | null;

  static from(view: InventorySummary): InventorySummaryDto {
    const dto = new InventorySummaryDto();
    dto.onHandValueMinor = view.onHandValueMinor;
    dto.lowStockCount = view.lowStockCount;
    dto.outOfStockCount = view.outOfStockCount;
    dto.turnoverSignal = view.turnoverSignal;
    return dto;
  }
}

/** One staff member's performance in the window. */
export class StaffPerformanceRowDto {
  @ApiPropertyOptional({ nullable: true }) assigneeId!: string | null;
  @ApiProperty() assigneeName!: string;
  @ApiProperty({ example: 18 }) orderCount!: number;
  @ApiProperty({ example: 720000, description: "Integer minor units." }) collectedMinor!: number;

  static from(row: StaffPerformanceRow): StaffPerformanceRowDto {
    const dto = new StaffPerformanceRowDto();
    dto.assigneeId = row.assigneeId;
    dto.assigneeName = row.assigneeName;
    dto.orderCount = row.orderCount;
    dto.collectedMinor = row.collectedMinor;
    return dto;
  }
}

/** One vendor's sales in the window. */
export class VendorPerformanceRowDto {
  @ApiProperty({ format: "uuid", description: "The vendor's warehouse id." }) vendorId!: string;
  @ApiProperty({ example: "Nour Crafts" }) vendorName!: string;
  @ApiProperty({ example: 12, description: "Distinct orders with this vendor's lines." })
  orderCount!: number;
  @ApiProperty({ example: 30 }) unitsSold!: number;
  @ApiProperty({ example: 450000, description: "Sales value, integer minor units." })
  revenueMinor!: number;

  static from(row: VendorPerformanceRow): VendorPerformanceRowDto {
    const dto = new VendorPerformanceRowDto();
    dto.vendorId = row.vendorId;
    dto.vendorName = row.vendorName;
    dto.orderCount = row.orderCount;
    dto.unitsSold = row.unitsSold;
    dto.revenueMinor = row.revenueMinor;
    return dto;
  }
}

/** Vendors sales summary (`GET /v1/analytics/vendors`), revenue-sorted, zero-sales included. */
export class VendorsSummaryDto {
  @ApiProperty({ type: [VendorPerformanceRowDto] })
  rows!: VendorPerformanceRowDto[];

  static from(view: VendorsSummary): VendorsSummaryDto {
    const dto = new VendorsSummaryDto();
    dto.rows = view.rows.map(VendorPerformanceRowDto.from);
    return dto;
  }
}

/** One storefront coupon's use in the window. */
export class CouponUsageRowDto {
  @ApiProperty({ example: "happynewyear20" }) code!: string;
  @ApiProperty({ example: 7, description: "Distinct orders that used it." }) orderCount!: number;
  @ApiProperty({ example: 266540, description: "Saved by shoppers, integer minor units." })
  discountMinor!: number;
  @ApiProperty({
    example: 1246560,
    description: "Totals of those orders after the discount, shipping included; minor units.",
  })
  salesMinor!: number;

  static from(row: CouponUsageRow): CouponUsageRowDto {
    const dto = new CouponUsageRowDto();
    dto.code = row.code;
    dto.orderCount = row.orderCount;
    dto.discountMinor = row.discountMinor;
    dto.salesMinor = row.salesMinor;
    return dto;
  }
}

/** Coupon usage summary (`GET /v1/analytics/coupons`), most used first. */
export class CouponsSummaryDto {
  @ApiProperty({ type: [CouponUsageRowDto] })
  rows!: CouponUsageRowDto[];
  @ApiProperty({ example: 24, description: "Distinct orders with a coupon." })
  couponOrderCount!: number;
  @ApiProperty({ example: 94, description: "Storefront orders in the window." })
  storeOrderCount!: number;
  @ApiProperty({ example: 3264529, description: "Total saved, integer minor units." })
  discountMinor!: number;

  static from(view: CouponsSummary): CouponsSummaryDto {
    const dto = new CouponsSummaryDto();
    dto.rows = view.rows.map(CouponUsageRowDto.from);
    dto.couponOrderCount = view.couponOrderCount;
    dto.storeOrderCount = view.storeOrderCount;
    dto.discountMinor = view.discountMinor;
    return dto;
  }
}

/** Staff performance summary (`GET /v1/analytics/staff`). */
export class StaffSummaryDto {
  @ApiProperty({ type: [StaffPerformanceRowDto] })
  rows!: StaffPerformanceRowDto[];

  static from(view: StaffSummary): StaffSummaryDto {
    const dto = new StaffSummaryDto();
    dto.rows = view.rows.map(StaffPerformanceRowDto.from);
    return dto;
  }
}

/** Net-income-on-collected for one period. */
export class ProfitabilityPeriodDto {
  @ApiProperty({
    example: 1500000,
    description:
      "Recognised revenue, integer minor units: orders that became ready (goods + shipping), net of those later cancelled, returned or marked test.",
  })
  revenueMinor!: number;
  @ApiProperty({ example: 600000, description: "Vendor dues + own cost, integer minor units." })
  cogsMinor!: number;
  @ApiProperty({ example: 400000, description: "The part of cogsMinor owed to vendors." })
  vendorDuesMinor!: number;
  @ApiProperty({ example: 1100000, description: "Revenue − vendor dues." })
  netRevenueMinor!: number;
  @ApiProperty({
    example: 200000,
    description: "Our own goods' cost: cogsMinor − vendorDuesMinor.",
  })
  ownCostMinor!: number;
  @ApiProperty({ example: 50000, description: "Carrier cost of shipments created in the period." })
  shippingCostMinor!: number;
  @ApiProperty({ example: 850000, description: "Revenue − product cost − shipping cost." })
  grossProfitMinor!: number;
  @ApiProperty({ example: 200000, description: "Integer minor units." }) expensesMinor!: number;
  @ApiProperty({ example: 700000, description: "Integer minor units." }) netIncomeMinor!: number;
  @ApiProperty({
    example: 0,
    description: "Vendor lines with no wholesale price, costed at zero (same count as the P&L).",
  })
  unpricedVendorLines!: number;

  static from(view: ProfitabilityPeriod): ProfitabilityPeriodDto {
    const dto = new ProfitabilityPeriodDto();
    dto.revenueMinor = view.revenueMinor;
    dto.cogsMinor = view.cogsMinor;
    dto.vendorDuesMinor = view.vendorDuesMinor;
    dto.netRevenueMinor = view.netRevenueMinor;
    dto.shippingCostMinor = view.shippingCostMinor;
    dto.grossProfitMinor = view.grossProfitMinor;
    dto.expensesMinor = view.expensesMinor;
    dto.netIncomeMinor = view.netIncomeMinor;
    dto.ownCostMinor = view.ownCostMinor;
    dto.unpricedVendorLines = view.unpricedVendorLines;
    return dto;
  }
}

/** One bucket of the profitability series. */
export class ProfitabilityPointDto extends ProfitabilityPeriodDto {
  @ApiProperty({ example: "2026-08-01T00:00:00.000Z" })
  bucket!: string;

  static fromPoint(view: ProfitabilityPoint): ProfitabilityPointDto {
    const dto = new ProfitabilityPointDto();
    dto.bucket = view.bucket;
    dto.revenueMinor = view.revenueMinor;
    dto.cogsMinor = view.cogsMinor;
    dto.vendorDuesMinor = view.vendorDuesMinor;
    dto.netRevenueMinor = view.netRevenueMinor;
    dto.shippingCostMinor = view.shippingCostMinor;
    dto.grossProfitMinor = view.grossProfitMinor;
    dto.expensesMinor = view.expensesMinor;
    dto.netIncomeMinor = view.netIncomeMinor;
    return dto;
  }
}

/** Net income on recognised revenue, current + preceding window (`GET /v1/analytics/profitability`). */
export class ProfitabilitySummaryDto {
  @ApiProperty({ type: ProfitabilityPeriodDto })
  current!: ProfitabilityPeriodDto;

  @ApiProperty({ type: ProfitabilityPeriodDto })
  previous!: ProfitabilityPeriodDto;

  @ApiPropertyOptional({ example: 8.4, nullable: true })
  netIncomeDeltaPct!: number | null;

  @ApiProperty({ type: [ProfitabilityPointDto], description: "The window split by granularity." })
  series!: ProfitabilityPointDto[];

  @ApiProperty({ enum: GRANULARITIES })
  granularity!: Granularity;

  static from(view: ProfitabilitySummary): ProfitabilitySummaryDto {
    const dto = new ProfitabilitySummaryDto();
    dto.current = ProfitabilityPeriodDto.from(view.current);
    dto.previous = ProfitabilityPeriodDto.from(view.previous);
    dto.netIncomeDeltaPct = view.netIncomeDeltaPct;
    dto.series = view.series.map(ProfitabilityPointDto.fromPoint);
    dto.granularity = view.granularity;
    return dto;
  }
}

/** `POST /v1/analytics/export` request body. */
export class ExportRequestDto {
  @ApiProperty({ enum: ANALYTICS_AXES })
  @IsIn(ANALYTICS_AXES)
  axis!: AnalyticsAxis;

  @ApiPropertyOptional({
    description: "ISO-8601 start of the window (default: 30 days before `to`).",
  })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({ description: "ISO-8601 end of the window (default: now)." })
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ enum: GRANULARITIES })
  @IsOptional()
  @IsIn(GRANULARITIES)
  granularity?: Granularity;
}
