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

/**
 * Full local end-to-end verification of the Vendor Order workflow (Phases
 * 1–5), against the REAL app + REAL Postgres (no fakes/mocks anywhere) — run
 * with `docker compose up -d db` and the test DB migrated/seeded first (see
 * README / CLAUDE.md). Walks the exact scenario requested for review:
 *
 *  1. A company with 3 warehouses.
 *  2. 2 vendor accounts, each joined to one warehouse via its join code.
 *  3. A multi-vendor order (3 items, one per warehouse — the 3rd warehouse
 *     deliberately has no vendor yet, to prove that's a valid state).
 *  4. The company transitions it to "processing" → vendor groups activate.
 *  5. Each vendor with a group gets exactly one `order_vendor_group.assigned`
 *     notification, carrying only their own ids (Phase 5) — the 3rd
 *     warehouse's absent vendor and the owner get none.
 *  6. Vendor A sees only their own item, not Vendor B's or the 3rd group's.
 *  7. Vendor A advances new → processing → ready → delivered.
 *  8. The company's tracking view reflects each vendor's real status.
 *  9. Vendor B (or an unrelated caller) cannot touch Vendor A's group id.
 *
 * `order_items.warehouse_id` is set directly via a tenant-bound Prisma write
 * (mirroring what the storefront-integration ingestion path already does in
 * production — see storefront_vendor_warehouse_routing migration) rather than
 * through the public `POST /v1/orders` API, which does not accept a per-item
 * warehouseId (that field is populated by storefront ingestion only, by
 * design — this test does not add it, and touches no WooCommerce/WCFM code).
 */
describe("Vendor Order workflow (e2e) — Phases 1–6, 8", () => {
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

  it("runs the full multi-vendor order flow end to end", async () => {
    const run = randomUUID().slice(0, 8);

    // ---- 1. Owner registers + creates a company with 3 warehouses --------
    const ownerEmail = `owner-${run}@test.dev`;
    const ownerRegister = await request(server())
      .post("/v1/auth/register")
      .send({ email: ownerEmail, password: "correct horse battery", fullName: "Owner" });
    expect(ownerRegister.status).toBe(201);
    let ownerToken = ownerRegister.body.accessToken as string;

    const company = await request(server())
      .post("/v1/companies")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        name: `Vendor E2E ${run}`,
        slug: `vendor-e2e-${run}`,
        phone: "+201234567890",
        monthlyOrdersRange: "100_500",
      });
    expect(company.status).toBe(201);
    const companyId = company.body.company.id as string;
    ownerToken = company.body.tokens.accessToken as string;

    const auth = (token: string) => `Bearer ${token}`;

    async function createWarehouse(name: string): Promise<string> {
      const res = await request(server())
        .post("/v1/warehouses")
        .set("Authorization", auth(ownerToken))
        .send({ name });
      expect(res.status).toBe(201);
      return res.body.id as string;
    }
    const w1 = await createWarehouse("Store A");
    const w2 = await createWarehouse("Store B");
    const w3 = await createWarehouse("Store C (no vendor yet)");

    // ---- 2. Two vendor accounts, each joined to one warehouse ------------
    async function rotateJoinCode(warehouseId: string): Promise<string> {
      const res = await request(server())
        .post(`/v1/warehouses/${warehouseId}/join-code/rotate`)
        .set("Authorization", auth(ownerToken));
      expect(res.status).toBe(201); // POST issuing a fresh code — Created
      return res.body.code as string;
    }
    const w1Code = await rotateJoinCode(w1);
    const w2Code = await rotateJoinCode(w2);

    async function registerVendor(email: string, code: string): Promise<string> {
      const registered = await request(server())
        .post("/v1/auth/register")
        .send({ email, password: "correct horse battery", fullName: email });
      expect(registered.status).toBe(201);
      const joined = await request(server())
        .post("/v1/warehouse-join-codes/accept")
        .set("Authorization", auth(registered.body.accessToken))
        .send({ code });
      expect(joined.status).toBe(200);
      expect(joined.body.role).toBe("vendor");
      const switched = await request(server())
        .post(`/v1/companies/${joined.body.companyId}/switch`)
        .set("Authorization", auth(registered.body.accessToken));
      expect(switched.status).toBe(200);
      return switched.body.accessToken as string;
    }
    const vendorAToken = await registerVendor(`vendor-a-${run}@test.dev`, w1Code);
    const vendorBToken = await registerVendor(`vendor-b-${run}@test.dev`, w2Code);

    // ---- Fixtures: a customer + 3 sellable variants -----------------------
    const customer = await request(server())
      .post("/v1/customers")
      .set("Authorization", auth(ownerToken))
      .send({ name: "Sara Ali", phone: "+201001234567" });
    expect(customer.status).toBe(201);

    async function createVariant(productName: string, imageUrl?: string): Promise<string> {
      const product = await request(server())
        .post("/v1/products")
        .set("Authorization", auth(ownerToken))
        .send({ name: productName, ...(imageUrl !== undefined ? { imageUrl } : {}) });
      expect(product.status).toBe(201);
      const variant = await request(server())
        .post(`/v1/products/${product.body.id}/variants`)
        .set("Authorization", auth(ownerToken))
        .send({ name: "Default" });
      expect(variant.status).toBe(201);
      return variant.body.id as string;
    }
    // Store A's product carries a real image URL (Vendor Accounts, Phase 7);
    // Store B's has none, to prove the null case doesn't break anything.
    const productImageUrl = "https://cdn.example.com/products/shirt.jpg";
    const variantA = await createVariant(`Product for Store A ${run}`, productImageUrl);
    const variantB = await createVariant(`Product for Store B ${run}`);
    const variantC = await createVariant(`Product for Store C ${run}`);

    // ---- 3. A multi-vendor order (3 items, one per warehouse) ------------
    const orderRes = await request(server())
      .post("/v1/orders")
      .set("Authorization", auth(ownerToken))
      .send({
        customerId: customer.body.id,
        warehouseId: w1, // unused fallback: every item below carries its own
        items: [
          { variantId: variantA, quantity: 1, price: 1000 },
          { variantId: variantB, quantity: 1, price: 2000 },
          { variantId: variantC, quantity: 1, price: 3000 },
        ],
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;
    const itemIdByVariant = new Map<string, string>(
      (orderRes.body.items as { id: string; variantId: string }[]).map((i) => [i.variantId, i.id]),
    );

    // Route each line to its warehouse — exactly what storefront ingestion
    // already does for a real WCFM order (storefront_vendor_warehouse_routing
    // migration); done here via a direct tenant-bound write instead of
    // through the public create-order API, which does not expose a per-item
    // warehouseId on purpose.
    const routing: [string, string][] = [
      [itemIdByVariant.get(variantA) as string, w1],
      [itemIdByVariant.get(variantB) as string, w2],
      [itemIdByVariant.get(variantC) as string, w3],
    ];
    await getPrismaClient().$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      await Promise.all(
        routing.map(([itemId, warehouseId]) =>
          tx.orderItem.updateMany({ where: { id: itemId, companyId }, data: { warehouseId } }),
        ),
      );
    });

    // ---- 4. Company transitions the order to "processing" ----------------
    const processing = await request(server())
      .post(`/v1/orders/${orderId}/status`)
      .set("Authorization", auth(ownerToken))
      .send({ toStatus: "processing" });
    expect(processing.status).toBe(200);
    expect(processing.body.status).toBe("processing"); // Parent Order status, unaffected by vendor groups

    // ---- 6. Vendor groups exist, one per warehouse, all still "new" ------
    const groupsAfterProcessing = await request(server())
      .get(`/v1/orders/${orderId}/vendor-groups`)
      .set("Authorization", auth(ownerToken));
    expect(groupsAfterProcessing.status).toBe(200);
    const groups = groupsAfterProcessing.body.data as {
      id: string;
      warehouseId: string;
      vendorName: string | null;
      status: string;
      items: { variantId: string }[];
    }[];
    expect(groups).toHaveLength(3);
    expect(groups.every((g) => g.status === "new")).toBe(true); // company's button did NOT touch vendor status
    // Aggregate status (Phase 8): every group is "new" → the aggregate is "new" too.
    expect(groupsAfterProcessing.body.aggregateStatus).toBe("new");
    const groupW1 = groups.find((g) => g.warehouseId === w1)!;
    const groupW2 = groups.find((g) => g.warehouseId === w2)!;
    const groupW3 = groups.find((g) => g.warehouseId === w3)!;
    expect(groupW1.vendorName).toContain(`vendor-a-${run}`);
    expect(groupW2.vendorName).toContain(`vendor-b-${run}`);
    expect(groupW3.vendorName).toBeNull(); // no vendor has joined W3 — valid state, not an error
    expect(groupW1.items.map((i) => i.variantId)).toEqual([variantA]);

    // ---- 6b. Each vendor got exactly one notification, own ids only (Phase 5) ----
    async function myAssignedNotifications(
      token: string,
    ): Promise<{ type: string; body: string; payload: { orderVendorGroupId: string } }[]> {
      const res = await request(server())
        .get("/v1/notifications")
        .set("Authorization", auth(token));
      expect(res.status).toBe(200);
      return (res.body.data as { type: string; body: string; payload: unknown }[])
        .filter((n) => n.type === "order_vendor_group.assigned")
        .map((n) => n as { type: string; body: string; payload: { orderVendorGroupId: string } });
    }
    const vendorANotifications = await myAssignedNotifications(vendorAToken);
    expect(vendorANotifications).toHaveLength(1);
    expect(vendorANotifications[0]?.payload.orderVendorGroupId).toBe(groupW1.id);
    expect(vendorANotifications[0]?.body).not.toContain(variantB);
    expect(vendorANotifications[0]?.body).not.toContain(variantC);

    const vendorBNotifications = await myAssignedNotifications(vendorBToken);
    expect(vendorBNotifications).toHaveLength(1);
    expect(vendorBNotifications[0]?.payload.orderVendorGroupId).toBe(groupW2.id);

    // The owner (not a vendor) never receives this notification type.
    const ownerNotifications = await myAssignedNotifications(ownerToken);
    expect(ownerNotifications).toHaveLength(0);

    // ---- 7. Vendor A sees only their own item, not Vendor B's or W3's ----
    const vendorAList = await request(server())
      .get("/v1/vendor/order-groups")
      .set("Authorization", auth(vendorAToken));
    expect(vendorAList.status).toBe(200);
    expect(vendorAList.body.data).toHaveLength(1);
    const vendorAGroup = vendorAList.body.data[0] as {
      id: string;
      items: { variantId: string; imageUrl: string | null }[];
    };
    expect(vendorAGroup.id).toBe(groupW1.id);
    expect(vendorAGroup.items.map((i) => i.variantId)).toEqual([variantA]);
    expect(JSON.stringify(vendorAList.body)).not.toContain(variantB);
    expect(JSON.stringify(vendorAList.body)).not.toContain(variantC);
    // Product image (Phase 7): flows through from Product.imageUrl, no new
    // image system, no WooCommerce touch.
    expect(vendorAGroup.items[0]?.imageUrl).toBe(productImageUrl);

    const vendorBList = await request(server())
      .get("/v1/vendor/order-groups")
      .set("Authorization", auth(vendorBToken));
    expect(vendorBList.body.data).toHaveLength(1);
    expect(vendorBList.body.data[0].id).toBe(groupW2.id);
    // Store B's product has no image — the field is present but null, not omitted.
    expect(vendorBList.body.data[0].items[0].imageUrl).toBeNull();

    // ---- 8. Vendor A advances new → processing → ready → delivered -------
    async function advance(
      token: string,
      groupId: string,
      toStatus: string,
    ): Promise<request.Response> {
      return request(server())
        .post(`/v1/vendor/order-groups/${groupId}/status`)
        .set("Authorization", auth(token))
        .send({ toStatus });
    }

    // Backward is rejected before any legal move happens — that is the
    // manager's job (step 8b), never the vendor's.
    const backward = await advance(vendorAToken, vendorAGroup.id, "new");
    expect(backward.status).toBe(422);

    const toProcessing = await advance(vendorAToken, vendorAGroup.id, "processing");
    expect(toProcessing.status).toBe(200);
    expect(toProcessing.body.status).toBe("processing");

    const toReady = await advance(vendorAToken, vendorAGroup.id, "ready");
    expect(toReady.status).toBe(200);
    expect(toReady.body.status).toBe("ready");

    const toDelivered = await advance(vendorAToken, vendorAGroup.id, "delivered");
    expect(toDelivered.status).toBe(200);
    expect(toDelivered.body.status).toBe("delivered");

    // Terminal: no further move is legal for the vendor.
    const pastTerminal = await advance(vendorAToken, vendorAGroup.id, "ready");
    expect(pastTerminal.status).toBe(422);

    // ---- 8b. A manager corrects Vendor A, then Vendor B skips ahead ------
    // Vendor A marked delivered by mistake. Only a holder of
    // `orders.vendor_groups.override` (Owner/Manager) can walk that back.
    const overrideUrl = `/v1/orders/${orderId}/vendor-groups/${vendorAGroup.id}/status`;

    const vendorCannotOverride = await request(server())
      .post(overrideUrl)
      .set("Authorization", auth(vendorAToken))
      .send({ toStatus: "processing" });
    expect(vendorCannotOverride.status).toBe(403);

    const rolledBack = await request(server())
      .post(overrideUrl)
      .set("Authorization", auth(ownerToken))
      .send({ toStatus: "processing" });
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body.status).toBe("processing");

    // A no-op override changes nothing and is refused.
    const noop = await request(server())
      .post(overrideUrl)
      .set("Authorization", auth(ownerToken))
      .send({ toStatus: "processing" });
    expect(noop.status).toBe(422);

    // Back to delivered so the tracking assertions below read as before.
    const reDelivered = await advance(vendorAToken, vendorAGroup.id, "delivered");
    expect(reDelivered.status).toBe(200);

    // Vendor B packed and handed over in one go: new → delivered directly,
    // then back to "new" via the manager so step 9's aggregate is unchanged.
    const bSkipped = await advance(vendorBToken, groupW2.id, "delivered");
    expect(bSkipped.status).toBe(200);
    expect(bSkipped.body.status).toBe("delivered");

    const bReset = await request(server())
      .post(`/v1/orders/${orderId}/vendor-groups/${groupW2.id}/status`)
      .set("Authorization", auth(ownerToken))
      .send({ toStatus: "new" });
    expect(bReset.status).toBe(200);
    expect(bReset.body.status).toBe("new");

    // ---- 9. Company tracking reflects each vendor's real status ----------
    const finalGroups = await request(server())
      .get(`/v1/orders/${orderId}/vendor-groups`)
      .set("Authorization", auth(ownerToken));
    const finalByWarehouse = new Map(
      (finalGroups.body.data as { warehouseId: string; status: string }[]).map((g) => [
        g.warehouseId,
        g.status,
      ]),
    );
    expect(finalByWarehouse.get(w1)).toBe("delivered"); // Vendor A finished
    expect(finalByWarehouse.get(w2)).toBe("new"); // Vendor B never touched it
    expect(finalByWarehouse.get(w3)).toBe("new"); // no vendor at all yet
    // Aggregate status (Phase 8): Vendor A delivered, but W2/W3 are still
    // "new" — the whole order reads as "new", the least-advanced group,
    // never "delivered" just because one vendor finished. Parent Order's own
    // status is completely untouched by this (still "processing" above).
    expect(finalGroups.body.aggregateStatus).toBe("new");
    // "Last updated" is exposed per group (Phase 6) — reuses updatedAt, no new column.
    const finalGroupW1 = (
      finalGroups.body.data as { warehouseId: string; updatedAt: string }[]
    ).find((g) => g.warehouseId === w1);
    expect(Number.isNaN(new Date(finalGroupW1?.updatedAt ?? "").getTime())).toBe(false);

    // ---- 9b. Audit trail review (Phase 6): the company can see the vendor's
    // full history via the SAME activity log/endpoint it already had ------
    const activity = await request(server())
      .get(`/v1/orders/${orderId}/activity`)
      .set("Authorization", auth(ownerToken));
    expect(activity.status).toBe(200);
    const vendorActivity = (
      activity.body.data as { kind: string; fromValue: string; toValue: string; note: string }[]
    ).filter((a) => a.kind === "vendor_status_changed");
    // Newest first, one row per transition — a manager's correction is
    // recorded in exactly the same log as the vendor's own move, so the
    // history reads as one story rather than two.
    expect(vendorActivity.map((a) => `${a.fromValue}->${a.toValue}`)).toEqual([
      "delivered->new", // manager reset Store B (8b)
      "new->delivered", // Vendor B skipped every state at once (8b)
      "processing->delivered", // Vendor A re-finished after the rollback (8b)
      "delivered->processing", // manager walked Vendor A back (8b)
      "ready->delivered",
      "processing->ready",
      "new->processing",
    ]);
    // Each row names its own warehouse, whoever moved it.
    expect(vendorActivity.map((a) => a.note)).toEqual([
      "Store B",
      "Store B",
      "Store A",
      "Store A",
      "Store A",
      "Store A",
      "Store A",
    ]);

    // ---- 10. Tampering with another vendor's groupId is rejected ---------
    const crossVendor = await advance(vendorBToken, vendorAGroup.id, "processing");
    expect(crossVendor.status).toBe(404); // never leaks that the group exists

    const crossVendorOtherWay = await advance(vendorAToken, groupW2.id, "processing");
    expect(crossVendorOtherWay.status).toBe(404);

    // A caller with no vendor membership at all (the owner) gets an empty
    // list from the vendor surface, not an error and not everyone's data.
    const ownerAsVendor = await request(server())
      .get("/v1/vendor/order-groups")
      .set("Authorization", auth(ownerToken));
    expect(ownerAsVendor.status).toBe(200);
    expect(ownerAsVendor.body.data).toEqual([]);

    // ---- 11. A product moves from Vendor A to Vendor B (2026-12-23) -------
    const itemA = itemIdByVariant.get(variantA) as string;
    const itemC = itemIdByVariant.get(variantC) as string;
    const transfer = (token: string, itemId: string, body: object): request.Test =>
      request(server())
        .post(`/v1/orders/${orderId}/items/${itemId}/transfer`)
        .set("Authorization", auth(token))
        .send(body);

    expect((await transfer(vendorAToken, itemA, { toWarehouseId: w2 })).status).toBe(403);
    // Vendor B is never owed a guessed price.
    expect((await transfer(ownerToken, itemA, { toWarehouseId: w2 })).status).toBe(422);

    const options = await request(server())
      .get(`/v1/orders/${orderId}/items/${itemA}/transfer-options`)
      .set("Authorization", auth(ownerToken));
    expect(options.status).toBe(200);
    expect(options.body.targets).toContainEqual({
      warehouseId: w2,
      name: "Store B",
      isVendor: true,
      hasAccount: true,
    });

    const moved = await transfer(ownerToken, itemA, {
      toWarehouseId: w2,
      unitCostMinor: 700,
      reason: "out of stock",
    });
    expect(moved.status).toBe(200);
    expect(moved.body.data).toContainEqual({
      orderItemId: itemA,
      imageUrl: productImageUrl,
      warehouseId: w2,
      warehouseName: "Store B",
      isVendor: true,
      vendorStatus: "new",
    });

    // The held stock followed it, to a warehouse that never stocked it.
    const stock = await getPrismaClient().$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return {
        held: await tx.stockReservation.findMany({
          where: { orderId, variantId: variantA, status: "active" },
          select: { warehouseId: true },
        }),
        levels: await tx.inventoryStock.findMany({
          where: { variantId: variantA },
          select: { warehouseId: true, committed: true },
        }),
      };
    });
    expect(stock.held).toEqual([{ warehouseId: w2 }]);
    expect(stock.levels).toHaveLength(2);
    expect(stock.levels).toContainEqual({ warehouseId: w1, committed: 0n });
    expect(stock.levels).toContainEqual({ warehouseId: w2, committed: 1n });

    // Vendor A no longer sees the order; Vendor B sees it at their own price.
    const listFor = async (token: string): Promise<{ items: object[] }[]> =>
      (await request(server()).get("/v1/vendor/order-groups").set("Authorization", auth(token)))
        .body.data;
    expect(await listFor(vendorAToken)).toEqual([]);
    expect((await listFor(vendorBToken))[0]?.items).toContainEqual(
      expect.objectContaining({ variantId: variantA, price: 700, needsPricing: false }),
    );

    const typesFor = async (token: string): Promise<string[]> =>
      (
        await request(server()).get("/v1/notifications").set("Authorization", auth(token))
      ).body.data.map((n: { type: string }) => n.type);
    expect(await typesFor(vendorAToken)).toContain("order_vendor_group.unassigned");
    expect(
      (await typesFor(vendorBToken)).filter((n) => n === "order_vendor_group.assigned"),
    ).toHaveLength(2);

    // ---- 12. Shipping locks it; completing owes Vendor B the new price ----
    for (const toStatus of ["ready", "shipped"]) {
      const res = await request(server())
        .post(`/v1/orders/${orderId}/status`)
        .set("Authorization", auth(ownerToken))
        .send({ toStatus });
      expect(res.status).toBe(200);
    }
    const locked = await transfer(ownerToken, itemC, { toWarehouseId: w2, unitCostMinor: 1 });
    expect(locked.status).toBe(422);

    // Both reports cost the moved line at its own price before any ledger row
    // exists, and see a manual order's vendor (kept on the order, not the line).
    const manual = await request(server())
      .post("/v1/orders")
      .set("Authorization", auth(ownerToken))
      .send({
        customerId: customer.body.id,
        warehouseId: w1,
        items: [{ variantId: variantC, quantity: 1, price: 3000 }],
      });
    expect(manual.status).toBe(201);
    for (const toStatus of ["processing", "ready"]) {
      const res = await request(server())
        .post(`/v1/orders/${manual.body.id}/status`)
        .set("Authorization", auth(ownerToken))
        .send({ toStatus });
      expect(res.status).toBe(200);
    }
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const pnl = await request(server())
      .get("/v1/finance/reports/pnl")
      .query({ dateFrom: from, dateTo: to })
      .set("Authorization", auth(ownerToken));
    const profitability = await request(server())
      .get("/v1/analytics/profitability")
      .query({ from, to })
      .set("Authorization", auth(ownerToken));
    expect([pnl.status, profitability.status]).toEqual([200, 200]);
    for (const report of [pnl, profitability]) {
      const text = JSON.stringify(report.body);
      expect(text).toContain('"vendorDuesMinor":700');
      // Vendor B's own line, and the manual order's: neither product is priced.
      expect(text).toContain('"unpricedVendorLines":2');
    }

    for (const toStatus of ["delivered", "completed"]) {
      const res = await request(server())
        .post(`/v1/orders/${orderId}/status`)
        .set("Authorization", auth(ownerToken))
        .send({ toStatus });
      expect(res.status).toBe(200);
    }
    const ledger = await getPrismaClient().$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return tx.vendorLedgerEntry.findMany({
        where: { orderItemId: itemA },
        select: { warehouseId: true, amountMinor: true, needsPricing: true },
      });
    });
    expect(ledger).toEqual([{ warehouseId: w2, amountMinor: 700n, needsPricing: false }]);
  });
});
