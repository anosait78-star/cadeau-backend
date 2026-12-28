import { randomUUID } from "node:crypto";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { getPrismaClient, setTenantContext } from "@cadeau/database";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../../../app.module";
import { validationExceptionFactory } from "../../../shared/errors/validation";
import { RequestContextMiddleware } from "../../../shared/http/request-context.middleware";
import { AppLogger } from "../../../shared/logging/app-logger";

type TenantTx = Parameters<Parameters<ReturnType<typeof getPrismaClient>["$transaction"]>[0]>[0];

/** Pricing from the order page and the processing list, against the real app and Postgres. */
const withTenant = <T>(companyId: string, run: (tx: TenantTx) => Promise<T>): Promise<T> =>
  getPrismaClient().$transaction(async (tx) => {
    await setTenantContext(tx, companyId);
    return run(tx);
  });

describe("Order products and wholesale price (e2e)", () => {
  let app: INestApplication;
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix("v1");
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        exceptionFactory: validationExceptionFactory,
      }),
    );
    const requestContext = new RequestContextMiddleware(app.get(AppLogger));
    app.use(requestContext.use.bind(requestContext));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("prices a completed order's product and lists what processing orders need", async () => {
    const run = randomUUID().slice(0, 8);
    const post = async (
      path: string,
      token: string | null,
      body: object = {},
      headers: Record<string, string> = {},
    ) => {
      const req = request(server()).post(path);
      if (token !== null) req.set("Authorization", `Bearer ${token}`);
      const res = await req.set(headers).send(body);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      return res.body;
    };
    const register = (name: string) =>
      post("/v1/auth/register", null, {
        email: `${name}-${run}@test.dev`,
        password: "correct horse battery",
        fullName: name,
      });

    const company = await post("/v1/companies", (await register("owner")).accessToken, {
      name: `Choices ${run}`,
      slug: `choices-${run}`,
      phone: "+201234567890",
      monthlyOrdersRange: "100_500",
    });
    const owner = company.tokens.accessToken as string;
    const warehouse = await post("/v1/warehouses", owner, { name: "Store A" });
    const { code } = await post(`/v1/warehouses/${warehouse.id}/join-code/rotate`, owner);
    const vendorUser = await register("vendor");
    const joined = await post("/v1/warehouse-join-codes/accept", vendorUser.accessToken, { code });
    const vendor = (await post(`/v1/companies/${joined.companyId}/switch`, vendorUser.accessToken))
      .accessToken as string;

    const connection = await post("/v1/integrations/storefront/connections", owner, {
      platform: "woocommerce",
      label: "Shop",
      defaultWarehouseId: warehouse.id,
    });
    const key = connection.apiKey as string;
    await post(
      `/v1/integrations/storefront/connections/${connection.id}/vendor-warehouses`,
      owner,
      {
        externalVendorId: "1527",
        warehouseId: warehouse.id,
      },
    );

    const line = (sku: string, quantity: number, text?: string) => ({
      sku: `${sku}-${run}`,
      name: sku,
      quantity,
      total: String(150 * quantity),
      meta_data: [
        { key: "_vendor_id", value: "1527" },
        ...(text === undefined ? [] : [{ key: "الاسم", value: text, display_key: "الاسم" }]),
      ],
    });
    const place = async (id: number, lines: object[]): Promise<string> => {
      const created = await post("/v1/integrations/storefront/orders", key, {
        id,
        status: "processing",
        date_created_gmt: "2026-12-28T10:00:00",
        billing: { first_name: "Sara", phone: "01001234567", address_1: "1 Nile St" },
        shipping_total: "80.00",
        line_items: lines,
      });
      return created.entityId as string;
    };
    const get = async (path: string, token = owner) => {
      const res = await request(server()).get(path).set("Authorization", `Bearer ${token}`);
      expect(res.status, path).toBe(200);
      return res.body;
    };
    const move = (id: string, toStatus: string) =>
      post(`/v1/orders/${id}/status`, owner, { toStatus });

    const first = await place(6001, [line("Mug", 1, "رانيا"), line("Box", 1)]);
    const second = await place(6002, [line("Mug", 2)]);
    const waiting = await place(6003, [line("Mug", 5)]);
    for (const id of [first, second]) await move(id, "processing");

    const all = await get("/v1/orders/processing-products");
    expect(all).toMatchObject({ orderCount: 2, unitCount: 4 });
    const mug = all.products.find((p: { name: string }) => p.name.startsWith("Mug"));
    expect(mug).toMatchObject({ quantity: 3, warehouseName: "Store A", isVendor: true });
    expect(mug.orders.map((o: { orderId: string }) => o.orderId)).toEqual([first, second]);
    expect(mug.orders[0].options).toEqual([{ label: "الاسم", value: "رانيا" }]);
    expect(mug.orders[1].options).toEqual([]);

    // Completed before anyone priced it: owed at zero until the price arrives.
    for (const status of ["ready", "shipped", "delivered", "completed"]) await move(second, status);
    const unpriced = async (id: string): Promise<{ orderItemId: string; needs: boolean }[]> =>
      (await get(`/v1/orders/${id}/item-vendors`)).data.map(
        (i: { orderItemId: string; needsWholesalePrice: boolean }) => ({
          orderItemId: i.orderItemId,
          needs: i.needsWholesalePrice,
        }),
      );
    const [target] = await unpriced(second);
    expect(target?.needs).toBe(true);
    const ledger = () =>
      withTenant(company.company.id as string, (tx) =>
        tx.vendorLedgerEntry.findMany({ where: { orderId: second } }),
      );
    expect(await ledger()).toMatchObject([{ needsPricing: true, amountMinor: 0n }]);

    const path = `/v1/orders/${second}/items/${target?.orderItemId}/wholesale-price`;
    expect(await post(path, owner, { unitCostMinor: 9000 })).toEqual({
      applied: true,
      wholesaleCostMinor: 9000,
    });
    expect(await ledger()).toMatchObject([{ needsPricing: false, amountMinor: 18000n }]);
    // The product's own price, so the order still waiting is priced too...
    expect((await unpriced(waiting)).map((i) => i.needs)).toEqual([false]);
    expect((await unpriced(first)).filter((i) => i.needs)).toHaveLength(1);
    // ...and a second try changes nothing.
    expect(await post(path, owner, { unitCostMinor: 1 })).toEqual({
      applied: false,
      wholesaleCostMinor: 9000,
    });

    const denied = await request(server())
      .post(path)
      .set("Authorization", `Bearer ${vendor}`)
      .send({ unitCostMinor: 1 });
    expect(denied.status).toBe(403);
  }, 60_000);
});
