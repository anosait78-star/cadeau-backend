import { randomUUID } from "node:crypto";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../../../app.module";
import { validationExceptionFactory } from "../../../shared/errors/validation";
import { RequestContextMiddleware } from "../../../shared/http/request-context.middleware";
import { AppLogger } from "../../../shared/logging/app-logger";

/**
 * What a shopper chose or wrote, end to end against the real app and Postgres
 * (2026-12-27): a WooCommerce order in the shape the shop really sends → the
 * staff order read → the vendor's own screen → surviving an items edit.
 */
describe("Storefront order — shopper choices (e2e)", () => {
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

  it("reaches staff and the vendor, and never shows the vendor the recipient's phone", async () => {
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

    const choices = [
      { label: "📝 تفاصيل الطلب الخاص", value: "اكتبوا رانيا" },
      { label: "نوع التغليف", value: "تغليف فاخر" },
    ];
    const order = {
      id: 5001,
      status: "processing",
      date_created_gmt: "2026-12-27T10:00:00",
      billing: { first_name: "أحمد", phone: "01001234567", address_1: "1 Nile St" },
      shipping: { first_name: "منى", phone: "01112223334", address_1: "5 Tahrir St" },
      shipping_total: "80.00",
      coupon_lines: [{ code: "blackfri20", discount: "37.50" }],
      fee_lines: [{ name: "تغليف هدية (فاخر)", total: "200.00" }],
      line_items: [
        {
          sku: `SKU-${run}`,
          name: "Mug",
          quantity: 1,
          total: "150.00",
          meta_data: [
            { key: choices[0]!.label, value: choices[0]!.value, display_key: choices[0]!.label },
            {
              key: "نوع-التغليف",
              value: "x",
              display_key: "نوع التغليف",
              display_value: "تغليف فاخر",
            },
            { key: "_vendor_id", value: "1527", display_key: "محل", display_value: "Store A" },
          ],
        },
      ],
    };
    const created = await post("/v1/integrations/storefront/orders", key, order);
    const read = async () => {
      const res = await request(server())
        .get(`/v1/orders/${created.entityId}`)
        .set("Authorization", `Bearer ${owner}`);
      expect(res.status).toBe(200);
      return res.body;
    };

    const detail = await read();
    expect(detail.items[0].options).toEqual(choices);
    expect(detail.giftWrapType).toBe("فاخر");
    expect(detail.delivery).toMatchObject({ name: "منى", phone: "+201112223334" });
    // 150 + 80 + 200: the coupon is shown, not subtracted again.
    expect(detail.total).toBe(43000);
    expect(detail.discount).toBe(0);
    expect(detail.coupons).toEqual([{ code: "blackfri20", discountMinor: 3750 }]);

    // A later update that sends the gift to someone else moves the phone too.
    await post(
      "/v1/integrations/storefront/orders",
      key,
      { ...order, shipping: { ...order.shipping, phone: "01555666777" } },
      { "x-wc-webhook-topic": "order.updated" },
    );
    expect((await read()).delivery.phone).toBe("+201555666777");

    const edited = await request(server())
      .patch(`/v1/orders/${created.entityId}`)
      .set("Authorization", `Bearer ${owner}`)
      .send({ items: [{ variantId: detail.items[0].variantId, quantity: 2, price: 15000 }] });
    expect(edited.status).toBe(200);
    expect(edited.body.items[0]).toMatchObject({ quantity: 2, options: choices });

    const second = await post("/v1/integrations/storefront/orders", key, { ...order, id: 5002 });
    await post(`/v1/orders/${second.entityId}/status`, owner, { toStatus: "processing" });
    const groups = await request(server())
      .get("/v1/vendor/order-groups")
      .set("Authorization", `Bearer ${vendor}`);
    expect(groups.status).toBe(200);
    expect(groups.body.data[0].items[0].options).toEqual(choices);
    expect(JSON.stringify(groups.body)).not.toContain("1112223334");
  });
});
