import { randomUUID } from "node:crypto";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../../../app.module";
import { validationExceptionFactory } from "../../../shared/errors/validation";
import { RequestContextMiddleware } from "../../../shared/http/request-context.middleware";
import { AppLogger } from "../../../shared/logging/app-logger";

/** A product follows its vendor, against the real app and Postgres (2026-12-28). */
describe("Storefront product ownership (e2e)", () => {
  let app: INestApplication;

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

  it("gives late-linked vendors their products, and moves one whose owner and sku both changed", async () => {
    const run = randomUUID().slice(0, 8);
    const call = async (method: "get" | "post", path: string, token: string | null, body = {}) => {
      const req = request(app.getHttpServer())[method](path);
      if (token !== null) req.set("Authorization", `Bearer ${token}`);
      const res = await (method === "post" ? req.send(body) : req);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      return res.body;
    };
    const user = await call("post", "/v1/auth/register", null, {
      email: `own-${run}@test.dev`,
      password: "correct horse battery",
      fullName: "Owner",
    });
    const company = await call("post", "/v1/companies", user.accessToken, {
      name: `Own ${run}`,
      slug: `own-${run}`,
      phone: "+201234567890",
      monthlyOrdersRange: "100_500",
    });
    const owner = company.tokens.accessToken as string;
    const connections = "/v1/integrations/storefront/connections";
    const connection = await call("post", connections, owner, {
      platform: "woocommerce",
      label: "Shop",
    });
    const product = (id: number, vendor: string, sku = `S${id}-${run}`) => ({
      id,
      name: `P${id} ${run}`,
      sku,
      status: "publish",
      price: "100",
      regular_price: "100",
      manage_stock: false,
      meta_data: [
        { id: 9, key: "other", value: { nested: true } },
        { id: 1, key: "_vendor_id", value: vendor },
      ],
    });
    const send = (body: object) =>
      call("post", "/v1/integrations/storefront/products", connection.apiKey, body);
    const warehousesOf = async (productId: string): Promise<string[]> => {
      const { variants } = await call("get", `/v1/products/${productId}`, owner);
      const stock = await call("get", `/v1/inventory/stock?variantId=${variants[0].id}`, owner);
      return stock.data.map((s: { warehouseId: string }) => s.warehouseId);
    };

    const p1 = (await send(product(1, "10"))).entityId as string;
    const p2 = (await send(product(2, "10"))).entityId as string;
    // Sold on to vendor 20 while neither vendor is linked yet.
    await send(product(2, "20"));
    expect(await warehousesOf(p1)).toEqual([]);

    // Linked by the storefront's own registration...
    const a = await call("post", "/v1/integrations/storefront/vendors", connection.apiKey, {
      externalVendorId: "10",
      vendorName: `A ${run}`,
    });
    expect(await warehousesOf(p1)).toEqual([a.warehouseId]);
    expect(await warehousesOf(p2)).toEqual([]);

    // ...and by an admin.
    const b = await call("post", "/v1/warehouses", owner, { name: `B ${run}` });
    await call("post", `${connections}/${connection.id}/vendor-warehouses`, owner, {
      externalVendorId: "20",
      warehouseId: b.id,
    });
    expect(await warehousesOf(p2)).toEqual([b.id]);

    await send(product(1, "20", `NEW-${run}`));
    expect(await warehousesOf(p1)).toEqual([b.id]);
  });
});
