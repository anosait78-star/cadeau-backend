import type { RequestPrincipal } from "../auth/authenticated-request";

/** The subset of a product row callers outside `products` need. */
export interface CatalogProduct {
  readonly id: string;
}

/** The subset of a variant row callers outside `products` need. */
export interface CatalogVariant {
  readonly id: string;
  readonly productId: string;
  /**
   * This variant was invented by storefront ingestion from an order line and
   * still holds nothing but that line's name and price — see
   * `ProductVariant.isPlaceholder`. Storefront ingestion reads it to know
   * whether a product sync onto this variant should also clear the flag.
   */
  readonly isPlaceholder: boolean;
}

/** The price a variant ended up with, and whether this call is what set it. */
export interface WholesaleCostResult {
  readonly applied: boolean;
  readonly wholesaleCostMinor: number;
}

export interface CatalogProductInput {
  readonly name: string;
  readonly description?: string | null;
  readonly imageUrl?: string | null;
}

export interface CatalogVariantInput {
  readonly name: string;
  readonly sku?: string | null;
  readonly barcode?: string | null;
  readonly sellingPriceMinor?: number;
  readonly active?: boolean;
  /**
   * Set when creating a variant the order line alone paid for, and set back
   * to `false` when the real product arrives; see
   * `ProductVariant.isPlaceholder`.
   */
  readonly isPlaceholder?: boolean;
}

/**
 * Shared cross-feature contract over the products catalog. The products
 * feature implements it (`ProductsService` structurally satisfies this
 * shape); storefront-integration consumes it instead of importing `products`
 * directly (architecture rule `no-cross-feature-imports`).
 */
export interface ProductsCatalogPort {
  findVariantBySku(principal: RequestPrincipal, sku: string): Promise<CatalogVariant | null>;
  create(principal: RequestPrincipal, data: CatalogProductInput): Promise<CatalogProduct>;
  update(
    principal: RequestPrincipal,
    id: string,
    data: CatalogProductInput,
  ): Promise<CatalogProduct>;
  /** @throws when the product no longer exists in this tenant. */
  listVariants(principal: RequestPrincipal, productId: string): Promise<readonly CatalogVariant[]>;
  createVariant(
    principal: RequestPrincipal,
    productId: string,
    data: CatalogVariantInput,
  ): Promise<CatalogVariant>;
  updateVariant(
    principal: RequestPrincipal,
    productId: string,
    variantId: string,
    data: CatalogVariantInput,
  ): Promise<CatalogVariant>;
  /**
   * Gives a variant its first wholesale price; one already set is never
   * overwritten, and comes back with `applied: false`.
   * @throws when the variant does not exist in this tenant.
   */
  setMissingWholesaleCost(
    principal: RequestPrincipal,
    variantId: string,
    wholesaleCostMinor: number,
  ): Promise<WholesaleCostResult>;
}

/** DI token for {@link ProductsCatalogPort}. */
export const PRODUCTS_CATALOG = Symbol("PRODUCTS_CATALOG");
