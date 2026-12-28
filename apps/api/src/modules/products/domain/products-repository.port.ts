import type { KeysetPage } from "@cadeau/database";
import type { ParsedProductListQuery } from "./list-query";
import type { ParsedVariantSearchQuery } from "./variant-search-query";
import type {
  ProductVariantView,
  ProductView,
  ProductWithVariants,
  SellableVariantView,
  VendorProductView,
  WarehouseProductView,
} from "./product.entity";

/** The tenant + acting member for a write. */
export interface WriteActor {
  readonly companyId: string;
  readonly actorId: string;
}

/** Fields accepted when creating a product (tenant refs validated by the repo). */
export interface CreateProductInput {
  readonly name: string;
  readonly description?: string | null;
  readonly categoryId?: string | null;
  readonly unitId?: string | null;
  readonly imageUrl?: string | null;
  /** Oversell policy (EPIC-9); defaults to `false`. */
  readonly allowOversell?: boolean;
}

/** Partial update for a product; omitted keys are left unchanged. */
export interface UpdateProductInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly categoryId?: string | null;
  readonly unitId?: string | null;
  readonly imageUrl?: string | null;
  readonly allowOversell?: boolean;
}

/** Fields accepted when creating a variant. `averageCost` is never client-set. */
export interface CreateVariantInput {
  readonly name: string;
  readonly sku?: string | null;
  readonly barcode?: string | null;
  /** Integer minor units. `averageCost` stays purchase-cost-only and is separate. */
  readonly sellingPriceMinor?: number;
  /** Integer minor units paid to the vendor per unit; `null` = not priced. */
  readonly wholesaleCostMinor?: number | null;
  /** Set only by storefront ingestion; see `ProductVariant.isPlaceholder`. */
  readonly isPlaceholder?: boolean;
}

/** Partial update for a variant. */
export interface UpdateVariantInput {
  readonly name?: string;
  readonly sku?: string | null;
  readonly barcode?: string | null;
  readonly active?: boolean;
  /** Integer minor units. `averageCost` stays purchase-cost-only and is separate. */
  readonly sellingPriceMinor?: number;
  /**
   * Integer minor units paid to the vendor per unit; `null` clears it. Setting
   * a price also completes every vendor ledger row of this variant that was
   * still waiting for one (`needsPricing`) and is not yet held by a payout.
   */
  readonly wholesaleCostMinor?: number | null;
  /**
   * Cleared by storefront ingestion when the real product finally syncs onto
   * a variant it had invented; see `ProductVariant.isPlaceholder`.
   */
  readonly isPlaceholder?: boolean;
}

/**
 * Port for reading/writing products and their variants (EPIC-8). The Prisma
 * adapter binds the tenant under RLS for every unit of work (the app-layer half
 * of the two-layer isolation model). Uniqueness violations surface as
 * {@link DuplicateProductError}; a bad tenant reference as
 * {@link ReferenceNotFoundError}; a bad cursor as {@link InvalidListCursorError}.
 * Not-found reads/writes return `null`.
 */
export interface ProductsRepositoryPort {
  list(companyId: string, query: ParsedProductListQuery): Promise<KeysetPage<ProductView>>;

  /** A product with its variants, or `null` if absent in this tenant. */
  findById(companyId: string, id: string): Promise<ProductWithVariants | null>;

  create(actor: WriteActor, data: CreateProductInput): Promise<ProductView>;

  update(actor: WriteActor, id: string, data: UpdateProductInput): Promise<ProductView | null>;

  /** Archive a product (`is_active = false`). Returns the row, or `null` if absent. */
  archive(actor: WriteActor, id: string): Promise<ProductView | null>;

  /** The variants of a product, or `null` if the product is absent. */
  listVariants(companyId: string, productId: string): Promise<readonly ProductVariantView[] | null>;

  createVariant(
    actor: WriteActor,
    productId: string,
    data: CreateVariantInput,
  ): Promise<ProductVariantView | null>;

  updateVariant(
    actor: WriteActor,
    productId: string,
    variantId: string,
    data: UpdateVariantInput,
  ): Promise<ProductVariantView | null>;

  /**
   * Set a wholesale price only where there is none, completing the vendor
   * ledger rows waiting for it. `null` = no such variant.
   */
  setMissingWholesaleCost(
    actor: WriteActor,
    variantId: string,
    wholesaleCostMinor: number,
  ): Promise<{ readonly applied: boolean; readonly variant: ProductVariantView } | null>;

  /**
   * Find a variant by its exact `sku` within a tenant (storefront-integration
   * ingestion §D8: the ingested `sku` must match an existing variant). `null`
   * when no active variant carries that SKU in this company.
   */
  findVariantBySku(companyId: string, sku: string): Promise<ProductVariantView | null>;

  /**
   * The warehouse a `"vendor"`-role member is scoped to (Vendor Accounts),
   * or `null` if they hold no active vendor membership in this company.
   */
  findVendorWarehouseId(companyId: string, userId: string): Promise<string | null>;

  /**
   * Active products stocked in one warehouse (Vendor Accounts) — every
   * variant with an `InventoryStock` row there, `availableQuantity` and
   * `wholesaleCostMinor` derived from those rows only (never the selling price). No pagination: a single
   * warehouse's catalog is bounded, matching the vendor order groups read.
   */
  listForWarehouse(companyId: string, warehouseId: string): Promise<readonly VendorProductView[]>;

  /**
   * The same products as {@link listForWarehouse}, for the company's own
   * vendor detail page: adds the store selling price. Kept a separate method
   * so the vendor-facing read can never pick the price up by accident.
   */
  listCompanyProductsForWarehouse(
    companyId: string,
    warehouseId: string,
  ): Promise<readonly WarehouseProductView[]>;

  /**
   * One page of sellable variants, joined to their products and searchable.
   *
   * Replaces the order form walking the catalogue itself: the search runs in
   * the database over Arabic-folded text (`app.search_fold`), so a phone asks
   * one question per keystroke instead of downloading every product first.
   */
  searchSellableVariants(
    companyId: string,
    query: ParsedVariantSearchQuery,
  ): Promise<KeysetPage<SellableVariantView>>;
}

/** DI token for {@link ProductsRepositoryPort}. */
export const PRODUCTS_REPOSITORY = Symbol("PRODUCTS_REPOSITORY");
