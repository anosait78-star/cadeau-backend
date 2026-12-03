import { render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/i18n-provider";
import { OrderForm } from "./orders-create-form";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Answers /shipping/settings with `settings`; everything else is an empty list. */
function stubApi(settings: () => Promise<Response>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL) =>
      String(input).includes("/shipping/settings")
        ? settings()
        : Promise.resolve(
            json(200, { data: [], page: { limit: 25, nextCursor: null, hasMore: false } }),
          ),
    ),
  );
}

function renderForm(): HTMLElement {
  const { container } = render(
    <I18nProvider>
      <OrderForm onSubmit={vi.fn()} onCancel={vi.fn()} />
    </I18nProvider>,
  );
  return container.querySelector<HTMLElement>("#order-shipping")!;
}

describe("OrderForm — shipping price", () => {
  beforeEach(() => localStorage.setItem("cadeau.locale", "en"));
  afterEach(() => vi.unstubAllGlobals());

  it("starts at the company's manual-order price", async () => {
    stubApi(() => Promise.resolve(json(200, { defaultFeeMinor: 0, manualOrderFeeMinor: 9050 })));
    const input = renderForm();
    await waitFor(() => expect(input).toHaveValue("90.5"));
  });

  it("starts at 80 when the settings cannot be read", () => {
    stubApi(() => Promise.resolve(json(403, { error: { code: "FORBIDDEN", statusCode: 403 } })));
    expect(renderForm()).toHaveValue("80");
  });

  it("never overwrites a price typed before the settings arrive", async () => {
    let answer: (r: Response) => void = () => undefined;
    stubApi(() => new Promise((resolve) => (answer = resolve)));
    const input = renderForm();
    await userEvent.clear(input);
    await userEvent.type(input, "50");
    answer(json(200, { defaultFeeMinor: 0, manualOrderFeeMinor: 9000 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(input).toHaveValue("50");
  });
});
