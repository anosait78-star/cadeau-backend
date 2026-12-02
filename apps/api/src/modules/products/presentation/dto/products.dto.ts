import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Min,
  MaxLength,
  MinLength,
  ValidateNested,
} from "class-validator";
import type { KeysetPage } from "@cadeau/database";
import type { ImportResult } from "../../application/products.service";
import type {
  ProductVariantView,
  ProductView,
  ProductWithVariants,
  SellableVariantView,
  VendorProductView,
  WarehouseProductView,
} from "../../domain/product.entity";

// ---- Request DTOs ----------------------------------------------------------

/** Create-product payload. `averageCost` and variants are never set here. */
export class CreateProductDto {
  @ApiProperty({ example: "Classic Mug", maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiPropertyOptional({ format: "uuid", nullable: true, description: "product_categories id." })
  @IsOptional()
  @IsUUID()
  categoryId?: string | null;

  @ApiPropertyOptional({ format: "uuid", nullable: true, description: "units id." })
  @IsOptional()
  @IsUUID()
  unitId?: string | null;

  @ApiPropertyOptional({ nullable: true, description: "Display image URL." })
  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(2048)
  imageUrl?: string | null;

  @ApiPropertyOptional({
    description: "Oversell policy (EPIC-9): allow reservations beyond available stock.",
  })
  @IsOptional()
  @IsBoolean()
  allowOversell?: boolean;
}

/** Update-product payload (partial). Omit a field to leave it unchanged; send `null` to clear. */
export class UpdateProductDto {
  @ApiPropertyOptional({ example: "Classic Mug", maxLength: 200 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiPropertyOptional({ format: "uuid", nullable: true })
  @IsOptional()
  @IsUUID()
  categoryId?: string | null;

  @ApiPropertyOptional({ format: "uuid", nullable: true })
  @IsOptional()
  @IsUUID()
  unitId?: string | null;

  @ApiPropertyOptional({ nullable: true, description: "Display image URL." })
  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(2048)
  imageUrl?: string | null;

  @ApiPropertyOptional({ description: "Oversell policy (EPIC-9)." })
  @IsOptional()
  @IsBoolean()
  allowOversell?: boolean;
}

/** Create-variant payload. `averageCost` is derived (EPIC-13), never set here. */
export class CreateVariantDto {
  @ApiProperty({ example: "Red / Large", maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  sku?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  barcode?: string | null;

  @ApiPropertyOptional({
    example: 15000,
    description: "Sellable price, integer minor units. Distinct from averageCost.",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  sellingPriceMinor?: number;

  @ApiPropertyOptional({
    example: 9000,
    nullable: true,
    description:
      "Paid to the vendor per unit, integer minor units; null = not priced. Setting it completes this variant's vendor ledger rows still waiting for a price.",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  wholesaleCostMinor?: number | null;
}

/** Update-variant payload (partial). */
export class UpdateVariantDto {
  @ApiPropertyOptional({ example: "Red / Large", maxLength: 200 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  sku?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  barcode?: string | null;

  @ApiPropertyOptional({
    example: 15000,
    description: "Sellable price, integer minor units. Distinct from averageCost.",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  sellingPriceMinor?: number;

  @ApiPropertyOptional({
    example: 9000,
    nullable: true,
    description:
      "Paid to the vendor per unit, integer minor units; null = not priced. Setting it completes this variant's vendor ledger rows still waiting for a price.",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  wholesaleCostMinor?: number | null;
}

/** The column mapping for a CSV import (values are header column names). */
export class ProductImportMappingDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
  @ApiPropertyOptional({ description: "product_categories id column." })
  @IsOptional()
  @IsString()
  categoryId?: string;
  @ApiPropertyOptional({ description: "units id column." })
  @IsOptional()
  @IsString()
  unitId?: string;
  @ApiPropertyOptional({ description: "When mapped, also creates the product's first variant." })
  @IsOptional()
  @IsString()
  sku?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  barcode?: string;
}

/** CSV import payload: the raw CSV and how its columns map to product fields. */
export class ImportProductsDto {
  @ApiProperty({ maxLength: 1_000_000, description: "Raw CSV text (Excel/Sheets export)." })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1_000_000)
  csv!: string;

  @ApiProperty({ type: ProductImportMappingDto })
  @ValidateNested()
  @Type(() => ProductImportMappingDto)
  mapping!: ProductImportMappingDto;
}

// ---- Response DTOs ---------------------------------------------------------

/** A catalog product (list/summary form). */
export class ProductDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ example: "Classic Mug" })
  name!: string;

  @ApiProperty({ nullable: true })
  description!: string | null;

  @ApiProperty({ format: "uuid", nullable: true })
  categoryId!: string | null;

  @ApiProperty({ format: "uuid", nullable: true })
  unitId!: string | null;

  @ApiProperty({ nullable: true, description: "Display image URL." })
  imageUrl!: string | null;

  @ApiProperty({ description: "Oversell policy (EPIC-9); false means stock-bound." })
  allowOversell!: boolean;

  @ApiProperty({ description: "Soft-delete flag; false means archived." })
  active!: boolean;

  @ApiProperty({
    type: [String],
    description:
      "Distinct warehouse names holding stock for this product's variants. Empty when none.",
  })
  warehouseNames!: string[];

  @ApiProperty({ format: "date-time" })
  createdAt!: string;

  @ApiProperty({ format: "date-time" })
  updatedAt!: string;

  static from(view: ProductView): ProductDto {
    const dto = new ProductDto();
    dto.id = view.id;
    dto.name = view.name;
    dto.description = view.description;
    dto.categoryId = view.categoryId;
    dto.unitId = view.unitId;
    dto.imageUrl = view.imageUrl;
    dto.allowOversell = view.allowOversell;
    dto.active = view.active;
    dto.warehouseNames = [...view.warehouseNames];
    dto.createdAt = view.createdAt;
    dto.updatedAt = view.updatedAt;
    return dto;
  }
}

/** A product variant. `averageCost` is integer minor units (read-only). */
export class ProductVariantDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ format: "uuid" })
  productId!: string;

  @ApiProperty({ example: "Red / Large" })
  name!: string;

  @ApiProperty({ nullable: true })
  sku!: string | null;

  @ApiProperty({ nullable: true })
  barcode!: string | null;

  @ApiProperty({ example: 0, description: "Moving-average cost, integer minor units (read-only)." })
  averageCost!: number;

  @ApiProperty({ example: 15000, description: "Sellable price, integer minor units." })
  sellingPriceMinor!: number;

  @ApiProperty({
    example: 9000,
    nullable: true,
    description: "Paid to the vendor per unit, integer minor units; null = not priced.",
  })
  wholesaleCostMinor!: number | null;

  @ApiProperty()
  active!: boolean;

  @ApiProperty({ format: "date-time" })
  createdAt!: string;

  @ApiProperty({ format: "date-time" })
  updatedAt!: string;

  static from(view: ProductVariantView): ProductVariantDto {
    const dto = new ProductVariantDto();
    dto.id = view.id;
    dto.productId = view.productId;
    dto.name = view.name;
    dto.sku = view.sku;
    dto.barcode = view.barcode;
    dto.averageCost = view.averageCost;
    dto.sellingPriceMinor = view.sellingPriceMinor;
    dto.wholesaleCostMinor = view.wholesaleCostMinor;
    dto.active = view.active;
    dto.createdAt = view.createdAt;
    dto.updatedAt = view.updatedAt;
    return dto;
  }
}

/** A product with its variants (the detail view). */
export class ProductDetailDto extends ProductDto {
  @ApiProperty({ type: [ProductVariantDto] })
  variants!: ProductVariantDto[];

  static fromDetail(view: ProductWithVariants): ProductDetailDto {
    const dto = new ProductDetailDto();
    dto.id = view.id;
    dto.name = view.name;
    dto.description = view.description;
    dto.categoryId = view.categoryId;
    dto.unitId = view.unitId;
    dto.imageUrl = view.imageUrl;
    dto.allowOversell = view.allowOversell;
    dto.active = view.active;
    dto.warehouseNames = [...view.warehouseNames];
    dto.createdAt = view.createdAt;
    dto.updatedAt = view.updatedAt;
    dto.variants = view.variants.map((v) => ProductVariantDto.from(v));
    return dto;
  }
}

/** Keyset page metadata (api-conventions §5). */
export class ProductPageDto {
  @ApiProperty({ example: 25 })
  limit!: number;

  @ApiProperty({ nullable: true, description: "Opaque cursor for the next page, or null." })
  nextCursor!: string | null;

  @ApiProperty()
  hasMore!: boolean;
}

/** Keyset-paginated products envelope. */
export class ProductListDto {
  @ApiProperty({ type: [ProductDto] })
  data!: ProductDto[];

  @ApiProperty({ type: ProductPageDto })
  page!: ProductPageDto;

  static from(page: KeysetPage<ProductView>): ProductListDto {
    const dto = new ProductListDto();
    dto.data = page.data.map((p) => ProductDto.from(p));
    dto.page = {
      limit: page.page.limit,
      nextCursor: page.page.nextCursor,
      hasMore: page.page.hasMore,
    };
    return dto;
  }
}

/**
 * One sellable variant with its product — a row of the order form's picker.
 *
 * Flattened rather than nested: the picker chooses a variant, and the product
 * is what names it on screen.
 */
export class SellableVariantDto {
  @ApiProperty({ format: "uuid" })
  variantId!: string;
  @ApiProperty()
  variantName!: string;
  @ApiProperty({ nullable: true })
  sku!: string | null;
  @ApiProperty({ description: "Integer minor units." })
  sellingPriceMinor!: number;
  @ApiProperty({ format: "uuid" })
  productId!: string;
  @ApiProperty()
  productName!: string;
  @ApiProperty({ nullable: true })
  imageUrl!: string | null;

  static from(view: SellableVariantView): SellableVariantDto {
    const dto = new SellableVariantDto();
    dto.variantId = view.variantId;
    dto.variantName = view.variantName;
    dto.sku = view.sku;
    dto.sellingPriceMinor = view.sellingPriceMinor;
    dto.productId = view.productId;
    dto.productName = view.productName;
    dto.imageUrl = view.imageUrl;
    return dto;
  }
}

/** Keyset-paginated sellable-variant envelope. */
export class SellableVariantListDto {
  @ApiProperty({ type: [SellableVariantDto] })
  data!: SellableVariantDto[];

  @ApiProperty({ type: ProductPageDto })
  page!: ProductPageDto;

  static from(page: KeysetPage<SellableVariantView>): SellableVariantListDto {
    const dto = new SellableVariantListDto();
    dto.data = page.data.map((v) => SellableVariantDto.from(v));
    dto.page = {
      limit: page.page.limit,
      nextCursor: page.page.nextCursor,
      hasMore: page.page.hasMore,
    };
    return dto;
  }
}

/** A variants collection (raw list — variants of one product). */
export class VariantListDto {
  @ApiProperty({ type: [ProductVariantDto] })
  data!: ProductVariantDto[];

  static from(views: readonly ProductVariantView[]): VariantListDto {
    const dto = new VariantListDto();
    dto.data = views.map((v) => ProductVariantDto.from(v));
    return dto;
  }
}

/** One row's outcome in a CSV import. */
export class ProductImportResultItemDto {
  @ApiProperty({ example: 3, description: "1-based data-row number." })
  row!: number;
  @ApiProperty()
  ok!: boolean;
  @ApiPropertyOptional({ format: "uuid" })
  productId?: string;
  @ApiPropertyOptional()
  error?: { code: string; message: string };

  static from(result: ImportResult): ProductImportResultItemDto {
    const dto = new ProductImportResultItemDto();
    dto.row = result.row;
    dto.ok = result.ok;
    if (result.productId !== undefined) dto.productId = result.productId;
    if (result.error !== undefined) dto.error = result.error;
    return dto;
  }
}

/** The import envelope: one result per data row (created or errored). */
export class ProductImportResultDto {
  @ApiProperty({ type: [ProductImportResultItemDto] })
  results!: ProductImportResultItemDto[];

  static from(results: readonly ImportResult[]): ProductImportResultDto {
    const dto = new ProductImportResultDto();
    dto.results = results.map((r) => ProductImportResultItemDto.from(r));
    return dto;
  }
}

/** A product as seen by a vendor (Vendor Accounts) — their own warehouse only, read-only. */
export class VendorProductDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ example: "Classic Mug" })
  name!: string;

  @ApiProperty({ nullable: true, description: "Display image URL." })
  imageUrl!: string | null;

  // No store selling price here, by design: a vendor sees only what they are paid.
  @ApiProperty({
    example: 9000,
    nullable: true,
    description: "Lowest wholesale cost (paid to the vendor per unit), or null when unpriced.",
  })
  wholesaleCostMinor!: number | null;

  @ApiProperty({ example: 12, description: "Available stock in the vendor's own warehouse." })
  availableQuantity!: number;

  static from(view: VendorProductView): VendorProductDto {
    const dto = new VendorProductDto();
    dto.id = view.id;
    dto.name = view.name;
    dto.imageUrl = view.imageUrl;
    dto.wholesaleCostMinor = view.wholesaleCostMinor;
    dto.availableQuantity = view.availableQuantity;
    return dto;
  }
}

/** Envelope for a vendor's own product list. */
/** A vendor warehouse's product as the company sees it: both prices. */
export class WarehouseProductDto extends VendorProductDto {
  @ApiProperty({ example: 15000, description: "Lowest store selling price, integer minor units." })
  sellingPriceMinor!: number;

  static fromCompany(view: WarehouseProductView): WarehouseProductDto {
    const dto = Object.assign(new WarehouseProductDto(), VendorProductDto.from(view));
    dto.sellingPriceMinor = view.sellingPriceMinor;
    return dto;
  }
}

/** `GET /v1/products/by-warehouse/{warehouseId}`. */
export class WarehouseProductListDto {
  @ApiProperty({ type: [WarehouseProductDto] })
  data!: WarehouseProductDto[];

  static from(products: readonly WarehouseProductView[]): WarehouseProductListDto {
    const dto = new WarehouseProductListDto();
    dto.data = products.map((p) => WarehouseProductDto.fromCompany(p));
    return dto;
  }
}

export class VendorProductListDto {
  @ApiProperty({ type: [VendorProductDto] })
  data!: VendorProductDto[];

  static from(products: readonly VendorProductView[]): VendorProductListDto {
    const dto = new VendorProductListDto();
    dto.data = products.map((p) => VendorProductDto.from(p));
    return dto;
  }
}
