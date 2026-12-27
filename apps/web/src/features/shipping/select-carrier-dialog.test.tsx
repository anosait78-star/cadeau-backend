import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/i18n-provider";
import { SelectCarrierDialog } from "./select-carrier-dialog";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderDialog(onCreated: (shipment: unknown) => void) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <SelectCarrierDialog
          open
          onOpenChange={() => {}}
          orderId="order-1"
          customerId="cust-1"
          onCreated={onCreated}
        />
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe("SelectCarrierDialog — Bosta fields (moved from the customer/order forms)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  /** What `GET /customers/cust-1` reports — a test sets this to cover the prefill. */
  let customerAddresses: unknown[];
  /** What `GET /orders/order-1` reports as the order's delivery snapshot; null = no snapshot. */
  let orderDelivery: unknown;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("cadeau.locale", "en");
    customerAddresses = [];
    orderDelivery = null;
    fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/shipping/carriers")) {
        return Promise.resolve(
          json(200, {
            data: [
              { key: "manual", connected: true, pickupLocationWarning: false, connectedAt: null },
              {
                key: "bosta",
                connected: true,
                pickupLocationWarning: false,
                connectedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
        );
      }
      if (url.includes("/shipping/bosta/cities/") && url.includes("/districts")) {
        return Promise.resolve(
          json(200, {
            data: [
              {
                districtId: "d1",
                districtName: "1st Settlement",
                districtNameAr: null,
                zoneId: "z1",
                zoneName: "New Cairo",
                zoneNameAr: null,
              },
            ],
          }),
        );
      }
      if (url.endsWith("/shipping/bosta/cities")) {
        return Promise.resolve(json(200, { data: [{ id: "c1", name: "Cairo", nameAr: null }] }));
      }
      if (url.match(/\/orders\/order-1$/) && method === "GET") {
        // No route → the order read fails → the dialog falls back to the
        // customer's saved address. `orderDelivery === null` keeps that path
        // for every test that predates delivery snapshots.
        if (orderDelivery === null) return Promise.resolve(json(404, {}));
        return Promise.resolve(json(200, { id: "order-1", delivery: orderDelivery }));
      }
      if (url.match(/\/customers\/cust-1$/) && method === "GET") {
        return Promise.resolve(
          json(200, {
            id: "cust-1",
            name: "Naruto Uzumaki",
            phone: "+201065685435",
            email: null,
            notes: null,
            active: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            ordersCount: 0,
            totalSpent: 0,
            lastOrderAt: null,
            addresses: customerAddresses,
          }),
        );
      }
      if (url.endsWith("/shipping/shipments") && method === "POST") {
        return Promise.resolve(
          json(201, {
            id: "s1",
            orderId: "order-1",
            carrier: "bosta",
            trackingNumber: "TRACK-1",
            status: "created",
            fee: 0,
            waybillIssued: false,
            deliveredAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
      }
      return Promise.resolve(json(404, { error: { code: "NOT_FOUND", statusCode: 404 } }));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reveals city/district/notes/goods-value only once Bosta is chosen, cascading city -> district", async () => {
    const user = userEvent.setup();
    renderDialog(() => {});

    expect(screen.queryByLabelText("Governorate")).not.toBeInTheDocument();

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    const citySelect = await screen.findByLabelText("Governorate");
    expect(screen.getByLabelText("District")).toBeDisabled();
    expect(screen.getByLabelText("Goods value (optional)")).toBeInTheDocument();
    expect(screen.getByLabelText("Notes")).toBeInTheDocument();

    await user.click(citySelect);
    await user.click(await screen.findByRole("option", { name: "Cairo" }));

    const districtSelect = await screen.findByLabelText("District");
    await waitFor(() => expect(districtSelect).not.toBeDisabled());
    await user.click(districtSelect);
    expect(await screen.findByRole("option", { name: "1st Settlement" })).toBeInTheDocument();
  });

  it("keeps Continue disabled for Bosta until city, district and address are all filled", async () => {
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    const continueButton = screen.getByRole("button", { name: "Continue" });
    expect(continueButton).toBeDisabled();

    const citySelect = await screen.findByLabelText("Governorate");
    await user.click(citySelect);
    await user.click(await screen.findByRole("option", { name: "Cairo" }));
    expect(continueButton).toBeDisabled();

    const districtSelect = await screen.findByLabelText("District");
    await user.click(districtSelect);
    await user.click(await screen.findByRole("option", { name: "1st Settlement" }));
    // The recipient's first name is prefilled from the customer (async) and
    // is required for Bosta, same as city/district.
    await waitFor(() => expect(screen.getByLabelText("First name")).toHaveValue("Naruto"));

    // This customer has no saved address, so the address field stays empty and
    // still gates Continue — the destination now lives on this form, not on
    // the customer record.
    expect(continueButton).toBeDisabled();
    await user.type(screen.getByLabelText("Address"), "12 Nile street");
    expect(continueButton).not.toBeDisabled();
  });

  it("prefills the address from the customer's saved default address", async () => {
    customerAddresses = [
      {
        id: "addr-1",
        customerId: "cust-1",
        line: "5 Tahrir street",
        landmark: "Above the pharmacy",
        notes: null,
        governorateId: null,
        bostaCityId: null,
        bostaDistrictId: null,
        bostaCityName: null,
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveValue("5 Tahrir street"));
    expect(screen.getByLabelText("Landmark")).toHaveValue("Above the pharmacy");
  });

  it("prefills from the ORDER's own delivery snapshot before the customer's newer address", async () => {
    // The customer's saved default below is their NEWER address; this order
    // was placed to an older one, for someone else, and must win.
    orderDelivery = {
      name: "Mona Hassan",
      phone: "+201112223334",
      line: "9 Old Maadi road",
      landmark: "Next to the bakery",
      rawCity: null,
      rawState: null,
    };
    customerAddresses = [
      {
        id: "addr-1",
        customerId: "cust-1",
        line: "9 Old Maadi road",
        landmark: "Next to the bakery",
        notes: null,
        governorateId: null,
        bostaCityId: null,
        bostaDistrictId: null,
        bostaCityName: null,
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveValue("9 Old Maadi road"));
    // A gift: the receiver is the recipient named on the order, not the customer.
    expect(screen.getByLabelText("First name")).toHaveValue("Mona");
    expect(document.getElementById("select-carrier-recipient-phone2")).toHaveValue("+201112223334");
    expect(screen.getByLabelText("Landmark")).toHaveValue("Next to the bakery");
  });

  it("never crashes when the saved address has no rawState/rawCity at all (pre-sync addresses)", async () => {
    // Same fixture shape as older addresses predating storefront-address-sync
    // — `rawState`/`rawCity` simply absent, not even `null`. A real bug once
    // crashed the whole dialog here (reading `.trim()` on `undefined`).
    customerAddresses = [
      {
        id: "addr-1",
        customerId: "cust-1",
        line: "5 Tahrir street",
        landmark: null,
        notes: null,
        governorateId: null,
        bostaCityId: null,
        bostaDistrictId: null,
        bostaCityName: null,
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveValue("5 Tahrir street"));
    // Governorate/district stay unselected — nothing to auto-match against.
    expect(screen.getByLabelText("Governorate")).toHaveTextContent("—");
  });

  it("auto-selects the Bosta governorate/district that match the storefront's saved text", async () => {
    customerAddresses = [
      {
        id: "addr-1",
        customerId: "cust-1",
        line: "5 Tahrir street",
        landmark: null,
        notes: null,
        governorateId: "gov-1",
        bostaCityId: null,
        bostaDistrictId: null,
        bostaCityName: null,
        source: "storefront",
        rawCity: "1st Settlement",
        rawState: "Cairo",
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Governorate")).toHaveTextContent("Cairo"));
    await waitFor(() =>
      expect(screen.getByLabelText("District")).toHaveTextContent("1st Settlement"),
    );
    // Still a plain, editable dropdown — not locked to the auto-match.
    expect(screen.getByLabelText("Governorate")).toBeEnabled();
  });

  it("selects the Bosta city/district a hand-entered address already carries", async () => {
    // The order form stores what staff picked, so the shipment does not have to
    // re-derive it from a name — these ids match no text on the address at all.
    customerAddresses = [
      {
        id: "addr-1",
        customerId: "cust-1",
        line: "5 Tahrir street",
        landmark: null,
        notes: null,
        governorateId: "gov-1",
        bostaCityId: "c1",
        bostaDistrictId: "d1",
        bostaCityName: "Cairo",
        source: "manual",
        rawCity: null,
        rawState: null,
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Governorate")).toHaveTextContent("Cairo"));
    await waitFor(() =>
      expect(screen.getByLabelText("District")).toHaveTextContent("1st Settlement"),
    );
  });

  it("leaves a storefront order's own text in charge, ignoring any hand-entered ids", async () => {
    // The storefront named the place on this order, so the long-standing
    // name-matching path decides — an address staff typed later must not
    // quietly re-route someone else's order (2026-09-27 decision).
    orderDelivery = {
      name: "Naruto Uzumaki",
      line: "9 Storefront street",
      landmark: null,
      rawCity: "1st Settlement",
      rawState: "Cairo",
    };
    customerAddresses = [
      {
        id: "addr-2",
        customerId: "cust-1",
        line: "5 Tahrir street",
        landmark: null,
        notes: null,
        governorateId: null,
        bostaCityId: "c-elsewhere",
        bostaDistrictId: "d-elsewhere",
        bostaCityName: "Alexandria",
        source: "manual",
        rawCity: null,
        rawState: null,
        isDefault: true,
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("Governorate")).toHaveTextContent("Cairo"));
    expect(screen.getByLabelText("Address")).toHaveValue("9 Storefront street");
  });

  it("matches a common Arabic spelling variant (trailing ة vs ه) — same place, not a guess", async () => {
    // Bosta spells it "المنوفيه" (ه); the storefront's own checkout dropdown
    // spells it "المنوفية" (ة) — same governorate, real-world discrepancy
    // confirmed in production (2026-09-06).
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/shipping/carriers")) {
        return Promise.resolve(
          json(200, {
            data: [
              {
                key: "bosta",
                connected: true,
                pickupLocationWarning: false,
                connectedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
        );
      }
      if (url.endsWith("/shipping/bosta/cities")) {
        return Promise.resolve(
          json(200, { data: [{ id: "c1", name: "Menofia", nameAr: "المنوفيه" }] }),
        );
      }
      if (url.includes("/shipping/bosta/cities/") && url.includes("/districts")) {
        return Promise.resolve(json(200, { data: [] }));
      }
      if (url.match(/\/customers\/cust-1$/) && method === "GET") {
        return Promise.resolve(
          json(200, {
            id: "cust-1",
            name: "Naruto Uzumaki",
            phone: "+201065685435",
            email: null,
            notes: null,
            active: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            ordersCount: 0,
            totalSpent: 0,
            lastOrderAt: null,
            addresses: [
              {
                id: "addr-1",
                customerId: "cust-1",
                line: "x",
                landmark: null,
                notes: null,
                governorateId: null,
                bostaCityId: null,
                bostaDistrictId: null,
                bostaCityName: null,
                source: "storefront",
                rawCity: null,
                rawState: "المنوفية",
                isDefault: true,
                active: true,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
        );
      }
      return Promise.resolve(json(404, { error: { code: "NOT_FOUND", statusCode: 404 } }));
    });

    renderDialog(() => {});
    await waitFor(() => expect(screen.getByLabelText("Governorate")).toHaveTextContent("المنوفيه"));
  });

  it("prefills the recipient name from the customer, and lets the zone narrow the district list", async () => {
    const user = userEvent.setup();
    renderDialog(() => {});

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));

    await waitFor(() => expect(screen.getByLabelText("First name")).toHaveValue("Naruto"));
    expect(screen.getByLabelText("Last name")).toHaveValue("Uzumaki");

    const citySelect = await screen.findByLabelText("Governorate");
    await user.click(citySelect);
    await user.click(await screen.findByRole("option", { name: "Cairo" }));

    const zoneSelect = await screen.findByLabelText("Zone");
    await user.click(zoneSelect);
    expect(await screen.findByRole("option", { name: "New Cairo" })).toBeInTheDocument();
  });

  it("sends city/district/address/notes/goodsValue/recipient/phone2/allowToOpenPackage to POST /shipping/shipments", async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    renderDialog(onCreated);

    await user.click(screen.getByLabelText("Shipping company"));
    await user.click(await screen.findByRole("option", { name: "bosta" }));
    await waitFor(() => expect(screen.getByLabelText("First name")).toHaveValue("Naruto"));

    const citySelect = await screen.findByLabelText("Governorate");
    await user.click(citySelect);
    await user.click(await screen.findByRole("option", { name: "Cairo" }));
    const districtSelect = await screen.findByLabelText("District");
    await user.click(districtSelect);
    await user.click(await screen.findByRole("option", { name: "1st Settlement" }));

    await user.type(screen.getByLabelText("Address"), "12 Nile street");
    await user.type(screen.getByLabelText("Landmark"), "Next to the mosque");
    await user.clear(screen.getByLabelText("Last name"));
    await user.type(screen.getByLabelText("Last name"), "Namikaze");
    await user.type(screen.getByLabelText("Second phone (optional)"), "01099998888");
    await user.type(screen.getByLabelText("Goods value (optional)"), "123.45");
    await user.type(screen.getByLabelText("Notes"), "Ring the bell");
    await user.click(
      screen.getByLabelText("Allow the customer to open the package before accepting it"),
    );

    await user.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(
      ([u, i]) =>
        String(u).endsWith("/shipping/shipments") && (i as RequestInit)?.method === "POST",
    );
    const body = JSON.parse(String((call?.[1] as RequestInit).body));
    expect(body).toMatchObject({
      orderId: "order-1",
      carrier: "bosta",
      bostaCityId: "c1",
      bostaCityName: "Cairo",
      bostaDistrictId: "d1",
      addressLine: "12 Nile street",
      landmark: "Next to the mosque",
      notes: "Ring the bell",
      goodsValue: 12345,
      recipientFirstName: "Naruto",
      recipientLastName: "Namikaze",
      recipientPhone2: "01099998888",
      allowToOpenPackage: true,
    });
  });
});
