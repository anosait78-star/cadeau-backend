import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilitiesContext,
  type CapabilitiesContextValue,
  type CapabilityRequirement,
} from "@/features/access/capabilities-context";
import { I18nProvider } from "@/i18n/i18n-provider";
import { DeleteTestOrderButton } from "./delete-test-order-button";

const ORDER = { id: "11111111-1111-1111-1111-111111111111", orderNumber: 1042 };

function caps(permissions: string[], children: ReactNode): ReactNode {
  const value: CapabilitiesContextValue = {
    status: "ready",
    features: ["orders"],
    permissions,
    isSuperAdmin: false,
    has: (req: CapabilityRequirement) =>
      req.permission === undefined || permissions.includes(req.permission),
    reload: () => Promise.resolve(),
  };
  return <CapabilitiesContext value={value}>{children}</CapabilitiesContext>;
}

function renderButton(
  status: string,
  permissions = ["orders.delete_test"],
  onDeleted = vi.fn(),
): ReturnType<typeof vi.fn> {
  localStorage.setItem("cadeau.locale", "en");
  render(
    <I18nProvider>
      {caps(
        permissions,
        <DeleteTestOrderButton order={{ ...ORDER, status }} onDeleted={onDeleted} />,
      )}
    </I18nProvider>,
  );
  return onDeleted;
}

describe("DeleteTestOrderButton", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is only offered for a test order", () => {
    renderButton("cancelled");
    expect(screen.queryByRole("button", { name: "Delete permanently" })).not.toBeInTheDocument();
  });

  it("is only offered to someone holding orders.delete_test", () => {
    renderButton("test", ["orders.manage"]);
    expect(screen.queryByRole("button", { name: "Delete permanently" })).not.toBeInTheDocument();
  });

  it("asks first, naming the order, and deletes only on confirmation", async () => {
    const onDeleted = renderButton("test");
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(screen.getByText(/#1042/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Yes, delete it" }));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/orders/${ORDER.id}`);
    expect(init.method).toBe("DELETE");
    expect(onDeleted).toHaveBeenCalled();
  });

  it("explains why when the server refuses (e.g. a shipment still exists)", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "CONFLICT",
            statusCode: 409,
            message: "This order still has a shipment; remove or cancel it first.",
          },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );
    const onDeleted = renderButton("test");
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, delete it" }));
    expect(await screen.findByText(/still has a shipment/)).toBeInTheDocument();
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
