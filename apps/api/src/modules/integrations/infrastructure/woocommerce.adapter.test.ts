import { describe, expect, it } from "vitest";
import { StorefrontPayloadMappingError } from "../domain/storefront.errors";
import { WooCommerceAdapter } from "./woocommerce.adapter";

const adapter = new WooCommerceAdapter();

function baseOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4321,
    status: "processing",
    currency: "EGP",
    date_created_gmt: "2026-08-08T10:00:00",
    customer_note: "Please gift-wrap",
    billing: {
      first_name: "أحمد",
      last_name: "محمد",
      phone: "01001234567",
      email: "ahmed@example.com",
    },
    shipping: { first_name: "أحمد", last_name: "محمد" },
    line_items: [{ sku: "SKU-001", quantity: 2, total: "300.00", price: "150.00" }],
    ...overrides,
  };
}

function baseProduct(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 987,
    type: "simple",
    status: "publish",
    name: "قميص قطن",
    description: "<p>Cotton shirt</p>",
    sku: "SKU-001",
    price: "150.00",
    regular_price: "180.00",
    manage_stock: true,
    stock_quantity: 42,
    ...overrides,
  };
}

describe("WooCommerceAdapter.parseOrder — vendor id (multi-vendor discovery, 2026-08-10)", () => {
  it("extracts _vendor_id from a line item's meta_data when present", () => {
    const order = baseOrder({
      line_items: [
        {
          sku: "SKU-001",
          quantity: 1,
          total: "150.00",
          meta_data: [
            { id: 1, key: "📝 تفاصيل الطلب الخاص", value: "رانيا" },
            {
              id: 2,
              key: "_vendor_id",
              value: "1527",
              display_key: "محل",
              display_value: "The House Of RoRo",
            },
          ],
        },
      ],
    });
    expect(adapter.parseOrder(order).items[0]?.vendorExternalId).toBe("1527");
  });

  it("leaves vendorExternalId undefined when a line has no _vendor_id meta — real WooCommerce data confirmed at least one such gap", () => {
    const order = baseOrder({
      line_items: [{ sku: "SKU-001", quantity: 1, total: "150.00", meta_data: [] }],
    });
    expect(adapter.parseOrder(order).items[0]?.vendorExternalId).toBeUndefined();
  });

  it("leaves vendorExternalId undefined when the line has no meta_data at all — never throws for it", () => {
    const order = baseOrder({
      line_items: [{ sku: "SKU-001", quantity: 1, total: "150.00" }],
    });
    expect(() => adapter.parseOrder(order)).not.toThrow();
    expect(adapter.parseOrder(order).items[0]?.vendorExternalId).toBeUndefined();
  });

  it("maps each line's own vendor independently in a real multi-vendor order", () => {
    const order = baseOrder({
      line_items: [
        {
          sku: "SKU-A",
          quantity: 1,
          total: "100.00",
          meta_data: [{ id: 1, key: "_vendor_id", value: "1223", display_value: "maurice" }],
        },
        {
          sku: "SKU-B",
          quantity: 1,
          total: "50.00",
          meta_data: [{ id: 2, key: "_vendor_id", value: "37", display_value: "Crazy Shop" }],
        },
      ],
    });
    const items = adapter.parseOrder(order).items;
    expect(items[0]).toMatchObject({ sku: "SKU-A", vendorExternalId: "1223" });
    expect(items[1]).toMatchObject({ sku: "SKU-B", vendorExternalId: "37" });
  });
});

describe("WooCommerceAdapter.parseOrder", () => {
  it("maps a valid WooCommerce order to the normalized contract", () => {
    const result = adapter.parseOrder(baseOrder());
    expect(result).toEqual({
      externalId: "4321",
      placedAt: "2026-08-08T10:00:00.000Z",
      customer: {
        name: "أحمد محمد",
        // The buyer, kept apart from any gift recipient (2026-09-13).
        billingName: "أحمد محمد",
        phone: "+201001234567",
        email: "ahmed@example.com",
      },
      items: [{ sku: "SKU-001", quantity: 2, unitPriceMinor: 15000 }],
      currency: "EGP",
      notes: "Please gift-wrap",
      paidOnline: false,
      status: "processing",
    });
  });

  it("captures the order's own status verbatim, defaulting only if it's missing/malformed", () => {
    expect(adapter.parseOrder(baseOrder({ status: "cancelled" })).status).toBe("cancelled");
    expect(adapter.parseOrder(baseOrder({ status: "failed" })).status).toBe("failed");
    expect(adapter.parseOrder(baseOrder({ status: undefined })).status).toBe("processing");
  });

  // 2026-10-14: a line with no sku used to reject the whole order. It now
  // gets a synthesized sku so ingestion can invent a placeholder variant.
  it("synthesizes a sku from the variation, then product, id when a line has none", () => {
    const withVariation = adapter.parseOrder(
      baseOrder({
        line_items: [
          { quantity: 1, total: "100.00", name: "Mug", product_id: 11, variation_id: 22 },
        ],
      }),
    );
    expect(withVariation.items[0]).toMatchObject({
      sku: "WOO-22",
      name: "Mug",
      skuSynthesized: true,
    });

    const withProduct = adapter.parseOrder(
      baseOrder({ line_items: [{ quantity: 1, total: "100.00", name: "Mug", product_id: 11 }] }),
    );
    expect(withProduct.items[0]?.sku).toBe("WOO-11");
  });

  it("still accepts a line that carries no ids at all, keyed by its position", () => {
    const order = adapter.parseOrder(baseOrder({ line_items: [{ quantity: 1, total: "100.00" }] }));
    expect(order.items[0]?.skuSynthesized).toBe(true);
    expect(order.items[0]?.sku).toMatch(/^WOO-ORDER-.+-L1$/);
  });

  it("carries the storefront's own product name on the line, and a real sku untouched", () => {
    const line = adapter.parseOrder(
      baseOrder({ line_items: [{ sku: "SKU-9", name: "Lamp", quantity: 1, total: "50.00" }] }),
    ).items[0];
    expect(line).toMatchObject({ sku: "SKU-9", name: "Lamp" });
    expect(line?.skuSynthesized).toBeUndefined();
  });

  it("throws a clear error when both billing and shipping name are missing", () => {
    const order = baseOrder({ billing: { phone: "01001234567" }, shipping: {} });
    expect(() => adapter.parseOrder(order)).toThrow(/name is missing/);
  });

  /**
   * Order #31638 (2026-09-11) was lost to a number typed exactly like this —
   * correct, just missing its `+`. Every spelling below is one a real
   * checkout field produces, and each used to be passed through untouched
   * and then rejected by the customers module.
   */
  it.each([
    ["a bare international number missing its +", "201001234567"],
    ["an international number with the 00 access code", "00201001234567"],
    ["a local number with spaces", "0100 123 4567"],
    ["a local number with dashes", "0100-123-4567"],
    ["a local number in parentheses", "(0100) 123-4567"],
    ["a national number without its trunk 0", "1001234567"],
    ["Arabic-Indic digits", "٠١٠٠١٢٣٤٥٦٧"],
    ["Extended Arabic-Indic digits", "۰۱۰۰۱۲۳۴۵۶۷"],
  ])("normalizes %s to E.164", (_label, typed) => {
    const order = baseOrder({ billing: { phone: typed } });
    const customer = adapter.parseOrder(order).customer;
    expect(customer.phone).toBe("+201001234567");
    expect(customer.phonePlaceholder).toBeUndefined();
  });

  it("falls back to shipping.phone when billing.phone is absent", () => {
    const order = baseOrder({
      billing: { first_name: "أحمد", last_name: "محمد" },
      shipping: { phone: "01009998888" },
    });
    const customer = adapter.parseOrder(order).customer;
    expect(customer.phone).toBe("+201009998888");
    expect(customer.phonePlaceholder).toBeUndefined();
  });

  it("normalizes a local Egyptian mobile number (01xxxxxxxxx) to +20", () => {
    const order = baseOrder({ billing: { phone: "01234567890" } });
    expect(adapter.parseOrder(order).customer.phone).toBe("+201234567890");
  });

  it("leaves an already-international phone number unchanged", () => {
    const order = baseOrder({ billing: { phone: "+201001234567" } });
    expect(adapter.parseOrder(order).customer.phone).toBe("+201001234567");
  });

  it("reads 0044… as the international access code, not a local number", () => {
    const order = baseOrder({ billing: { phone: "0044123456789" } });
    expect(adapter.parseOrder(order).customer.phone).toBe("+44123456789");
  });

  /**
   * The 2026-09-12 policy call: never reject an order over its phone. These
   * two cases used to throw, which rejected the whole webhook and lost a real
   * order. They now yield a placeholder and a flag for the caller to audit.
   */
  it.each([
    ["is missing entirely", undefined],
    ["is blank", "   "],
    ["is too short to be a phone number", "123"],
    ["is not a number at all", "لا يوجد"],
  ])("still produces an order when the phone %s", (_label, typed) => {
    const billing =
      typed === undefined
        ? { first_name: "أحمد", last_name: "محمد" }
        : { first_name: "أحمد", last_name: "محمد", phone: typed };
    const order = baseOrder({ billing, shipping: {} });
    const customer = adapter.parseOrder(order).customer;
    expect(customer.phonePlaceholder).toBe(true);
    // Reserved +999 country code — can never collide with a real number.
    expect(customer.phone).toBe("+9990000004321");
  });

  it("derives the placeholder from the order id, so a redelivery is the same customer", () => {
    const first = adapter.parseOrder(baseOrder({ billing: { first_name: "أ", last_name: "م" } }));
    const again = adapter.parseOrder(baseOrder({ billing: { first_name: "أ", last_name: "م" } }));
    expect(first.customer.phone).toBe(again.customer.phone);
  });

  /**
   * 2026-09-13. On a gift order the billing name is the BUYER and the shipping
   * name is the RECIPIENT. They are kept apart so the customer record is named
   * after the buyer while the order ships to — and names — the recipient.
   */
  it("keeps the buyer (billing) and the recipient (shipping) apart", () => {
    const order = baseOrder({
      shipping: { first_name: "منى", last_name: "حسن", address_1: "9 شارع المعادي" },
    });
    const customer = adapter.parseOrder(order).customer;
    expect(customer.name).toBe("أحمد محمد");
    expect(customer.billingName).toBe("أحمد محمد");
    expect(customer.address?.line).toBe("9 شارع المعادي");
    expect(customer.address?.recipientName).toBe("منى حسن");
  });

  it("falls back to the billing name for the recipient when shipping has none", () => {
    const order = baseOrder({
      billing: {
        first_name: "أحمد",
        last_name: "محمد",
        phone: "01001234567",
        address_1: "12 شارع النيل",
      },
      shipping: {},
    });
    expect(adapter.parseOrder(order).customer.address?.recipientName).toBe("أحمد محمد");
  });

  it("maps multiple line items", () => {
    const order = baseOrder({
      line_items: [
        { sku: "SKU-001", quantity: 2, total: "300.00" },
        { sku: "SKU-002", quantity: 1, total: "50.00" },
      ],
    });
    expect(adapter.parseOrder(order).items).toEqual([
      { sku: "SKU-001", quantity: 2, unitPriceMinor: 15000 },
      { sku: "SKU-002", quantity: 1, unitPriceMinor: 5000 },
    ]);
  });

  it("derives the per-unit price from the post-discount line total, not the list price", () => {
    // 2 units, list price 150 each (300 total), but a 10% line discount brings
    // the WooCommerce `total` down to 270 — the effective unit price is 135.
    const order = baseOrder({
      line_items: [{ sku: "SKU-001", quantity: 2, price: "150.00", total: "270.00" }],
    });
    expect(adapter.parseOrder(order).items).toEqual([
      { sku: "SKU-001", quantity: 2, unitPriceMinor: 13500 },
    ]);
  });

  it("falls back to subtotal when total is absent", () => {
    const order = baseOrder({
      line_items: [{ sku: "SKU-001", quantity: 1, subtotal: "99.00" }],
    });
    expect(adapter.parseOrder(order).items[0]).toEqual({
      sku: "SKU-001",
      quantity: 1,
      unitPriceMinor: 9900,
    });
  });

  it("accepts every WooCommerce order status without special-casing it", () => {
    for (const status of [
      "pending",
      "processing",
      "on-hold",
      "completed",
      "cancelled",
      "refunded",
    ]) {
      expect(() => adapter.parseOrder(baseOrder({ status }))).not.toThrow();
    }
  });

  it("throws on a non-object payload", () => {
    expect(() => adapter.parseOrder("nope")).toThrow(StorefrontPayloadMappingError);
    expect(() => adapter.parseOrder(null)).toThrow(StorefrontPayloadMappingError);
    expect(() => adapter.parseOrder([1, 2, 3])).toThrow(StorefrontPayloadMappingError);
  });

  it("throws when line_items is empty", () => {
    expect(() => adapter.parseOrder(baseOrder({ line_items: [] }))).toThrow(/line_items/);
  });

  it("throws when the order has no id", () => {
    const order = baseOrder();
    delete order["id"];
    expect(() => adapter.parseOrder(order)).toThrow(/id/);
  });

  it("reports paidOnline: true only when date_paid is set", () => {
    expect(adapter.parseOrder(baseOrder({ date_paid: "2026-08-08T10:05:00" })).paidOnline).toBe(
      true,
    );
    expect(adapter.parseOrder(baseOrder({ date_paid: null })).paidOnline).toBe(false);
    expect(adapter.parseOrder(baseOrder()).paidOnline).toBe(false);
  });

  it("maps shipping_total to shippingFeeMinor, omitting it when zero/absent", () => {
    expect(adapter.parseOrder(baseOrder({ shipping_total: "80.00" })).shippingFeeMinor).toBe(8000);
    expect(
      adapter.parseOrder(baseOrder({ shipping_total: "0.00" })).shippingFeeMinor,
    ).toBeUndefined();
    expect(adapter.parseOrder(baseOrder()).shippingFeeMinor).toBeUndefined();
  });

  it("extracts the gift-wrap fee_line by its 'تغليف' name prefix, ignoring other fees", () => {
    const order = baseOrder({
      fee_lines: [
        { name: "Payment gateway fee", total: "10.00" },
        { name: "تغليف هدية (فاخر)", total: "200.00" },
      ],
    });
    expect(adapter.parseOrder(order).giftWrap).toEqual({ feeMinor: 20000, type: "فاخر" });
    expect(adapter.parseOrder(baseOrder()).giftWrap).toBeUndefined();
    expect(adapter.parseOrder(baseOrder({ fee_lines: [] })).giftWrap).toBeUndefined();
  });

  it("builds the delivery address from shipping first, falling back to billing", () => {
    const shippingFirst = adapter.parseOrder(
      baseOrder({
        shipping: { first_name: "أحمد", last_name: "محمد", address_1: "12 Nile St" },
        meta_data: [
          { key: "_shipping_governorate", value: "القاهرة" },
          { key: "_shipping_area", value: "المعادي" },
          { key: "_billing_governorate", value: "الجيزة" },
        ],
      }),
    ).customer.address;
    expect(shippingFirst).toEqual({
      line: "12 Nile St",
      city: "المعادي",
      state: "القاهرة",
      recipientName: "أحمد محمد",
    });

    const billingFallback = adapter.parseOrder(
      baseOrder({
        billing: {
          first_name: "أحمد",
          last_name: "محمد",
          phone: "01001234567",
          email: "ahmed@example.com",
          address_1: "5 Tahrir St",
        },
        meta_data: [{ key: "_billing_governorate", value: "الجيزة" }],
      }),
    ).customer.address;
    // The address came from billing, but shipping still names the recipient.
    expect(billingFallback).toEqual({
      line: "5 Tahrir St",
      state: "الجيزة",
      recipientName: "أحمد محمد",
    });

    expect(adapter.parseOrder(baseOrder()).customer.address).toBeUndefined();
  });
});

describe("WooCommerceAdapter.parseProduct", () => {
  it("maps a valid simple WooCommerce product to the normalized contract", () => {
    expect(adapter.parseProduct(baseProduct())).toEqual({
      externalId: "987",
      name: "قميص قطن",
      description: "<p>Cotton shirt</p>",
      sku: "SKU-001",
      priceMinor: 15000,
      stockQuantity: 42,
      active: true,
    });
  });

  // This is the failure that auto-disabled the product webhook on 29 Sept.
  it("synthesizes WOO-<id> instead of failing when the product has no sku", () => {
    const parsed = adapter.parseProduct(baseProduct({ sku: "" }));
    expect(parsed.sku).toMatch(/^WOO-\d+$/);
    expect(parsed.skuSynthesized).toBe(true);
  });

  it("falls back to regular_price when price is empty", () => {
    const product = baseProduct({ price: "" });
    expect(adapter.parseProduct(product).priceMinor).toBe(18000);
  });

  it("syncs a product with no price at zero rather than failing", () => {
    const product = baseProduct({ price: "", regular_price: "" });
    expect(adapter.parseProduct(product).priceMinor).toBe(0);
  });

  it("maps stock_quantity for a managed-stock product", () => {
    expect(adapter.parseProduct(baseProduct({ stock_quantity: 7 })).stockQuantity).toBe(7);
  });

  it("leaves stockQuantity undefined when stock is not managed (manage_stock=false) — the product still syncs", () => {
    const product = baseProduct({ manage_stock: false, stock_quantity: null });
    expect(adapter.parseProduct(product).stockQuantity).toBeUndefined();
  });

  it("reports no stock figure when stock is managed but stock_quantity is null", () => {
    const product = baseProduct({ manage_stock: true, stock_quantity: null });
    expect(adapter.parseProduct(product).stockQuantity).toBeUndefined();
  });

  it("maps status=publish to active=true and any other status to active=false", () => {
    expect(adapter.parseProduct(baseProduct({ status: "publish" })).active).toBe(true);
    expect(adapter.parseProduct(baseProduct({ status: "draft" })).active).toBe(false);
  });

  it("syncs a variable product as one entry with no stock figure instead of failing", () => {
    const parsed = adapter.parseProduct(
      baseProduct({ type: "variable", manage_stock: true, stock_quantity: 5 }),
    );
    expect(parsed.priceMinor).toBeGreaterThanOrEqual(0);
    expect(parsed.stockQuantity).toBeUndefined();
  });

  it("throws on a non-object payload", () => {
    expect(() => adapter.parseProduct(42)).toThrow(StorefrontPayloadMappingError);
    expect(() => adapter.parseProduct(undefined)).toThrow(StorefrontPayloadMappingError);
  });

  it("throws when the product has no id", () => {
    const product = baseProduct();
    delete product["id"];
    expect(() => adapter.parseProduct(product)).toThrow(/id/);
  });

  it("extracts _vendor_id from the product's own meta_data when present (trusted post_author, injected by the CRM WPCode snippet)", () => {
    const product = baseProduct({
      meta_data: [{ id: 1, key: "_vendor_id", value: "1527" }],
    });
    expect(adapter.parseProduct(product).vendorExternalId).toBe("1527");
  });

  it("leaves vendorExternalId undefined when the product has no _vendor_id meta", () => {
    expect(adapter.parseProduct(baseProduct()).vendorExternalId).toBeUndefined();
  });

  it("extracts imageUrl from the first entry of images[]", () => {
    const product = baseProduct({
      images: [{ id: 1, src: "https://cadeauegypt.com/wp-content/uploads/mug.jpg" }],
    });
    expect(adapter.parseProduct(product).imageUrl).toBe(
      "https://cadeauegypt.com/wp-content/uploads/mug.jpg",
    );
  });

  it("leaves imageUrl undefined when images is empty or missing", () => {
    expect(adapter.parseProduct(baseProduct({ images: [] })).imageUrl).toBeUndefined();
    expect(adapter.parseProduct(baseProduct()).imageUrl).toBeUndefined();
  });
});

describe("WooCommerceAdapter.isDeletedResource", () => {
  const adapter = new WooCommerceAdapter();
  const gone = (code: string, status = 404) => ({ code, message: "Invalid ID.", data: { status } });

  it.each(["woocommerce_rest_shop_order_invalid_id", "woocommerce_rest_product_invalid_id"])(
    "recognises %s",
    (code) => {
      expect(adapter.isDeletedResource(gone(code))).toBe(true);
    },
  );

  it.each([
    ["a real order", { id: 5, status: "processing" }],
    ["a permission error", gone("woocommerce_rest_cannot_view", 401)],
    ["an invalid-id code that is not a 404", gone("woocommerce_rest_product_invalid_id", 400)],
    ["a payload that has an id", { id: 5, ...gone("woocommerce_rest_product_invalid_id") }],
    ["an empty body", {}],
    ["null", null],
  ])("does not swallow %s", (_label, raw) => {
    expect(adapter.isDeletedResource(raw)).toBe(false);
  });
});

describe("WooCommerceAdapter.parseOrder — what the shopper chose (2026-12-27)", () => {
  const lineWith = (meta_data: unknown) =>
    adapter.parseOrder(
      baseOrder({ line_items: [{ sku: "SKU-001", quantity: 1, total: "150.00", meta_data }] }),
    ).items[0];

  it("keeps the shopper's own text and choices, and drops the plugin's internal keys", () => {
    const line = lineWith([
      {
        key: "📝 تفاصيل الطلب الخاص",
        value: "اكتبوا رانيا & عمر",
        display_key: "📝 تفاصيل الطلب الخاص",
        display_value: "<p>اكتبوا رانيا &amp; عمر</p>",
      },
      {
        key: "نوع-التغليف",
        value: "luxury",
        display_key: "نوع التغليف",
        display_value: "تغليف فاخر",
      },
      { key: "_vendor_id", value: "1527", display_key: "محل", display_value: "A Store" },
    ]);
    expect(line?.options).toEqual([
      { label: "📝 تفاصيل الطلب الخاص", value: "اكتبوا رانيا & عمر" },
      { label: "نوع التغليف", value: "تغليف فاخر" },
    ]);
  });

  it("leaves options out when there is nothing readable, and never fails the order", () => {
    expect(lineWith([]) ?? {}).not.toHaveProperty("options");
    const junk = [null, { key: "x", value: { a: 1 } }, { key: "y", value: " " }];
    expect(lineWith(junk) ?? {}).not.toHaveProperty("options");
  });

  it("cuts an absurdly long text instead of storing it whole", () => {
    expect(lineWith([{ key: "note", value: "a".repeat(5000) }])?.options?.[0]?.value).toHaveLength(
      2000,
    );
  });

  const phoneFor = (shippingPhone: string) =>
    adapter.parseOrder(
      baseOrder({
        shipping: { first_name: "منى", address_1: "5 Tahrir St", phone: shippingPhone },
      }),
    ).customer.address?.recipientPhone;

  it("keeps the recipient's phone only when it is not the buyer's", () => {
    expect(phoneFor("01112223334")).toBe("+201112223334");
    expect(phoneFor("+20 100 123 4567")).toBeUndefined();
    expect(phoneFor("")).toBeUndefined();
    // Unusual, but still what staff would have to dial.
    expect(phoneFor("0223456789")).toBe("0223456789");
  });

  it("reads the gift-wrap type out of the fee name", () => {
    const wrap = (name: string) =>
      adapter.parseOrder(baseOrder({ fee_lines: [{ name, total: "200.00" }] })).giftWrap;
    expect(wrap("تغليف هدية (فاخر)")).toEqual({ feeMinor: 20000, type: "فاخر" });
    expect(wrap("تغليف هدية")).toEqual({ feeMinor: 20000 });
  });
});

describe("WooCommerceAdapter.parseOrder — coupons (2026-12-28)", () => {
  it("reads code and saving, and drops what it cannot read", () => {
    const order = baseOrder({
      coupon_lines: [
        { code: "blackfri20", discount: "273.40" },
        { code: "", discount: "5" },
        { code: "bad", discount: "x" },
        null,
      ],
    });
    expect(adapter.parseOrder(order).coupons).toEqual([
      { code: "blackfri20", discountMinor: 27340 },
    ]);
    expect(adapter.parseOrder(baseOrder())).not.toHaveProperty("coupons");
  });
});
