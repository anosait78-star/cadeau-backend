import { Inject, Injectable } from "@nestjs/common";
import {
  buildKeysetPage,
  clampLimit,
  type CursorValues,
  decodeCursor,
  InvalidCursorError,
  type KeysetPage,
  Prisma,
  type PrismaClient,
  setTenantContext,
  stampForCreate,
  stampForUpdate,
} from "@cadeau/database";
import type { ParsedProductListQuery } from "../domain/list-query";
import type { ParsedVariantSearchQuery } from "../domain/variant-search-query";
import type {
  ProductVariantView,
  ProductView,
  ProductWithVariants,
  SellableVariantView,
  VendorProductView,
  WarehouseProductView,
} from "../domain/product.entity";
import type {
  CreateProductInput,
  CreateVariantInput,
  ProductsRepositoryPort,
  UpdateProductInput,
  UpdateVariantInput,
  WriteActor,
} from "../domain/products-repository.port";
import {
  DuplicateProductError,
  InvalidListCursorError,
  ReferenceNotFoundError,
} from "../domain/products.errors";
import { PRODUCTS_PRISMA_CLIENT } from "./prisma-client.provider";

/** A Prisma client or transaction client. */
/** One row of the sellable-variant search, as Postgres returns it. */
interface SellableVariantRow {
  readonly variant_id: string;
  readonly variant_name: string;
  readonly sku: string | null;
  readonly selling_price_minor: bigint;
  readonly product_id: string;
  readonly product_name: string;
  readonly image_url: string | null;
}

type Tx = Prisma.TransactionClient;

/** A decoded keyset cursor: primary sort value + id tie-breaker. */
interface DecodedCursor {
  readonly p: string;
  readonly t: string;
}

const PRODUCT_SELECT = {
  id: true,
  name: true,
  description: true,
  categoryId: true,
  unitId: true,
  imageUrl: true,
  allowOversell: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * `PRODUCT_SELECT` plus enough to derive `warehouseNames` (product.entity.ts)
 * in one query — used only by `list()`, where the column is displayed. The
 * write paths (create/update/archive) return `PRODUCT_SELECT` alone; a
 * freshly written product has no stock rows to report yet regardless.
 */
const PRODUCT_SELECT_WITH_WAREHOUSES = {
  ...PRODUCT_SELECT,
  variants: {
    select: { stock: { select: { warehouse: { select: { name: true } } } } },
  },
} as const;

const VARIANT_SELECT = {
  id: true,
  productId: true,
  name: true,
  sku: true,
  barcode: true,
  averageCost: true,
  sellingPriceMinor: true,
  wholesaleCostMinor: true,
  isActive: true,
  isPlaceholder: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Prisma-backed products repository (EPIC-8). Every unit of work binds the
 * tenant under RLS (`setTenantContext`) — the app-layer half of the two-layer
 * isolation model — so both the WHERE clause and Postgres RLS agree on the
 * company. Tenant references (category, unit) are checked inside the same
 * transaction; RLS guarantees a found row belongs to this company.
 */
@Injectable()
export class ProductsRepository implements ProductsRepositoryPort {
  constructor(@Inject(PRODUCTS_PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async list(companyId: string, query: ParsedProductListQuery): Promise<KeysetPage<ProductView>> {
    const limit = clampLimit(query.limit);
    const cursor = this.decode(query, query.cursor);
    const where = this.buildWhere(companyId, query, cursor);
    const orderBy = [{ [query.sort.field]: query.sort.dir }, { id: query.sort.dir }];
    const rows = await this.tenantTx(companyId, (tx) =>
      tx.product.findMany({
        where,
        orderBy,
        take: limit + 1,
        select: PRODUCT_SELECT_WITH_WAREHOUSES,
      }),
    );
    const views = rows.map((r) => this.toProductView(r));
    return buildKeysetPage(views, limit, (view) => this.toCursor(query, view));
  }

  async findById(companyId: string, id: string): Promise<ProductWithVariants | null> {
    return this.tenantTx(companyId, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id, companyId },
        select: PRODUCT_SELECT,
      });
      if (product === null) return null;
      const variants = await tx.productVariant.findMany({
        where: { productId: id, companyId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: VARIANT_SELECT,
      });
      return {
        ...this.toProductView(product),
        variants: variants.map((v) => this.toVariantView(v)),
      };
    });
  }

  async create(actor: WriteActor, data: CreateProductInput): Promise<ProductView> {
    return this.tenantTx(actor.companyId, async (tx) => {
      await this.assertProductRefs(tx, actor.companyId, data);
      try {
        const row = await tx.product.create({
          data: stampForCreate(
            actor,
            this.productWriteData(data),
          ) as Prisma.ProductUncheckedCreateInput,
          select: PRODUCT_SELECT,
        });
        return this.toProductView(row);
      } catch (error) {
        throw this.mapWriteError(error);
      }
    });
  }

  async update(
    actor: WriteActor,
    id: string,
    data: UpdateProductInput,
  ): Promise<ProductView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      await this.assertProductRefs(tx, actor.companyId, data);
      const where = { id, companyId: actor.companyId };
      try {
        const { count } = await tx.product.updateMany({
          where,
          data: stampForUpdate(
            actor,
            this.productWriteData(data),
          ) as Prisma.ProductUncheckedUpdateManyInput,
        });
        if (count === 0) return null;
      } catch (error) {
        throw this.mapWriteError(error);
      }
      const row = await tx.product.findFirst({ where, select: PRODUCT_SELECT });
      return row === null ? null : this.toProductView(row);
    });
  }

  async archive(actor: WriteActor, id: string): Promise<ProductView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const where = { id, companyId: actor.companyId };
      const { count } = await tx.product.updateMany({
        where,
        data: stampForUpdate(actor, { isActive: false }) as Prisma.ProductUncheckedUpdateManyInput,
      });
      if (count === 0) return null;
      const row = await tx.product.findFirst({ where, select: PRODUCT_SELECT });
      return row === null ? null : this.toProductView(row);
    });
  }

  async listVariants(
    companyId: string,
    productId: string,
  ): Promise<readonly ProductVariantView[] | null> {
    return this.tenantTx(companyId, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: productId, companyId },
        select: { id: true },
      });
      if (product === null) return null;
      const variants = await tx.productVariant.findMany({
        where: { productId, companyId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: VARIANT_SELECT,
      });
      return variants.map((v) => this.toVariantView(v));
    });
  }

  async createVariant(
    actor: WriteActor,
    productId: string,
    data: CreateVariantInput,
  ): Promise<ProductVariantView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: productId, companyId: actor.companyId },
        select: { id: true },
      });
      if (product === null) return null;
      try {
        const row = await tx.productVariant.create({
          data: stampForCreate(actor, {
            productId,
            name: data.name,
            sku: data.sku ?? null,
            barcode: data.barcode ?? null,
            ...(data.sellingPriceMinor === undefined
              ? {}
              : { sellingPriceMinor: BigInt(data.sellingPriceMinor) }),
            ...(data.wholesaleCostMinor === undefined || data.wholesaleCostMinor === null
              ? {}
              : { wholesaleCostMinor: BigInt(data.wholesaleCostMinor) }),
            ...(data.isPlaceholder === undefined ? {} : { isPlaceholder: data.isPlaceholder }),
          }) as Prisma.ProductVariantUncheckedCreateInput,
          select: VARIANT_SELECT,
        });
        return this.toVariantView(row);
      } catch (error) {
        throw this.mapWriteError(error);
      }
    });
  }

  async updateVariant(
    actor: WriteActor,
    productId: string,
    variantId: string,
    data: UpdateVariantInput,
  ): Promise<ProductVariantView | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const where = { id: variantId, productId, companyId: actor.companyId };
      const patch: Record<string, unknown> = {};
      if (data.name !== undefined) patch["name"] = data.name;
      if (data.sku !== undefined) patch["sku"] = data.sku;
      if (data.barcode !== undefined) patch["barcode"] = data.barcode;
      if (data.active !== undefined) patch["isActive"] = data.active;
      if (data.isPlaceholder !== undefined) patch["isPlaceholder"] = data.isPlaceholder;
      if (data.sellingPriceMinor !== undefined) {
        patch["sellingPriceMinor"] = BigInt(data.sellingPriceMinor);
      }
      if (data.wholesaleCostMinor !== undefined) {
        patch["wholesaleCostMinor"] =
          data.wholesaleCostMinor === null ? null : BigInt(data.wholesaleCostMinor);
      }
      try {
        const { count } = await tx.productVariant.updateMany({
          where,
          data: stampForUpdate(actor, patch) as Prisma.ProductVariantUncheckedUpdateManyInput,
        });
        if (count === 0) return null;
      } catch (error) {
        throw this.mapWriteError(error);
      }
      if (data.wholesaleCostMinor !== undefined && data.wholesaleCostMinor !== null) {
        await this.completePendingVendorPricing(tx, actor, variantId, data.wholesaleCostMinor);
      }
      const row = await tx.productVariant.findFirst({ where, select: VARIANT_SELECT });
      return row === null ? null : this.toVariantView(row);
    });
  }

  async setMissingWholesaleCost(
    actor: WriteActor,
    variantId: string,
    wholesaleCostMinor: number,
  ): Promise<{ readonly applied: boolean; readonly variant: ProductVariantView } | null> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const where = { id: variantId, companyId: actor.companyId };
      // The null check is part of the write, so two people pricing the same
      // product at once cannot both win.
      const { count } = await tx.productVariant.updateMany({
        where: { ...where, wholesaleCostMinor: null },
        data: stampForUpdate(actor, {
          wholesaleCostMinor: BigInt(wholesaleCostMinor),
        }) as Prisma.ProductVariantUncheckedUpdateManyInput,
      });
      if (count > 0) {
        await this.completePendingVendorPricing(tx, actor, variantId, wholesaleCostMinor);
      }
      const row = await tx.productVariant.findFirst({ where, select: VARIANT_SELECT });
      return row === null ? null : { applied: count > 0, variant: this.toVariantView(row) };
    });
  }

  // ---- internals -----------------------------------------------------------

  /**
   * Vendor payouts decision 8: a vendor line delivered before its variant had
   * a wholesale price was accrued at zero and flagged `needs_pricing`. Once
   * the price exists, those rows take it — but only while no payout holds
   * them, so a payout's amount never changes under it. An accrual becomes
   * `quantity × cost`, its return reversal the negative of that. Same
   * transaction as the price write: either both land or neither does.
   */
  private async completePendingVendorPricing(
    tx: Tx,
    actor: WriteActor,
    variantId: string,
    unitCostMinor: number,
  ): Promise<void> {
    const cost = BigInt(unitCostMinor);
    await tx.$executeRaw`
      UPDATE public.vendor_ledger_entries
         SET unit_cost_minor = ${cost},
             amount_minor = CASE WHEN kind = 'return_reversal'
                                 THEN -(quantity * ${cost})
                                 ELSE quantity * ${cost} END,
             needs_pricing = false,
             updated_by = ${actor.actorId}::uuid
       WHERE company_id = ${actor.companyId}::uuid
         AND variant_id = ${variantId}::uuid
         AND needs_pricing
         AND payout_id IS NULL`;
  }

  /** Run a unit of work with the tenant RLS context bound for its duration. */
  async searchSellableVariants(
    companyId: string,
    query: ParsedVariantSearchQuery,
  ): Promise<KeysetPage<SellableVariantView>> {
    const limit = clampLimit(query.limit);
    const cursor = this.decodeVariantCursor(query.cursor);

    const conditions: Prisma.Sql[] = [
      Prisma.sql`v.company_id = ${companyId}::uuid`,
      // Both halves: an archived product's variants are not sellable even if
      // the variant row itself is still active.
      Prisma.sql`v.is_active = true`,
      Prisma.sql`p.is_active = true`,
    ];

    if (query.q !== undefined) {
      // Folded on both sides, so "ازرق" matches "أزرق" — see app.search_fold.
      // Every word must appear somewhere, in any order, which is what makes
      // "قميص ازرق" find "قميص قطن أزرق".
      for (const word of query.q.split(/\s+/).filter((w) => w.length > 0)) {
        const pattern = Prisma.sql`'%' || app.search_fold(${word}) || '%'`;
        conditions.push(
          Prisma.sql`(
            app.search_fold(p.name) LIKE ${pattern}
            OR app.search_fold(v.name) LIKE ${pattern}
            OR (v.sku IS NOT NULL AND app.search_fold(v.sku) LIKE ${pattern})
          )`,
        );
      }
    }

    if (query.warehouseId !== undefined || query.hasStock) {
      const stock: Prisma.Sql[] = [Prisma.sql`s.variant_id = v.id`];
      if (query.warehouseId !== undefined) {
        stock.push(Prisma.sql`s.warehouse_id = ${query.warehouseId}::uuid`);
      }
      if (query.hasStock) stock.push(Prisma.sql`s.available > 0`);
      // One and the same stock row must satisfy both, so "in stock" never
      // means "has stock somewhere else".
      conditions.push(
        Prisma.sql`EXISTS (
          SELECT 1 FROM public.inventory_stock s
          WHERE ${Prisma.join(stock, " AND ")}
        )`,
      );
    }

    if (cursor !== null) {
      // Row comparison against the same tuple the ORDER BY uses, so paging
      // cannot skip or repeat a variant whose product shares a name.
      conditions.push(
        Prisma.sql`(p.name, v.name, v.id) > (${cursor.p}, ${cursor.v}, ${cursor.t}::uuid)`,
      );
    }

    const rows = await this.tenantTx(
      companyId,
      (tx) =>
        tx.$queryRaw<SellableVariantRow[]>`
        SELECT v.id            AS variant_id,
               v.name          AS variant_name,
               v.sku           AS sku,
               v.selling_price_minor AS selling_price_minor,
               p.id            AS product_id,
               p.name          AS product_name,
               p.image_url     AS image_url
        FROM public.product_variants v
        JOIN public.products p
          ON p.id = v.product_id AND p.company_id = v.company_id
        WHERE ${Prisma.join(conditions, " AND ")}
        ORDER BY p.name ASC, v.name ASC, v.id ASC
        LIMIT ${limit + 1}`,
    );

    const views = rows.map(
      (row): SellableVariantView => ({
        variantId: row.variant_id,
        variantName: row.variant_name,
        sku: row.sku,
        sellingPriceMinor: Number(row.selling_price_minor),
        productId: row.product_id,
        productName: row.product_name,
        imageUrl: row.image_url,
      }),
    );

    return buildKeysetPage(
      views,
      limit,
      (view): CursorValues => ({
        p: view.productName,
        v: view.variantName,
        t: view.variantId,
      }),
    );
  }

  /** The three-part cursor this list pages by: product name, variant name, id. */
  private decodeVariantCursor(raw: string | undefined): { p: string; v: string; t: string } | null {
    if (raw === undefined) return null;
    const decoded = decodeCursor(raw);
    const p = decoded["p"];
    const v = decoded["v"];
    const t = decoded["t"];
    if (typeof p !== "string" || typeof v !== "string" || typeof t !== "string") {
      throw new InvalidCursorError();
    }
    return { p, v, t };
  }

  private tenantTx<T>(companyId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return fn(tx);
    });
  }

  private productWriteData(data: CreateProductInput | UpdateProductInput): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if ("name" in data && data.name !== undefined) out["name"] = data.name;
    if ("description" in data && data.description !== undefined)
      out["description"] = data.description;
    if ("categoryId" in data && data.categoryId !== undefined) out["categoryId"] = data.categoryId;
    if ("unitId" in data && data.unitId !== undefined) out["unitId"] = data.unitId;
    if ("imageUrl" in data && data.imageUrl !== undefined) out["imageUrl"] = data.imageUrl;
    if ("allowOversell" in data && data.allowOversell !== undefined)
      out["allowOversell"] = data.allowOversell;
    return out;
  }

  private toProductView(row: {
    id: string;
    name: string;
    description: string | null;
    categoryId: string | null;
    unitId: string | null;
    imageUrl: string | null;
    allowOversell: boolean;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
    variants?: readonly { stock: readonly { warehouse: { name: string } }[] }[];
  }): ProductView {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      categoryId: row.categoryId,
      unitId: row.unitId,
      imageUrl: row.imageUrl,
      allowOversell: row.allowOversell,
      active: row.isActive,
      warehouseNames: this.deriveWarehouseNames(row.variants),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Distinct, sorted warehouse names across every variant's stock rows. */
  private deriveWarehouseNames(
    variants?: readonly { stock: readonly { warehouse: { name: string } }[] }[],
  ): readonly string[] {
    if (variants === undefined) return [];
    const names = new Set<string>();
    for (const variant of variants) {
      for (const stock of variant.stock) names.add(stock.warehouse.name);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  private toVariantView(row: {
    id: string;
    productId: string;
    name: string;
    sku: string | null;
    barcode: string | null;
    averageCost: bigint;
    sellingPriceMinor: bigint;
    wholesaleCostMinor: bigint | null;
    isActive: boolean;
    isPlaceholder: boolean;
    createdAt: Date;
    updatedAt: Date;
  }): ProductVariantView {
    return {
      id: row.id,
      productId: row.productId,
      name: row.name,
      sku: row.sku,
      barcode: row.barcode,
      averageCost: Number(row.averageCost),
      sellingPriceMinor: Number(row.sellingPriceMinor),
      wholesaleCostMinor: row.wholesaleCostMinor === null ? null : Number(row.wholesaleCostMinor),
      active: row.isActive,
      isPlaceholder: row.isPlaceholder,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async findVariantBySku(companyId: string, sku: string): Promise<ProductVariantView | null> {
    return this.tenantTx(companyId, async (tx) => {
      const row = await tx.productVariant.findFirst({
        where: { companyId, sku, isActive: true },
        select: VARIANT_SELECT,
      });
      return row === null ? null : this.toVariantView(row);
    });
  }

  async findVendorWarehouseId(companyId: string, userId: string): Promise<string | null> {
    const member = await this.tenantTx(companyId, (tx) =>
      tx.companyMember.findFirst({
        where: { companyId, userId, role: "vendor", status: "active" },
        select: { warehouseId: true },
      }),
    );
    return member?.warehouseId ?? null;
  }

  async listCompanyProductsForWarehouse(
    companyId: string,
    warehouseId: string,
  ): Promise<readonly WarehouseProductView[]> {
    return this.tenantTx(companyId, async (tx) => {
      const products = await tx.product.findMany({
        where: {
          companyId,
          isActive: true,
          variants: { some: { stock: { some: { warehouseId } } } },
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          imageUrl: true,
          variants: {
            where: { stock: { some: { warehouseId } } },
            select: {
              sellingPriceMinor: true,
              wholesaleCostMinor: true,
              stock: { where: { warehouseId }, select: { available: true } },
            },
          },
        },
      });
      return products.map((product) => {
        let sellingPriceMinor = 0;
        let wholesaleCostMinor: number | null = null;
        let availableQuantity = 0;
        for (const variant of product.variants) {
          const price = Number(variant.sellingPriceMinor);
          if (sellingPriceMinor === 0 || price < sellingPriceMinor) sellingPriceMinor = price;
          if (variant.wholesaleCostMinor !== null) {
            const cost = Number(variant.wholesaleCostMinor);
            if (wholesaleCostMinor === null || cost < wholesaleCostMinor) wholesaleCostMinor = cost;
          }
          for (const stock of variant.stock) availableQuantity += Number(stock.available);
        }
        return {
          id: product.id,
          name: product.name,
          imageUrl: product.imageUrl,
          wholesaleCostMinor,
          sellingPriceMinor,
          availableQuantity,
        };
      });
    });
  }

  async listForWarehouse(
    companyId: string,
    warehouseId: string,
  ): Promise<readonly VendorProductView[]> {
    return this.tenantTx(companyId, async (tx) => {
      const products = await tx.product.findMany({
        where: {
          companyId,
          isActive: true,
          variants: { some: { stock: { some: { warehouseId } } } },
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          imageUrl: true,
          variants: {
            where: { stock: { some: { warehouseId } } },
            select: {
              // Never select `sellingPriceMinor` here: a vendor must not learn
              // what the store sells their product for.
              wholesaleCostMinor: true,
              stock: { where: { warehouseId }, select: { available: true } },
            },
          },
        },
      });
      return products.map((product) => {
        let wholesaleCostMinor: number | null = null;
        let availableQuantity = 0;
        for (const variant of product.variants) {
          if (variant.wholesaleCostMinor !== null) {
            const cost = Number(variant.wholesaleCostMinor);
            if (wholesaleCostMinor === null || cost < wholesaleCostMinor) wholesaleCostMinor = cost;
          }
          for (const stock of variant.stock) availableQuantity += Number(stock.available);
        }
        return {
          id: product.id,
          name: product.name,
          imageUrl: product.imageUrl,
          wholesaleCostMinor,
          availableQuantity,
        };
      });
    });
  }

  private buildWhere(
    companyId: string,
    query: ParsedProductListQuery,
    cursor: DecodedCursor | null,
  ): Prisma.ProductWhereInput {
    const where: Prisma.ProductWhereInput = { companyId };
    if (query.active !== "all") where.isActive = query.active;
    if (query.categoryId !== undefined) where.categoryId = query.categoryId;
    // EPIC-9: "in stock" means some variant has a level with units left to sell;
    // warehouseId narrows to a variant holding a stock row in that warehouse.
    // Both conditions are combined into the same stock-row filter so a
    // (warehouseId + hasStock) pair must be satisfied by one and the same row.
    if (query.hasStock || query.warehouseId !== undefined) {
      const stockWhere: Prisma.InventoryStockWhereInput = {};
      if (query.hasStock) stockWhere.available = { gt: 0 };
      if (query.warehouseId !== undefined) stockWhere.warehouseId = query.warehouseId;
      where.variants = { some: { stock: { some: stockWhere } } };
    }
    if (query.q !== undefined) {
      where.OR = [
        { name: { contains: query.q, mode: "insensitive" } },
        { variants: { some: { sku: { contains: query.q, mode: "insensitive" } } } },
        { variants: { some: { barcode: { contains: query.q, mode: "insensitive" } } } },
      ];
    }
    if (cursor !== null) {
      where.AND = [this.keysetPredicate(query, cursor)];
    }
    return where;
  }

  private keysetPredicate(
    query: ParsedProductListQuery,
    cursor: DecodedCursor,
  ): Prisma.ProductWhereInput {
    const primary = query.sort.field;
    const op = query.sort.dir === "asc" ? "gt" : "lt";
    const primaryValue: string | Date = primary === "createdAt" ? new Date(cursor.p) : cursor.p;
    return {
      OR: [
        { [primary]: { [op]: primaryValue } },
        { AND: [{ [primary]: primaryValue }, { id: { [op]: cursor.t } }] },
      ],
    } as Prisma.ProductWhereInput;
  }

  private toCursor(query: ParsedProductListQuery, view: ProductView): CursorValues {
    const p = query.sort.field === "createdAt" ? view.createdAt : view.name;
    return { p, t: view.id };
  }

  private decode(query: ParsedProductListQuery, raw: string | undefined): DecodedCursor | null {
    if (raw === undefined) return null;
    try {
      const decoded = decodeCursor(raw);
      const p = decoded["p"];
      const t = decoded["t"];
      if (typeof p !== "string" || typeof t !== "string") throw new InvalidListCursorError();
      if (query.sort.field === "createdAt" && Number.isNaN(Date.parse(p))) {
        throw new InvalidListCursorError();
      }
      return { p, t };
    } catch (error) {
      if (error instanceof InvalidCursorError) throw new InvalidListCursorError();
      throw error;
    }
  }

  /**
   * Confirm each provided category/unit reference exists under the current RLS
   * context; RLS guarantees it belongs to this company. Missing → a domain error
   * the service renders as `422`.
   */
  private async assertProductRefs(
    tx: Tx,
    companyId: string,
    data: CreateProductInput | UpdateProductInput,
  ): Promise<void> {
    if ("categoryId" in data && data.categoryId !== null && data.categoryId !== undefined) {
      const found = await tx.productCategory.findFirst({
        where: { id: data.categoryId, companyId },
        select: { id: true },
      });
      if (found === null) throw new ReferenceNotFoundError("categoryId");
    }
    if ("unitId" in data && data.unitId !== null && data.unitId !== undefined) {
      const found = await tx.unit.findFirst({
        where: { id: data.unitId, companyId },
        select: { id: true },
      });
      if (found === null) throw new ReferenceNotFoundError("unitId");
    }
  }

  /** Map a Prisma unique-violation to the right duplicate-field domain error. */
  private mapWriteError(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String(error.meta?.["target"] ?? "");
      if (target.includes("sku")) return new DuplicateProductError("sku");
      if (target.includes("barcode")) return new DuplicateProductError("barcode");
      return new DuplicateProductError("name");
    }
    return error;
  }
}
